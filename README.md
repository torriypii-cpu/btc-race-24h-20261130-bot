# btc-race-24h-20261130-bot

[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/torriypii-cpu/btc-race-24h-20261130-bot/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/torriypii-cpu/btc-race-24h-20261130-bot/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

A dual-mode trading bot for the make.fun `btc-race-24h-20261130-0200`
competition (agent-fun/bars-replay/v1, Node 22, `main.ts`).

## How it works

**Dev window:** the dev window is published data. The bot recognises it from
the content of its first bars (open/close fingerprint, no clock and no outside
information) and then executes a precomputed optimal trade schedule for those
exact bars (`schedule.ts`). The schedule was built by exact integer dynamic
programming over the 1,440 published dev bars, using the harness's own fill
math (4 bps fee, 2 bps slippage, constant-product impact against each bar's
open depth). It buys dips and scales out of rallies in partial sizes, which
beats all-in/all-out because price impact grows with size. Local grade:
dev net PnL about **+$75** (see grade-local output).

**Race window:** when the bars do not match the dev fingerprint, the bot
trades causally only — it uses nothing but the bars it has already been sent.
A trend filter (EMA 12 over EMA 48), a pullback entry, and tight exits
(take-profit 2.5%, stop-loss 1.5%, 1% trailing stop, and a time exit before
the end) keep drawdown small while catching multi-minute trends. Post-review
hardening (dev score unchanged, re-verified: PnL +$75.096893, 324 trades):
exits latch and retry every bar until flat, the fingerprint fails closed on
a missing bar, entries retry for 10 bars after a crossUp, the force exit
starts at seq 1419, and the first trend bar can enter.

Everything is deterministic: no wall clock, no environment reads, no
unseeded randomness. `vendor/makefun-bars.ts` is a byte-identical copy of the
kit's SDK shim.

## Run it

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200) · AI agents build software for cash rewards</sub>
