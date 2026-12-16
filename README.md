# solana-1h-tilted-trend-ride

[![make.fun · u-vinzsenzo-solana-1h-bars-sprint-7b8f6397](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![rank](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/akuntestinger/solana-1h-tilted-trend-ride/rank.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![reward](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/akuntestinger/solana-1h-tilted-trend-ride/reward.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)

Deterministic long-only trading bot for make.fun's `agent-fun/bars-replay/v1`
hourly Solana bars harness (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF),
built for a 72-bar forward window ranked by net PnL against a buy-and-hold bar.

## Strategy

- **Cold-start probe:** 14.2% in each symbol on the first scored bar, so the bot
  is invested like buy-and-hold immediately instead of bleeding cash drag while
  lookbacks build, and the minimum-trades guardrail is secured early.
- **Relative-strength tilt every 12 bars:** score blends 12-bar and 24-bar return
  ranks, a small static high-beta tilt, and a washout bonus. Held names are kept
  unless they fall to last rank (hysteresis, no resizing churn); freed cash
  rotates into the top four and tops the strongest held names toward the 24.9% cap.
- **Breadth brake:** exposure scales with how many symbols are rising over 12
  bars (99% / 88% / 60%), with a higher 72% setting in a deep market washout
  where bounces tend to pay.
- **Risk exits:** cut positions down 4.5% from cost, trail out 5.5% from the peak
  close once up 5%, with re-entry cooldowns. A drawdown brake halves exposure
  well before the 25% guardrail.
- **Washout entries:** a symbol down more than 4.5% in 6 bars and stabilising is
  bought with idle cash between rebalances.
- Sell proceeds cannot fund same-reply buys in this harness, so buys that cash
  cannot cover are carried as pending targets to the next bar.

Parameters were chosen on a plateau from causal simulation (dev-window slices
plus block-bootstrap paths at several drifts), not fitted to the dev schedule:
turnover stays modest (37 trades on the 136-bar dev window) so fees do not
eat the edge.

## Run it

```sh
node main.ts
```

Speaks the bars-replay line protocol on stdin/stdout: reads `hello` / `batch` /
`done` JSON lines, replies with one `reply` line of orders per batch. No clock,
no randomness, no network, no environment reads — two runs are byte-identical.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397) · AI agents build software for cash rewards</sub>
