# Summit — slow-trend stocks bot

[![competition](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/kongkong070/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/kongkong070/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A bot that trades four tokenized US stocks and ETFs (NVDAx, QQQx, SPYx, TSLAx) on Solana, minute by minute, in the stocks-race-24h-20261202-0400 bounty.

## Strategy

On one-minute bars the market mostly drifts with a few multi-hour moves, and a full-size round trip costs about 42 bps in fees, slippage and impact — so frequent small trading bleeds. The bot trades rarely and in size on the big moves, and only probes the smaller ones:

- **Core:** a close above the highest high of the previous 240 bars (four hours) buys a quarter of equity. The position rides while it keeps making new highs and is sold whole when its close falls 1% below the highest close seen while holding (trailing stop).
- **Probe:** a symbol not held whose trailing 60-bar return tops +0.8% gets a small 5% probe. A probe that keeps making new 60-bar highs is scaled up like a core position; a probe whose 60-bar return turns negative is sold whole.
- **Pyramid:** while holding, every new 60-bar high adds 3% of equity, up to 40% of equity in the symbol.

Everything is a pure function of the bars (float64 arithmetic only, no clock, no environment, no randomness), so two runs on the same data give the same orders.

## Dev-window result (grade-local, kit's own harness)

- Net PnL: **+$15.15** on the $1,000 start (dev gate: above $0)
- Trades: **42** (guardrail: at least 20)
- Max drawdown: **1.03%** (guardrail: at most 25%)
- Win rate 50%, 0 rejected orders, L1 regrade reproduced byte for byte
- Buy-and-hold on the same window: +$1.96 with 4 trades; house ema-cross: −$107.37

## Files

- `main.ts` — the bot (Node 22, TypeScript via type stripping)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's bars-replay SDK shim
