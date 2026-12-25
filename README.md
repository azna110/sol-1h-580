# sol-1h-580

[![make.fun · u-bryanphan-solana-1h-bar-paper-e74995a9](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/azna110/sol-1h-580/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/azna110/sol-1h-580/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)

A deterministic paper-trading bot for hourly Solana price bars (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), built for make.fun's "Solana 1H Bar Paper Sprint (Dec 25 Wave 2): Free Entry, Top 10 Paid" bounty.

## Strategy

Over a 72-hour final window there is no time to learn a market, so the bot asks three robust questions every few hours: is the broad tape rising (breadth across all seven symbols), which symbols rise fastest for the volatility they carry, and is any holding falling hard enough that the thesis is wrong? Gross exposure follows the tape — full participation only when most symbols rise together, near-cash when they fall together. It holds at most three volatility-adjusted momentum leaders, each under the 25% weight cap, approaches target weights in steps, and rebalances on a four-bar cadence so the 15 bps per side in fees and slippage is paid rarely. Hard and trailing stops run every bar. If a falling tape produces too few trades for the eight-trade guardrail, one small probe in the calmest symbol keeps the entry eligible at about a dollar of fees.

## Run

Requires Node 22.18 or later. The bot speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout:

```sh
node main.ts
```

Deterministic: no clock, no randomness, no network. Paper money only.

## License

MIT — see [LICENSE](LICENSE).
