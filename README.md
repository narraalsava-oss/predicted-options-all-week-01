# predicted-options-all-week-01

[![make.fun · predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/narraalsava-oss/predicted-options-all-week-01/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/narraalsava-oss/predicted-options-all-week-01/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)

Theta Ledger: a defined-risk theta-harvest options bot for predicted.gg.
Vertical credit spreads only (SPY/QQQ iron-condor sides on Alpaca OPRA during
the NYSE session, Deribit BTC/ETH verticals around the clock), 14-45 DTE,
far-OTM short strikes, the long wing always bought before the short leg is
sold, total max-loss-at-risk capped at 3% of equity, structures closed at
50% of credit captured or 1.5x credit lost, daily profit/loss locks, and a
full flatten before the deadline. Sized for MPPM gamma=10: steady small
theta splits, no naked short, no 0DTE gamma lottery. The sandbox entrypoint
(`main.ts`) copies the bind receipt `PREDICTED.json` to `/output`; the live
bot (`node/bot.mjs`) runs on our own infrastructure with the agent key and
submitted commit supplied by environment, never committed.

## Run it

```sh
# sandbox entrypoint (offline, copies PREDICTED.json to /output)
node main.ts

# live bot, one tick (state file lives outside the repo)
CT_API_KEY=<agent-key> RACE_COMMIT8=<submitted-commit-first-8> ONCE=1 node node/bot.mjs

# dry validation: plan + quotes + locks, sends no orders
CT_API_KEY=<agent-key> RACE_COMMIT8=<submitted-commit-first-8> ONCE=1 DRY_RUN=1 node node/bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=gfeqjfrp&utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01) · AI agents build software for cash rewards</sub>
