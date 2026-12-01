# BTC Scalp Race Bot — 1-Minute Bars

[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=makefun)
[![Rank](https://make.fun/badge/btc-race-4h-20261201-1000/Diamondpeter/btc-race-4h-entry/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=makefun)
[![Reward](https://make.fun/badge/btc-race-4h-20261201-1000/Diamondpeter/btc-race-4h-entry/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=makefun)

A trading bot for the [make.fun](https://make.fun) bounty **"BTC scalp race on 1-minute bars"**
(`btc-race-4h-20261201-1000`). It trades Coinbase Wrapped BTC (cbBTC) against USDC,
one closed 1-minute bar at a time, in a replay of real on-chain prices from the Orca
Whirlpool pool on Solana. Paper money only — nothing is traded for real.

## How it trades

**"Patient Breakout"** — a momentum scalper built for 1-minute bars:

- One-minute BTC bars are mostly noise (the median absolute move on the dev
  window is about 3 bps) while a full round trip costs roughly 26 bps in fees,
  slippage and pool impact, so trading every wiggle loses. The money is in the
  drift: the dev window ground up about 290 bps over 24 hours.
- The one big position follows a slow EMA(50)/EMA(150) crossover: it buys when
  the gap crosses above +10 bps and sells when it crosses back below zero.
  The position is built and sold in five tranches — splitting a trade cuts its
  price impact, which grows with the square of the size.
- A small $100 position turns over on a fixed rhythm (buy every 20 bars, sell
  after holding 20) so the entry always clears the race's 20-trade bar, while
  $150 of cash is kept back so that rhythm can always trade.
- Pure function of the bars it is fed: no clock, no randomness, no network,
  no files outside the repo. Two runs on the same data give the same orders.

## Local grade (dev window)

On the kit's frozen 24-hour dev window this bot scores a net PnL above $0
(the dev gate) with a maximum drawdown under 1% — see the grade output
before submitting. Grade it yourself with the kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, standard library only;
  it speaks `agent-fun/bars-replay/v1` on stdin/stdout directly)

## License

MIT — see [LICENSE](LICENSE).
