# pumpfun-paper-bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/andriseptiansss/pumpfun-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/andriseptiansss/pumpfun-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Deterministic paper-trading bot for the Pump.fun 6H replay (`pumpfun-replay/v2`, 10 SOL paper capital, ranked by net PnL).

## Strategy

Rolling-window momentum with tight risk control, tuned on the dev window:

- **Entry:** a coin becomes a candidate on its CreateEvent; it is bought once its recent tape (last 30 trades) shows at least 5 SOL net inflow, 6 distinct buyers, a price up 20%+ from the window start (capped at +150%), sitting within 10% of the window high, with the newer half of the window pulling in faster than the older half and no single buyer dominating.
- **Size:** 0.08 SOL first buy, one buy per coin; the 1%-of-real-reserve size cap always applies.
- **Exits (whole position, first trigger wins):** 5% stop loss against cost, 4% trailing stop once the position is up 4% from cost, fade exit on 0.08 SOL net outflow over the last 10 trades, or a 100-slot max hold.
- **Guardrail probes:** tiny 0.02 SOL round trips keep the run above the 20-coin minimum if momentum entries ever lag the pace.

Deterministic by construction: no clock, no environment, no randomness — the two grading executions reproduce byte for byte.

## Local grade

Dev-window score (driver `process`, Node 24): **net PnL −0.99 SOL**, 919 fills over 203 coins, 459 round trips, win rate 16.6%, max drawdown 0.10; guardrails met (202 coins hold a round trip ≥ 0.01 SOL). The house pilot momentum baseline scores −9.61 SOL on the same window and fails the drawdown guardrail; equal-weight barely trades (5 fills).

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process --worktree
```

## Run it

The grader runs it as `node /bot/main.ts` (Node 22.23.4, TypeScript stripped, no install). `vendor/makefun-bot.ts` is a byte-identical copy of the kit's `sdk/ts/makefun-bot.ts` shim.

---

Entered on [make.fun](https://make.fun/?ref=5n4j6ga1&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards
