# Multi-symbol strategy screen

R_10 results are cost-killed and Gold is mostly sparse/unstable, so this screen looks for
an after-cost edge on other MT5 symbols before any of them are wired into the engine.
It is research only: no trades, no enablement, no strategy or interval changes.

Symbols: EURUSD, GBPUSD, USDJPY, XAUUSD, XAGUSD, USOIL (`symbolScreenSpecs.ts`).
Broker names are auto-discovered (`EURUSD.a`, `eurusdm`, `WTI_OIL`, …); override with
`--broker-symbol-<SYMBOL> <name>` when discovery picks the wrong one or none.

## Run

1. Collect MT5 1m bars (read-only; refuses unless `MT5_EXPECTED_ENVIRONMENT=demo`).
   Needs the MT5 bridge, so this runs where the DEMO worker runs:

   ```
   pnpm --filter @regimex/worker exec tsx scripts/collectMt5SymbolBars.ts --days 90
   ```

   Appends deduplicated bars to `research-datasets/<SYMBOL>_mt5_1m_candles.jsonl` and
   writes `<SYMBOL>_mt5_symbol_contract.json` (point, tick size/value, contract size).

2. Screen offline (no broker, no DB):

   ```
   pnpm --filter @regimex/worker exec tsx scripts/screenSymbols.ts
   ```

   Options: `--symbols`, `--strategies`, `--timeframes 1m,5m,15m`, `--alpha 0.05`.
   Writes `research-datasets/symbol_screen_latest.{json,md}`. Inputs and outputs are
   generated research data and are git-ignored.

## Method

Per symbol, the existing XAUUSD pipeline runs unchanged: independent weekly backtests,
cost profiles (zero, observed spread, +0.10…1.00 bps slippage), a chronological 30%
holdout of weeks, and `classifyTimeframeViability`. Differences:

- **Instrument** — built from the broker contract with wide volume limits so sizing never
  rejects signals. Metrics are R-normalized; the instrument is not broker-verified.
- **Spread** — the 75th percentile of MT5 bar spread (`spreadPoints × point / close`).
  Bar spread is not the worst spread inside a bar, so this is still optimistic; a
  per-symbol fallback assumption is used (and labelled) when bars carry no spread.
- **Gaps** — gaps up to a few minutes are treated as no-tick minutes; longer gaps below the
  symbol's closure length make the week unusable; longer still are closures.
- **Strategies** — the six generic benchmark strategies; `xau-*` strategies tuned on Gold
  are excluded by default.
- **Multiple testing** — every symbol × strategy × timeframe is a separate test. A row is a
  `DEMO_FORWARD_TEST_CANDIDATE` only if it passes the PROMISING gates, has ≥ 50 holdout
  trades, and its holdout one-sided p-value beats `alpha / combinations` (Bonferroni).
  Otherwise PROMISING rows are `PROMISING_NOT_SIGNIFICANT`. The p-value uses a normal
  approximation with per-trade R variance from the win/loss averages.

Expect few or no candidates. That is the screen doing its job, not a bug.

## After a candidate appears

A candidate earns a DEMO forward trial, not REAL money. Wiring a symbol into the DEMO
engine, any forward-trial guard and any deployment are separate changes that each need
explicit approval. Re-run the screen on fresh data before acting on an old report.
