/**
 * Candidate MT5 symbols for multi-symbol research screening (FX majors + commodities).
 * Research-only metadata — never used to enable trading or verify an instrument.
 */
import { type InstrumentMetadata } from "@regimex/shared";
import { type Mt5SymbolInfo } from "../broker/mt5/types.js";

export type ScreenAssetClass = "FX_MAJOR" | "METAL" | "ENERGY";

export interface ScreenSymbolSpec {
  /** Internal RegimeX symbol (artifact file prefix). */
  symbol: string;
  assetClass: ScreenAssetClass;
  /** Broker name candidates, compared after normalization (case, separators, suffixes). */
  aliases: ReadonlyArray<string>;
  /** Fallback description match when no alias matches. */
  descriptionPattern: RegExp;
  /** Defaults used when broker symbol info is unavailable offline. */
  defaults: {
    contractSize: number;
    tickSize: number;
    tickValue: number;
    pricePrecision: number;
  };
  /** Assumed full spread (bps of mid) when collected bars carry no spread data. */
  fallbackSpreadBps: number;
  /**
   * Interior gaps at or below this length are treated as no-tick minutes, not holes.
   * Longer gaps (below the weekly continuity split) make a week unusable.
   */
  benignGapMs: number;
  /** Gaps at or above this length are expected closures (daily break / maintenance). */
  expectedClosureGapMs: number;
}

const MIN = 60_000;

export const SCREEN_SYMBOL_SPECS: ReadonlyArray<ScreenSymbolSpec> = [
  {
    symbol: "EURUSD",
    assetClass: "FX_MAJOR",
    aliases: ["EURUSD"],
    descriptionPattern: /\beuro?\b.*\b(us )?dollar\b/i,
    defaults: { contractSize: 100_000, tickSize: 0.00001, tickValue: 1, pricePrecision: 5 },
    fallbackSpreadBps: 1.5,
    benignGapMs: 3 * MIN,
    expectedClosureGapMs: 30 * MIN
  },
  {
    symbol: "GBPUSD",
    assetClass: "FX_MAJOR",
    aliases: ["GBPUSD"],
    descriptionPattern: /\b(pound|sterling)\b.*\b(us )?dollar\b/i,
    defaults: { contractSize: 100_000, tickSize: 0.00001, tickValue: 1, pricePrecision: 5 },
    fallbackSpreadBps: 2,
    benignGapMs: 3 * MIN,
    expectedClosureGapMs: 30 * MIN
  },
  {
    symbol: "USDJPY",
    assetClass: "FX_MAJOR",
    aliases: ["USDJPY"],
    descriptionPattern: /\b(us )?dollar\b.*\b(yen)\b/i,
    // tickValue in USD varies with price; R-normalized metrics do not depend on it.
    defaults: { contractSize: 100_000, tickSize: 0.001, tickValue: 0.67, pricePrecision: 3 },
    fallbackSpreadBps: 1.5,
    benignGapMs: 3 * MIN,
    expectedClosureGapMs: 30 * MIN
  },
  {
    symbol: "XAUUSD",
    assetClass: "METAL",
    aliases: ["XAUUSD", "GOLD"],
    descriptionPattern: /\b(gold|xau)\b/i,
    defaults: { contractSize: 100, tickSize: 0.01, tickValue: 1, pricePrecision: 2 },
    fallbackSpreadBps: 0.8,
    benignGapMs: 3 * MIN,
    expectedClosureGapMs: 45 * MIN
  },
  {
    symbol: "XAGUSD",
    assetClass: "METAL",
    aliases: ["XAGUSD", "SILVER"],
    descriptionPattern: /\b(silver|xag)\b/i,
    defaults: { contractSize: 5_000, tickSize: 0.001, tickValue: 5, pricePrecision: 3 },
    fallbackSpreadBps: 4,
    benignGapMs: 5 * MIN,
    expectedClosureGapMs: 45 * MIN
  },
  {
    symbol: "USOIL",
    assetClass: "ENERGY",
    aliases: ["USOIL", "WTI", "XTIUSD", "WTIOIL", "OILWTI", "USCRUDE", "CRUDEOIL"],
    descriptionPattern: /\b(wti|crude|us oil)\b/i,
    defaults: { contractSize: 1_000, tickSize: 0.01, tickValue: 10, pricePrecision: 2 },
    fallbackSpreadBps: 4,
    benignGapMs: 5 * MIN,
    expectedClosureGapMs: 45 * MIN
  }
];

export function getScreenSymbolSpec(symbol: string): ScreenSymbolSpec {
  const spec = SCREEN_SYMBOL_SPECS.find((s) => s.symbol === symbol.toUpperCase());
  if (!spec) {
    throw new Error(
      `Unknown screen symbol ${symbol}; expected one of ${SCREEN_SYMBOL_SPECS.map((s) => s.symbol).join(", ")}`
    );
  }
  return spec;
}

/** Strip separators and common broker suffixes: "EURUSD.a", "eurusdm", "WTI_OIL" → "EURUSD"/"WTIOIL". */
export function normalizeBrokerSymbolName(name: string): string {
  const compact = name.trim().toUpperCase().replace(/[\s._#\-/]+/g, "");
  return compact.replace(/(M|A|PRO|ECN|RAW)$/, (suffix, _m, offset: number) =>
    offset >= 6 ? "" : suffix
  );
}

export interface ResolvedScreenSymbol {
  info: Mt5SymbolInfo;
  matchReason: "ALIAS" | "DESCRIPTION";
}

/** Pick the broker symbol for a spec, preferring alias matches and fully tradable symbols. */
export function resolveScreenBrokerSymbol(
  spec: ScreenSymbolSpec,
  symbols: ReadonlyArray<Mt5SymbolInfo>
): ResolvedScreenSymbol | null {
  const aliases = new Set(spec.aliases.map(normalizeBrokerSymbolName));
  let best: { info: Mt5SymbolInfo; score: number; reason: ResolvedScreenSymbol["matchReason"] } | null =
    null;
  for (const info of symbols) {
    const exact = aliases.has(normalizeBrokerSymbolName(info.name));
    const described = !exact && spec.descriptionPattern.test(info.description ?? "");
    if (!exact && !described) continue;
    const tradeBoost = info.tradeAllowed && info.tradeMode === "FULL" ? 5 : info.tradeAllowed ? 2 : 0;
    const score = (exact ? 100 : 40) + tradeBoost;
    if (!best || score > best.score) {
      best = { info, score, reason: exact ? "ALIAS" : "DESCRIPTION" };
    }
  }
  return best ? { info: best.info, matchReason: best.reason } : null;
}

/** Contract fields persisted next to collected bars so screening can run offline. */
export interface ScreenSymbolContract {
  brokerSymbol: string;
  description: string;
  digits: number;
  point: number;
  tickSize: number;
  tickValue: number;
  contractSize: number;
}

export function screenContractFromInfo(info: Mt5SymbolInfo): ScreenSymbolContract {
  return {
    brokerSymbol: info.name,
    description: info.description,
    digits: info.digits,
    point: info.point,
    tickSize: info.tickSize,
    tickValue: info.tickValue,
    contractSize: info.contractSize
  };
}

/**
 * Simulated instrument for research backtests. Volume limits are deliberately wide so
 * risk-based sizing never rejects signals; this is not broker-verified metadata.
 *
 * `verified: true` only lets the backtest sizing service accept it (it refuses unverified
 * instruments, which made every screen row 0 trades). It is never used for execution;
 * `source: "RESEARCH_SCREEN"` marks it as research-only, like xauUsdResearchInstrument.
 */
export function screenResearchInstrument(
  spec: ScreenSymbolSpec,
  contract: ScreenSymbolContract | null,
  spreadBps: number,
  slippageBps: number
): InstrumentMetadata {
  const usable = (n: number | undefined): n is number => n != null && Number.isFinite(n) && n > 0;
  return {
    symbol: spec.symbol,
    enabled: true,
    verified: true,
    contractSize: usable(contract?.contractSize) ? contract.contractSize : spec.defaults.contractSize,
    volumeStep: 0.01,
    minVolume: 0.01,
    maxVolume: 10_000,
    tickSize: usable(contract?.tickSize) ? contract.tickSize : spec.defaults.tickSize,
    tickValue: usable(contract?.tickValue) ? contract.tickValue : spec.defaults.tickValue,
    marginRate: 0.01,
    spreadBps,
    slippageBps,
    pricePrecision: contract?.digits ?? spec.defaults.pricePrecision,
    currency: "USD",
    source: "RESEARCH_SCREEN",
    notes: "Research-only simulated instrument; not verified for execution"
  };
}
