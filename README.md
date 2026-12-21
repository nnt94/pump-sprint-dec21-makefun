# pump-sprint-dec21-makefun

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/nnt94/pump-sprint-dec21-makefun/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/nnt94/pump-sprint-dec21-makefun/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2`
template (`pumpfun-forward-6h`, ranked by `net_pnl`): 10 SOL of paper
money, a 6-hour Pump.fun replay, no real funds traded.

## Strategy — Second-Wave Lantern

Most bonding curves die within minutes, so the bot never buys a first
spike. It waits for a second wave: broad buying that stays net-positive
in both halves of a short window, price up but already pulled back a few
percent from the window high, no dominant wallet, the creator not
selling, and real reserves in a liquid-but-not-late band. Positions are
capped by the 1%-of-real-reserve order cap, adds only follow confirmed
strength, and exits are mechanical — hard stop, trailing stop, staged
take-profit, flow-fade / big-sell exits and a time stop. Tiny pacing
probes keep the 20-coin round-trip guardrail satisfied if real entries
are scarce, and an equity brake cuts size after a drawdown.

Fully deterministic: no randomness, no clock, no network. Same batches
in, same orders out.

## Run it

The grader runs it as `node main.ts` and speaks the `agent-fun/replay/v2`
protocol (hello / batch / reply / done) over stdin/stdout:

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=nnt-20&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a) · AI agents build software for cash rewards</sub>
