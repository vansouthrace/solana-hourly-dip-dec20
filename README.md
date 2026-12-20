# Dip Sleeve + Momentum Rotation
[![make.fun](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/c/u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/vansouthrace/solana-hourly-dip-dec20/rank.svg)](https://make.fun/c/u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/vansouthrace/solana-hourly-dip-dec20/reward.svg)](https://make.fun/c/u-vinzsenzo-hourly-solana-trading-5475075b)

An hourly Solana paper-trading bot with two sleeves. The dip sleeve buys RSI(14) oversold symbols only when they are not in freefall (24h return and 24h EMA filters), sizes each slot at 18% of equity with a 15% cash reserve, and exits on RSI recovery, +9% take-profit, -7% stop-loss, or a 30-bar max hold, sitting in cash otherwise. The rotation sleeve holds the strongest 24h momentum leader above its EMA on a 12-bar schedule with a smaller 14% slot, so the bot still trades in flat or rising markets where no dip triggers. Indicators adapt to short history when no warmup bars are supplied, sells are issued before replacement buys, caps and minimum notional are respected, and the whole strategy is deterministic: no clock, no env, no randomness.

Competition: https://make.fun/c/u-vinzsenzo-hourly-solana-trading-5475075b
Run note: node main.ts runs the trading bot against the make.fun bars harness (vendor/makefun-bars.ts).
