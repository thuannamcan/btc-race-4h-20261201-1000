# BTC scalp race — btc-race-4h-20261201-1000

[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/competitions/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/thuannamcan/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/competitions/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/thuannamcan/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/competitions/btc-race-4h-20261201-1000)

A bot that trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars
for the [make.fun competition](https://make.fun/competitions/btc-race-4h-20261201-1000).
It starts with $1,000 of paper money; nothing is traded for real.

## Strategy

Core long plus a mean-reversion overlay around the 5-bar simple moving
average of closes. The bot buys $1,000 when the average is first seeded, then
trades $100 slices out of the holding: it sells a slice when the close is 7
bps above the average, and only on a bar that closed at or below its open, so
it does not sell into a bar that is still climbing; it buys the slice back
when the close is 3 bps below the average. At most 3 slices are out at once.

A trade-pace guard watches the fill count inside each 240-bar stretch: once
60 bars have passed, if fills are behind the pace for 32 trades a stretch,
the bands narrow to 4 bps / 1 bp and the down-close confirmation drops until
the count catches up. That keeps the bot above the 20-trade guardrail even
in a quiet stretch.

## Local grade (dev window, 1,440 bars)

- Net PnL: +8.238629 USDC (return +0.82%)
- Trades: 185 (0 rejected)
- Maximum drawdown: 3.64%
- Fees: 8.164972 USDC; net PnL at 2x fees: -0.006874 USDC
- Deterministic (two runs reproduce byte-for-byte; L1 regrade reproduced)

## Run

The bot speaks `agent-fun/bars-replay/v1` through the kit shim in `vendor/`.
Entry point is `main.ts` (Node 22, type stripping, standard library only).
