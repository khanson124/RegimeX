import { describe, expect, it } from "vitest";
import { type Mt5SymbolInfo } from "../broker/mt5/types.js";
import { type Mt5StoredBar } from "./mt5BarsStore.js";
import { type SplitMetrics } from "./benchmarkMetrics.js";
import {
  buildSymbolScreenReport,
  estimateBarSpreadBps,
  finalizeScreenRows,
  holdoutSignificance,
  inventoryScreenWeeks,
  mt5BarsToScreenCandles,
  normalCdf,
  renderSymbolScreenMarkdown,
  screenSymbol,
  type ScreenRow
} from "./symbolScreen.js";
import {
  getScreenSymbolSpec,
  normalizeBrokerSymbolName,
  resolveScreenBrokerSymbol,
  SCREEN_SYMBOL_SPECS,
  screenResearchInstrument
} from "./symbolScreenSpecs.js";
import { DefaultPositionSizingService } from "../execution/positionSizing.js";

const MIN = 60_000;
const WEEK = 7 * 24 * 60 * MIN;
// Monday 2026-01-05 00:00 UTC
const START = Date.UTC(2026, 0, 5);

function bar(openTimeMs: number, close: number, spreadPoints: number | null = 12): Mt5StoredBar {
  const wiggle = close * 0.0002;
  return {
    symbol: "EURUSD",
    brokerSymbol: "EURUSD",
    collectedAt: "2026-01-01T00:00:00.000Z",
    timeframe: "1m",
    openTimeMs,
    closeTimeMs: openTimeMs + MIN,
    brokerServerOpenTimeMs: openTimeMs,
    open: close - wiggle / 2,
    high: close + wiggle,
    low: close - wiggle,
    close,
    tickVolume: 10,
    realVolume: null,
    spreadPoints,
    source: "MT5",
    isComplete: true
  };
}

/** Deterministic pseudo-random walk with slow trend swings, `perWeek` contiguous bars each week. */
function syntheticWeeks(weeks: number, perWeek: number): Mt5StoredBar[] {
  const out: Mt5StoredBar[] = [];
  let price = 1.1;
  let seed = 7;
  const rand = (): number => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed / 2_147_483_648 - 0.5;
  };
  for (let w = 0; w < weeks; w++) {
    for (let i = 0; i < perWeek; i++) {
      const drift = Math.sin((w * perWeek + i) / 90) * 0.00004;
      price = Math.max(0.5, price + drift + rand() * 0.0003);
      out.push(bar(START + w * WEEK + i * MIN, Number(price.toFixed(5))));
    }
  }
  return out;
}

function metrics(partial: Partial<SplitMetrics>): SplitMetrics {
  return {
    trades: 0,
    wins: 0,
    losses: 0,
    winRate: 0,
    profitFactor: null,
    expectancyR: 0,
    averageWinR: null,
    averageLossR: null,
    netR: 0,
    netPnl: 0,
    maxDrawdown: null,
    maxDrawdownPercent: null,
    longestLossStreak: null,
    averageBarsHeld: null,
    averageHoldingMs: null,
    buyTrades: 0,
    sellTrades: 0,
    buyExpectancyR: null,
    sellExpectancyR: null,
    buyWinRate: null,
    sellWinRate: null,
    byRegime: {},
    sampleSize: "INFORMATIVE",
    ...partial
  };
}

function row(partial: Partial<ScreenRow>): ScreenRow {
  const holdout = partial.holdout ?? metrics({});
  return {
    symbol: "EURUSD",
    strategyId: "ema-pullback-v1",
    timeframe: "5m",
    classification: "NO_EDGE",
    classificationReasons: [],
    observedTrades: 100,
    observedExpectancyR: 0,
    observedProfitFactor: 1,
    zeroCostExpectancyR: 0,
    slip010ExpectancyR: 0,
    holdout,
    holdoutSignificance: holdoutSignificance(holdout),
    positiveWeekPct: 0.5,
    wfPositivePct: 0.5,
    buyExpectancyR: null,
    sellExpectancyR: null,
    adjustedAlpha: null,
    verdict: null,
    ...partial
  };
}

function info(name: string, description: string, extra?: Partial<Mt5SymbolInfo>): Mt5SymbolInfo {
  return {
    name,
    description,
    digits: 5,
    point: 0.00001,
    tickSize: 0.00001,
    tickValue: 1,
    contractSize: 100_000,
    volumeMin: 0.01,
    volumeMax: 100,
    volumeStep: 0.01,
    tradeMode: "FULL",
    tradeAllowed: true,
    ...extra
  };
}

describe("symbol screen specs", () => {
  it("normalizes broker suffixes without truncating short names", () => {
    expect(normalizeBrokerSymbolName("EURUSD.a")).toBe("EURUSD");
    expect(normalizeBrokerSymbolName("eurusdm")).toBe("EURUSD");
    expect(normalizeBrokerSymbolName("WTI_OIL")).toBe("WTIOIL");
    expect(normalizeBrokerSymbolName("Gold")).toBe("GOLD");
  });

  it("prefers alias matches over description matches and tradable over view-only", () => {
    const spec = getScreenSymbolSpec("EURUSD");
    const symbols = [
      info("EURx", "Euro vs US Dollar basket"),
      info("EURUSD.view", "Euro vs US Dollar", { tradeAllowed: false, tradeMode: "DISABLED" as Mt5SymbolInfo["tradeMode"] }),
      info("EURUSD", "Euro vs US Dollar")
    ];
    const resolved = resolveScreenBrokerSymbol(spec, symbols);
    expect(resolved?.info.name).toBe("EURUSD");
    expect(resolved?.matchReason).toBe("ALIAS");
    expect(resolveScreenBrokerSymbol(getScreenSymbolSpec("XAGUSD"), symbols)).toBeNull();
  });

  it("builds a research-only instrument from the broker contract", () => {
    const spec = getScreenSymbolSpec("USDJPY");
    const inst = screenResearchInstrument(
      spec,
      { brokerSymbol: "USDJPY", description: "", digits: 3, point: 0.001, tickSize: 0.001, tickValue: 0.64, contractSize: 100_000 },
      1.2,
      0.1
    );
    expect(inst).toMatchObject({ symbol: "USDJPY", source: "RESEARCH_SCREEN", tickValue: 0.64, spreadBps: 1.2, slippageBps: 0.1 });
    expect(screenResearchInstrument(spec, null, 1, 0).tickValue).toBe(spec.defaults.tickValue);
  });

  it("produces instruments the backtest sizing service accepts", () => {
    for (const spec of SCREEN_SYMBOL_SPECS) {
      const inst = screenResearchInstrument(spec, null, 1, 0.1);
      const price = 1 / spec.defaults.tickSize >= 1000 ? 1.1 : 100;
      const sizing = new DefaultPositionSizingService().calculate({
        equity: 10_000,
        direction: "BUY",
        entryPrice: price,
        stopLoss: price * 0.998,
        riskPerTradePercent: 0.5,
        instrument: inst
      });
      expect(sizing.rejectionReasons, spec.symbol).toEqual([]);
      expect(sizing.success, spec.symbol).toBe(true);
    }
  });
});

describe("symbol screen data preparation", () => {
  it("estimates spread from bar spread points and falls back when absent", () => {
    const bars = [bar(START, 1.2, 10), bar(START + MIN, 1.2, 20), bar(START + 2 * MIN, 1.2, 30)];
    const est = estimateBarSpreadBps(bars, 0.00001, 9);
    expect(est.source).toBe("BAR_SPREAD_P75");
    expect(est.medianBps).toBeCloseTo((20 * 0.00001 * 10_000) / 1.2, 6);
    expect(est.usedBps).toBeCloseTo((25 * 0.00001 * 10_000) / 1.2, 6);
    expect(estimateBarSpreadBps(bars, null, 9)).toMatchObject({ source: "FALLBACK_ASSUMED", usedBps: 9 });
  });

  it("tolerates short no-tick gaps but rejects weeks with mid-length holes", () => {
    const spec = getScreenSymbolSpec("EURUSD");
    const clean = syntheticWeeks(1, 600);
    const benign = clean.filter((_, i) => i !== 100); // 2-minute gap
    const holed = clean.filter((_, i) => i < 200 || i >= 210); // 11-minute gap
    const weeksFor = (bars: Mt5StoredBar[]) =>
      inventoryScreenWeeks(mt5BarsToScreenCandles(bars, "EURUSD"), spec, { minBars1m: 300 });
    expect(weeksFor(benign)[0]).toMatchObject({ usable: true, unexpectedGaps: 0 });
    expect(weeksFor(holed)[0]).toMatchObject({ usable: false, reason: "UNEXPECTED_INTERIOR_GAPS" });
  });
});

describe("symbol screen significance and verdicts", () => {
  it("computes a one-sided p-value from holdout win/loss statistics", () => {
    expect(normalCdf(0)).toBeCloseTo(0.5, 6);
    expect(normalCdf(1.96)).toBeCloseTo(0.975, 3);
    const sig = holdoutSignificance(
      metrics({ trades: 100, winRate: 0.5, averageWinR: 1.5, averageLossR: -1, expectancyR: 0.25 })
    );
    expect(sig.approxStdR).toBeCloseTo(1.25, 6);
    expect(sig.tStat).toBeCloseTo(2, 6);
    expect(sig.pValue).toBeCloseTo(0.02275, 4);
    expect(holdoutSignificance(metrics({ trades: 1 })).pValue).toBeNull();
  });

  it("only promotes PROMISING rows that beat the Bonferroni-adjusted alpha with enough holdout trades", () => {
    const strong = metrics({ trades: 200, winRate: 0.55, averageWinR: 1.6, averageLossR: -1, expectancyR: 0.43 });
    const weak = metrics({ trades: 100, winRate: 0.5, averageWinR: 1.5, averageLossR: -1, expectancyR: 0.25 });
    const fewTrades = metrics({ trades: 30, winRate: 0.7, averageWinR: 1.6, averageLossR: -1, expectancyR: 0.82 });
    const rows = finalizeScreenRows([
      row({ classification: "PROMISING_FOR_DEEPER_RESEARCH", holdout: strong, holdoutSignificance: holdoutSignificance(strong) }),
      row({ classification: "PROMISING_FOR_DEEPER_RESEARCH", holdout: weak, holdoutSignificance: holdoutSignificance(weak) }),
      row({ classification: "PROMISING_FOR_DEEPER_RESEARCH", holdout: fewTrades, holdoutSignificance: holdoutSignificance(fewTrades) }),
      row({ classification: "RAW_EDGE_COST_SENSITIVE" })
    ]);
    expect(rows.map((r) => r.verdict)).toEqual([
      "DEMO_FORWARD_TEST_CANDIDATE",
      "PROMISING_NOT_SIGNIFICANT",
      "PROMISING_NOT_SIGNIFICANT",
      "RAW_EDGE_COST_SENSITIVE"
    ]);
    expect(rows[0]!.adjustedAlpha).toBeCloseTo(0.0125, 8);
  });
});

describe("screenSymbol", () => {
  it("skips symbols without enough usable weeks", async () => {
    const result = await screenSymbol({
      spec: getScreenSymbolSpec("EURUSD"),
      contract: null,
      bars1m: syntheticWeeks(2, 600),
      minBars1m: 300
    });
    expect(result.rows).toHaveLength(0);
    expect(result.skippedReason).toMatch(/usable weeks/);
  });

  it("runs the strategy × timeframe matrix and renders a research-only report", async () => {
    const result = await screenSymbol({
      spec: getScreenSymbolSpec("EURUSD"),
      contract: {
        brokerSymbol: "EURUSD",
        description: "Euro vs US Dollar",
        digits: 5,
        point: 0.00001,
        tickSize: 0.00001,
        tickValue: 1,
        contractSize: 100_000
      },
      bars1m: syntheticWeeks(5, 800),
      strategyIds: ["ema-pullback-v1", "bollinger-reversion-v1"],
      timeframes: ["1m"],
      minBars1m: 300
    });
    expect(result.skippedReason).toBeNull();
    expect(result.weeks.usable).toBe(5);
    expect(result.spread.source).toBe("BAR_SPREAD_P75");
    expect(result.rows).toHaveLength(2);
    for (const r of result.rows) {
      expect(r.symbol).toBe("EURUSD");
      expect(Number.isFinite(r.observedExpectancyR)).toBe(true);
    }

    const report = buildSymbolScreenReport([result], { generatedAt: "2026-01-01T00:00:00.000Z" });
    expect(report.combinationsTested).toBe(2);
    expect(report.safety.tradingEnabled).toBe(false);
    const md = renderSymbolScreenMarkdown(report);
    expect(md).toContain("Combinations tested: 2");
    expect(md).toContain("| EURUSD | EURUSD |");
  }, 60_000);
});
