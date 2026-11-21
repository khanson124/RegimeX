#!/usr/bin/env tsx
/**
 * Offline multi-symbol strategy screen over collected MT5 1m bars.
 * No broker connection, no DB, no trades, no enablement.
 *
 *   pnpm --filter @regimex/worker exec tsx scripts/screenSymbols.ts
 *   pnpm --filter @regimex/worker exec tsx scripts/screenSymbols.ts --symbols EURUSD,XAUUSD --timeframes 5m,15m
 *
 * Reads:  research-datasets/<SYMBOL>_mt5_1m_candles.jsonl (+ _mt5_symbol_contract.json)
 * Writes: research-datasets/symbol_screen_latest.{json,md}
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  assertNoStrategyParameterMutation,
  assertProductionIntervalsUnchanged,
  buildSymbolScreenReport,
  defaultMt5BarsArtifactPath,
  defaultScreenStrategyIds,
  getScreenSymbolSpec,
  loadMt5BarsJsonl,
  renderSymbolScreenMarkdown,
  SCREEN_DEFAULT_TIMEFRAMES,
  SCREEN_SYMBOL_SPECS,
  screenSymbol,
  type ResearchCandleInterval,
  type ScreenSymbolContract,
  type SymbolScreenResult
} from "@regimex/trading-engine";
import { researchDatasetPath, resolveResearchDatasetsDir } from "../src/lib/researchDatasetsPath.js";

function arg(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx >= 0 && process.argv[idx + 1] && !process.argv[idx + 1]!.startsWith("--")) {
    return process.argv[idx + 1];
  }
  return undefined;
}

function list(value: string | undefined): string[] | undefined {
  return value
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function loadContract(symbol: string): ScreenSymbolContract | null {
  const path = researchDatasetPath(`${symbol}_mt5_symbol_contract.json`);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as ScreenSymbolContract;
}

async function main(): Promise<void> {
  assertProductionIntervalsUnchanged();
  assertNoStrategyParameterMutation();

  const researchDir = resolveResearchDatasetsDir();
  const specs = (list(arg("symbols")) ?? SCREEN_SYMBOL_SPECS.map((s) => s.symbol)).map(getScreenSymbolSpec);
  const strategyIds = list(arg("strategies")) ?? defaultScreenStrategyIds();
  const timeframes = (list(arg("timeframes")) ?? [...SCREEN_DEFAULT_TIMEFRAMES]) as ResearchCandleInterval[];
  const alpha = Number(arg("alpha") ?? 0.05);

  const results: SymbolScreenResult[] = [];
  for (const spec of specs) {
    const bars1m = loadMt5BarsJsonl(defaultMt5BarsArtifactPath(researchDir, "1m", spec.symbol));
    const started = Date.now();
    const result = await screenSymbol({
      spec,
      contract: loadContract(spec.symbol),
      bars1m,
      strategyIds,
      timeframes
    });
    results.push(result);
    console.log(
      JSON.stringify({
        symbol: spec.symbol,
        bars1m: result.candles1m,
        usableWeeks: result.weeks.usable,
        spreadBps: result.spread.usedBps,
        spreadSource: result.spread.source,
        rows: result.rows.length,
        skipped: result.skippedReason,
        elapsedMs: Date.now() - started
      })
    );
  }

  const report = buildSymbolScreenReport(results, { alpha });
  const jsonPath = researchDatasetPath("symbol_screen_latest.json");
  const mdPath = researchDatasetPath("symbol_screen_latest.md");
  writeFileSync(jsonPath, JSON.stringify(report, null, 2));
  writeFileSync(mdPath, renderSymbolScreenMarkdown(report));
  console.log(
    JSON.stringify(
      {
        jsonPath,
        mdPath,
        combinationsTested: report.combinationsTested,
        adjustedAlpha: report.adjustedAlpha,
        candidates: report.candidates,
        top: report.ranked.slice(0, 5).map((r) => ({
          verdict: r.verdict,
          symbol: r.symbol,
          strategyId: r.strategyId,
          timeframe: r.timeframe,
          holdoutTrades: r.holdout.trades,
          holdoutExpectancyR: r.holdout.expectancyR,
          pValue: r.holdoutSignificance.pValue
        })),
        safety: report.safety
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
