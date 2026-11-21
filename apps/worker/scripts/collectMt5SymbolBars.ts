#!/usr/bin/env tsx
/**
 * Read-only multi-symbol MT5 1m bar collection for the symbol screen.
 * Places NO trades. Does NOT enable symbols / strategies / allowlists.
 *
 *   pnpm --filter @regimex/worker exec tsx scripts/collectMt5SymbolBars.ts --days 90
 *   pnpm --filter @regimex/worker exec tsx scripts/collectMt5SymbolBars.ts --symbols EURUSD,XAGUSD --days 30
 *   pnpm --filter @regimex/worker exec tsx scripts/collectMt5SymbolBars.ts --symbols USOIL --broker-symbol-USOIL "WTI_OIL"
 *
 * Writes per symbol:
 *   research-datasets/<SYMBOL>_mt5_1m_candles.jsonl
 *   research-datasets/<SYMBOL>_mt5_symbol_contract.json
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { loadConfig } from "@regimex/config";
import {
  appendMt5BarsJsonl,
  defaultMt5BarsArtifactPath,
  fetchMt5BarsChunked,
  getScreenSymbolSpec,
  resolveScreenBrokerSymbol,
  SCREEN_SYMBOL_SPECS,
  screenContractFromInfo
} from "@regimex/trading-engine";
import { createConfiguredMt5Client } from "../src/cfd/mt5AdapterFactory.js";
import { researchDatasetPath, resolveResearchDatasetsDir } from "../src/lib/researchDatasetsPath.js";

function loadEnvFile(): void {
  for (const path of [
    "/app/.env",
    process.cwd() + "/.env",
    process.cwd() + "/../../.env",
    process.cwd() + "/../../../.env"
  ]) {
    if (!existsSync(path)) continue;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      if (!m) continue;
      let val = m[2]!.trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (process.env[m[1]!] === undefined) process.env[m[1]!] = val;
    }
    break;
  }
}

function arg(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx >= 0 && process.argv[idx + 1] && !process.argv[idx + 1]!.startsWith("--")) {
    return process.argv[idx + 1];
  }
  return undefined;
}

async function main(): Promise<void> {
  loadEnvFile();
  const config = loadConfig();
  if (config.MT5_EXPECTED_ENVIRONMENT !== "demo") {
    throw new Error("Collection refused unless MT5_EXPECTED_ENVIRONMENT=demo");
  }

  const researchDir = resolveResearchDatasetsDir();
  const specs = (arg("symbols") ?? SCREEN_SYMBOL_SPECS.map((s) => s.symbol).join(","))
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map(getScreenSymbolSpec);
  const days = Number(arg("days") ?? 90);
  if (!Number.isFinite(days) || days <= 0) throw new Error("--days must be a positive number");
  const toMs = arg("to-ms") ? Number(arg("to-ms")) : Date.now();
  const fromMs = arg("from-ms") ? Number(arg("from-ms")) : toMs - days * 24 * 60 * 60_000;

  const adapter = await createConfiguredMt5Client(config);
  try {
    const discovered = await adapter.discoverSymbols();
    for (const spec of specs) {
      const override = arg(`broker-symbol-${spec.symbol}`);
      const resolved = override
        ? discovered.find((s) => s.name === override)
        : resolveScreenBrokerSymbol(spec, discovered)?.info;
      if (!resolved) {
        console.log(
          JSON.stringify({ symbol: spec.symbol, skipped: "NOT_FOUND_ON_BROKER", override: override ?? null })
        );
        continue;
      }

      const contract = screenContractFromInfo(resolved);
      const contractPath = researchDatasetPath(`${spec.symbol}_mt5_symbol_contract.json`);
      writeFileSync(contractPath, JSON.stringify(contract, null, 2));

      const chunked = await fetchMt5BarsChunked(adapter, {
        symbol: contract.brokerSymbol,
        timeframe: "1m",
        fromMs,
        toMs,
        completedBarsOnly: true
      });
      const path = defaultMt5BarsArtifactPath(researchDir, "1m", spec.symbol);
      const write = appendMt5BarsJsonl(path, chunked.bars, { brokerSymbol: contract.brokerSymbol });
      console.log(
        JSON.stringify({
          symbol: spec.symbol,
          brokerSymbol: contract.brokerSymbol,
          chunks: chunked.chunks,
          emptyChunks: chunked.emptyChunks,
          truncatedChunks: chunked.truncatedChunks,
          returned: chunked.bars.length,
          first: chunked.firstOpenTimeMs,
          last: chunked.lastOpenTimeMs,
          path,
          contractPath,
          ...write
        })
      );
    }
  } finally {
    await adapter.disconnect?.();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
