/**
 * Multi-symbol strategy screening on MT5-native 1m bars.
 *
 * Reuses the XAUUSD weekly / chronological-holdout / cost-profile pipeline per symbol, then
 * applies a Bonferroni-adjusted significance check across every symbol × strategy × timeframe
 * combination tested, so a lucky row in a large matrix is not reported as a candidate.
 * Research only: no enablement, no strategy mutation, no production interval changes.
 */
import { type Candle } from "@regimex/shared";
import { mt5BarToHistoryCandle } from "../candles/mt5HistoricalWarmup.js";
import { type Mt5StoredBar } from "./mt5BarsStore.js";
import { type ResearchCandleInterval } from "./researchCandleInterval.js";
import { type SplitMetrics } from "./benchmarkMetrics.js";
import {
  buildXauUsdCostProfiles,
  inventoryXauUsdWeeklySegments,
  type XauUsdWeeklySegment
} from "./xauUsdWeeklyRobustness.js";
import {
  evaluateStrategyTimeframe,
  listBenchmarkStrategies,
  runWeeklyStrategyMatrixOnTimeframe,
  type ResearchInstrumentFactory,
  type TimeframeViabilityClass
} from "./xauUsdTimeframeViability.js";
import {
  screenResearchInstrument,
  type ScreenSymbolContract,
  type ScreenSymbolSpec
} from "./symbolScreenSpecs.js";

/** Strategy ids tuned on XAUUSD are excluded by default to keep the matrix symbol-neutral. */
export function defaultScreenStrategyIds(): string[] {
  return listBenchmarkStrategies()
    .map((s) => s.strategyId)
    .filter((id) => !id.startsWith("xau-"));
}

export const SCREEN_DEFAULT_TIMEFRAMES: ReadonlyArray<ResearchCandleInterval> = ["1m", "5m", "15m"];
export const SCREEN_MIN_HOLDOUT_TRADES = 50;

export function mt5BarsToScreenCandles(bars: ReadonlyArray<Mt5StoredBar>, symbol: string): Candle[] {
  return bars
    .filter((b) => b.timeframe === "1m" && b.isComplete)
    .map((bar) => mt5BarToHistoryCandle({ bar, engineSymbol: symbol, interval: "1m" }))
    .sort((a, b) => a.openTime - b.openTime);
}

export interface BarSpreadEstimate {
  sampleCount: number;
  medianBps: number | null;
  p75Bps: number | null;
  /** Spread used for the OBSERVED_SPREAD_ONLY profile. */
  usedBps: number;
  source: "BAR_SPREAD_P75" | "FALLBACK_ASSUMED";
}

function quantile(sorted: ReadonlyArray<number>, q: number): number | null {
  if (sorted.length === 0) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

/**
 * Full spread in bps of close from MT5 bar spread (points × point).
 * MT5 bar spread is not the worst spread inside the bar, so the 75th percentile is used.
 */
export function estimateBarSpreadBps(
  bars: ReadonlyArray<Pick<Mt5StoredBar, "spreadPoints" | "close">>,
  point: number | null,
  fallbackBps: number
): BarSpreadEstimate {
  const samples =
    point != null && point > 0
      ? bars
          .filter((b) => b.spreadPoints != null && b.spreadPoints >= 0 && b.close > 0)
          .map((b) => ((b.spreadPoints! * point) / b.close) * 10_000)
          .sort((a, b) => a - b)
      : [];
  const p75 = quantile(samples, 0.75);
  return {
    sampleCount: samples.length,
    medianBps: quantile(samples, 0.5),
    p75Bps: p75,
    usedBps: p75 != null && p75 > 0 ? p75 : fallbackBps,
    source: p75 != null && p75 > 0 ? "BAR_SPREAD_P75" : "FALLBACK_ASSUMED"
  };
}

/**
 * Weekly segments with symbol-specific gap tolerance: short no-tick gaps are benign,
 * gaps up to the expected closure length are data holes, longer ones are closures.
 */
export function inventoryScreenWeeks(
  candles: ReadonlyArray<Candle>,
  spec: Pick<ScreenSymbolSpec, "benignGapMs" | "expectedClosureGapMs">,
  opts?: { minBars1m?: number }
): XauUsdWeeklySegment[] {
  // expectedClosureGapMs=0 disables the built-in hole count; it is recomputed below.
  const weeks = inventoryXauUsdWeeklySegments(candles, {
    expectedClosureGapMs: 0,
    ...(opts?.minBars1m != null ? { minBars1m: opts.minBars1m } : {})
  });
  return weeks.map((w) => {
    let holes = 0;
    for (let i = 1; i < w.candles.length; i++) {
      const delta = w.candles[i]!.openTime - w.candles[i - 1]!.openTime;
      if (delta > spec.benignGapMs && delta < spec.expectedClosureGapMs) holes++;
    }
    if (w.reason !== "OK") return { ...w, unexpectedGaps: holes };
    return holes > 0
      ? { ...w, unexpectedGaps: holes, usable: false, reason: "UNEXPECTED_INTERIOR_GAPS" }
      : { ...w, unexpectedGaps: 0 };
  });
}

/** Standard normal CDF (Abramowitz–Stegun 7.1.26, |error| < 1.5e-7). */
export function normalCdf(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly =
    t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-x * x);
  return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

export interface HoldoutSignificance {
  trades: number;
  expectancyR: number;
  /** Per-trade R standard deviation approximated from the win/loss two-point distribution. */
  approxStdR: number | null;
  tStat: number | null;
  /** One-sided p-value for expectancy > 0 (normal approximation). */
  pValue: number | null;
}

export function holdoutSignificance(m: SplitMetrics): HoldoutSignificance {
  const n = m.trades;
  const base = { trades: n, expectancyR: m.expectancyR };
  if (n < 2 || m.averageWinR == null || m.averageLossR == null) {
    return { ...base, approxStdR: null, tStat: null, pValue: null };
  }
  const p = m.winRate;
  const secondMoment = p * m.averageWinR ** 2 + (1 - p) * m.averageLossR ** 2;
  const variance = Math.max(0, secondMoment - m.expectancyR ** 2);
  const sd = Math.sqrt(variance);
  if (!(sd > 0)) return { ...base, approxStdR: null, tStat: null, pValue: null };
  const tStat = (m.expectancyR * Math.sqrt(n)) / sd;
  return { ...base, approxStdR: sd, tStat, pValue: 1 - normalCdf(tStat) };
}

export type ScreenVerdict =
  | "DEMO_FORWARD_TEST_CANDIDATE"
  | "PROMISING_NOT_SIGNIFICANT"
  | Exclude<TimeframeViabilityClass, "PROMISING_FOR_DEEPER_RESEARCH">;

export interface ScreenRow {
  symbol: string;
  strategyId: string;
  timeframe: ResearchCandleInterval;
  classification: TimeframeViabilityClass;
  classificationReasons: string[];
  observedTrades: number;
  observedExpectancyR: number;
  observedProfitFactor: number | null;
  zeroCostExpectancyR: number;
  slip010ExpectancyR: number | null;
  holdout: SplitMetrics;
  holdoutSignificance: HoldoutSignificance;
  positiveWeekPct: number;
  wfPositivePct: number;
  buyExpectancyR: number | null;
  sellExpectancyR: number | null;
  /** Filled by finalizeScreenRows once the whole matrix is known. */
  adjustedAlpha: number | null;
  verdict: ScreenVerdict | null;
}

export interface SymbolScreenResult {
  symbol: string;
  brokerSymbol: string | null;
  candles1m: number;
  weeks: { total: number; usable: number; unusableReasons: Record<string, number> };
  firstIso: string | null;
  lastIso: string | null;
  spread: BarSpreadEstimate;
  rows: ScreenRow[];
  skippedReason: string | null;
}

export async function screenSymbol(input: {
  spec: ScreenSymbolSpec;
  contract: ScreenSymbolContract | null;
  bars1m: ReadonlyArray<Mt5StoredBar>;
  strategyIds?: ReadonlyArray<string>;
  timeframes?: ReadonlyArray<ResearchCandleInterval>;
  minUsableWeeks?: number;
  minBars1m?: number;
}): Promise<SymbolScreenResult> {
  const { spec, contract } = input;
  const strategyIds = input.strategyIds ?? defaultScreenStrategyIds();
  const timeframes = input.timeframes ?? SCREEN_DEFAULT_TIMEFRAMES;
  const candles = mt5BarsToScreenCandles(input.bars1m, spec.symbol);
  const spread = estimateBarSpreadBps(input.bars1m, contract?.point ?? null, spec.fallbackSpreadBps);
  const weeks = inventoryScreenWeeks(
    candles,
    spec,
    input.minBars1m != null ? { minBars1m: input.minBars1m } : undefined
  );
  const usable = weeks.filter((w) => w.usable);
  const unusableReasons: Record<string, number> = {};
  for (const w of weeks) {
    if (!w.usable) unusableReasons[w.reason] = (unusableReasons[w.reason] ?? 0) + 1;
  }
  const base = {
    symbol: spec.symbol,
    brokerSymbol: contract?.brokerSymbol ?? null,
    candles1m: candles.length,
    weeks: { total: weeks.length, usable: usable.length, unusableReasons },
    firstIso: candles[0] ? new Date(candles[0].openTime).toISOString() : null,
    lastIso: candles.at(-1) ? new Date(candles.at(-1)!.openTime).toISOString() : null,
    spread
  };

  const minWeeks = input.minUsableWeeks ?? 4;
  if (usable.length < minWeeks) {
    return {
      ...base,
      rows: [],
      skippedReason: `Only ${usable.length} usable weeks (< ${minWeeks}); collect more history`
    };
  }

  const profiles = buildXauUsdCostProfiles(spread.usedBps);
  const instrumentFor: ResearchInstrumentFactory = (spreadBps, slippageBps) =>
    screenResearchInstrument(spec, contract, spreadBps, slippageBps);

  const rows: ScreenRow[] = [];
  for (const timeframe of timeframes) {
    const weeklyRows = await runWeeklyStrategyMatrixOnTimeframe(
      usable,
      timeframe,
      strategyIds,
      profiles,
      instrumentFor
    );
    for (const strategyId of strategyIds) {
      const b = await evaluateStrategyTimeframe({
        weeks: usable,
        timeframe,
        strategyId,
        profiles,
        weeklyRows,
        observedSpreadBps: spread.usedBps,
        instrumentFor
      });
      const observed = b.pooled.OBSERVED_SPREAD_ONLY;
      rows.push({
        symbol: spec.symbol,
        strategyId,
        timeframe,
        classification: b.classification,
        classificationReasons: b.classificationReasons,
        observedTrades: observed.totalTrades,
        observedExpectancyR: observed.expectancyR,
        observedProfitFactor: observed.profitFactor,
        zeroCostExpectancyR: b.pooled.ZERO.expectancyR,
        slip010ExpectancyR: b.pooled.ASSUMED_SLIP_0_10?.expectancyR ?? null,
        holdout: b.holdout,
        holdoutSignificance: holdoutSignificance(b.holdout),
        positiveWeekPct: observed.positiveWeekPct,
        wfPositivePct: b.wfPositivePct,
        buyExpectancyR: b.buySell.buyExpectancyR,
        sellExpectancyR: b.buySell.sellExpectancyR,
        adjustedAlpha: null,
        verdict: null
      });
    }
  }
  return { ...base, rows, skippedReason: null };
}

/**
 * Assign final verdicts across the whole matrix. A candidate must pass the existing
 * PROMISING gates, have enough holdout trades, and beat a Bonferroni-adjusted alpha.
 */
export function finalizeScreenRows(rows: ReadonlyArray<ScreenRow>, alpha = 0.05): ScreenRow[] {
  const adjustedAlpha = rows.length > 0 ? alpha / rows.length : alpha;
  return rows.map((r) => {
    let verdict: ScreenVerdict;
    if (r.classification === "PROMISING_FOR_DEEPER_RESEARCH") {
      const p = r.holdoutSignificance.pValue;
      const significant =
        p != null && p < adjustedAlpha && r.holdout.trades >= SCREEN_MIN_HOLDOUT_TRADES;
      verdict = significant ? "DEMO_FORWARD_TEST_CANDIDATE" : "PROMISING_NOT_SIGNIFICANT";
    } else {
      verdict = r.classification;
    }
    return { ...r, adjustedAlpha, verdict };
  });
}

const VERDICT_ORDER: Record<ScreenVerdict, number> = {
  DEMO_FORWARD_TEST_CANDIDATE: 0,
  PROMISING_NOT_SIGNIFICANT: 1,
  RAW_EDGE_COST_SENSITIVE: 2,
  UNSTABLE: 3,
  NO_EDGE: 4,
  TOO_SPARSE: 5
};

export function rankScreenRows(rows: ReadonlyArray<ScreenRow>): ScreenRow[] {
  return [...rows].sort((a, b) => {
    const va = a.verdict ? VERDICT_ORDER[a.verdict] : 9;
    const vb = b.verdict ? VERDICT_ORDER[b.verdict] : 9;
    if (va !== vb) return va - vb;
    return b.holdout.expectancyR - a.holdout.expectancyR;
  });
}

export interface SymbolScreenReport {
  generatedAt: string;
  alpha: number;
  combinationsTested: number;
  adjustedAlpha: number;
  candidates: number;
  symbols: Array<Omit<SymbolScreenResult, "rows">>;
  ranked: ScreenRow[];
  safety: { tradingEnabled: false; strategyParametersMutated: false; researchOnly: true };
}

export function buildSymbolScreenReport(
  results: ReadonlyArray<SymbolScreenResult>,
  opts?: { alpha?: number; generatedAt?: string }
): SymbolScreenReport {
  const alpha = opts?.alpha ?? 0.05;
  const allRows = results.flatMap((r) => r.rows);
  const ranked = rankScreenRows(finalizeScreenRows(allRows, alpha));
  return {
    generatedAt: opts?.generatedAt ?? new Date().toISOString(),
    alpha,
    combinationsTested: allRows.length,
    adjustedAlpha: allRows.length > 0 ? alpha / allRows.length : alpha,
    candidates: ranked.filter((r) => r.verdict === "DEMO_FORWARD_TEST_CANDIDATE").length,
    symbols: results.map(({ rows: _rows, ...rest }) => rest),
    ranked,
    safety: { tradingEnabled: false, strategyParametersMutated: false, researchOnly: true }
  };
}

function fmt(n: number | null | undefined, digits = 3): string {
  return n == null || !Number.isFinite(n) ? "—" : n.toFixed(digits);
}

export function renderSymbolScreenMarkdown(report: SymbolScreenReport, topN = 25): string {
  const lines: string[] = [
    "# Multi-symbol strategy screen",
    "",
    `- Generated: ${report.generatedAt}`,
    `- Combinations tested: ${report.combinationsTested}; Bonferroni alpha ${report.alpha} → ${fmt(report.adjustedAlpha, 6)}`,
    `- DEMO forward-test candidates: ${report.candidates}`,
    "- Research only. A candidate still needs a DEMO forward trial before any enablement; it is not a profitability guarantee.",
    "",
    "## Data",
    "| Symbol | Broker | 1m bars | Usable weeks | Span | Spread used (bps) | Spread source | Skipped |",
    "|---|---|---:|---:|---|---:|---|---|"
  ];
  for (const s of report.symbols) {
    lines.push(
      `| ${s.symbol} | ${s.brokerSymbol ?? "—"} | ${s.candles1m} | ${s.weeks.usable}/${s.weeks.total} | ${s.firstIso?.slice(0, 10) ?? "—"} → ${s.lastIso?.slice(0, 10) ?? "—"} | ${fmt(s.spread.usedBps, 2)} | ${s.spread.source} | ${s.skippedReason ?? ""} |`
    );
  }
  lines.push(
    "",
    `## Top ${Math.min(topN, report.ranked.length)} combinations`,
    "| Verdict | Symbol | Strategy | TF | Trades | Exp R (spread) | PF | Exp R (zero cost) | Holdout n | Holdout Exp R | Holdout p | +Weeks |",
    "|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|"
  );
  for (const r of report.ranked.slice(0, topN)) {
    lines.push(
      `| ${r.verdict} | ${r.symbol} | ${r.strategyId} | ${r.timeframe} | ${r.observedTrades} | ${fmt(r.observedExpectancyR)} | ${fmt(r.observedProfitFactor, 2)} | ${fmt(r.zeroCostExpectancyR)} | ${r.holdout.trades} | ${fmt(r.holdout.expectancyR)} | ${fmt(r.holdoutSignificance.pValue, 4)} | ${(r.positiveWeekPct * 100).toFixed(0)}% |`
    );
  }
  return lines.join("\n") + "\n";
}
