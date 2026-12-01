import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";

export type WhatsAppVersion = [number, number, number];
export type WhatsAppVersionOrigin = "manual" | "whatsapp-web" | "accepted-cache" | "persistent-cache";

export type ResolvedWhatsAppVersion = {
  version: WhatsAppVersion;
  origin: WhatsAppVersionOrigin;
  selectedAt: string;
  ageMs: number;
  lastAcceptedAt?: string;
};

type VersionRecord = { version: WhatsAppVersion; at: string };
type PersistedVersionState = {
  schemaVersion: 1;
  latest?: VersionRecord;
  accepted?: VersionRecord;
  rejected: Record<string, string>;
};

type UpstreamResult = { version?: unknown; isLatest?: boolean; error?: unknown };
type ResolverFailure = Error & { causeCode: string; attempts: number; durationMs: number };

export type WhatsAppVersionResolverOptions = {
  cachePath?: string;
  manualVersion?: string;
  fetchVersion: (options: { signal: AbortSignal }) => Promise<UpstreamResult>;
  fetchTimeoutMs?: number;
  maxAttempts?: number;
  cacheTtlMs?: number;
  maxFallbackAgeMs?: number;
  operationTimeoutMs?: number;
  logger?: (message: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
};

const DEFAULT_FETCH_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_CACHE_TTL_MS = 60 * 60_000;
const DEFAULT_MAX_FALLBACK_AGE_MS = 24 * 60 * 60_000;
const DEFAULT_OPERATION_TIMEOUT_MS = 65_000;
const LOCK_POLL_MS = 100;
const MAX_REJECTED_VERSIONS = 20;

const processLookups = new Map<string, Promise<ResolvedWhatsAppVersion>>();

function defaultCachePath() {
  const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : process.cwd();
  return path.join(dataDir, "wa_web_version_cache.json");
}

export function parseWhatsAppVersion(value: unknown): WhatsAppVersion | undefined {
  if (Array.isArray(value) && value.length === 3 && value.every((part) => Number.isSafeInteger(part) && part >= 0)) {
    const [major, minor, patch] = value as number[];
    if (major > 0 && minor > 0 && patch > 0) return [major, minor, patch];
  }
  if (typeof value !== "string") return undefined;
  const match = value.trim().match(/^(\d{1,3})\.(\d{1,5})\.(\d{1,12})$/);
  if (!match) return undefined;
  const version = match.slice(1).map(Number) as WhatsAppVersion;
  return parseWhatsAppVersion(version);
}

function versionKey(version: WhatsAppVersion) {
  return version.join(".");
}

function isRecord(value: unknown): value is VersionRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return Boolean(parseWhatsAppVersion(record.version) && typeof record.at === "string" && Number.isFinite(Date.parse(record.at)));
}

function emptyState(): PersistedVersionState {
  return { schemaVersion: 1, rejected: {} };
}

function readState(filePath: string): PersistedVersionState {
  try {
    const value = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<PersistedVersionState>;
    if (value.schemaVersion !== 1 || !value.rejected || typeof value.rejected !== "object" || Array.isArray(value.rejected)) return emptyState();
    const rejected: Record<string, string> = {};
    for (const [key, at] of Object.entries(value.rejected).slice(-MAX_REJECTED_VERSIONS)) {
      if (parseWhatsAppVersion(key) && typeof at === "string" && Number.isFinite(Date.parse(at))) rejected[key] = at;
    }
    return {
      schemaVersion: 1,
      ...(isRecord(value.latest) ? { latest: { version: parseWhatsAppVersion(value.latest.version)!, at: value.latest.at } } : {}),
      ...(isRecord(value.accepted) ? { accepted: { version: parseWhatsAppVersion(value.accepted.version)!, at: value.accepted.at } } : {}),
      rejected
    };
  } catch {
    return emptyState();
  }
}

function writeState(filePath: string, state: PersistedVersionState) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(temporary, "wx", 0o600);
    fs.writeFileSync(descriptor, JSON.stringify(state, null, 2), "utf8");
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporary, filePath);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function isRejected(state: PersistedVersionState, version: WhatsAppVersion) {
  return Boolean(state.rejected[versionKey(version)]);
}

function ageOf(record: VersionRecord | undefined, now: number) {
  if (!record) return Number.POSITIVE_INFINITY;
  return Math.max(0, now - Date.parse(record.at));
}

function getFallback(state: PersistedVersionState, now: number, maxAgeMs: number): ResolvedWhatsAppVersion | undefined {
  const candidates: Array<{ record: VersionRecord; origin: "accepted-cache" | "persistent-cache" }> = [];
  if (state.accepted) candidates.push({ record: state.accepted, origin: "accepted-cache" });
  if (state.latest) candidates.push({ record: state.latest, origin: "persistent-cache" });
  for (const { record, origin } of candidates) {
    const ageMs = ageOf(record, now);
    if (ageMs <= maxAgeMs && !isRejected(state, record.version)) {
      return {
        version: record.version,
        origin,
        selectedAt: new Date(now).toISOString(),
        ageMs,
        ...(state.accepted ? { lastAcceptedAt: state.accepted.at } : {})
      };
    }
  }
  return undefined;
}

function classifyFailure(error: unknown): { code: string; detail: string } {
  const item = error && typeof error === "object" ? error as Record<string, any> : {};
  const message = String(item.message || error || "falha desconhecida");
  const code = String(item.code || item.cause?.code || item.cause?.cause?.code || "").toUpperCase();
  const status = Number(item.output?.statusCode || item.statusCode || item.status || item.cause?.statusCode);
  if (code === "WA_VERSION_REJECTED") return { code: "rejected", detail: "a fonte publicou uma versão já rejeitada pelo WhatsApp com HTTP/protocolo 405" };
  if (item.name === "AbortError" || item.name === "TimeoutError" || code === "WA_VERSION_TIMEOUT") return { code: "timeout", detail: "requisição cancelada por exceder o timeout" };
  if (/ENOTFOUND|EAI_AGAIN|EAI_FAIL|DNS/i.test(code) || /getaddrinfo|name resolution/i.test(message)) return { code: "dns", detail: "falha na resolução DNS" };
  if (/CERT|TLS|SSL|UNABLE_TO_VERIFY_LEAF_SIGNATURE|ERR_TLS/i.test(code + " " + message)) return { code: "tls", detail: "falha TLS/certificado" };
  if (Number.isFinite(status) && status > 0) return { code: "http", detail: `endpoint retornou HTTP ${status}` };
  if (/client_revision|parse|unexpected token|json/i.test(message)) return { code: "parse", detail: "resposta recebida sem revisão client_revision válida" };
  if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|socket|network/i.test(code + " " + message)) return { code: "connectivity", detail: "falha de conectividade/egress" };
  return { code: "upstream", detail: "fonte principal não confirmou a revisão atual" };
}

function validateCachedResult(state: PersistedVersionState, now: number, cacheTtlMs: number): ResolvedWhatsAppVersion | undefined {
  const record = state.latest;
  if (!record || ageOf(record, now) > cacheTtlMs || isRejected(state, record.version)) return undefined;
  return {
    version: record.version,
    origin: "persistent-cache",
    selectedAt: new Date(now).toISOString(),
    ageMs: ageOf(record, now),
    ...(state.accepted ? { lastAcceptedAt: state.accepted.at } : {})
  };
}

function processAlive(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

async function acquireFileLock(lockPath: string, deadline: number, now: () => number, sleep: (ms: number) => Promise<void>, onWait: () => boolean): Promise<() => void> {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const token = randomUUID();
  while (now() < deadline) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: new Date(now()).toISOString() }));
      fs.closeSync(fd);
      return () => {
        try {
          const owner = JSON.parse(fs.readFileSync(lockPath, "utf8"));
          if (owner.token === token) fs.unlinkSync(lockPath);
        } catch { /* Lock may already have been reclaimed. */ }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }

    try {
      const lock = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid?: number; at?: string };
      const lockAge = lock.at ? now() - Date.parse(lock.at) : Number.POSITIVE_INFINITY;
      if (!processAlive(Number(lock.pid)) || lockAge > 120_000) {
        fs.unlinkSync(lockPath);
        continue;
      }
    } catch (error) {
      if (error instanceof SyntaxError) {
        try {
          if (now() - fs.statSync(lockPath).mtimeMs > 5000) fs.unlinkSync(lockPath);
        } catch { /* Another process may have replaced it. */ }
        continue;
      }
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
    }
    if (!onWait()) break;
    await sleep(Math.min(LOCK_POLL_MS, Math.max(1, deadline - now())));
  }
  throw Object.assign(new Error("Outra instância ainda está resolvendo a versão e o prazo total expirou."), { code: "WA_VERSION_LOCK_TIMEOUT" });
}

export function createWhatsAppVersionResolver(options: WhatsAppVersionResolverOptions) {
  const cachePath = path.resolve(options.cachePath || defaultCachePath());
  const lockPath = `${cachePath}.lock`;
  const manualRaw = options.manualVersion?.trim();
  const manualVersion = manualRaw ? parseWhatsAppVersion(manualRaw) : undefined;
  const fetchTimeoutMs = Math.max(100, options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS);
  const maxAttempts = Math.max(1, Math.min(5, Math.floor(options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)));
  const cacheTtlMs = Math.max(0, options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
  const maxFallbackAgeMs = Math.max(cacheTtlMs, options.maxFallbackAgeMs ?? DEFAULT_MAX_FALLBACK_AGE_MS);
  const operationTimeoutMs = Math.max(fetchTimeoutMs, options.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS);
  const now = options.now || Date.now;
  const sleep = options.sleep || ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = options.random || Math.random;
  const log = options.logger || (() => undefined);

  if (manualRaw && !manualVersion) throw new Error("WA_WEB_VERSION inválida. Informe três inteiros no formato major.minor.revision, por exemplo 2.3000.1056670190, somente após verificação operacional.");

  async function performLookup(): Promise<ResolvedWhatsAppVersion> {
    const operationStartedAt = now();
    const operationDeadline = operationStartedAt + operationTimeoutMs;
    const initialState = readState(cachePath);
    if (manualVersion) {
      if (isRejected(initialState, manualVersion)) {
        throw new Error(`WA_WEB_VERSION ${versionKey(manualVersion)} foi rejeitada anteriormente pelo WhatsApp (405); remova a configuração após verificar uma revisão válida.`);
      }
      const result = { version: manualVersion, origin: "manual" as const, selectedAt: new Date(now()).toISOString(), ageMs: 0,
        ...(initialState.accepted && versionKey(initialState.accepted.version) === versionKey(manualVersion) ? { lastAcceptedAt: initialState.accepted.at } : {}) };
      log(`[WA-VERSION] selecionada ${versionKey(result.version)} origem=manual accepted=${Boolean(result.lastAcceptedAt)}`);
      return result;
    }

    const current = validateCachedResult(initialState, now(), cacheTtlMs);
    if (current) {
      log(`[WA-VERSION] selecionada ${versionKey(current.version)} origem=persistent-cache idadeMs=${current.ageMs} accepted=${Boolean(current.lastAcceptedAt)}`);
      return current;
    }

    let release: (() => void) | undefined;
    try {
      release = await acquireFileLock(lockPath, operationDeadline, now, sleep, () => now() < operationDeadline);
      const stateAfterLock = readState(cachePath);
      const refreshed = validateCachedResult(stateAfterLock, now(), cacheTtlMs);
      if (refreshed) {
        log(`[WA-VERSION] selecionada ${versionKey(refreshed.version)} origem=persistent-cache idadeMs=${refreshed.ageMs} accepted=${Boolean(refreshed.lastAcceptedAt)}`);
        return refreshed;
      }

      const failures: Array<{ code: string; detail: string }> = [];
      for (let attempt = 1; attempt <= maxAttempts && now() < operationDeadline; attempt += 1) {
        const startedAt = now();
        const remainingMs = operationDeadline - startedAt;
        const timeoutMs = Math.min(fetchTimeoutMs, remainingMs);
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          timer = setTimeout(() => controller.abort(Object.assign(new Error("timeout"), { name: "TimeoutError", code: "WA_VERSION_TIMEOUT" })), timeoutMs);
          const response = await options.fetchVersion({ signal: controller.signal });
          const durationMs = Math.max(0, now() - startedAt);
          if (response.isLatest !== true) throw response.error || new Error("fetchLatestWaWebVersion retornou isLatest=false; resposta HTTP ou parsing não confirmados.");
          const version = parseWhatsAppVersion(response.version);
          if (!version) throw new Error("Resposta do WhatsApp Web contém versão em formato inválido.");
          const state = readState(cachePath);
          if (isRejected(state, version)) throw Object.assign(new Error(`WhatsApp Web publicou novamente a versão já rejeitada ${versionKey(version)}.`), { code: "WA_VERSION_REJECTED" });
          const record = { version, at: new Date(now()).toISOString() };
          state.schemaVersion = 1;
          state.latest = record;
          state.rejected ||= {};
          writeState(cachePath, state);
          const result = { version, origin: "whatsapp-web" as const, selectedAt: record.at, ageMs: 0,
            ...(state.accepted ? { lastAcceptedAt: state.accepted.at } : {}) };
          log(`[WA-VERSION] consulta ok tentativa=${attempt}/${maxAttempts} duraçãoMs=${durationMs} origem=whatsapp-web versão=${versionKey(version)} accepted=${Boolean(result.lastAcceptedAt)}`);
          return result;
        } catch (error) {
          if (controller.signal.aborted && !(error && typeof error === "object" && (error as any).name === "AbortError")) {
            error = Object.assign(new Error("A consulta excedeu o timeout configurado e foi cancelada."), { name: "TimeoutError", code: "WA_VERSION_TIMEOUT" });
          }
          const failure = classifyFailure(error);
          failures.push(failure);
          log(`[WA-VERSION] consulta falhou tentativa=${attempt}/${maxAttempts} duraçãoMs=${Math.max(0, now() - startedAt)} causa=${failure.code} detalhe=${failure.detail}`);
          if (failure.code === "rejected") break;
        } finally {
          if (timer) clearTimeout(timer);
        }
        if (attempt < maxAttempts && now() < operationDeadline) {
          const delay = Math.min(2000, 350 * (2 ** (attempt - 1))) * (0.75 + random() * 0.5);
          await sleep(Math.min(delay, Math.max(0, operationDeadline - now())));
        }
      }

      const finalState = readState(cachePath);
      const fallback = getFallback(finalState, now(), maxFallbackAgeMs);
      const totalDurationMs = Math.max(0, now() - operationStartedAt);
      if (fallback) {
        log(`[WA-VERSION] fallback selecionado versão=${versionKey(fallback.version)} origem=${fallback.origin} idadeMs=${fallback.ageMs} accepted=${Boolean(fallback.lastAcceptedAt)} duraçãoTotalMs=${totalDurationMs}`);
        return fallback;
      }
      const lastFailure = failures[failures.length - 1] || { code: "operation-timeout", detail: "prazo total de resolução expirou" };
      const error = new Error(
        `Não há versão utilizável do WhatsApp Web. Consulta falhou por ${lastFailure.code} (${lastFailure.detail}); ${failures.length} tentativa(s), ${totalDurationMs} ms. ` +
        "Verifique DNS/egress HTTPS para web.whatsapp.com, TLS/proxy e o conteúdo de sw.js. Se tiver uma revisão previamente verificada, configure WA_WEB_VERSION. Nenhuma sessão foi alterada."
      ) as ResolverFailure;
      error.causeCode = lastFailure.code;
      error.attempts = failures.length;
      error.durationMs = totalDurationMs;
      throw error;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "WA_VERSION_LOCK_TIMEOUT") {
        const state = readState(cachePath);
        const fallback = getFallback(state, now(), maxFallbackAgeMs);
        if (fallback) {
          log(`[WA-VERSION] fallback selecionado versão=${versionKey(fallback.version)} origem=${fallback.origin} idadeMs=${fallback.ageMs} causa=lock-timeout`);
          return fallback;
        }
      }
      throw error;
    } finally {
      release?.();
    }
  }

  function resolve(): Promise<ResolvedWhatsAppVersion> {
    const existing = processLookups.get(cachePath);
    if (existing) return existing;
    const pending = performLookup().finally(() => {
      if (processLookups.get(cachePath) === pending) processLookups.delete(cachePath);
    });
    processLookups.set(cachePath, pending);
    return pending;
  }

  async function updateState(update: (state: PersistedVersionState) => void) {
    const deadline = now() + operationTimeoutMs;
    const release = await acquireFileLock(lockPath, deadline, now, sleep, () => now() < deadline);
    try {
      const state = readState(cachePath);
      update(state);
      writeState(cachePath, state);
    } finally {
      release();
    }
  }

  async function markAccepted(versionValue: unknown) {
    const version = parseWhatsAppVersion(versionValue);
    if (!version) return;
    await updateState((state) => {
      if (isRejected(state, version)) return;
      state.schemaVersion = 1;
      state.accepted = { version, at: new Date(now()).toISOString() };
      state.latest ||= state.accepted;
    });
    log(`[WA-VERSION] versão=${versionKey(version)} aceita pelo WhatsApp após conexão open`);
  }

  async function markRejected(versionValue: unknown, reason = "405") {
    const version = parseWhatsAppVersion(versionValue);
    if (!version) return;
    const key = versionKey(version);
    await updateState((state) => {
      state.schemaVersion = 1;
      state.rejected[key] = new Date(now()).toISOString();
      if (state.latest && versionKey(state.latest.version) === key) delete state.latest;
      if (state.accepted && versionKey(state.accepted.version) === key) delete state.accepted;
      const rejectedEntries = Object.entries(state.rejected).slice(-MAX_REJECTED_VERSIONS);
      state.rejected = Object.fromEntries(rejectedEntries);
    });
    log(`[WA-VERSION] versão=${key} rejeitada pelo WhatsApp código=${reason}; removida do cache utilizável`);
  }

  return { resolve, markAccepted, markRejected, cachePath };
}

/** Retained for existing bounded-lookup consumers and tests. */
export function createBoundedVersionLookup(load: () => Promise<number[] | undefined>, budgetMs = 800, ttlMs = 6 * 60 * 60_000) {
  let cached: number[] | undefined;
  let pending: Promise<number[] | undefined> | undefined;
  let checkedAt: number | undefined;
  return async () => {
    if (!pending && (checkedAt === undefined || Date.now() - checkedAt >= ttlMs)) {
      checkedAt = Date.now();
      pending = Promise.resolve().then(load).then((version) => {
        if (version?.length === 3 && version.every((value) => Number.isInteger(value) && value >= 0)) cached = version;
        return cached;
      }).catch(() => cached).finally(() => { pending = undefined; });
    }
    if (cached || !pending) return cached;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([pending, new Promise<undefined>((resolve) => { deadline = setTimeout(() => resolve(undefined), budgetMs); })]);
    } finally {
      if (deadline) clearTimeout(deadline);
    }
  };
}
