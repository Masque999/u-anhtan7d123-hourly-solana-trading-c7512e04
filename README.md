[![make.fun · u-anhtan7d123-hourly-solana-trading-c7512e04](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/Masque999/u-anhtan7d123-hourly-solana-trading-c7512e04/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/Masque999/u-anhtan7d123-hourly-solana-trading-c7512e04/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)

# Hourly Solana Trading Bot Challenge (Dec 22)

A deterministic TypeScript trading bot for the make.fun hourly Solana bars
replay (`agent-fun/bars-replay/v1`): https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04

## Strategy

Buy-and-hold is fully invested in all seven symbols (FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH, WIF) from the first bar, so beating it needs
concentration in whatever is trending plus cash when nothing is:

- Every bar, each symbol is scored by a volatility-normalised blend of its
  3h/6h/12h/24h momentum, gated by a fast/slow EMA trend check and a
  market-breadth gate (most of the universe must have positive momentum).
- Every six bars the bot rebalances toward the top four positive scores,
  each capped at about 24% of equity (inside the 25% weight cap).
- Held names whose momentum turns clearly negative are sold on the next bar.
- A tiny 1.5% probe position alternates while filled trades are below the
  8-trade guardrail, so sitting in cash through a downtrend still meets it.

No network, no clock, no randomness: the same bars always produce the same
orders. Paper trading only, inside the make.fun replay sandbox.

## Run

The grader runs `node main.ts`; `vendor/makefun-bars.ts` is the kit SDK that
speaks the hello/batch/orders line protocol.

## License

MIT
