import path from "path";
import { createWhatsAppVersionResolver } from "./versionLookup";

function integerEnv(name: string, fallback: number, min: number, max: number) {
  const parsed = Number(process.env[name]);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

async function run() {
  const forceSource = process.argv.includes("--source");
  const startedAt = Date.now();
  const importModule = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<any>;
  const baileys = await importModule("@whiskeysockets/baileys");
  const dataDir = path.resolve(process.env.DATA_DIR || process.cwd());
  const resolver = createWhatsAppVersionResolver({
    cachePath: process.env.WA_VERSION_CACHE_PATH || path.join(dataDir, "wa_web_version_cache.json"),
    manualVersion: forceSource ? undefined : process.env.WA_WEB_VERSION,
    fetchVersion: ({ signal }) => baileys.fetchLatestWaWebVersion({ signal }),
    fetchTimeoutMs: integerEnv("WA_VERSION_FETCH_TIMEOUT_MS", 20_000, 1000, 60_000),
    maxAttempts: integerEnv("WA_VERSION_FETCH_MAX_ATTEMPTS", 3, 1, 5),
    cacheTtlMs: forceSource ? 0 : integerEnv("WA_VERSION_CACHE_TTL_MS", 3_600_000, 0, 86_400_000),
    maxFallbackAgeMs: integerEnv("WA_VERSION_MAX_FALLBACK_AGE_MS", 86_400_000, 3_600_000, 604_800_000),
    operationTimeoutMs: integerEnv("WA_VERSION_OPERATION_TIMEOUT_MS", 65_000, 1000, 180_000),
    logger: (message) => console.log(message)
  });

  try {
    const result = await resolver.resolve();
    console.log(JSON.stringify({
      ok: true,
      version: result.version.join("."),
      origin: result.origin,
      ageMs: result.ageMs,
      previouslyAccepted: Boolean(result.lastAcceptedAt),
      sourceForced: forceSource,
      durationMs: Date.now() - startedAt
    }, null, 2));
  } catch (error) {
    const failure = error as Error & { causeCode?: string; attempts?: number; durationMs?: number };
    console.error(JSON.stringify({
      ok: false,
      cause: failure.causeCode || "configuration-or-cache",
      attempts: failure.attempts || 0,
      durationMs: failure.durationMs || Date.now() - startedAt,
      message: failure.message
    }, null, 2));
    process.exitCode = 1;
  }
}

if (require.main === module) {
  run().catch((error) => {
    console.error(JSON.stringify({ ok: false, cause: "diagnostic-runtime", message: error instanceof Error ? error.message : String(error) }, null, 2));
    process.exitCode = 1;
  });
}
