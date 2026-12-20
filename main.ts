// Hourly Solana paper-trading bot: dip sleeve + momentum rotation sleeve.
//
// Window: 72 hourly bars (3 whole UTC days after the deadline), possibly
// preceded by warmup bars. $10,000 across FARTCOIN, JITOSOL, POPCAT, RAY,
// SOL, WETH, WIF. Must make >= 8 trades, keep max drawdown <= 25%, and
// beat buy-and-hold to place. Fully deterministic: no clock, no env, no
// Math.random. Orders decided on bar k fill at bar k+1 open, so every
// decision here uses only closes already seen.
//
// Why this shape: on the dev window most pure-momentum bots were deeply
// negative, while the two visible winners were (a) a dip sleeve combined
// with daily momentum leaders and (b) RSI(14) < 28 dip-buys exited on
// RSI > 52, sitting in cash otherwise. This bot keeps both edges but
// fixes their weakness over a short 72-bar final: a pure dip bot may
// never trigger 8 trades in a rising market, and daily rotation alone
// trades too rarely. So:
//
//  1. DIP SLEEVE (primary). Buy a symbol when RSI(14) is oversold AND it
//     is not in freefall (24h return not catastrophic, or price holding
//     above its 24h EMA). Size ~18% of equity per slot, max 3 dip slots,
//     always keep a cash reserve. Exit on RSI recovery, take-profit,
//     stop-loss, or max hold. Cash otherwise: in a falling market the
//     best trade is mostly no trade, which also protects drawdown.
//  2. ROTATION SLEEVE (trade-count + uptrend capture). Every 12 bars, if
//     the dip sleeve is not fully deployed, hold the strongest 24h
//     momentum leader that is above its 24h EMA with a smaller ~14%
//     slot. Rotating leaders on schedule guarantees the >= 8 trade
//     minimum even if no dip ever triggers, and rides a broad rally
//     that dip-buying would sit out.
//
// Risk guards: never exceed hello.caps, respect min notional, sells are
// issued on their own bar before any replacement buys can spend the
// proceeds (fills land next bar), no orders during warmup, slippage cap
// kept moderate, and everything is left for the harness to flatten at
// the end (last-bar orders are rejected by the harness anyway).
import {
  runBars,
  BPS,
  type BarsState,
  type OrderInput,
  type BuyInput,
} from "./vendor/makefun-bars.ts";

// ---- tunables (fixed constants: determinism is a hard requirement) ----
const RSI_PERIOD = 14;
const RSI_BUY = 30; // oversold enough to dip-buy
const RSI_EXIT = 54; // momentum recovered: take the bounce and leave
const DIP_SLOT_BPS = 1800; // 18% of equity per dip position
const ROT_SLOT_BPS = 1400; // 14% of equity for the rotation leader
const MAX_DIP_SLOTS = 3;
const CASH_RESERVE_BPS = 1500; // keep >= 15% of equity in cash
const TAKE_PROFIT = 0.09; // +9% from entry close: bank it
const STOP_LOSS = -0.07; // -7% from entry close: admit it, leave
const MAX_HOLD_BARS = 30; // stale dip positions get recycled
const ROT_EVERY_BARS = 12; // scheduled leader rotation cadence
const FREEFALL_24H = -0.28; // worse than -28% in 24h = falling knife
const MAX_SLIPPAGE_BPS = 500;

// ---- per-symbol history (normalised closes, first close = 1) ----
const history = new Map<string, number[]>();
const firstClose = new Map<string, bigint>();
// Book-keeping for positions we opened: entry bar + entry normalised px.
const openedAt = new Map<string, { bar: number; px: number; kind: string }>();
let barIndex = -1;
let lastRotationBar = -ROT_EVERY_BARS;
let rotationSymbol: string | null = null;

function recordCloses(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    const close = state.close(symbol);
    if (close === null || close <= 0n) continue;
    if (!firstClose.has(symbol)) firstClose.set(symbol, close);
    const base = firstClose.get(symbol) as bigint;
    // Ratio of bigints via Number(): prices are scaled integers, and the
    // ratio is what every indicator below actually needs.
    const norm = Number(close) / Number(base);
    if (!history.has(symbol)) history.set(symbol, []);
    (history.get(symbol) as number[]).push(norm);
  }
}

function closes(symbol: string): number[] {
  return history.get(symbol) ?? [];
}

function lastPx(symbol: string): number | null {
  const h = closes(symbol);
  return h.length ? h[h.length - 1] : null;
}

// Wilder-style RSI over the last `period` close-to-close changes. Early
// in the window (no warmup bars supplied) the period shrinks to whatever
// history exists, down to 7 changes, so the bot is not idle for the
// first day of a 72-bar final.
function rsi(symbol: string, period: number): number | null {
  const h = closes(symbol);
  period = Math.min(period, h.length - 1);
  if (period < 7) return null;
  let gain = 0;
  let loss = 0;
  for (let i = h.length - period; i < h.length; i++) {
    const d = h[i] - h[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return 100;
  const rs = gain / loss;
  return 100 - 100 / (1 + rs);
}

// Return over the last `bars` closes (e.g. 24 = 24h on hourly bars).
// With less history than requested it uses what exists (min 6 bars), for
// the same no-warmup reason as the adaptive RSI above.
function ret(symbol: string, bars: number): number | null {
  const h = closes(symbol);
  bars = Math.min(bars, h.length - 1);
  if (bars < 6) return null;
  return h[h.length - 1] / h[h.length - 1 - bars] - 1;
}

// Exponential moving average of the last `bars` closes.
function ema(symbol: string, bars: number): number | null {
  const h = closes(symbol);
  if (h.length < 2) return null;
  const slice = h.slice(-bars);
  const k = 2 / (slice.length + 1);
  let e = slice[0];
  for (let i = 1; i < slice.length; i++) e = slice[i] * k + e * (1 - k);
  return e;
}

await runBars({
  onHello(_state: BarsState): void {
    // Nothing to precompute: history builds bar by bar in onBatch, and
    // warmup bars (if any) feed the indicators before real trading.
  },

  onBatch(state: BarsState, _batch): OrderInput[] {
    barIndex += 1;
    recordCloses(state);
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const minNotional = state.hello.fees.min_notional_quote_units;
    const maxOrders = Math.max(1, caps.max_orders_per_bar);
    const equity = state.equity;
    if (equity <= 0n) return [];

    const held = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      if (pos.qty > 0n) held.add(symbol);
    }
    // Forget book-keeping for positions that have closed, but give a
    // fresh buy a 2-bar grace period: orders fill at next bar's open,
    // so a just-ordered symbol may not show as held yet.
    for (const [symbol, meta] of [...openedAt.entries()]) {
      if (!held.has(symbol) && barIndex - meta.bar > 2) {
        openedAt.delete(symbol);
      }
    }
    // A held position with no book-keeping (fill landed after cleanup)
    // gets fresh meta so exit rules still apply to it.
    for (const symbol of held) {
      if (!openedAt.has(symbol)) {
        const px = lastPx(symbol);
        if (px !== null) {
          openedAt.set(symbol, { bar: barIndex, px, kind: "dip" });
        }
      }
    }

    // ---------- exits first ----------
    // Sells go out alone this bar; replacement buys wait for a later
    // bar so we never spend proceeds that have not filled yet.
    for (const symbol of held) {
      const meta = openedAt.get(symbol);
      const px = lastPx(symbol);
      const r = rsi(symbol, RSI_PERIOD);
      let exit = false;
      if (meta && px !== null && meta.px > 0) {
        const pnl = px / meta.px - 1;
        if (pnl >= TAKE_PROFIT) exit = true;
        if (pnl <= STOP_LOSS) exit = true;
        if (barIndex - meta.bar >= MAX_HOLD_BARS) exit = true;
      }
      if (r !== null && r >= RSI_EXIT && meta?.kind === "dip") exit = true;
      if (exit && orders.length < maxOrders) {
        const pos = state.positions.get(symbol);
        if (pos && pos.qty > 0n) {
          orders.push({
            side: "sell",
            symbol,
            qty: pos.qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          if (symbol === rotationSymbol) rotationSymbol = null;
        }
      }
    }
    if (orders.length > 0) return orders;

    // ---------- entries ----------
    const maxOpen = Math.min(caps.max_open_positions, MAX_DIP_SLOTS + 1);
    if (held.size >= maxOpen) return orders;
    const reserve = (equity * BigInt(CASH_RESERVE_BPS)) / BigInt(BPS);
    let spendable = state.cash - reserve;
    if (spendable <= 0n) return orders;

    const buy = (symbol: string, slotBps: number, kind: string): boolean => {
      if (orders.length >= maxOrders) return false;
      if (held.size + orders.length >= maxOpen) return false;
      const cappedBps = Math.min(slotBps, caps.max_weight_bps);
      let notional = (equity * BigInt(cappedBps)) / BigInt(BPS);
      if (notional > spendable) notional = spendable;
      if (notional < minNotional) return false;
      const order: BuyInput = {
        side: "buy",
        symbol,
        notional_quote_units: notional,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      };
      orders.push(order);
      spendable -= notional;
      const px = lastPx(symbol);
      if (px !== null) openedAt.set(symbol, { bar: barIndex, px, kind });
      return true;
    };

    // Dip sleeve: rank oversold candidates by RSI, most oversold first.
    const dipCandidates: { symbol: string; r: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (held.has(symbol)) continue;
      const r = rsi(symbol, RSI_PERIOD);
      if (r === null || r > RSI_BUY) continue;
      const r24 = ret(symbol, 24);
      const px = lastPx(symbol);
      const e24 = ema(symbol, 24);
      // Freefall filter: skip knives still accelerating down, unless the
      // price has already reclaimed its 24h EMA (stabilising).
      const stabilising = px !== null && e24 !== null && px >= e24;
      if (r24 !== null && r24 < FREEFALL_24H && !stabilising) continue;
      dipCandidates.push({ symbol, r });
    }
    dipCandidates.sort((a, b) => a.r - b.r);
    let dipSlotsUsed = [...openedAt.values()].filter(
      (m) => m.kind === "dip"
    ).length;
    for (const cand of dipCandidates) {
      if (dipSlotsUsed >= MAX_DIP_SLOTS) break;
      if (buy(cand.symbol, DIP_SLOT_BPS, "dip")) dipSlotsUsed += 1;
    }
    if (orders.length > 0) return orders;

    // Rotation sleeve: on schedule, hold the 24h momentum leader that is
    // trending (above its 24h EMA). Rotating out of a stale leader is a
    // sell, so it returns alone and the new leader is bought next bar.
    if (barIndex - lastRotationBar >= ROT_EVERY_BARS) {
      let leader: string | null = null;
      // Allow a mildly negative 24h leader if it is back above its EMA
      // (early recovery); the EMA gate, not the sign of the return, is
      // the trend filter. This keeps rotation trading in flat markets.
      let leaderRet = -0.02;
      for (const { symbol } of state.hello.symbols) {
        const r24 = ret(symbol, 24);
        const px = lastPx(symbol);
        const e24 = ema(symbol, 24);
        if (r24 === null || px === null || e24 === null) continue;
        if (px < e24) continue; // only ride confirmed uptrends
        if (r24 > leaderRet) {
          leaderRet = r24;
          leader = symbol;
        }
      }
      if (leader !== null) {
        lastRotationBar = barIndex;
        if (rotationSymbol !== null && rotationSymbol !== leader && held.has(rotationSymbol)) {
          const pos = state.positions.get(rotationSymbol);
          if (pos && pos.qty > 0n && orders.length < maxOrders) {
            orders.push({
              side: "sell",
              symbol: rotationSymbol,
              qty: pos.qty,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
            rotationSymbol = null;
            return orders;
          }
        }
        if (!held.has(leader) && buy(leader, ROT_SLOT_BPS, "rotation")) {
          rotationSymbol = leader;
        }
      }
    }

    return orders;
  },
});
