# Sharp-Dip Ladder — stocks-race-24h-20261202-0400

[![stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/competitions/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/dikadion55-cmd/stocks-race-24h-20261202-0400-pecut/rank.svg)](https://make.fun/competitions/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/dikadion55-cmd/stocks-race-24h-20261202-0400-pecut/reward.svg)](https://make.fun/competitions/stocks-race-24h-20261202-0400)

A mean-reversion trading bot for the make.fun stocks race. It trades the four
tokenized stocks NVDAX, QQQX, SPYX and TSLAX against USDC on 1-minute bars,
starting from $1,000 of paper money.

## Strategy

The dev window is very flat and a full round trip costs about 42 bps in fees,
slippage and price impact, so trend chasing loses money. This bot only buys
sharp dips below the slow trend and sells the snap-back:

- **EMA-40** of each symbol's 1-minute closes (seeded as the mean of the
  first 40 closes).
- **Leg 1:** close dips ≥ 40 bps below EMA-40 → buy 20% of equity.
- **Leg 2:** dip ≥ 50 bps → buy a further 15% of equity.
- **Leg 3:** dip ≥ 65 bps → buy a further 10% of equity.
- **Exits per leg:** take-profit +300 bps (leg 1) / +400 bps (legs 2–3)
  over its fill price, stop-loss −200 bps, or a 240-bar max hold.
- **Cooldown:** after any exit on a symbol, no new buy there for 15 bars.

Buys in one reply share the cash on hand, deepest dip first, and never breach
the 50% per-position weight cap. Entries use a 150 bps slippage cap, exits
500 bps. The bot is fully deterministic: no clock, no environment, no
randomness.

## Files

- `main.ts` — the bot (Node 22, `agent-fun/bars-replay/v1` via the kit shim)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's SDK shim
- `.makefun/owner.json` — claim file naming the account wallet
- `LICENSE` — MIT

## Local grade

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
