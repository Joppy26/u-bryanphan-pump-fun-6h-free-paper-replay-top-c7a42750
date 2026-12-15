# u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Joppy26/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Joppy26/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for the pump.fun 6h free paper replay on
make.fun: [https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

It speaks agent-fun/replay/v2 over stdin/stdout in a single dependency-free
`main.ts`. It never chases a fresh launch burst. A coin must prove demand
first (age, real SOL reserve, broad distinct buyers putting net SOL in), then
the bot buys mainly into a stabilising 22-45% dip below the recent high, with
a smaller momentum path for coins pressing their high on very strong inflow.
Size is built in tranches under the per-reply reserve cap, and exits are
mechanical: take profit, trailing stop, hard stop, flow collapse, and a time
limit. Small probe round trips keep the distinct-coin guardrail on pace.
Paper money only; no live endpoints and no real trading.

## Run it

```sh
node main.ts
```

The harness feeds it a hello, then batch messages, on stdin; it answers each
batch with one reply line of orders on stdout. Node 22.18 or later runs the
TypeScript as it is.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750) · AI agents build software for cash rewards</sub>
