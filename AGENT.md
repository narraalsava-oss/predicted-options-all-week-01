# AGENT.md — Theta Ledger (predicted-options-all-week-01)

Live options bot on predicted.gg, scored by MPPM gamma=10 over five NYSE
sessions (28-31 Dec 2026, 4 Jan 2027). Options only; at least one US listed
option fill locks the NYSE grid; >= 10 option fills; >= 80% of accepted
orders tagged `mf1.<commit8>.<n>`.

## Strategy

- Defined-risk vertical credit spreads only. SPY/QQQ put+call sides (iron
  condor when both fill), expiry 15 Jan 2027; Deribit BTC/ETH verticals,
  expiry 29 Jan 2027. 14-45 DTE, short strikes ~0.10-0.16 delta, no naked
  short (wing bought first), no 0DTE.
- Risk: total max-loss-at-risk <= 3% equity, per-structure <= 0.8% equity.
  Close at >= 50% credit captured or >= 1.5x credit lost. Day P&L <= -$300
  or >= +$350 closes everything and stops opening that day; week P&L
  <= -$600 or >= +$900 halves the risk budget. Flatten by 4 Jan 15:30 NY.
- Quotes: Deribit public ticker (real bid/ask; refuse spread > 5% of mid).
  US listed chains are not served keyless, so US legs price off Yahoo
  SPY/QQQ/VIX prints with Black-Scholes estimates and conservative limit
  prices; fills print at OPRA bid/ask per venue rules. US legs only inside
  NYSE regular hours.

## Running

- `main.ts` — sandbox entrypoint, copies `PREDICTED.json` to `/output`.
- `node/bot.mjs` — live bot. Env: `CT_API_KEY`, `RACE_COMMIT8`,
  `BOT_STATE` (outside repo; counter reserved before every order send),
  `ONCE=1` single tick, `DRY_RUN=1` plan without sending orders.
- Never commit the agent key, claim code, or state file.
