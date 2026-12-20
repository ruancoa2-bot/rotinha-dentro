import { Boom } from "@hapi/boom";
import P from "pino";
import fs from "fs";
import path from "path";
import os from "os";
import { webcrypto } from "crypto";
import { EventEmitter } from "events";
import { ConfigStore, DEFAULT_CONFIG } from "./config";
import { resolveGroup, normalizarTexto } from "./group";
import { BotLogger } from "./logger";
import { type RouteOcrResult, DetectedRouteCode, extractNeighborhoodAfterCity, findAllGaiolaCodesFromOcr, findAllPlannedAtCodesFromOcr, findNeighborhoodInOcrLine, isSafeAutomaticGaiolaDetection, reconcileGaiolaDetectionsWithRomaneio } from "./ocr";
import { readRouteImageOcrWithoutBlockingSocket, warmupIsolatedOcrWorker } from "./ocrIsolated";
import { canonicalConfiguredNeighborhood, findManualRouteCandidatesFromOcr, normalizeRegionIdentity, selectPreferredNeighborhoodFromOcr } from "./ocrNeighborhoodSelection";
import { normalizeNeighborhoodIdentity, supportsNeighborhoodRegion } from "../shared/neighborhoodRegion";
import { createWhatsAppVersionResolver, type ResolvedWhatsAppVersion } from "./versionLookup";
import { DispatchQueueStore } from "./dispatchQueue";
import { OcrAnalysisHistoryStore } from "./ocrAnalysisHistoryStore";
import { RouteStore } from "./routeStore";
import { TelemetryStore } from "./telemetryStore";
import { useSqliteAuthState } from "./sqliteAuthState";
import { PreparedSenderKeys } from "./preparedSenderKeys";
import { GroupSendConfirmations, RejectedSend, UnconfirmedSend } from "./groupSendConfirmations";
import { DEFAULT_LEADER_CONTACTS } from "./leaderDefaults";
import { RomaneioStore } from "../services/romaneio/romaneioStore";
import { isPreferredImageCity, PREFERRED_IMAGE_CITY, rankImageRouteOptions } from "../services/romaneio/rankImageRoutes";
import { BotConfig, BotGroup, BotGroupState, BotPerformanceMetrics, BotReadinessCheck, BotSnapshot, BotStatus, BotStatusEvent, BotTestStatus, DispatchPriorityProfile, LeaderContact, MonitoredRoute, OcrRouteOption, OcrRouteSelectionState, RomaneioCandidate, RomaneioLocateResult, RomaneioRankedRoute, RomaneioSnapshot, RouteDispatch, RouteDispatchTimeline, RouteOcrInsight, RouteReaction } from "../shared/types";

const originalConsoleLog = console.log.bind(console);
console.log = (...args: unknown[]) => {
  if (String(args[0] || "").startsWith("Closing session:")) return;
  originalConsoleLog(...args);
};

if (!globalThis.crypto) {
  Object.defineProperty(globalThis, "crypto", {
    value: webcrypto,
    configurable: true
  });
}

let makeWASocket: any;
let DisconnectReason: any;
let fetchLatestWaWebVersion: any;
let fetchLatestBaileysVersion: any;
let useMultiFileAuthState: any;
let generateMessageIDV2: any;
let generateWAMessageFromContent: any;
let downloadMediaMessage: any;
let Browsers: any;
let makeCacheableSignalKeyStore: any;
let BufferJSON: any;
let proto: any;
let baileysLoadPromise: Promise<void> | undefined;
// Refresh before the SDK's five-minute default expires. Never make this
// foreground work for the first message, or poll faster on a malformed TTL.
let deviceListRefreshMs = 270_000;

function loadBaileys(): Promise<void> {
  if (baileysLoadPromise) return baileysLoadPromise;

  baileysLoadPromise = (async () => {
    const importModule = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<any>;
    const baileys = await importModule("@whiskeysockets/baileys");
    const devicesTtl = Number(baileys.DEFAULT_CACHE_TTLS?.USER_DEVICES);
    if (Number.isFinite(devicesTtl) && devicesTtl >= 90) deviceListRefreshMs = devicesTtl * 1000 - 30_000;
    makeWASocket = baileys.default || baileys;
    DisconnectReason = baileys.DisconnectReason;
    // Baileys has renamed this helper across releases. Prefer the official
    // WhatsApp Web resolver, but keep a compatible fallback so a library
    // update cannot turn a healthy saved session into a startup failure.
    fetchLatestWaWebVersion = baileys.fetchLatestWaWebVersion;
    fetchLatestBaileysVersion = baileys.fetchLatestBaileysVersion;
    useMultiFileAuthState = baileys.useMultiFileAuthState;
    generateMessageIDV2 = baileys.generateMessageIDV2;
    generateWAMessageFromContent = baileys.generateWAMessageFromContent;
    downloadMediaMessage = baileys.downloadMediaMessage;
    Browsers = baileys.Browsers;
    makeCacheableSignalKeyStore = baileys.makeCacheableSignalKeyStore;
    BufferJSON = baileys.BufferJSON;
    proto = baileys.proto;
  })();

  return baileysLoadPromise;
}

let waVersionResolver: ReturnType<typeof createWhatsAppVersionResolver> | undefined;

function configuredPositiveInteger(name: string, fallback: number, minimum: number, maximum: number) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum ? parsed : fallback;
}

function getWhatsAppVersionResolver(logger: (message: string) => void) {
  if (!waVersionResolver) {
    waVersionResolver = createWhatsAppVersionResolver({
      cachePath: process.env.WA_VERSION_CACHE_PATH,
      manualVersion: process.env.WA_WEB_VERSION,
      fetchVersion: (options) => {
        const lookup = fetchLatestWaWebVersion || fetchLatestBaileysVersion;
        if (typeof lookup !== "function") {
          throw new Error("Esta versão do Baileys não expõe um resolvedor de versão do WhatsApp Web.");
        }
        return lookup(options);
      },
      fetchTimeoutMs: configuredPositiveInteger("WA_VERSION_FETCH_TIMEOUT_MS", 20_000, 1000, 60_000),
      maxAttempts: configuredPositiveInteger("WA_VERSION_FETCH_MAX_ATTEMPTS", 3, 1, 5),
      cacheTtlMs: configuredPositiveInteger("WA_VERSION_CACHE_TTL_MS", 3_600_000, 0, 86_400_000),
      maxFallbackAgeMs: configuredPositiveInteger("WA_VERSION_MAX_FALLBACK_AGE_MS", 86_400_000, 3_600_000, 604_800_000),
      operationTimeoutMs: configuredPositiveInteger("WA_VERSION_OPERATION_TIMEOUT_MS", 65_000, 1000, 180_000),
      logger
    });
  }
  return waVersionResolver;
}

export type BotServiceOptions = {
  authDir?: string;
  configPath?: string;
  routeStorePath?: string;
  dispatchQueuePath?: string;
  telemetryPath?: string;
  ocrAnalysisHistoryPath?: string;
  logStorePath?: string;
  romaneioDir?: string;
  clientEmail?: string;
  dispatchPriorityLevel?: number;
  adminPhoneNumbers?: string[];
  leaderContacts?: LeaderContact[];
  terminalMode?: boolean;
  initialCodes?: string[];
  autoClearInvalidSession?: boolean;
  deferSnapshotPayload?: boolean;
};

export type DispatchGateGrant = { token: string; waitedMs: number };
export type DispatchGateRequest = { clientEmail: string; groupKey: string; eventDetectedAt: number; eventKey?: string; targetDispatchMode?: "manual" | "ocr" };
export type DispatchRaceEventState = "processing" | "ready" | "unavailable";
export type DispatchRaceEvent = { clientEmail: string; groupKey: string; eventDetectedAt: number; eventKey: string; state: DispatchRaceEventState };

type MonitoringMode = "target" | "test";
type OpeningSignal = NonNullable<RouteDispatchTimeline["openingSignal"]>;

const configuredReconnectAttempts = Number.parseInt(process.env.BOT_MAX_RECONNECT_ATTEMPTS || "", 10);
// Zero means keep recovering while the account remains valid. WhatsApp can
// close a healthy companion socket for a temporary network/protocol rollover;
// stopping after a fixed number of those closes leaves an armed customer down.
// Explicit logout/bad-session errors still stop and require a new QR Code.
const MAX_RECONNECT_ATTEMPTS = Number.isInteger(configuredReconnectAttempts) && configuredReconnectAttempts >= 0
  ? Math.min(20, configuredReconnectAttempts)
  : 0;
const HIGH_PERFORMANCE_PROFILE = process.env.BOT_PERFORMANCE_PROFILE === "high"
  || (!process.env.BOT_PERFORMANCE_PROFILE && Boolean(process.env.RENDER));
const RECONNECT_DELAY_MS = 5000;
const MAX_RECONNECT_DELAY_MS = 300000;
const HEALTH_CHECK_INTERVAL_MS = 25000;
const SOCKET_STALL_MS = 3 * HEALTH_CHECK_INTERVAL_MS;
const MAX_UNVERIFIED_CONNECTION_MS = 5 * 60_000;
const SOCKET_RECOVERY_COOLDOWN_MS = 5 * 60_000;
const DEFAULT_KEEP_ALIVE_INTERVAL_MS = 300000;
const RACE_KEEP_ALIVE_INTERVAL_MS = HIGH_PERFORMANCE_PROFILE ? 5000 : 10000;
const FULL_METADATA_KEEP_ALIVE_INTERVAL_MS = (HIGH_PERFORMANCE_PROFILE ? 2 : 4) * 60 * 1000;
const CRYPTO_SESSION_KEEP_ALIVE_INTERVAL_MS = (HIGH_PERFORMANCE_PROFILE ? 1 : 5) * 60 * 1000;
const SENDER_KEY_KEEP_ALIVE_INTERVAL_MS = (HIGH_PERFORMANCE_PROFILE ? 1 : 5) * 60 * 1000;
const SOCKET_RTT_KEEP_ALIVE_INTERVAL_MS = (HIGH_PERFORMANCE_PROFILE ? 30 : 60) * 1000;
const ACTIVE_CHAT_KEEP_ALIVE_INTERVAL_MS = (HIGH_PERFORMANCE_PROFILE ? 30 : 60) * 1000;
const INTERNAL_WARM_READY_MAX_AGE_MS = (HIGH_PERFORMANCE_PROFILE ? 45 : 90) * 1000;
const INITIAL_INTERNAL_WARM_WAIT_MS = HIGH_PERFORMANCE_PROFILE ? 5000 : 2200;
const CRITICAL_KEEP_ALIVE_INTERVAL_MS = 5000;
const SOCKET_KEEP_ALIVE_INTERVAL_MS = 10000;
const SOCKET_CONNECT_TIMEOUT_MS = 15000;
const SOCKET_QUERY_TIMEOUT_MS = 15000;
export const QR_CODE_LIFETIME_MS = 60_000;
const ROMANEIO_CANDIDATE_LIMIT = 20;
const TARGET_ACK_TIMEOUT_MS = 1200;
const REJECTION_420_WAIT_MS = 1000;

// Shared by the lanes of one dispatch only. A refusal must not unleash a
// second burst while the group permission is being checked.
type TargetRecovery = {
  socket: any;
  connectionId: number;
  armed: boolean;
  check?: Promise<void>;
  blocked?: string;
};
// A primeira rota ganha acesso exclusivo ao socket; a segunda sai logo depois.
const TARGET_PARALLEL_STAGGER_MS = 4;
const MANUAL_ROUTE_SELECTION_STAGGER_MS = 0;
// O nível interno agora é binário e invisível: o cliente escolhido como perdedor
// cede esta janela somente quando o vencedor também concorre no mesmo grupo.
// Cada confronto aceita até 10s, mas cadeias com muitos clientes acumulam
// seus intervalos para preservar a ordem completa sem empatar no teto.
const MAX_DISPATCH_PRIORITY_DELAY_MS = 120_000;
const MAX_DISPATCH_PRIORITY_LEVEL = 5;
const MAX_OUTGOING_MESSAGES = 2;
const ROUTE_IMAGE_BATCH_QUIET_MS = 75;
const ROUTE_IMAGE_BATCH_MAX = 12;
const ROUTE_IMAGE_RECONNECT_WAIT_MS = 1_000;
const WARMUP_MESSAGE_COUNT = 15;
// Maior que o keep-alive crítico (5s), evitando reconstrução no exato evento de abertura.
const NOT_ACCEPTABLE_ALERT_THRESHOLD = 3;
const NOT_ACCEPTABLE_RETRY_DELAYS_MS = [25, 55, 90, 140, 220, 340, 520, 800, 1200, 1800, 2600, 3800];
const GENERIC_RETRY_DELAYS_MS = [80, 180, 360, 700, 1100];
const OPENING_TRIGGER_WORDS = [
  "abriu",
  "aberto",
  "liberado",
  "liberou",
  "pode mandar",
  "podem mandar",
  "grupo aberto"
].map((item) => normalizarTexto(item));

const CRITICAL_WINDOWS = [
  { start: "04:20", end: "08:00" },
  { start: "10:20", end: "14:00" }
];
export { DEFAULT_LEADER_CONTACTS } from "./leaderDefaults";

function triggerLabelForEvent(trigger: RouteDispatch["trigger"]) {
  if (trigger === "manual") return "Disparo manual";
  if (trigger === "warmup") return "Aquecimento";
  if (trigger === "target-simulation") return "Simulação do alvo";
  if (trigger === "simulation") return "Simulação de abertura";
  return "Disparo automático";
}

export class BotService extends EventEmitter {
  private sock: any;
  private selectedWhatsAppVersion?: ResolvedWhatsAppVersion;
  private status: BotStatus = "disconnected";
  private groupState: BotGroupState = "unknown";
  private groupStateRevision = 0;
  private qrCode = "";
  private qrGeneratedAt?: string;
  private qrExpiresAt?: string;
  private qrAttempt = 0;
  private error = "";
  private reconnectAttempts = 0;
  private reconnectTimer?: NodeJS.Timeout;
  private healthCheckTimer?: NodeJS.Timeout;
  private warmKeepAliveTimer?: NodeJS.Timeout;
  private closingWarmupTimer?: NodeJS.Timeout;
  private warmKeepAliveIntervalMs = 0;
  private stopping = false;
  private starting?: Promise<void>;
  private activeConnectionId = 0;
  private qrReceivedInCurrentConnection = false;
  private qrRefAttemptResets = 0;
  private unknownDisconnects = 0;
  private sendCycleId = 0;
  private activeSendCycle?: Promise<void>;
  private activeSendCycleId?: number;
  private activeSendTrigger?: RouteDispatch["trigger"];
  private criticalDispatchInProgress = false;
  private lastOpeningSignalAt = 0;
  private pendingReactionBatch?: any[];
  private reactionProcessingScheduled = false;
  private monitoringEnabled = false;
  private monitoringOperation = 0;
  private monitoringMode: MonitoringMode = "target";
  private estadoInicialDoGrupoCapturado = false;
  private grupoJaFechouDepoisDoInicio = false;
  private diagnosedNotAcceptableCycles = new Set<number>();
  private codigosEscolhidos: string[] = [];
  private mensagensProntasAlvo: string[] = [];
  private mensagensProntasTeste: string[] = [];
  private preparedTargetJid = "";
  private preparedMessages: string[] = [];
  private preparedRelayMessages: any[] = []; // esse aqui
  private preparedRelaySignature = "";
  private preparedRelayBuiltAt = 0;
  private preparedNuclearMode = false;
  private preparedTargetDispatchMode: BotConfig["targetDispatchMode"] = "manual";
  private pendingOcrMessages: string[] = [];
  private pendingOcrDispatchTrigger: "manual" | "automatic" = "automatic";
  private pendingOcrReconnectDispatch?: {
    analysisId?: string;
    trigger: "manual" | "automatic";
    interruptedCycleId?: number;
    queuedAt: string;
  };
  private acceptedMessageCountByCycle = new Map<number, number>();
  private lastOcrDispatchKey = "";
  private lastOcrInsight?: RouteOcrInsight;
  private ocrRouteSelection: OcrRouteSelectionState = { status: "idle", options: [] };
  private processingImageIds = new Set<string>();
  private pendingMediaIds = new Set<string>();
  private routeImageAbort = new AbortController();
  private ocrPreviewSourceId?: string;
  private pendingRouteImageBatch: Array<{ msg: any; groupJid: string; messageId: string }> = [];
  private ocrImageCandidateBatches: Array<{
    groupJid: string;
    analysisId: string;
    messageIds: string[];
    options: OcrRouteOption[];
    source: string;
    text: string;
    addedAt: string;
  }> = [];
  private pendingOcrOpeningContext?: { openingSignal: OpeningSignal; eventDetectedAt: number };
  private routeImageBatchTimer?: NodeJS.Timeout;
  private routeImageBatchProcessing = false;
  private ocrAnalysisDurationsMs: number[] = [];
  private latestRouteImageSequence = 0;
  private warmupMessagesSent = 0;
  private warmupCompleted = false;
  private activeTestRunId = 0;
  private testStatus: BotTestStatus = {
    active: false,
    lastSentCount: 0,
    lastFailedCount: 0,
    configuredMessageCount: WARMUP_MESSAGE_COUNT,
    intervalMs: 0
  };
  private performanceMetrics: BotPerformanceMetrics = {
    lastDispatchLatencyMs: 0,
    averageDispatchLatencyMs: 0,
    lastDispatchDurationMs: 0,
    averageMessageSendMs: 0,
    dispatchCount: 0,
    sentMessages: 0,
    failedMessages: 0,
    activeQueue: 0
  };
  private configStore: ConfigStore;
  private routeStore: RouteStore;
  private dispatchQueueStore: DispatchQueueStore;
  private telemetryStore: TelemetryStore;
  private ocrAnalysisHistoryStore: OcrAnalysisHistoryStore;
  private romaneioStore?: RomaneioStore;
  private logger: BotLogger;
  private authDir: string;
  private statusEventsPath: string;
  private statusEvents: BotStatusEvent[] = [];
  private clientEmail = "";
  private dispatchPriorityLevel = 0;
  private dispatchPriorityDelayMs = 0;
  private dispatchGateRequester?: (request: DispatchGateRequest) => Promise<DispatchGateGrant>;
  private dispatchGateRelayReporter?: (token: string, clientEmail: string, relayedAt: number) => void;
  private dispatchGateFailureReporter?: (token: string, clientEmail: string, failedAt: number) => void;
  private dispatchRaceEventReporter?: (event: DispatchRaceEvent) => void;
  private adminPhoneNumbers = new Set<string>();
  private extraAdminPhoneNumbers: string[] = [];
  private leaderContacts = new Map<string, string>();
  private activeRouteByCycle = new Map<number, string>();
  private routeMessageIdsByCycle = new Map<number, string[]>();
  private outboundRaceTracking = new Map<string, { jid: string; number: number; cycleId: number; timeline: RouteDispatchTimeline; relayCalledAt: number; routeId?: string }>();
  private groupConfirmations = new GroupSendConfirmations((jid, id, delivered) => this.recordGroupConfirmation(jid, id, delivered));
  private dispatchQueueIdByCycle = new Map<number, string>();
  private pendingCredsSave?: NodeJS.Timeout;
  private credsSaveInFlight?: Promise<void>;
  private credsSaveDirty = false;
  private saveCredsNow?: () => Promise<void> | void;
  private flushAuthState?: () => Promise<void>;
  private closeAuthState?: () => Promise<void>;
  private destroyAuthState?: () => void;
  private authBackend: "sqlite" | "multi-file" = "multi-file";
  private targetSimulationCycles = new Set<number>();
  private autoClearInvalidSession = false;
  private clearedInvalidSessionInCurrentRun = false;
  private authWasRegistered = false;
  private groupMetadataCache = new Map<string, any>();
  private socketAllowedGroupJids = new Set<string>();
  private currentUserInTargetGroup = false;
  private groups: BotGroup[] = [];
  private armedAt?: number;
  private lastKeepAliveAt?: string;
  private lastKeepAliveDurationMs = 0;
  private keepAliveCount = 0;
  private internalWarmState: "cold" | "warming" | "ready" = "cold";
  private lastInternalWarmAt?: string;
  private lastInternalWarmDurationMs = 0;
  private lastActiveChatWarmAt = 0;
  private consecutiveHealthCheckFailures = 0;
  private lastFullMetadataWarmAt = 0;
  private lastGroupCryptoWarmAt = 0;
  private lastDeviceListRefreshAt = 0;
  private nextDeviceAttemptAt = 0;
  private lastGroupCryptoWarmDurationMs = 0;
  private warmedGroupDeviceCount = 0;
  private warmedGroupParticipantSignature = "";
  private lastSenderKeyWarmAt = 0;
  private lastSenderKeyWarmDurationMs = 0;
  private lastSocketRttAt = 0;
  private lastSocketRttMs?: number;
  private warmGeneration = 0;
  private warmKeepAliveRun?: { socket: any; generation: number; group: string; promise: Promise<boolean> };
  private readonly metadataRequests = new Map<string, { socket: any; generation: number; promise: Promise<any> }>();
  private socketProbe?: { socket: any; promise: Promise<void> };
  private lastSocketActivityAt = 0;
  private lastVerifiedRoundTripAt = 0;
  private missedRoundTrips = 0;
  private groupCheckTimeouts = 0;
  private socketProbeFailures = 0;
  private lastSocketAlertAt = 0;
  private lastSocketRecoveryAt = 0;
  private socketRecoveryCount = 0;
  private removeSocketActivityListener?: () => void;
  private activeSignalProfileTimeline?: RouteDispatchTimeline;
  private groupCryptoWarmInFlight?: { socket: any; generation: number; signature: string; promise: Promise<boolean> };
  private preparedSenderKeys?: PreparedSenderKeys;
  private preparedSenderKeyClose?: Promise<void>;
  private warmedGroupDeviceJids: string[] = [];
  private readonly participantEncryptionWindows = new WeakMap<RouteDispatchTimeline, { first: number; last: number }>();
  private adaptiveOpeningSettleMs = 0;
  private lastNotAcceptableAlertAt = 0;
  private romaneioDocumentCandidates = new Map<string, { candidate: RomaneioCandidate; message: any }>();
  private processingRomaneioCandidateIds = new Set<string>();
  private latestAutomaticRomaneioTimestamp = 0;
  private readonly deferSnapshotPayload: boolean;

  constructor(options: BotServiceOptions = {}) {
    super();
    this.authDir = options.authDir || path.resolve(process.cwd(), "auth_info");
    this.deferSnapshotPayload = Boolean(options.deferSnapshotPayload);
    this.configStore = new ConfigStore(options.configPath);
    const deferHistoryWrite = () => this.criticalDispatchInProgress;
    this.routeStore = new RouteStore(options.routeStorePath || path.resolve(process.cwd(), "route_history.json"), deferHistoryWrite);
    this.dispatchQueueStore = new DispatchQueueStore(options.dispatchQueuePath || path.resolve(process.cwd(), "dispatch_queue.json"));
    this.telemetryStore = new TelemetryStore(options.telemetryPath || path.resolve(process.cwd(), "dispatch_telemetry.json"), deferHistoryWrite);
    this.ocrAnalysisHistoryStore = new OcrAnalysisHistoryStore(options.ocrAnalysisHistoryPath || path.join(path.dirname(this.configStore.path), "ocr_analysis_history.json"), deferHistoryWrite);
    this.romaneioStore = options.romaneioDir ? new RomaneioStore(options.romaneioDir) : undefined;
    this.logger = new BotLogger(() => this.emitSnapshot(), options.logStorePath || path.resolve(process.cwd(), "bot_logs.json"));
    this.statusEventsPath = path.join(path.dirname(options.routeStorePath || path.resolve(process.cwd(), "route_history.json")), "status_events.json");
    this.statusEvents = this.loadStatusEvents();
    this.clientEmail = options.clientEmail || "";
    this.dispatchPriorityLevel = this.normalizeDispatchPriorityLevel(options.dispatchPriorityLevel);
    const initialLeaders = options.leaderContacts?.length ? options.leaderContacts : DEFAULT_LEADER_CONTACTS;
    this.extraAdminPhoneNumbers = (options.adminPhoneNumbers || []).map((item) => this.normalizePhone(item)).filter(Boolean);
    this.leaderContacts = new Map(initialLeaders.map((item) => [this.normalizePhone(item.phone), item.name]));
    this.adminPhoneNumbers = new Set([
      ...initialLeaders.map((item) => this.normalizePhone(item.phone)),
      ...this.extraAdminPhoneNumbers
    ].filter(Boolean));
    this.autoClearInvalidSession = Boolean(options.autoClearInvalidSession);
    const config = this.configStore.load();
    if (HIGH_PERFORMANCE_PROFILE && config.targetDispatchMode === "ocr") {
      // No plano dedicado, carregue o modelo antes de o cliente abrir o painel.
      // Assim a primeira imagem não paga o custo de iniciar processo e idioma.
      warmupIsolatedOcrWorker();
    }
    this.refreshRuntimeSettings(config);
    this.refreshSocketJidFilterCache(config);
    this.codigosEscolhidos = options.initialCodes?.length ? options.initialCodes : [];
    this.montarMensagens();
    this.warmupMessagesSent = 0;
    this.warmupCompleted = false;
  }

  getSnapshot(): BotSnapshot {
    const telemetry = this.telemetryStore.summary();
    return {
      status: this.status,
      groupState: this.groupState,
      qrCode: this.qrCode,
      qrGeneratedAt: this.qrGeneratedAt,
      qrExpiresAt: this.qrExpiresAt,
      qrAttempt: this.qrAttempt || undefined,
      config: this.configStore.load(),
      groups: this.groups,
      readinessChecks: this.getReadinessChecks(),
      logs: this.logger.all(),
      error: this.error,
      monitoringEnabled: this.monitoringEnabled,
      monitoringMode: this.monitoringEnabled ? this.monitoringMode : undefined,
      warmupCompleted: this.warmupCompleted,
      warmupMessagesSent: this.warmupMessagesSent,
      warmupRequiredMessages: this.configStore.load().testMessageCount || WARMUP_MESSAGE_COUNT,
      testStatus: this.getTestStatus(),
      performanceMetrics: {
        ...this.performanceMetrics,
        armedIdleMs: this.monitoringEnabled && this.armedAt ? Date.now() - this.armedAt : 0,
        lastKeepAliveAt: this.lastKeepAliveAt,
        lastKeepAliveDurationMs: this.lastKeepAliveDurationMs,
        keepAliveCount: this.keepAliveCount,
        internalWarmState: this.getCurrentInternalWarmState(),
        lastInternalWarmAt: this.lastInternalWarmAt,
        lastInternalWarmDurationMs: this.lastInternalWarmDurationMs,
        internalWarmAgeMs: this.getInternalWarmAgeMs(),
        lastGroupCryptoWarmDurationMs: this.lastGroupCryptoWarmDurationMs,
        warmedGroupDeviceCount: this.warmedGroupDeviceCount,
        lastSenderKeyWarmDurationMs: this.lastSenderKeyWarmDurationMs,
        authBackend: this.authBackend,
        socketRttMs: this.lastSocketRttMs,
        socketIdleMs: this.lastSocketActivityAt ? Math.max(0, Date.now() - this.lastSocketActivityAt) : undefined,
        socketProbeFailures: this.missedRoundTrips,
        socketRecoveryCount: this.socketRecoveryCount,
        activeQueue: Math.max(this.performanceMetrics.activeQueue, this.dispatchQueueStore.pending().length),
        dispatchPriority: this.getDispatchPriorityProfile(),
        telemetryCount: telemetry.count,
        averageFirstRelayMs: telemetry.averageFirstRelayMs,
        p95FirstRelayMs: telemetry.p95FirstRelayMs,
        averageFirstAckMs: telemetry.averageFirstAckMs,
        p95FirstAckMs: telemetry.p95FirstAckMs,
        averageFirstGroupEchoMs: telemetry.averageFirstGroupEchoMs,
        p95FirstGroupEchoMs: telemetry.p95FirstGroupEchoMs,
        averageTotalDurationMs: telemetry.averageTotalDurationMs,
        p95TotalDurationMs: telemetry.p95TotalDurationMs,
        dispatchSuccessRate: telemetry.successRate,
        warmDispatchCount: telemetry.warmDispatchCount,
        coldDispatchCount: telemetry.coldDispatchCount,
        timeoutCount: telemetry.timeoutCount,
        retryCount: telemetry.retryCount,
        notAcceptableCount: telemetry.notAcceptableCount,
        lastNotAcceptableAt: telemetry.lastNotAcceptableAt,
        criticalWarmMode: this.isCriticalWarmWindow(),
        raceHealth: this.getRaceHealth(telemetry.p95FirstAckMs)
      },
      routeDispatches: this.getRoutes(),
      statusEvents: this.statusEvents,
      ocrRouteSelection: this.ocrRouteSelection,
      ocrAnalysisHistory: this.ocrAnalysisHistoryStore.all()
    };
  }

  getRoutes() {
    return this.routeStore.all();
  }

  getAnalysisPreview(id: string): string | undefined {
    const current = this.ocrRouteSelection;
    if (id === current.analysisId || id === current.processedAt) return current.imagePreviewUrl;
    const previous = this.ocrAnalysisHistoryStore.all().find((item) => id === item.analysisId || id === item.processedAt);
    if (previous?.imagePreviewUrl) return previous.imagePreviewUrl;
    return this.getRoutes().find((route) => route.id === id || route.ocr?.analysisId === id)?.ocr?.imagePreviewUrl;
  }

  setDispatchGateHandlers(
    requester?: (request: DispatchGateRequest) => Promise<DispatchGateGrant>,
    relayReporter?: (token: string, clientEmail: string, relayedAt: number) => void,
    failureReporter?: (token: string, clientEmail: string, failedAt: number) => void,
    eventReporter?: (event: DispatchRaceEvent) => void
  ) {
    this.dispatchGateRequester = requester;
    this.dispatchGateRelayReporter = relayReporter;
    this.dispatchGateFailureReporter = failureReporter;
    this.dispatchRaceEventReporter = eventReporter;
  }

  private refreshRuntimeSettings(config = this.configStore.load()) {
    this.testStatus.configuredMessageCount = config.testMessageCount || WARMUP_MESSAGE_COUNT;
    this.testStatus.intervalMs = config.testMessageIntervalMs || 0;
  }

  private getTestStatus(): BotTestStatus {
    this.refreshRuntimeSettings();
    return { ...this.testStatus };
  }

  private normalizeDispatchPriorityLevel(value: unknown) {
    const numberValue = Number(value);
    if (!Number.isFinite(numberValue)) return 0;
    return Math.min(MAX_DISPATCH_PRIORITY_LEVEL, Math.max(0, Math.floor(numberValue)));
  }

  private getDispatchPriorityProfile(): DispatchPriorityProfile {
    const legacyDelayMs = this.normalizeDispatchPriorityLevel(this.dispatchPriorityLevel) > 0 ? 400 : 0;
    const delayMs = Math.max(0, Math.min(MAX_DISPATCH_PRIORITY_DELAY_MS, Math.round(this.dispatchPriorityDelayMs || legacyDelayMs)));
    return {
      level: delayMs > 0 ? 1 : 0,
      delayMs
    };
  }

  private shouldApplyDispatchPriorityDelay(trigger: RouteDispatch["trigger"]) {
    return this.monitoringMode === "target" && (trigger === "automatic" || trigger === "manual");
  }

  private recordDispatchMetrics(input: {
    eventDetectedAt: number;
    sendStartedAt: number;
    sendFinishedAt: number;
    confirmed: number;
    total: number;
    timeline?: RouteDispatchTimeline;
    trigger?: RouteDispatch["trigger"];
    mode?: MonitoringMode;
  }) {
    const latency = Math.max(0, input.sendStartedAt - input.eventDetectedAt);
    const duration = Math.max(0, input.sendFinishedAt - input.sendStartedAt);
    const perMessage = input.total ? duration / input.total : duration;
    const nextCount = this.performanceMetrics.dispatchCount + 1;
    const average = (current: number, next: number) => Math.round(((current * this.performanceMetrics.dispatchCount) + next) / nextCount);

    this.performanceMetrics = {
      ...this.performanceMetrics,
      lastDispatchLatencyMs: latency,
      averageDispatchLatencyMs: average(this.performanceMetrics.averageDispatchLatencyMs, latency),
      lastDispatchDurationMs: duration,
      lastFirstRelayCallMs: input.timeline?.firstRelayCallMs,
      lastFirstAckMs: input.timeline?.firstAckMs,
      lastDispatchTimeline: input.timeline,
      lastDispatchWasWarm: input.timeline?.internalWarmState === "ready",
      averageMessageSendMs: average(this.performanceMetrics.averageMessageSendMs, perMessage),
      dispatchCount: nextCount,
      sentMessages: this.performanceMetrics.sentMessages + input.confirmed,
      failedMessages: this.performanceMetrics.failedMessages + Math.max(0, input.total - input.confirmed),
      activeQueue: 0,
      lastDispatchAt: new Date(input.sendFinishedAt).toISOString()
    };

    const event = this.telemetryStore.record({
      clientEmail: this.clientEmail,
      trigger: input.trigger,
      mode: input.mode || this.monitoringMode,
      confirmed: input.confirmed,
      total: input.total,
      timeline: input.timeline
    });
    this.maybeAlertNotAcceptable(event.notAcceptableCount);
  }

  private getInternalWarmAgeMs(now = Date.now()) {
    if (!this.lastInternalWarmAt) return undefined;
    const warmedAt = new Date(this.lastInternalWarmAt).getTime();
    if (!Number.isFinite(warmedAt)) return undefined;
    return Math.max(0, now - warmedAt);
  }

  private getCurrentInternalWarmState(now = Date.now()): "cold" | "warming" | "ready" {
    if (this.internalWarmState === "warming") return "warming";
    const ageMs = this.getInternalWarmAgeMs(now);
    if (
      this.internalWarmState === "ready" &&
      ageMs !== undefined &&
      ageMs <= INTERNAL_WARM_READY_MAX_AGE_MS &&
      this.status === "connected"
    ) {
      return "ready";
    }
    return "cold";
  }

  private profileSignalKeyStore(keys: any) {
    if (!keys) return keys;
    const profiled = {
      ...keys,
      get: async (type: string, ids: string[]) => {
        const startedAt = process.hrtime.bigint();
        try {
          return await keys.get(type, ids);
        } finally {
          this.recordSignalKeyTiming("read", startedAt);
        }
      },
      set: async (data: Record<string, Record<string, unknown>>) => {
        const startedAt = process.hrtime.bigint();
        try {
          // The SDK cache may change before persistence completes. Invalidate
          // old prepared frames even if the underlying write later fails.
          this.preparedSenderKeys?.observeKeyMutation(data);
          const result = await keys.set(data);
          return result;
        } finally {
          this.recordSignalKeyTiming("write", startedAt);
        }
      }
    };
    if (typeof keys.clear === "function") profiled.clear = () => keys.clear();
    return profiled;
  }

  private recordSignalKeyTiming(kind: "read" | "write", startedAt: bigint) {
    const timeline = this.activeSignalProfileTimeline;
    if (!timeline) return;
    const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
    if (kind === "read") {
      timeline.signalKeyReadMs = roundMetric((timeline.signalKeyReadMs || 0) + elapsedMs);
      timeline.signalKeyReadOps = (timeline.signalKeyReadOps || 0) + 1;
      return;
    }
    timeline.signalKeyWriteMs = roundMetric((timeline.signalKeyWriteMs || 0) + elapsedMs);
    timeline.signalKeyWriteOps = (timeline.signalKeyWriteOps || 0) + 1;
  }

  private createDispatchTimeline(eventDetectedAt: number, sendStartedAt: number, mode: RouteDispatchTimeline["mode"], openingSignal?: OpeningSignal): RouteDispatchTimeline {
    const internalWarmState = this.getCurrentInternalWarmState(sendStartedAt);
    const internalWarmAgeMs = this.getInternalWarmAgeMs(sendStartedAt);
    return {
      eventDetectedAt: new Date(eventDetectedAt).toISOString(),
      sendStartedAt: new Date(sendStartedAt).toISOString(),
      detectionDelayMs: Math.max(0, sendStartedAt - eventDetectedAt),
      timeoutUsed: false,
      retryUsed: false,
      notAcceptableCount: 0,
      mode,
      openingSignal,
      internalWarmState,
      internalWarmAgeMs,
      authBackend: this.authBackend,
      warmedDeviceCount: this.warmedGroupDeviceCount,
      socketRttMs: this.lastSocketRttMs,
      signalKeyReadMs: 0,
      signalKeyWriteMs: 0,
      signalKeyReadOps: 0,
      signalKeyWriteOps: 0,
      dispatchPriority: this.getDispatchPriorityProfile(),
      priorityDelayMs: 0,
      senderKeyPreparedRecipients: this.preparedSenderKeys?.readyCount(this.preparedTargetJid) || 0,
      senderKeyCacheHits: 0,
      senderKeyCacheMisses: 0,
      socketIdleMs: this.lastSocketActivityAt ? Math.max(0, sendStartedAt - this.lastSocketActivityAt) : undefined,
      socketProbeFailures: this.missedRoundTrips,
      socketRecoveryCount: this.socketRecoveryCount,
      events: [
        {
          id: `event-${eventDetectedAt}`,
          label: "Evento detectado",
          at: new Date(eventDetectedAt).toISOString(),
          offsetMs: 0,
          level: "info",
          detail: openingSignal ? this.openingSignalLabel(openingSignal) : undefined
        },
        {
          id: `start-${sendStartedAt}`,
          label: "Disparo iniciado",
          at: new Date(sendStartedAt).toISOString(),
          offsetMs: Math.max(0, sendStartedAt - eventDetectedAt),
          level: "info",
          detail: internalWarmState === "ready"
            ? `Preparação interna aquecida há ${internalWarmAgeMs || 0}ms`
            : internalWarmState === "warming"
            ? "Preparação interna ainda em andamento"
            : "Preparação interna fria"
        }
      ]
    };
  }

  private openingSignalLabel(signal: OpeningSignal) {
    if (signal === "group_update") return "Evento oficial do grupo";
    if (signal === "opening_message") return "Mensagem de abertura";
    if (signal === "already_open") return "Grupo já estava aberto ao armar";
    if (signal === "image_ready") return "Imagem pronta com grupo aberto";
    if (signal === "metadata_check") return "Abertura confirmada pela checagem do grupo";
    if (signal === "manual") return "Comando manual do painel";
    return "Simulação";
  }

  private addTimelineEvent(
    timeline: RouteDispatchTimeline,
    label: string,
    at = Date.now(),
    level: "info" | "success" | "warning" | "error" = "info",
    detail?: string
  ) {
    const base = new Date(timeline.eventDetectedAt).getTime();
    timeline.events.push({
      id: `${label}-${at}-${timeline.events.length}`,
      label,
      at: new Date(at).toISOString(),
      offsetMs: Math.max(0, at - base),
      level,
      detail
    });
  }

  private enqueueDispatch(cycleId: number, jid: string, mensagens: string[], trigger: RouteDispatch["trigger"]) {
    const item = this.dispatchQueueStore.enqueue({
      id: `${this.clientEmail || "local"}-${Date.now()}-${cycleId}`,
      cycleId,
      clientEmail: this.clientEmail,
      jid,
      messages: mensagens,
      trigger,
      mode: this.monitoringMode
    });
    this.dispatchQueueIdByCycle.set(cycleId, item.id);
    return item.id;
  }

  private markQueuedDispatchSending(cycleId: number, routeId?: string) {
    const queueId = this.dispatchQueueIdByCycle.get(cycleId);
    if (!queueId) return;
    this.dispatchQueueStore.incrementAttempts(queueId);
    this.dispatchQueueStore.markSending(queueId, routeId);
  }

  private markQueuedDispatchFinished(cycleId: number, confirmedCount: number, totalCount: number, error?: string) {
    const queueId = this.dispatchQueueIdByCycle.get(cycleId);
    if (!queueId) return;
    const status = confirmedCount === totalCount ? "sent" : confirmedCount > 0 ? "partial" : "failed";
    this.dispatchQueueStore.markFinished(queueId, status, confirmedCount, error);
    this.dispatchQueueIdByCycle.delete(cycleId);
  }

  private markQueuedDispatchAbandoned(cycleId: number, error: string) {
    const queueId = this.dispatchQueueIdByCycle.get(cycleId);
    if (!queueId) return;
    this.dispatchQueueStore.markAbandoned(queueId, error);
    this.dispatchQueueIdByCycle.delete(cycleId);
  }

  private reportPendingDispatchesAfterBoot() {
    const pending = this.dispatchQueueStore.pending();
    if (!pending.length) return;

    const recent = pending.filter((item) => Date.now() - new Date(item.updatedAt).getTime() < 1000 * 60 * 5);
    const stale = pending.filter((item) => !recent.includes(item));

    for (const item of stale) {
      this.dispatchQueueStore.markAbandoned(item.id, "Pendência antiga abandonada ao reiniciar para evitar disparo duplicado.");
    }

    if (recent.length) {
      this.logger.warning(
        `Fila encontrou ${recent.length} disparo(s) recente(s) pendente(s) após reinício. Mantive travado para evitar duplicidade; confira o histórico antes de reenviar.`
      );
    }
  }

  private scheduleCredsSave() {
    if (!this.saveCredsNow) return;
    this.credsSaveDirty = true;
    if (this.pendingCredsSave) return;
    this.pendingCredsSave = setTimeout(() => {
      this.pendingCredsSave = undefined;
      void this.flushCreds().catch((error) => {
        this.logger.warning(`Falha ao salvar credenciais do WhatsApp: ${this.getErrorMessage(error)}`);
      });
    }, 300);
  }

  private async flushCreds() {
    if (this.pendingCredsSave) {
      clearTimeout(this.pendingCredsSave);
      this.pendingCredsSave = undefined;
    }
    if (this.credsSaveInFlight) {
      await this.credsSaveInFlight;
      if (this.credsSaveDirty) await this.flushCreds();
      return;
    }
    const saveCreds = this.saveCredsNow;
    if (!saveCreds) return;

    this.credsSaveDirty = false;
    const savePromise = Promise.resolve(saveCreds());
    this.credsSaveInFlight = savePromise;
    try {
      await savePromise;
    } finally {
      if (this.credsSaveInFlight === savePromise) this.credsSaveInFlight = undefined;
    }
    if (this.credsSaveDirty) await this.flushCreds();
  }

  validateRoute(routeId: string, validatedBy: string) {
    const changed = this.routeStore.validate(routeId, validatedBy, { source: "admin_manual" });
    if (changed) this.emitSnapshot();
    return changed;
  }

  rejectRoute(routeId: string, rejectedBy: string, reason?: string) {
    const changed = this.routeStore.reject(routeId, rejectedBy, reason);
    if (changed) this.emitSnapshot();
    return changed;
  }

  hasPendingClientIncident() {
    return this.getPendingClientIncidentRoutes().length > 0;
  }

  getPendingClientIncidentRoutes() {
    return this.getRoutes().filter((route) => RouteStore.isClientIncidentDue(route));
  }

  submitClientIncident(routeId: string, valid: boolean, reason: string) {
    if (!reason.trim()) {
      this.logger.warning("Informe o motivo antes de liberar o bot.");
      return false;
    }
    const changed = this.routeStore.answerClientIncident(routeId, { valid, reason });
    if (changed) {
      this.logger.success(`Cliente respondeu incidente da rota: ${valid ? "rota válida" : "rota não válida"} - ${reason.trim()}`);
      this.emitSnapshot();
    }
    return changed;
  }

  snoozeClientIncident(routeId: string) {
    const result = this.routeStore.snoozeClientIncident(routeId);
    if (result.ok) {
      this.logger.warning(`Cliente adiou a explicação do incidente por ${result.delayMinutes} minuto(s). Próxima cobrança: ${new Date(result.nextDueAt || Date.now()).toLocaleString("pt-BR")}.`);
      this.emitSnapshot();
      return true;
    }
    if (result.exhausted) {
      this.logger.warning("Cliente já usou todos os adiamentos do incidente. A resposta agora é obrigatória.");
    }
    return false;
  }

  setLeaderContacts(contacts: LeaderContact[]) {
    const normalized = contacts
      .map((item) => ({
        name: String(item.name || "").trim(),
        phone: this.normalizePhone(String(item.phone || ""))
      }))
      .filter((item) => item.name && item.phone);
    this.leaderContacts = new Map(normalized.map((item) => [item.phone, item.name]));
    this.adminPhoneNumbers = new Set([
      ...this.extraAdminPhoneNumbers,
      ...normalized.map((item) => item.phone)
    ].filter(Boolean));
    this.logger.success("Lista de líderes de reação atualizada.");
    this.emitSnapshot();
  }
  isMonitoringEnabled(): boolean {
    return this.monitoringEnabled;
  }

  async enableMonitoring(): Promise<boolean> {
    return this.enableTargetMonitoring(false, "manual");
  }

  async enableImageMonitoring(): Promise<boolean> {
    const config = this.configStore.load();
    if (!config.nomeEnvio.trim()) {
      this.logger.warning("Configure o nome de envio antes de iniciar a IA.");
      this.emitSnapshot();
      return false;
    }
    return this.enableTargetMonitoring(false, "ocr");
  }

  async enableNuclearMonitoring(): Promise<boolean> {
    return this.enableTargetMonitoring(true, "manual");
  }

  private async enableTargetMonitoring(useNuclearMode: boolean, targetDispatchMode: BotConfig["targetDispatchMode"]): Promise<boolean> {
    if (this.status !== "connected") {
      this.logger.warning("Conecte o WhatsApp antes de ativar o monitoramento.");
      return false;
    }
    const operation = ++this.monitoringOperation;
    const socket = this.sock;
    const isCurrent = () => operation === this.monitoringOperation && socket === this.sock && this.status === "connected" && !this.stopping;

    this.monitoringMode = "target";
    const modeLabel = targetDispatchMode === "ocr" ? "bot imagem" : useNuclearMode ? "modo nuclear" : "bot manual";
    const config = this.configStore.save({ nuclearMode: useNuclearMode, targetDispatchMode });
    this.refreshSocketJidFilterCache(config);
    this.pendingOcrMessages = [];
    this.pendingOcrReconnectDispatch = undefined;
    this.acceptedMessageCountByCycle.clear();
    this.resetOcrRouteSelection();
    this.lastOcrDispatchKey = "";
    this.cancelPendingRouteImageBatch();
    if (targetDispatchMode === "ocr") warmupIsolatedOcrWorker();
    this.logger.info(`Modo ${modeLabel} selecionado. Os outros modos ficarão desligados.`);

    if (!this.hasReadyMessages()) {
      this.monitoringEnabled = false;
      this.logger.error("Bot não armado: existe verificação pendente na checklist de prontidão.");
      this.emitSnapshot();
      return false;
    }

    if (!this.prepareSendPlan()) {
      this.monitoringEnabled = false;
      this.logger.error("Bot não armado: não consegui preparar o plano de disparo.");
      this.emitSnapshot();
      return false;
    }

    await this.captureInitialGroupState(true);
    if (!isCurrent()) return false;
    this.monitoringEnabled = true;
    this.armedAt = Date.now();
    this.addStatusEvent("armed", `Bot armado em modo ${modeLabel}.`);
    this.startHealthCheck();
    const initialWarmup = this.startWarmKeepAlive("armado");
    if (this.groupState !== "open") {
      await this.waitForInitialInternalWarmup(initialWarmup);
    }
    if (!isCurrent() || !this.monitoringEnabled) return false;
    this.logger.success(targetDispatchMode === "ocr" ? "✅ BOT IMAGEM ARMADO. Aguardando foto da rota..." : useNuclearMode ? "✅ Bot NUCLEAR ARMADO. Aguardando abertura do grupo..." : "✅ Bot MANUAL ARMADO. Aguardando abertura do grupo...");
    this.dispatchIfGroupAlreadyOpen("armado");
    this.emitSnapshot();
    return true;
  }

  async enableTestMonitoring(): Promise<boolean> {
    if (this.status !== "connected") {
      this.logger.warning("Conecte o WhatsApp antes de ativar o monitoramento de teste.");
      return false;
    }
    const operation = ++this.monitoringOperation;
    const socket = this.sock;
    const isCurrent = () => operation === this.monitoringOperation && socket === this.sock && this.status === "connected" && !this.stopping;

    const config = this.configStore.load();
    if (!config.grupoTesteJid && !config.grupoTesteNome) {
      this.logger.warning("Salve um grupo de teste antes de ativar o monitoramento de teste.");
      return false;
    }

    const testGroup = await this.resolveWarmupTarget(config);
    if (!isCurrent()) return false;
    if (!testGroup?.jid) {
      this.logger.warning("Não foi possível resolver o grupo de teste para monitorar abertura e fechamento.");
      return false;
    }

    const nextConfig = testGroup.jid !== config.grupoTesteJid
      ? this.configStore.saveTestGroupById(testGroup.jid, config.grupoTesteNome || "Grupo teste")
      : config;

    this.monitoringMode = "test";
    this.refreshSocketJidFilterCache(this.configStore.save({ ...nextConfig, nuclearMode: false }));

    if (!this.hasReadyMessages("test")) {
      this.monitoringEnabled = false;
      this.logger.error("Monitoramento de teste não armado: salve as mensagens do grupo de teste.");
      this.emitSnapshot();
      return false;
    }

    if (!this.prepareSendPlan()) {
      this.monitoringEnabled = false;
      this.logger.error("Monitoramento de teste não armado: não consegui preparar as mensagens de teste.");
      this.emitSnapshot();
      return false;
    }

    await this.captureInitialGroupState();
    if (!isCurrent()) return false;
    this.monitoringEnabled = true;
    this.armedAt = Date.now();
    this.addStatusEvent("armed", "Bot de teste armado.");
    this.startHealthCheck();
    void this.startWarmKeepAlive("armado");
    this.logger.success("✅ TESTE ARMADO - O grupo de teste será ouvido como grupo real.");
    this.emitSnapshot();
    return true;
  }

  disableMonitoring(): void {
    this.monitoringOperation++;
    this.monitoringEnabled = false;
    this.monitoringMode = "target";
    this.cancelPendingRouteImageBatch();
    this.invalidateInternalWarmState();
    this.refreshSocketJidFilterCache();
    this.armedAt = undefined;
    this.sendCycleId += 1;
    this.activeSendCycle = undefined;
    this.activeSendCycleId = undefined;
    this.activeSendTrigger = undefined;
    this.criticalDispatchInProgress = false;
    this.pendingOcrReconnectDispatch = undefined;
    this.acceptedMessageCountByCycle.clear();
    this.activeTestRunId += 1;
    if (this.testStatus.active) {
      this.testStatus = {
        ...this.getTestStatus(),
        active: false,
        startedAt: this.testStatus.startedAt,
        stoppedAt: new Date().toISOString(),
        lastRunAt: this.testStatus.lastRunAt,
        lastDurationMs: this.testStatus.startedAt ? Date.now() - new Date(this.testStatus.startedAt).getTime() : undefined,
        lastSentCount: this.warmupMessagesSent,
        lastFailedCount: Math.max(0, this.testStatus.configuredMessageCount - this.warmupMessagesSent)
      };
      this.logger.warning("Teste interrompido pelo painel do usuário.");
    }
    this.clearHealthCheckTimer();
    this.clearWarmKeepAliveTimer();
    this.logger.info("⏹️ Monitoramento desativado (Parou de escutar aberturas).");
    this.addStatusEvent("disarmed", "Monitoramento desativado pelo painel.");
    this.keepIdlePreparationAlive();
    this.emitSnapshot();
  }

  simulateOpening(): boolean {
    if (this.status !== "connected") {
      this.logger.warning("Conecte o WhatsApp antes de simular abertura.");
      this.emitSnapshot();
      return false;
    }

    this.monitoringMode = "target";
    this.refreshSocketJidFilterCache();

    if (!this.prepareSendPlan()) {
      this.logger.error("Simulação cancelada: não consegui preparar o plano de disparo.");
      this.emitSnapshot();
      return false;
    }

    const cycleId = ++this.sendCycleId;
    this.groupState = "open";
    this.grupoJaFechouDepoisDoInicio = false;
    this.logger.warning("Simulação de abertura acionada pelo painel.");
    this.enviarMensagensRapidas(cycleId, "simulation", Date.now(), "simulation");
    this.logger.info("⚡ Abertura simulada. Disparo acionado.");
    this.emitSnapshot();
    return true;
  }

  async manualDispatch(): Promise<boolean> {
    if (this.activeSendCycle) {
      this.logger.warning("Já existe um envio aguardando confirmação. Aguarde o resultado antes de disparar novamente.");
      return false;
    }
    if (this.status !== "connected" || !this.sock) {
      this.logger.warning("Conecte o WhatsApp antes de disparar manualmente.");
      this.emitSnapshot();
      return false;
    }
    const operation = this.monitoringOperation;
    const socket = this.sock;
    const previousCycle = this.sendCycleId;
    const isCurrent = () => operation === this.monitoringOperation && previousCycle === this.sendCycleId
      && socket === this.sock && this.status === "connected" && !this.stopping;

    this.monitoringMode = "target";
    this.refreshSocketJidFilterCache();
    if (!this.configStore.load().grupoAlvoJid && this.configStore.load().grupoAlvoNome) {
      await this.resolveConfiguredGroup();
      if (!isCurrent()) return false;
    }

    const config = this.configStore.load();
    const targetJid = config.grupoAlvoJid;

    if (!targetJid) {
      this.logger.error("Grupo alvo ainda não foi configurado.");
      this.emitSnapshot();
      return false;
    }

    // O clique manual não pode pular a preparação criptográfica. Em grupos
    // grandes, disparar frio faz o relay gastar segundos criando sessões e
    // gravando chaves antes de alcançar o socket.
    if (this.getCurrentInternalWarmState() !== "ready") {
      this.logger.info("Preparando criptografia do grupo antes do disparo manual...");
      const warmed = await this.runWarmKeepAlive("armado");
      if (!isCurrent()) return false;
      if (!warmed || this.getCurrentInternalWarmState() !== "ready") {
        this.logger.warning("Disparo manual aguardando preparação interna. Tente novamente quando o painel indicar conexão aquecida.");
        this.emitSnapshot();
        return false;
      }
    }

    try {
      const metadata = await this.refreshGroupMetadata(targetJid);
      if (!isCurrent()) return false;
      if ((metadata?.id && metadata.id !== targetJid) || this.getActiveMonitoringGroup().jid !== targetJid) {
        this.logger.warning("O grupo alvo mudou durante a verificação. Confira o grupo antes de enviar.");
        this.emitSnapshot();
        return false;
      }
      this.groupState = metadata?.announce === false ? "open" : "closed";
    } catch (error) {
      this.logger.warning(`Não consegui confirmar o estado do grupo: ${this.getErrorMessage(error)}`);
      this.emitSnapshot();
      return false;
    }

    if (!isCurrent()) return false;
    if (this.groupState !== "open") {
      this.logger.error("Disparo manual bloqueado: o grupo ainda está fechado.");
      this.emitSnapshot();
      return false;
    }

    if (!this.prepareSendPlan()) {
      this.logger.error("Disparo manual cancelado: não consegui preparar as mensagens.");
      this.emitSnapshot();
      return false;
    }

    const cycleId = ++this.sendCycleId;
    this.grupoJaFechouDepoisDoInicio = false;
    if (!this.enviarMensagensRapidas(cycleId, "manual", Date.now(), "manual")) {
      this.emitSnapshot();
      return false;
    }
    this.logger.info("Disparo manual acionado pelo painel.");
    this.emitSnapshot();
    return true;
  }

  async simulateTargetDispatchOnTestGroup(): Promise<boolean> {
    if (!this.sock || this.status !== "connected") {
      this.logger.warning("Conecte o WhatsApp antes de simular o disparo alvo.");
      return false;
    }

    const config = this.configStore.load();
    if (!config.grupoTesteJid && !config.grupoTesteNome) {
      this.logger.warning("Salve um grupo de teste antes de simular o disparo alvo.");
      return false;
    }

    this.syncMessagesFromConfig();
    let mensagens = [...this.mensagensProntasAlvo];
    if (!mensagens.length) {
      this.logger.warning("Configure as mensagens do grupo alvo antes de simular.");
      return false;
    }

    if (mensagens.length > MAX_OUTGOING_MESSAGES) {
      mensagens = mensagens.slice(0, MAX_OUTGOING_MESSAGES);
    }

    const testGroup = await this.resolveWarmupTarget(config);
    if (!testGroup?.jid) {
      this.logger.warning("Não foi possível resolver o grupo de teste para simular o alvo.");
      return false;
    }

    const cycleId = ++this.sendCycleId;
    this.targetSimulationCycles.add(cycleId);
    this.monitoringMode = "test";
    this.preparedTargetJid = testGroup.jid;
    this.preparedMessages = mensagens;
    this.rebuildPreparedRelayMessages(testGroup.jid, mensagens);
    this.registerRouteDispatch(cycleId, testGroup.jid, mensagens, "target-simulation");

    this.performanceMetrics.activeQueue = mensagens.length;
    const eventDetectedAt = Date.now();
    const sendCycle = this.sendFastSequence(testGroup.jid, mensagens, cycleId, eventDetectedAt, eventDetectedAt).finally(() => {
      this.targetSimulationCycles.delete(cycleId);
      if (cycleId === this.sendCycleId) this.activeSendCycle = undefined;
    });
    this.activeSendCycle = sendCycle;
    this.logger.info(`Simulação do alvo enviada no grupo de teste: ${mensagens.join(" | ")}`);
    this.emitSnapshot();
    return true;
  }

  async runLatencyProbeOnTestGroup(): Promise<boolean> {
    if (!this.sock || this.status !== "connected") {
      this.logger.warning("Conecte o WhatsApp antes de medir latência.");
      return false;
    }

    const config = this.configStore.load();
    if (!config.grupoTesteJid && !config.grupoTesteNome) {
      this.logger.warning("Salve um grupo de teste antes de medir latência.");
      return false;
    }

    const testGroup = await this.resolveWarmupTarget(config);
    if (!testGroup?.jid) {
      this.logger.warning("Não foi possível resolver o grupo de teste para medir latência.");
      return false;
    }

    const previousMode = this.monitoringMode;
    const previousTargetJid = this.preparedTargetJid;
    const previousMessages = [...this.preparedMessages];
    const previousRelayMessages = [...this.preparedRelayMessages];
    const previousRelaySignature = this.preparedRelaySignature;
    const previousRelayBuiltAt = this.preparedRelayBuiltAt;

    const cycleId = ++this.sendCycleId;
    const eventDetectedAt = Date.now();
    const message = `Teste latencia ${new Date(eventDetectedAt).toLocaleTimeString("pt-BR", { hour12: false })}`;
    this.targetSimulationCycles.add(cycleId);
    this.monitoringMode = "test";
    this.refreshSocketJidFilterCache();
    this.preparedTargetJid = testGroup.jid;
    this.preparedMessages = [message];
    this.rebuildPreparedRelayMessages(testGroup.jid, [message]);
    this.enqueueDispatch(cycleId, testGroup.jid, [message], "simulation");
    const routeId = this.registerRouteDispatch(cycleId, testGroup.jid, [message], "simulation");
    this.markQueuedDispatchSending(cycleId, routeId);
    this.performanceMetrics.activeQueue = 1;

    const sendCycle = this.sendFastSequence(testGroup.jid, [message], cycleId, eventDetectedAt, eventDetectedAt, "simulation").finally(() => {
      this.targetSimulationCycles.delete(cycleId);
      if (cycleId === this.sendCycleId) this.activeSendCycle = undefined;
      this.monitoringMode = previousMode;
      this.refreshSocketJidFilterCache();
      this.preparedTargetJid = previousTargetJid;
      this.preparedMessages = previousMessages;
      this.preparedRelayMessages = previousRelayMessages;
      this.preparedRelaySignature = previousRelaySignature;
      this.preparedRelayBuiltAt = previousRelayBuiltAt;
    });

    this.activeSendCycle = sendCycle;
    this.logger.info(`Teste de latência enviado no grupo de teste: ${testGroup.jid}`);
    this.emitSnapshot();
    return true;
  }

  async start() {
    if (this.starting) return this.starting;
    if (this.isRunning()) {
      this.logger.warning("WhatsApp já está em processo de conexão ou conectado.");
      return;
    }

    this.stopping = false;
    this.reconnectAttempts = 0;
    this.qrRefAttemptResets = 0;
    this.clearedInvalidSessionInCurrentRun = false;
    this.starting = this.connect();

    try {
      await this.starting;
    } catch (error) {
      this.error = this.getErrorMessage(error);
      this.setStatus("error");
      this.logger.error(this.error);
      if (!this.stopping && !this.isFatalRuntimeError(this.error)) {
        this.logger.warning("Conexão inicial não foi concluída. A sessão foi preservada e uma nova tentativa será feita automaticamente.");
        this.scheduleReconnect(false);
      }
    } finally {
      this.starting = undefined;
    }
  }

  async stop() {
    this.monitoringOperation++;
    this.monitoringEnabled = false;
    this.monitoringMode = "target";
    this.stopping = true;
    this.groupConfirmations.detach(this.sock);
    this.removeSocketActivityListener?.();
    this.removeSocketActivityListener = undefined;
    const preparedSenderKeyClose = this.closePreparedSenderKeys();
    this.sendCycleId += 1;
    this.activeTestRunId += 1;
    this.activeConnectionId += 1;
    this.clearReconnectTimer();
    this.clearHealthCheckTimer();
    this.clearWarmKeepAliveTimer();
    this.reconnectAttempts = 0;
    this.clearQrCode();

    await preparedSenderKeyClose;
    await this.flushCreds().catch((error) => {
      this.logger.warning(`Não consegui salvar credenciais antes de parar: ${this.getErrorMessage(error)}`);
    });
    await this.flushAuthState?.().catch((error) => {
      this.logger.warning(`Não consegui concluir o espelho da sessão: ${this.getErrorMessage(error)}`);
    });
    const persistenceErrors: unknown[] = [];
    for (const persist of [() => this.routeStore.flush(), () => this.dispatchQueueStore.flush(), () => this.telemetryStore.flush(), () => this.ocrAnalysisHistoryStore.flush()]) {
      try { await persist(); } catch (error) { persistenceErrors.push(error); }
    }

    if (this.sock) {
      try {
        this.sock.ev.removeAllListeners("creds.update");
        this.sock.ev.removeAllListeners("connection.update");
        this.sock.ev.removeAllListeners("groups.update");
        this.sock.ev.removeAllListeners("group-participants.update");
        this.sock.ev.removeAllListeners("messages.upsert");
        this.sock.ev.removeAllListeners("messages.update");
        this.sock.ev.removeAllListeners("messaging-history.set");
        this.sock.end?.(undefined);
        this.sock.ws?.close?.();
      } catch (error) {
        this.logger.warning(`Falha ao encerrar conexão antiga: ${this.getErrorMessage(error)}`);
      }
    }

    this.sock = undefined;
    await this.closeAuthState?.().catch(() => undefined);
    this.closeAuthState = undefined;
    this.flushAuthState = undefined;
    this.destroyAuthState = undefined;
    this.invalidateInternalWarmState();
    this.groupState = "unknown";
    this.currentUserInTargetGroup = false;
    this.criticalDispatchInProgress = false;
    this.activeSendCycle = undefined;
    this.activeSendCycleId = undefined;
    this.activeSendTrigger = undefined;
    this.pendingReactionBatch = undefined;
    this.reactionProcessingScheduled = false;
    this.pendingOcrMessages = [];
    this.pendingOcrReconnectDispatch = undefined;
    this.acceptedMessageCountByCycle.clear();
    this.resetOcrRouteSelection();
    this.cancelPendingRouteImageBatch();
    this.processingImageIds.clear();
    this.dispatchQueueIdByCycle.clear();
    this.preparedTargetJid = "";
    this.preparedMessages = [];
    this.preparedRelayMessages = []; // esse aqui
    this.preparedRelaySignature = "";
    this.preparedRelayBuiltAt = 0;
    this.setStatus("disconnected");
    this.logger.info("Bot parado.");
    try { await this.logger.flush(); } catch (error) { persistenceErrors.push(error); }
    if (persistenceErrors.length) throw new Error("Bot parado, mas houve falha ao persistir os dados. Verifique o armazenamento.");
  }

  async shutdownAndClearSession() {
    await this.stop();

    this.clearQrCode();
    this.error = "";
    this.logger.info("Bot encerrado. Sessão/auth preservada para a próxima abertura.");
    this.emitSnapshot();
    await this.logger.flush();
  }

  async restart(options?: { idleOnly?: boolean }) {
    // Recheck in the worker in case the bot was armed after the server snapshot.
    if (options?.idleOnly && (this.status !== "connected" || this.monitoringEnabled
      || this.criticalDispatchInProgress || this.activeSendCycle || this.hasQueuedRouteImageWork())) return;
    if (!this.isRunning()) {
      this.logger.warning("Não há conexão ativa para reiniciar. Use Conectar WhatsApp.");
      return;
    }

    const shouldRestoreMonitoring = this.monitoringEnabled;
    this.logger.info("Reiniciando conexão...");
    await this.stop();
    this.monitoringEnabled = shouldRestoreMonitoring;
    await this.start();
  }

  async clearSession() {
    await this.logoutAndClearSession();
    this.clearQrCode();
    this.error = "";
    this.logger.warning("Sessão/auth apagada e logout solicitado. Gerando um novo QR Code.");
    this.emitSnapshot();
    await this.start();
  }

  async refreshQrCode() {
    if (this.status === "connected" || this.sock?.authState?.creds?.registered) {
      throw new Error("O WhatsApp já está conectado.");
    }
    if (this.isRunning()) await this.stop();
    this.clearPendingCredsSave();
    this.removeAuthDir();
    this.clearQrCode();
    this.error = "";
    this.reconnectAttempts = 0;
    this.unknownDisconnects = 0;
    this.logger.info("Gerando um QR Code novo e descartando tentativas expiradas.");
    await this.start();
  }

  async factoryReset() {
    this.logger.warning("Restaurando padrão de fábrica: limpando sessão, configurações e cache local.");

    if (this.isRunning()) {
      await this.stop();
    } else {
      this.monitoringEnabled = false;
      this.clearReconnectTimer();
      this.clearHealthCheckTimer();
      this.clearWarmKeepAliveTimer();
    }

    this.removeAuthDir();
    try {
      if (fs.existsSync(this.configStore.path)) {
        fs.rmSync(this.configStore.path, { force: true });
      }
    } catch (error) {
      this.logger.warning(`Falha ao apagar configuração: ${this.getErrorMessage(error)}`);
    }

    this.configStore.save(DEFAULT_CONFIG);
    this.refreshSocketJidFilterCache(DEFAULT_CONFIG);
    this.groupState = "unknown";
    this.clearQrCode();
    this.error = "";
    this.reconnectAttempts = 0;
    this.unknownDisconnects = 0;
    this.sendCycleId += 1;
    this.monitoringEnabled = false;
    this.criticalDispatchInProgress = false;
    this.activeSendCycle = undefined;
    this.activeSendCycleId = undefined;
    this.activeSendTrigger = undefined;
    this.pendingReactionBatch = undefined;
    this.reactionProcessingScheduled = false;
    this.pendingOcrMessages = [];
    this.pendingOcrReconnectDispatch = undefined;
    this.acceptedMessageCountByCycle.clear();
    this.resetOcrRouteSelection();
    this.lastOcrDispatchKey = "";
    this.cancelPendingRouteImageBatch();
    this.processingImageIds.clear();
    this.estadoInicialDoGrupoCapturado = false;
    this.grupoJaFechouDepoisDoInicio = false;
    this.currentUserInTargetGroup = false;
    this.groups = [];
    this.groupMetadataCache.clear();
    this.dispatchQueueIdByCycle.clear();
    this.dispatchQueueStore.clear();
    this.preparedTargetJid = "";
    this.preparedMessages = [];
    this.preparedRelayMessages = [];
    this.preparedRelaySignature = "";
    this.preparedRelayBuiltAt = 0;
    this.resetWarmupState();
    this.codigosEscolhidos = [];
    this.montarMensagens();
    this.logger.success("Padrão de fábrica aplicado. Gerando novo QR Code.");
    this.emitSnapshot();
    await this.start();
  }

  async saveGroup(group: string, groupId?: string, groupName?: string) {
    const previousGroup = this.configStore.load().grupoAlvoJid;
    const config = groupId
      ? this.configStore.saveGroupById(groupId, groupName || group)
      : this.configStore.saveGroup(group);
    if (this.monitoringMode === "target" && (!config.grupoAlvoJid || config.grupoAlvoJid !== previousGroup)) {
      // A close, an outstanding permission read and a grant all belong to
      // the original group. None can authorize a send to the new target.
      this.groupStateRevision++;
      this.sendCycleId++;
      this.grupoJaFechouDepoisDoInicio = false;
      this.pendingOcrReconnectDispatch = undefined;
    }
    this.refreshSocketJidFilterCache(config);
    this.groupState = "unknown";
    this.currentUserInTargetGroup = false;
    this.preparedTargetJid = "";
    this.preparedMessages = [];
    this.preparedRelayMessages = [];
    this.preparedRelaySignature = "";
    this.preparedRelayBuiltAt = 0;
    this.invalidateInternalWarmState(true);
    this.pendingOcrMessages = [];
    this.resetOcrRouteSelection();
    this.lastOcrDispatchKey = "";
    this.cancelPendingRouteImageBatch();
    this.logger.success(`Grupo alterado para: ${config.grupoAlvoNome || config.grupoAlvoJid}`);

    if (this.sock && this.status === "connected") {
      await this.resolveConfiguredGroup();
    }
    // O grupo pode ser trocado pouco antes de um disparo manual. Aquece em
    // segundo plano mesmo com o monitoramento parado para não iniciar frio.
    void this.startWarmKeepAlive("armado");

    this.emitSnapshot();
  }

  async saveTestGroup(group: string, groupId?: string, groupName?: string) {
    this.resetWarmupState();
    const config = groupId
      ? this.configStore.saveTestGroupById(groupId, groupName || group)
      : this.configStore.saveTestGroup(group);
    this.refreshSocketJidFilterCache(config);
    if (this.monitoringEnabled && this.monitoringMode === "test") {
      void this.startWarmKeepAlive("armado");
    }
    this.logger.success(`Grupo de teste salvo: ${config.grupoTesteNome || config.grupoTesteJid}`);
    this.emitSnapshot();
  }

  async warmupConnection(message?: string): Promise<boolean> {
    if (!this.sock || this.status !== "connected") {
      this.logger.warning("Conecte o WhatsApp antes de aquecer o bot.");
      return false;
    }

    const config = this.configStore.load();
    this.refreshRuntimeSettings(config);
    if (!config.grupoTesteJid && !config.grupoTesteNome) {
      this.logger.warning("Salve um grupo de teste para aquecimento antes de iniciar.");
      return false;
    }

    if (message) this.logger.info(message);

    const warmupGroup = await this.resolveWarmupTarget(config);
    if (!warmupGroup) {
      this.logger.warning("Não foi possível resolver o grupo de teste para aquecimento.");
      return false;
    }

    // ensure warmup messages are loaded from config
    this.syncMessagesFromConfig();

    const warmupMessages = this.buildWarmupMessages();
    const testRunId = ++this.activeTestRunId;
    this.warmupMessagesSent = 0;
    this.warmupCompleted = false;
    this.testStatus = {
      ...this.getTestStatus(),
      active: true,
      startedAt: new Date().toISOString(),
      stoppedAt: undefined,
      lastRunAt: new Date().toISOString(),
      lastSentCount: 0,
      lastFailedCount: 0
    };
    const testStartedAt = Date.now();
    this.emitSnapshot();

    // send an initial marker message indicating the start of warmup with weekday, date and time
    try {
      const now = new Date();
      const timestamp = now.toLocaleString("pt-BR", {
        weekday: "long",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit"
      });
      const initialMsg = `INICIANDO AQUECIMENTO 🔽 ${timestamp}`;
      await this.relayTextMessage(this.sock, warmupGroup.jid, initialMsg);
      this.logger.info("Mensagem inicial de aquecimento enviada.");
    } catch (err) {
      this.logger.warning(`Falha ao enviar mensagem inicial de aquecimento: ${this.getErrorMessage(err)}`);
    }

    // send warmup messages as fast as possible using low-level relay messages
    const relayMessages = warmupMessages.map((mensagem) => this.buildRelayTextMessage(this.sock, warmupGroup.jid, mensagem));

    for (const [index, fullMessage] of relayMessages.entries()) {
      if (testRunId !== this.activeTestRunId) break;
      const messageNumber = index + 1;
      this.logger.info(`Enviando mensagem de teste ${messageNumber}/${warmupMessages.length} para o grupo de teste.`);
      try {
        await this.relayPreparedMessage(this.sock, warmupGroup.jid, fullMessage);
        this.warmupMessagesSent += 1;
        this.logger.success(`Teste ${messageNumber} enviado.`);
      } catch (err) {
        this.testStatus.lastFailedCount += 1;
        this.logger.warning(`Falha no envio de teste ${messageNumber}: ${this.getErrorMessage(err)}. Continuando...`);
      }

      this.testStatus.lastSentCount = this.warmupMessagesSent;
      if (config.testMessageIntervalMs > 0 && messageNumber < relayMessages.length && testRunId === this.activeTestRunId) {
        await this.delay(config.testMessageIntervalMs);
      }
    }

    if (config.grupoAlvoJid) {
      await this.refreshGroupMetadata(config.grupoAlvoJid);
    }

    const stoppedByUser = testRunId !== this.activeTestRunId;
    this.warmupCompleted = !stoppedByUser && this.warmupMessagesSent >= warmupMessages.length;
    this.testStatus = {
      ...this.getTestStatus(),
      active: false,
      startedAt: this.testStatus.startedAt,
      stoppedAt: new Date().toISOString(),
      lastRunAt: this.testStatus.lastRunAt,
      lastDurationMs: Date.now() - testStartedAt,
      lastSentCount: this.warmupMessagesSent,
      lastFailedCount: Math.max(0, warmupMessages.length - this.warmupMessagesSent)
    };
    if (this.warmupCompleted) {
      this.logger.success(`Teste concluído: ${this.warmupMessagesSent}/${warmupMessages.length} mensagens enviadas no grupo de teste.`);
    } else if (stoppedByUser) {
      this.logger.warning(`Teste parado: ${this.warmupMessagesSent}/${warmupMessages.length} mensagens enviadas.`);
    } else {
      this.logger.warning(`Teste incompleto: ${this.warmupMessagesSent}/${warmupMessages.length} mensagens enviadas.`);
    }

    this.emitSnapshot();
    return this.warmupCompleted;
  }

  private async resolveWarmupTarget(config: BotConfig) {
    try {
      const resolved = await resolveGroup(this.sock, {
        jid: config.grupoTesteJid,
        name: config.grupoTesteNome
      });

      if (resolved.jid) {
        return { jid: resolved.jid, label: "grupo de teste" };
      }
    } catch (error) {
      this.logger.warning(`Não consegui resolver o grupo de teste: ${this.getErrorMessage(error)}`);
    }

    return undefined;
  }

  private buildWarmupMessages() {
    const config = this.configStore.load();
    const count = config.testMessageCount || WARMUP_MESSAGE_COUNT;
    const baseMessages = this.mensagensProntasTeste.length
      ? this.mensagensProntasTeste
      : ["Aquecimento"].map((item) => item);

    return Array.from({ length: count }, (_, index) => {
      const message = baseMessages[index % baseMessages.length];
      return `${message} (aquecimento ${index + 1})`;
    });
  }

  private getActiveMonitoringGroup(config = this.configStore.load()) {
    if (this.monitoringMode === "test") {
      return {
        jid: config.grupoTesteJid,
        name: config.grupoTesteNome || config.grupoTesteJid,
        label: "grupo de teste"
      };
    }

    return {
      jid: config.grupoAlvoJid,
      name: config.grupoAlvoNome || config.grupoAlvoJid,
      label: "grupo alvo"
    };
  }

  private refreshSocketJidFilterCache(config = this.configStore.load()) {
    const activeGroup = this.getActiveMonitoringGroup(config).jid;
    this.socketAllowedGroupJids = new Set(
      [activeGroup, config.grupoAlvoJid, config.grupoTesteJid]
        .map((item) => String(item || ""))
        .filter(Boolean)
    );
  }

  private shouldIgnoreSocketJid(jid: string) {
    const normalized = String(jid || "");
    if (!normalized) return false;
    if (normalized === "status@broadcast" || normalized.endsWith("@newsletter")) return true;
    if (!normalized.endsWith("@g.us")) return false;

    return this.socketAllowedGroupJids.size > 0 && !this.socketAllowedGroupJids.has(normalized);
  }

  private async sendWarmupMessage(jid: string, mensagem: string, messageNumber: number) {
    const maxAttempts = 3;
    const delays = [75, 150, 250];

    for (let attempt = 0; attempt <= maxAttempts; attempt += 1) {
      try {
        await this.relayTextMessage(this.sock, jid, mensagem);
        this.logger.success(`Aquecimento ${messageNumber} enviado.`);
        return true;
      } catch (error) {
        const message = this.getErrorMessage(error);
        if (attempt === maxAttempts || error instanceof UnconfirmedSend || error instanceof RejectedSend) {
          this.logger.error(`Falha no aquecimento ${messageNumber}: ${message}`);
          return false;
        }

        this.logger.warning(`Aquecimento ${messageNumber} falhou (${message}). Retentando...`);
        await this.delay(delays[attempt] || 150);
      }
    }

    return false;
  }

  private async prewarmGroup(jid: string, label: string) {
    const config = this.configStore.load();
    this.logger.info(`Aquecer ${label}: ${jid}`);

    const metadata = await this.refreshGroupMetadata(jid);
    if (!metadata) {
      throw new Error(`Não foi possível obter metadata do ${label}.`);
    }

    if (label === "grupo alvo") {
      if (!this.updateMembershipFromMetadata(jid, metadata)) {
        this.logger.warning("A conta conectada não está no grupo alvo. Verifique a participação antes de enviar.");
      }

      this.groupState = metadata.announce === true ? "closed" : metadata.announce === false ? "open" : "unknown";
    }

    this.logger.success(`Aquecimento concluído para ${label}: ${metadata.subject || jid}`);
    return true;
  }

  async refreshGroups() {
    if (!this.sock || this.status !== "connected") {
      this.logger.warning("Conecte o WhatsApp antes de carregar a lista de grupos.");
      this.emitSnapshot();
      return;
    }

    await this.loadGroups();
    this.emitSnapshot();
  }

  clearLogs(silent = false) {
    this.logger.clear();
    if (!silent) this.logger.info("Logs limpos.");
    this.emitSnapshot();
  }

  clearRouteHistory(silent = false) {
    this.routeStore.clear();
    this.activeRouteByCycle.clear();
    if (!silent) this.logger.info("Histórico de disparos limpo.");
    this.emitSnapshot();
  }

  setGeneralSettings(settings: { nuclearMode: boolean; fastMode?: boolean; minSendDelayMs?: number; alwaysWarmMode?: boolean; keepAliveIntervalMs?: number; ocrManualRouteSelection?: boolean; ocrSelectionMode?: BotConfig["ocrSelectionMode"]; ocrDesiredCages?: string[]; ocrCageMessageLimit?: number }) {
    const currentConfig = this.configStore.load();
    const changingMode = Boolean(settings.nuclearMode) !== currentConfig.nuclearMode;
    if (this.monitoringEnabled && changingMode) {
      this.logger.warning("Pare o bot antes de trocar entre modo normal e modo nuclear.");
      this.emitSnapshot();
      return;
    }

    const nextSettings: Partial<BotConfig> = { nuclearMode: Boolean(settings.nuclearMode) };
    if (settings.fastMode !== undefined) nextSettings.fastMode = Boolean(settings.fastMode);
    if (settings.minSendDelayMs !== undefined) nextSettings.minSendDelayMs = settings.minSendDelayMs;
    if (settings.alwaysWarmMode !== undefined) nextSettings.alwaysWarmMode = Boolean(settings.alwaysWarmMode);
    if (settings.keepAliveIntervalMs !== undefined) nextSettings.keepAliveIntervalMs = settings.keepAliveIntervalMs;
    if (settings.ocrManualRouteSelection !== undefined) nextSettings.ocrManualRouteSelection = Boolean(settings.ocrManualRouteSelection);
    if (settings.ocrSelectionMode !== undefined) {
      nextSettings.ocrSelectionMode = settings.ocrSelectionMode;
      nextSettings.ocrManualRouteSelection = settings.ocrSelectionMode === "manual";
    }
    if (settings.ocrDesiredCages !== undefined) nextSettings.ocrDesiredCages = settings.ocrDesiredCages;
    if (settings.ocrCageMessageLimit !== undefined) nextSettings.ocrCageMessageLimit = settings.ocrCageMessageLimit;
    const config = this.configStore.save(nextSettings);
    this.refreshRuntimeSettings(config);
    this.prepareSendPlan();
    if (this.monitoringEnabled) void this.startWarmKeepAlive("armado");
    if (changingMode) {
      this.logger.success(config.nuclearMode ? "Modo nuclear ativado." : "Modo nuclear desativado.");
    }
    if (settings.ocrManualRouteSelection !== undefined) {
      this.logger.info(config.ocrManualRouteSelection
        ? "Bot imagem configurado para aprovação manual de rotas."
        : "Bot imagem configurado para enviar primeiro o bairro seguro com menos paradas.");
    }
    this.emitSnapshot();
  }

  setDispatchPriorityLevel(level: number) {
    const nextLevel = this.normalizeDispatchPriorityLevel(level);
    if (nextLevel === this.dispatchPriorityLevel) return;
    this.dispatchPriorityLevel = nextLevel;
    this.dispatchPriorityDelayMs = nextLevel > 0 ? Math.max(400, nextLevel * 400) : 0;
    this.emitSnapshot();
  }

  setDispatchPriorityDelayMs(delayMs: number) {
    const normalized = Number.isFinite(Number(delayMs)) ? Math.max(0, Math.min(MAX_DISPATCH_PRIORITY_DELAY_MS, Math.round(Number(delayMs)))) : 0;
    if (normalized === this.dispatchPriorityDelayMs) return;
    this.dispatchPriorityDelayMs = normalized;
    this.dispatchPriorityLevel = normalized > 0 ? 1 : 0;
    this.emitSnapshot();
  }

  setMessageCodes(codes: string[]) {
    // Set target (alvo) message codes. Do NOT reset warmup completion.
    this.codigosEscolhidos = codes.map((item) => item.trim().toUpperCase()).filter(Boolean);
    this.montarMensagens();
    this.configStore.save({ codigosMensagensAlvo: this.codigosEscolhidos });
    this.prepareSendPlan();
    this.logger.success("Mensagens do grupo alvo atualizadas.");
  }

  setMessageSettings(senderName: string, codes: string[], routes?: string[], monitoredRouteDetails?: MonitoredRoute[], targetDispatchMode?: BotConfig["targetDispatchMode"], ocrCageMessageLimit?: number, ocrMaxStops?: number, ocrMaxPackages?: number, ocrRouteChoiceMode?: BotConfig["ocrRouteChoiceMode"], ocrRouteChoiceMetric?: BotConfig["ocrRouteChoiceMetric"]) {
    if (typeof senderName !== "string" || !Array.isArray(codes) || codes.some((item) => typeof item !== "string")) throw new Error("Nome e códigos de mensagem inválidos.");
    // Update target (alvo) message settings. Do NOT reset warmup completion.
    this.codigosEscolhidos = codes.map((item) => item.trim().toUpperCase()).filter(Boolean);
    const monitoredRoutes = (routes || codes).map((item) => item.trim()).filter(Boolean);
    const detailedRoutes = (monitoredRouteDetails || [])
      .map((item) => ({
        cidade: "",
        bairro: String(item?.bairro || "").trim(),
        ...(typeof item?.regiao === "string" && item.regiao.trim() ? { regiao: item.regiao.trim() } : {}),
        enabled: item?.enabled !== false,
        ...(item?.conditionMetric === "stops" || item?.conditionMetric === "packages" ? {
          conditionMetric: item.conditionMetric,
          conditionMax: Math.max(0, Math.min(999, Math.floor(Number(item.conditionMax) || 0)))
        } : {})
      }))
      .filter((item) => item.bairro);
    this.configStore.save({
      nomeEnvio: senderName.trim(),
      codigosMensagensAlvo: this.codigosEscolhidos,
      rotasMonitoradas: monitoredRoutes,
      rotasMonitoradasDetalhadas: detailedRoutes,
      ...(ocrCageMessageLimit !== undefined ? { ocrCageMessageLimit } : {}),
      ...(ocrMaxStops !== undefined ? { ocrMaxStops } : {}),
      ...(ocrMaxPackages !== undefined ? { ocrMaxPackages } : {}),
      ...(ocrRouteChoiceMode ? { ocrRouteChoiceMode } : {}),
      ...(ocrRouteChoiceMetric ? { ocrRouteChoiceMetric } : {}),
      ...(targetDispatchMode ? { targetDispatchMode } : {})
    });
    this.cancelPendingRouteImageBatch();
    this.pendingOcrMessages = [];
    this.pendingOcrReconnectDispatch = undefined;
    this.acceptedMessageCountByCycle.clear();
    this.resetOcrRouteSelection();
    this.lastOcrDispatchKey = "";
    this.montarMensagens();
    this.prepareSendPlan();
    this.logger.success(targetDispatchMode === "ocr"
      ? `Bot imagem atualizado: ${detailedRoutes.length || monitoredRoutes.length} rota(s) monitorada(s).`
      : `Mensagens manuais atualizadas: ${this.codigosEscolhidos.length} código(s).`
    );
  }

  saveRoutePreset(name: string, routes: MonitoredRoute[]) {
    const presetName = name.trim();
    const normalizedRoutes = routes
      .map((route) => ({
        cidade: "", bairro: String(route?.bairro || "").trim(),
        ...(typeof route?.regiao === "string" && route.regiao.trim() ? { regiao: route.regiao.trim() } : {}),
        enabled: route?.enabled !== false,
        ...(route?.conditionMetric === "stops" || route?.conditionMetric === "packages" ? {
          conditionMetric: route.conditionMetric,
          conditionMax: Math.max(0, Math.min(999, Math.floor(Number(route.conditionMax) || 0)))
        } : {})
      }))
      .filter((route) => route.bairro);
    if (!presetName) throw new Error("Digite um nome para a configuração.");
    if (!normalizedRoutes.length) throw new Error("Adicione pelo menos um bairro antes de salvar a configuração.");
    const config = this.configStore.load();
    const now = new Date().toISOString();
    const existing = (config.routePresets || []).find((preset) => normalizarTexto(preset.name) === normalizarTexto(presetName));
    const preset = {
      id: existing?.id || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: presetName,
      routes: normalizedRoutes,
      createdAt: existing?.createdAt || now,
      updatedAt: now
    };
    const routePresets = [preset, ...(config.routePresets || []).filter((item) => item.id !== preset.id)].slice(0, 50);
    this.configStore.save({ routePresets });
    this.logger.success(`Configuração de bairros salva: ${presetName} (${normalizedRoutes.length} rota(s)).`);
    this.emitSnapshot();
  }

  deleteRoutePreset(id: string) {
    const config = this.configStore.load();
    const routePresets = (config.routePresets || []).filter((preset) => preset.id !== id);
    if (routePresets.length === (config.routePresets || []).length) throw new Error("Configuração salva não encontrada.");
    this.configStore.save({ routePresets });
    this.logger.info("Configuração de bairros excluída.");
    this.emitSnapshot();
  }

  // Save warmup (teste) message settings. This resets the warmup state.
  setWarmupMessageSettings(senderName: string, codes: string[], messageCount?: number, intervalMs?: number) {
    if (typeof senderName !== "string" || !Array.isArray(codes) || codes.some((item) => typeof item !== "string")) throw new Error("Nome e códigos de mensagem inválidos.");
    this.resetWarmupState();
    const nextCodes = codes.map((item) => item.trim().toUpperCase()).filter(Boolean);
    const nextSettings: Partial<BotConfig> = {
      nomeEnvio: senderName.trim(),
      codigosMensagensTeste: nextCodes
    };
    if (messageCount !== undefined) nextSettings.testMessageCount = messageCount;
    if (intervalMs !== undefined) nextSettings.testMessageIntervalMs = intervalMs;
    const config = this.configStore.save(nextSettings);
    this.refreshRuntimeSettings(config);
    this.montarMensagens();
    this.logger.success(`Teste atualizado: ${config.testMessageCount} mensagens, intervalo ${config.testMessageIntervalMs}ms.`);
  }

  locateRomaneioInGroup(): RomaneioLocateResult {
    if (!this.sock || this.status !== "connected") {
      return {
        found: false,
        message: "Conecte o WhatsApp antes de localizar o romaneio.",
        candidates: []
      };
    }

    const activeGroup = this.getActiveMonitoringGroup();
    if (!activeGroup.jid) {
      return {
        found: false,
        message: "Configure o grupo alvo antes de localizar o romaneio.",
        candidates: []
      };
    }

    this.purgeOldRomaneioCandidates();
    const candidates = Array.from(this.romaneioDocumentCandidates.values())
      .map((item) => item.candidate)
      .filter((candidate) => candidate.groupJid === activeGroup.jid)
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

    if (!candidates.length) {
      const persisted = this.romaneioStore?.all();
      if (persisted?.status.loaded && persisted.routes.length) {
        const uploadedAt = persisted.status.uploadedAt
          ? new Date(persisted.status.uploadedAt).toLocaleString("pt-BR")
          : "data não informada";
        this.logger.success(`[ROMANEIO] Romaneio persistido restaurado: ${persisted.status.fileName || "latest.xlsx"}, ${persisted.status.totalRoutes} rota(s).`);
        return {
          found: true,
          message: `Romaneio já carregado do armazenamento persistente: ${persisted.status.fileName || "latest.xlsx"} (${persisted.status.totalRoutes} rotas, salvo em ${uploadedAt}).`,
          candidates: []
        };
      }
      this.logger.warning("[ROMANEIO] Nenhum arquivo de hoje com nome romaneio foi encontrado no histórico recebido do grupo alvo.");
      return {
        found: false,
        message: "Não encontrei arquivo .xlsx de hoje com 'romaneio' no nome. Aguarde alguns segundos após conectar ou peça para reenviar o arquivo no grupo.",
        candidates: []
      };
    }

    const morningCount = candidates.filter((candidate) => candidate.periodo === "manha").length;
    const afternoonCount = candidates.filter((candidate) => candidate.periodo === "tarde").length;
    this.logger.info(`[ROMANEIO] ${candidates.length} candidato(s) encontrado(s) no grupo alvo. Manhã: ${morningCount}. Tarde: ${afternoonCount}.`);
    return {
      found: true,
      message: `Romaneio encontrado. Confirme o arquivo correto: ${morningCount} manhã, ${afternoonCount} tarde.`,
      candidates
    };
  }

  async confirmRomaneioCandidate(candidateId: string): Promise<RomaneioSnapshot> {
    if (!this.romaneioStore) throw new Error("Armazenamento de romaneio não configurado.");
    if (!downloadMediaMessage) throw new Error("WhatsApp ainda não está pronto para baixar mídia.");

    const item = this.romaneioDocumentCandidates.get(candidateId);
    if (!item) throw new Error("Arquivo de romaneio não encontrado. Clique em localizar novamente.");

    const buffer = await downloadMediaMessage(
      item.message,
      "buffer",
      {},
      {
        logger: P({ level: "silent" }),
        reuploadRequest: this.sock?.updateMediaMessage
      }
    );
    const snapshot = this.romaneioStore.saveUpload(item.candidate.fileName, buffer);
    this.logger.success(`[ROMANEIO] Arquivo confirmado e processado (${item.candidate.periodoLabel}): ${item.candidate.fileName}. Rotas: ${snapshot.status.totalRoutes}. Pacotes: ${snapshot.status.totalPackages}.`);
    return snapshot;
  }

  private async connect() {
    const connectionId = ++this.activeConnectionId;
    this.selectedWhatsAppVersion = undefined;
    this.qrReceivedInCurrentConnection = false;
    this.clearQrCode();
    this.estadoInicialDoGrupoCapturado = false;
    if (!this.monitoringEnabled) this.grupoJaFechouDepoisDoInicio = false;
    this.clearReconnectTimer();
    this.setStatus(this.reconnectAttempts > 0 ? "reconnecting" : "connecting");
    this.error = "";
    this.logger.info(this.reconnectAttempts > 0 ? "Tentando reconectar..." : "Bot iniciado.");

    await loadBaileys();
    if (this.stopping || connectionId !== this.activeConnectionId) return;
    await this.closePreparedSenderKeys();
    if (this.stopping || connectionId !== this.activeConnectionId) return;
    await this.closeAuthState?.().catch(() => undefined);
    if (this.stopping || connectionId !== this.activeConnectionId) return;
    this.closeAuthState = undefined;
    this.flushAuthState = undefined;
    this.destroyAuthState = undefined;

    let authSession: any;
    try {
      authSession = await useSqliteAuthState(this.authDir, {
        BufferJSON,
        proto,
        useMultiFileAuthState
      });
      if (this.stopping || connectionId !== this.activeConnectionId) {
        await authSession.close();
        return;
      }
      this.authBackend = "sqlite";
      this.flushAuthState = authSession.flush;
      this.closeAuthState = authSession.close;
      this.destroyAuthState = authSession.destroy;
      if (authSession.migratedFiles > 0) {
        this.logger.success(`Sessão migrada para SQLite: ${authSession.migratedFiles} chave(s) importada(s), backup antigo preservado.`);
      }
    } catch (error) {
      this.authBackend = "multi-file";
      this.logger.warning(`SQLite auth indisponível; usando sessão compatível em arquivos: ${this.getErrorMessage(error)}.`);
      authSession = await useMultiFileAuthState(this.authDir);
    }
    if (this.stopping || connectionId !== this.activeConnectionId) return;
    const { state, saveCreds } = authSession;
    this.authWasRegistered = Boolean(state.creds?.registered);
    this.saveCredsNow = saveCreds;
    const version = await this.getWhatsAppVersion();
    if (this.stopping || connectionId !== this.activeConnectionId) return;
    const socketLogger = P({ level: "silent" });
    const cachedKeys = makeCacheableSignalKeyStore
      ? makeCacheableSignalKeyStore(state.keys, socketLogger)
      : state.keys;
    const auth = {
      creds: state.creds,
      keys: this.profileSignalKeyStore(cachedKeys)
    };

    this.sock = makeWASocket({
      auth,
      version,
      logger: socketLogger,
      connectTimeoutMs: SOCKET_CONNECT_TIMEOUT_MS,
      defaultQueryTimeoutMs: SOCKET_QUERY_TIMEOUT_MS,
      keepAliveIntervalMs: SOCKET_KEEP_ALIVE_INTERVAL_MS,
      qrTimeout: QR_CODE_LIFETIME_MS,
      emitOwnEvents: true,
      fireInitQueries: true,
      printQRInTerminal: false,
      markOnlineOnConnect: true,
      // Histórico completo consome CPU e I/O sem ajudar o disparo em tempo real.
      syncFullHistory: false,
      browser: Browsers?.ubuntu?.("Bot Rota Rapida") || ["Ubuntu", "Chrome", "1.0.0"],
      shouldIgnoreJid: (jid: string) => this.shouldIgnoreSocketJid(jid),
      cachedGroupMetadata: async (jid: string) => this.groupMetadataCache.get(jid)
    });
    this.installPreparedSenderKeys(this.sock);
    this.groupConfirmations.bind(this.sock);
    this.trackSocketActivity(this.sock);

    this.sock.ev.on("creds.update", () => {
      this.authWasRegistered ||= Boolean(state.creds?.registered);
      this.scheduleCredsSave();
    });
    this.sock.ev.on("connection.update", (update: any) => {
      void this.handleConnectionUpdate(update, connectionId).catch((error) => {
        if (connectionId !== this.activeConnectionId || this.stopping) return;
        this.logger.error(`Falha ao processar estado da conexão: ${this.getErrorMessage(error)}`);
      });
    });
    this.sock.ev.on("groups.update", (updates: any[]) =>
      this.handleGroupsUpdate(updates, connectionId, Date.now())
    );
    this.sock.ev.on("group-participants.update", (update: any) =>
      this.handleGroupParticipantsUpdate(update, connectionId)
    );
    this.sock.ev.on("messages.upsert", ({ messages }: any) => {
      const eventReceivedAt = Date.now();
      // Detecte abertura e inicie o relay antes de procurar documentos auxiliares.
      void this.handleMessages(messages, connectionId, eventReceivedAt).catch((error) => {
        this.logger.warning(`Evento de mensagem ignorado após erro: ${this.getErrorMessage(error)}`);
      });
      // Retornos de disparos anteriores são telemetria; uma abertura nova ganha
      // prioridade quando o WhatsApp agrupa ambos no mesmo lote.
      this.deferSecondarySocketTask(() => this.cacheRomaneioDocumentCandidates(messages || [], connectionId));
    });
    this.sock.ev.on("messages.update", (updates: any[]) => {
      // A foto pode chegar só na atualização de uma mensagem ainda sem conteúdo.
      if (connectionId === this.activeConnectionId && this.monitoringEnabled && this.pendingMediaIds.size) {
        for (const { key, update } of updates || []) {
          if (key?.remoteJid !== this.preparedTargetJid || !this.pendingMediaIds.has(key?.id) || !update?.message) continue;
          const content = unwrapWhatsAppMessageContent(update.message);
          if (isWhatsAppImageContent(content)) this.scheduleRouteImageProcessing({ ...update, key, message: content }, key.remoteJid);
        }
      }
      this.deferSecondarySocketTask(() => {
        if (connectionId !== this.activeConnectionId) return;
        for (const item of updates || []) this.handleDeletedMessageUpdate(item);
      });
    });
    // Baileys messages.delete represents delete-for-me / local chat cleanup.
    // Only REVOKE protocol messages and stubs prove deletion in the group.
    this.sock.ev.on("messaging-history.set", ({ messages }: any) => {
      this.deferSecondarySocketTask(() => {
        if (connectionId !== this.activeConnectionId) return;
        this.cacheRomaneioDocumentCandidates(messages || [], connectionId);
        for (const message of messages || []) this.handleDeletedMessageNotice(message);
      });
    });

  }

  private async handleConnectionUpdate(update: any, connectionId: number) {
    if (connectionId !== this.activeConnectionId) return;

    const { connection, lastDisconnect, qr, isNewLogin } = update;

    if (qr) {
      const now = Date.now();
      this.unknownDisconnects = 0;
      this.qrReceivedInCurrentConnection = true;
      this.qrCode = qr;
      this.qrGeneratedAt = new Date(now).toISOString();
      this.qrExpiresAt = new Date(now + QR_CODE_LIFETIME_MS).toISOString();
      this.qrAttempt += 1;
      this.setStatus("waiting_qr");
      this.logger.info(`QR Code ${this.qrAttempt} gerado com validade ampliada.`);
    }

    if (isNewLogin) {
      this.clearQrCode(false);
      this.setStatus("reconnecting");
      this.logger.success("QR Code lido pelo WhatsApp. Finalizando a conexão...");
      await this.flushCreds().catch((error) => {
        this.logger.warning(`Não consegui salvar imediatamente a nova sessão: ${this.getErrorMessage(error)}`);
      });
    }

    if (connection === "open") {
      const openedSocket = this.sock;
      const closedBeforeReconnect = this.grupoJaFechouDepoisDoInicio;
      const cycleBeforeReconnect = this.sendCycleId;
      const current = () => !this.stopping && connectionId === this.activeConnectionId && this.sock === openedSocket;
      this.authWasRegistered = true;
      this.unknownDisconnects = 0;
      this.reconnectAttempts = 0;
      this.recordSocketResponse();
      this.clearQrCode(false);
      this.setStatus("connected");
      this.startHealthCheck();
      this.addStatusEvent("connected", "WhatsApp conectado.");
      this.logger.success("WhatsApp conectado.");
      if (this.selectedWhatsAppVersion) {
        void getWhatsAppVersionResolver((message) => this.logger.info(message)).markAccepted(this.selectedWhatsAppVersion.version).catch((error) => {
          this.logger.warning(`Não foi possível registrar a versão aceita pelo WhatsApp: ${this.getErrorMessage(error)}`);
        });
      }

      try {
        this.reportPendingDispatchesAfterBoot();
        const armedGroup = this.monitoringEnabled && this.getActiveMonitoringGroup().jid;
        // Recover the armed target first. Listing every chat can stall or fail
        // on reconnect and must not disable an already configured target.
        if (armedGroup) {
          this.prepareSendPlan();
        } else {
          await this.loadGroups();
          if (!current()) return;
          await this.resolveConfiguredGroup();
          if (!current()) return;
        }
        const reconnectWarmup = this.startWarmKeepAlive("reconexão");
        if (this.monitoringEnabled) {
          await this.captureInitialGroupState();
          if (!current() || !this.monitoringEnabled) return;
          if (this.groupState !== "open") {
            await this.waitForInitialInternalWarmup(reconnectWarmup);
          }
          if (!current() || !this.monitoringEnabled) return;
          this.logger.success("Monitoramento restaurado após reconexão.");
          const recoveryHandled = await this.resumeOcrDispatchAfterReconnect();
          if (!current() || !this.monitoringEnabled) return;
          // Reconnecting to an already open chat is not a new opening for
          // manual codes. Only resume a known close that hasn't fired yet.
          if (!recoveryHandled && (this.preparedTargetDispatchMode === "ocr"
            || (closedBeforeReconnect && this.sendCycleId === cycleBeforeReconnect))) {
            this.dispatchIfGroupAlreadyOpen("reconexão");
          }
        }
        if (armedGroup && !this.groups.length && !this.activeSendCycle) {
          void this.loadGroups().catch(error => {
            if (current()) this.logger.warning(`Lista de grupos indisponível. Monitoramento mantido no grupo salvo. ${this.getErrorMessage(error)}`);
          });
        }
        this.logger.info("Aguardando abertura do grupo.");
      } catch (error) {
        if (!current()) return;
        this.error = this.getErrorMessage(error);
        this.setStatus("error");
        this.logger.error(this.error);
      }
    }

    if (connection === "close") {
      const closedSocket = this.sock;
      this.removeSocketActivityListener?.();
      this.removeSocketActivityListener = undefined;
      const interruptedCycleId = this.activeSendCycleId;
      // A disconnect while waiting for priority has consumed the opening
      // latch but has not submitted anything to WhatsApp. Release the old
      // lane so the next connection does not wait for a stale grant.
      const beforeRelay = this.monitoringEnabled && this.monitoringMode === "target"
        && interruptedCycleId !== undefined && interruptedCycleId === this.sendCycleId
        && this.activeSignalProfileTimeline && !this.activeSignalProfileTimeline.firstRelayCalledAt
        && !this.hasUnresolvedRelay(interruptedCycleId);
      if (beforeRelay && this.activeSendTrigger === "automatic" && this.preparedTargetDispatchMode === "manual") {
        this.grupoJaFechouDepoisDoInicio = true;
        this.sendCycleId++;
        this.logger.warning("Conexão interrompida antes do envio. Códigos guardados. Vou conferir a abertura ao reconectar.");
      }
      if (
        this.monitoringEnabled &&
        this.monitoringMode === "target" &&
        this.preparedTargetDispatchMode === "ocr" &&
        this.pendingOcrMessages.length &&
        !this.hasUnresolvedRelay(interruptedCycleId) &&
        (!interruptedCycleId || (this.acceptedMessageCountByCycle.get(interruptedCycleId) || 0) === 0)
      ) {
        this.deferOcrDispatchUntilReconnect(
          this.activeSendTrigger === "manual" ? "manual" : this.activeSendTrigger === "automatic" ? "automatic" : this.pendingOcrDispatchTrigger,
          interruptedCycleId
        );
        if (interruptedCycleId && interruptedCycleId === this.sendCycleId) this.sendCycleId += 1;
      }
      if (beforeRelay && interruptedCycleId !== this.sendCycleId) {
        this.markQueuedDispatchAbandoned(interruptedCycleId, "Conexão interrompida antes da primeira tentativa.");
        this.releaseUnsentCycleOnClose();
      }
      this.sock = undefined;
      this.invalidateInternalWarmState(true);
      this.groupMetadataCache.clear();
      this.groupStateRevision++;
      this.groupState = "unknown";
      this.pendingOcrOpeningContext = undefined;
      this.clearQrCode(false);
      this.clearHealthCheckTimer();
      this.clearWarmKeepAliveTimer();
      this.disposeSocket(closedSocket);
      await this.closePreparedSenderKeys();
      await this.flushCreds().catch((error) => {
        this.logger.warning(`Falha ao persistir sessão ao fechar o socket: ${this.getErrorMessage(error)}`);
      });
      if (this.stopping || connectionId !== this.activeConnectionId || this.sock) return;

      const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
      const errorMessage = this.getErrorMessage(lastDisconnect?.error);
      const disconnectDescription = this.getDisconnectDescription(statusCode, errorMessage);
      this.logger.warning(`Conexão fechada. Código: ${statusCode || "sem código"} | Erro: ${errorMessage}`);
      this.addStatusEvent("disconnected", `Conexão fechada: ${statusCode || "sem código"} ${errorMessage}`);

      if (this.isFatalRuntimeError(errorMessage)) {
        this.error = `Erro interno ao iniciar WhatsApp: ${errorMessage}`;
        this.setStatus("error");
        this.logger.error(this.error);
        return;
      }

      if (statusCode === 405) {
        if (this.selectedWhatsAppVersion) {
          try {
            await getWhatsAppVersionResolver((message) => this.logger.info(message)).markRejected(this.selectedWhatsAppVersion.version, "405");
          } catch (error) {
            this.logger.warning(`Não foi possível invalidar a versão rejeitada no cache: ${this.getErrorMessage(error)}`);
          }
        }
        this.logger.warning(
          `WhatsApp recusou a negociação da conexão (código 405)${this.selectedWhatsAppVersion ? ` com a versão ${this.selectedWhatsAppVersion.version.join(".")}` : ""}. ` +
          "A versão foi marcada como rejeitada. A sessão foi preservada e o bot buscará outra revisão automaticamente."
        );
        this.addStatusEvent("reconnecting", "WhatsApp recusou a versão atual (405). Buscando outra versão automaticamente.");
        // A next attempt re-runs the resolver. It avoids the rejected cache
        // entry and remains bounded by BOT_MAX_RECONNECT_ATTEMPTS.
        this.scheduleReconnect(false);
        return;
      }

      if (this.isRestartRequired(statusCode, errorMessage)) {
        this.reconnectAttempts = 0;
        this.unknownDisconnects = 0;
        this.logger.info("WhatsApp solicitou reinício da conexão. Credenciais preservadas; reconectando agora.");
        this.addStatusEvent("reconnecting", "WhatsApp solicitou reinício. Reconectando automaticamente.");
        this.scheduleReconnect(true);
        return;
      }

      if (this.isConnectionConflict(statusCode, errorMessage)) {
        this.logger.warning("Conflito de socket detectado. Sessão preservada; encerrando a conexão antiga antes de tentar novamente.");
        this.addStatusEvent("reconnecting", "Conflito de conexão resolvido sem apagar a sessão.");
        this.scheduleReconnect(false);
        return;
      }

      if (this.isQrRefAttemptLimit(statusCode, errorMessage)) {
        this.qrRefAttemptResets += 1;
        if (this.authWasRegistered) {
          this.logger.warning(
            "WhatsApp reported QR expiry for a previously paired account. " +
            "Preservei as credenciais e vou reconectar sem exigir novo QR."
          );
          this.addStatusEvent("reconnecting", "Paired session preserved after QR expiry notice.");
          this.scheduleReconnect(false);
          return;
        }
        this.logger.warning(
          `QR Code expirou antes da leitura (${this.qrRefAttemptResets}x). Limpando tentativa parcial e gerando um QR novo.`
        );
        this.addStatusEvent("reconnecting", "QR Code expirou. Gerando um novo QR Code automaticamente.");
        this.resetPartialQrAuth();
        this.scheduleReconnect(true);
        return;
      }

      if (this.isInvalidSession(statusCode, errorMessage)) {
        if (this.isExplicitLogout(statusCode, errorMessage) && this.autoClearInvalidSession && !this.clearedInvalidSessionInCurrentRun) {
          this.clearedInvalidSessionInCurrentRun = true;
          this.logger.warning(
            `Sessão inválida ou logout detectado (${statusCode || "sem código"}). Limpando auth_info e gerando QR novo.`
          );
          this.removeAuthDir();
          this.reconnectAttempts = 0;
          this.unknownDisconnects = 0;
          this.clearQrCode();
          this.scheduleReconnect(true);
          return;
        }

        if (!this.isExplicitLogout(statusCode, errorMessage)) {
          this.logger.error("WhatsApp rejeitou a sessao sem confirmar logout. Credenciais preservadas para evitar QR por erro transitorio.");
          this.failConnectionWithoutReconnect(
            `O WhatsApp rejeitou a sessao (${statusCode || "sem codigo"}), sem confirmar logout. As credenciais foram preservadas; tente reconectar antes de limpar a sessao.`
          );
          return;
        }

        this.failConnectionWithoutReconnect(
          `Sessão inválida ou logout detectado (${statusCode || "sem código"}). Parei para evitar loop de reconexão. Use Limpar sessão para gerar um novo QR Code.`
        );
        return;
      }

      if (!statusCode) {
        this.unknownDisconnects += 1;
        if (this.hasAuthSession() && !this.qrReceivedInCurrentConnection && this.unknownDisconnects % 3 === 0) {
          this.logger.warning(
            `A conexão fechou ${this.unknownDisconnects}x sem informar um motivo. ` +
            "A sessão foi preservada e o bot continuará tentando reconectar automaticamente."
          );
        }
      }

      this.logger.warning(`WhatsApp desconectado. ${disconnectDescription}.`);
      this.scheduleReconnect(false);
    }
  }

  private failConnectionWithoutReconnect(message: string) {
    this.clearReconnectTimer();
    this.clearHealthCheckTimer();
    this.clearWarmKeepAliveTimer();
    this.reconnectAttempts = Math.max(this.reconnectAttempts, MAX_RECONNECT_ATTEMPTS);
    this.error = message;
    this.setStatus("error");
    this.logger.error(message);
  }

  private async resolveConfiguredGroup() {
    const config = this.configStore.load();
    const group = await this.resolveConfiguredTargetGroup(config);

    if (!group.jid) {
      this.logger.warning("Nenhum grupo configurado. Informe o nome ou ID na interface.");
      return;
    }

    const nextConfig: BotConfig = this.configStore.save({
      grupoAlvoJid: group.jid,
      grupoAlvoNome: group.name
    });

    await this.refreshGroupMetadata(nextConfig.grupoAlvoJid);
    this.prepareSendPlan();

    this.logger.success(`Grupo configurado: ${nextConfig.grupoAlvoNome}`);
  }

  private async resolveConfiguredTargetGroup(config: BotConfig) {
    if (config.grupoAlvoJid && this.groupMetadataCache.has(config.grupoAlvoJid)) {
      const metadata = this.groupMetadataCache.get(config.grupoAlvoJid);
      return {
        jid: config.grupoAlvoJid,
        name: String(metadata?.subject || config.grupoAlvoNome || "Grupo salvo")
      };
    }

    if (config.grupoAlvoNome) {
      const wanted = normalizarTexto(config.grupoAlvoNome);
      const foundByName = this.groups.find((group) => normalizarTexto(group.name) === wanted);

      if (foundByName) {
        this.logger.info("Grupo salvo por ID não foi encontrado. Revalidando pelo nome do grupo.");
        return {
          jid: foundByName.id,
          name: foundByName.name
        };
      }
    }

    if (config.grupoAlvoJid) {
      this.logger.warning(
        "O ID do grupo salvo não apareceu na lista atual do WhatsApp. Atualize a lista e salve o grupo novamente."
      );
      return {
        jid: "",
        name: config.grupoAlvoNome
      };
    }

    return resolveGroup(this.sock, {
      jid: config.grupoAlvoJid,
      name: config.grupoAlvoNome
    });
  }

  private async loadGroups() {
    const socket = this.sock;
    const grupos = await this.withTimeout<any>(socket.groupFetchAllParticipating(), SOCKET_QUERY_TIMEOUT_MS, "Tempo esgotado ao listar grupos.");
    if (socket !== this.sock || this.stopping) return;
    const listaGrupos = (Object.values(grupos) as any[])
      .map((grupo) => ({
        id: String(grupo.id || ""),
        name: String(grupo.subject || "Grupo sem nome")
      }))
      .filter((grupo) => grupo.id)
      .sort((a, b) => normalizarTexto(a.name).localeCompare(normalizarTexto(b.name)));

    this.groups = listaGrupos;

    for (const grupo of Object.values(grupos) as any[]) {
      if (grupo?.id) {
        this.groupMetadataCache.set(grupo.id, grupo);
      }
    }

    this.logger.success(`${this.groups.length} grupos carregados do WhatsApp.`);
  }

  private async captureInitialGroupState(freshArm = false): Promise<void> {
    if (freshArm) {
      // Never reuse a close observed during a previous arm or in another group.
      this.grupoJaFechouDepoisDoInicio = false;
      this.groupState = "unknown";
    }
    try {
      const revision = this.groupStateRevision;
      const socket = this.sock;
      const cycleId = this.sendCycleId;
      const config = this.configStore.load();
      const activeGroup = this.getActiveMonitoringGroup(config);
      if (!activeGroup.jid || !this.sock) return;

      const metadata = await this.refreshGroupMetadata(activeGroup.jid);
      if (!metadata) return;
      this.lastFullMetadataWarmAt = Date.now();

      // startWarmKeepAlive already handles presence and crypto. Waiting for
      // them here can lose the opening while the listener is still disarmed.
      if (socket !== this.sock || revision !== this.groupStateRevision || cycleId !== this.sendCycleId
        || this.getActiveMonitoringGroup().jid !== activeGroup.jid) return;

      if (typeof metadata.announce !== "boolean") return;
      const isGroupClosed = metadata.announce;
      this.groupState = isGroupClosed ? "closed" : "open";
      
      if (isGroupClosed) {
        this.estadoInicialDoGrupoCapturado = true;
        this.grupoJaFechouDepoisDoInicio = true;
        this.logger.info(`📌 Estado inicial do ${activeGroup.label}: FECHADO. Aguardando abertura...`);
      } else {
        this.estadoInicialDoGrupoCapturado = true;
        this.grupoJaFechouDepoisDoInicio = false;
        this.logger.info(`📌 Estado inicial do ${activeGroup.label}: ABERTO. Aguardando fechamento e reabertura...`);
      }
    } catch (error) {
      this.logger.warning(`Não foi possível capturar estado inicial do grupo: ${this.getErrorMessage(error)}`);
    }
  }

  private dispatchIfGroupAlreadyOpen(reason: "armado" | "reconexão") {
    if (!this.monitoringEnabled || this.monitoringMode !== "target" || this.groupState !== "open") return false;
    if (reason === "armado") {
      // Ao iniciar o automático com o grupo já aberto, aguarda um ciclo novo.
      // Isso evita entrar em uma abertura que começou antes de o bot ser armado.
      this.grupoJaFechouDepoisDoInicio = false;
      this.logger.info("Grupo já estava aberto ao armar o bot. Aguardando fechar e abrir novamente para enviar automaticamente.");
      return false;
    }
    if (this.preparedTargetDispatchMode === "ocr" && !this.pendingOcrMessages.length) {
      this.logger.info(`Grupo já está aberto após ${reason}. O bot imagem enviará assim que uma rota segura estiver pronta.`);
      return false;
    }

    if (this.preparedTargetDispatchMode === "ocr") {
      return this.dispatchPendingOcrOnOpening("already_open", Date.now());
    }

    if (this.activeSendCycle) return false;
    const cycleId = ++this.sendCycleId;
    const dispatched = this.enviarMensagensRapidas(cycleId, "automatic", Date.now(), "already_open");
    if (dispatched) {
      this.grupoJaFechouDepoisDoInicio = false;
      this.logger.success(`Grupo já estava aberto após ${reason}: disparo imediato acionado.`);
    }
    return dispatched;
  }

  private scheduleReconnect(forceNewQr: boolean) {
    this.clearReconnectTimer();
    if (this.stopping) return;

    if (MAX_RECONNECT_ATTEMPTS > 0 && this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      this.clearReconnectTimer();
      this.clearHealthCheckTimer();
      this.clearWarmKeepAliveTimer();
      this.error =
        "Limite de reconexão atingido. A internet pode estar instável ou a sessão pode estar inválida. Use Limpar sessão para gerar um novo QR Code.";
      this.setStatus("error");
      this.logger.error(this.error);
      return;
    }

    this.reconnectAttempts += 1;
    this.setStatus("reconnecting");
    this.addStatusEvent(
      "reconnecting",
      MAX_RECONNECT_ATTEMPTS > 0
        ? `Tentativa de reconexão ${this.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS}.`
        : `Tentativa de reconexão ${this.reconnectAttempts}.`
    );
    const exponentialDelay = Math.min(
      MAX_RECONNECT_DELAY_MS,
      RECONNECT_DELAY_MS * (2 ** Math.max(0, this.reconnectAttempts - 1))
    );
    const jitter = 0.8 + Math.random() * 0.4;
    const backoffMs = Math.round(exponentialDelay * jitter);
    this.logger.info(
      `Próxima tentativa de reconexão em ${Math.round(backoffMs / 1000)}s${forceNewQr ? " (novo QR)" : ""}.`
    );
    this.reconnectTimer = setTimeout(() => {
      if (this.stopping) return;
      this.connect().catch((error) => {
        if (this.stopping) return;
        this.error = this.getErrorMessage(error);
        this.logger.warning(`Reconexão falhou: ${this.error}`);
        this.scheduleReconnect(false);
      });
    }, backoffMs);
  }

  private releaseUnsentCycleOnClose() {
    if (this.hasUnresolvedRelay(this.activeSendCycleId)) return;
    if (this.activeSendCycle && this.activeSignalProfileTimeline
      && !this.activeSignalProfileTimeline.acceptedMessages?.length && !this.activeSignalProfileTimeline.unconfirmedMessages?.length
      && this.preparedTargetDispatchMode === "ocr" && this.pendingOcrMessages.length && this.ocrRouteSelection.dispatchState === "sending") {
      this.ocrRouteSelection = {
        ...this.ocrRouteSelection,
        dispatchState: "waiting",
        message: "O grupo fechou antes do envio. Rotas guardadas para a próxima abertura."
      };
      this.rememberCurrentOcrAnalysis();
      this.logger.info("[IA] O grupo fechou sem aceitar o envio. Rotas mantidas em espera.");
      this.emitSnapshot();
    }
    this.activeSendCycle = undefined;
    this.activeSendCycleId = undefined;
    this.activeSendTrigger = undefined;
    this.criticalDispatchInProgress = false;
  }

  private handleGroupsUpdate(updates: any[], connectionId: number, eventReceivedAt = Date.now(), signal: OpeningSignal = "group_update") {
    if (connectionId !== this.activeConnectionId) return;
    if (!this.monitoringEnabled) return;

    const activeGroup = {
      jid: this.preparedTargetJid,
      label: this.monitoringMode === "test" ? "grupo de teste" : "grupo alvo"
    };
    if (!activeGroup.jid) return;

    // WhatsApp can batch several transitions. Record a close for the manual
    // cycle, but only the final permission for this group can release a send.
    let closed: boolean | undefined;
    let sawClose = false;
    for (const update of updates) {
      if (update?.id !== activeGroup.jid || typeof update.announce !== "boolean") continue;
      closed = update.announce;
      if (closed) sawClose = true;
    }
    if (closed === undefined) return;
    this.groupStateRevision++;
    const cached = this.groupMetadataCache.get(activeGroup.jid);
    if (cached) this.groupMetadataCache.set(activeGroup.jid, { ...cached, announce: closed });
    this.groupState = closed ? "closed" : "open";
    if (sawClose) {
      this.pendingOcrOpeningContext = undefined;
      this.grupoJaFechouDepoisDoInicio = true;
      this.sendCycleId += 1;
      // Cancel unstarted jobs but don't reopen the lane while an earlier
      // message may still receive its ACK.
      this.releaseUnsentCycleOnClose();
      if (closed) {
        this.logger.info(`🔒 ${activeGroup.label} FECHADO. Bot armado para próxima abertura.`);
        this.prepareSendPlan();
        this.scheduleClosingWarmup();
        this.logger.info("Plano de disparo preparado em memória para a próxima abertura.");
        return;
      }
    }

    this.lastOpeningSignalAt = eventReceivedAt;
    // Keep the close latch until an outstanding relay is resolved. A late
    // rejection can then use the new opening, but a receipt must win.
    if (this.activeSendCycle && this.hasUnresolvedRelay(this.activeSendCycleId)) return;
    if (this.monitoringMode === "target" && this.preparedTargetDispatchMode === "ocr") {
      if (this.pendingOcrMessages.length || this.hasQueuedRouteImageWork()) {
        this.dispatchPendingOcrOnOpening("group_update", eventReceivedAt);
      } else {
        this.grupoJaFechouDepoisDoInicio = false;
        this.logger.info("Grupo abriu, mas o bot imagem ainda não tem rota segura lida da foto. Nenhuma mensagem enviada.");
      }
      return;
    }
    if (!this.grupoJaFechouDepoisDoInicio) {
      this.logger.info(`⚠️ ${activeGroup.label} já estava aberto desde o início. Aguardando próximo ciclo de fechamento e reabertura...`);
      return;
    }
    if (this.sock?.ws?.isOpen === false) return;
    const cycleId = ++this.sendCycleId;
    this.grupoJaFechouDepoisDoInicio = false;
    const started = this.enviarMensagensRapidas(cycleId, this.monitoringMode === "test" ? "warmup" : "automatic", eventReceivedAt, signal);
    if (started) this.logger.info(`⚡ ${activeGroup.label} ABRIU! Disparo acionado.`);
  }

  // A fresh group read can replace a lost event. Never treat an open group
  // by itself as a transition, or reuse a result from an earlier arm.
  private applyManualGroupPermission(jid: string, metadata: any, signal: OpeningSignal, eventReceivedAt: number) {
    if (!this.monitoringEnabled || this.monitoringMode !== "target" || this.preparedTargetDispatchMode !== "manual"
      || this.status !== "connected" || !this.sock || this.sock.ws?.isOpen === false || this.stopping
      || this.activeSendCycle || this.preparedTargetJid !== jid || metadata?.id !== jid
      || typeof metadata.announce !== "boolean" || this.getActiveMonitoringGroup().jid !== jid) return;
    if (metadata.announce) {
      if (this.groupState !== "closed" || !this.grupoJaFechouDepoisDoInicio) {
        this.handleGroupsUpdate([{ id: jid, announce: true }], this.activeConnectionId, eventReceivedAt);
      }
      return;
    }
    if (!this.grupoJaFechouDepoisDoInicio || !this.preparedMessages.length) return;
    if (!this.updateMembershipFromMetadata(jid, metadata)) return;
    this.handleGroupsUpdate([{ id: jid, announce: false }], this.activeConnectionId, eventReceivedAt, signal);
  }

  private async checkManualGroupNotice(jid: string, signal: OpeningSignal, eventReceivedAt: number) {
    const cycle = this.sendCycleId, revision = this.groupStateRevision, socket = this.sock;
    const operation = this.monitoringOperation, connection = this.activeConnectionId;
    if (this.activeSendCycle || !socket || socket.ws?.isOpen === false) return;
    try {
      const metadata = await this.refreshGroupMetadata(jid);
      if (connection !== this.activeConnectionId || socket !== this.sock || cycle !== this.sendCycleId
        || revision !== this.groupStateRevision || operation !== this.monitoringOperation) return;
      this.applyManualGroupPermission(jid, metadata, signal, eventReceivedAt);
    } catch {
      this.logger.warning("Não consegui confirmar a permissão do grupo. Códigos guardados para a próxima verificação.");
    }
  }

  private handleGroupParticipantsUpdate(update: any, connectionId: number) {
    if (connectionId !== this.activeConnectionId) return;
    const groupJid = String(update?.id || "");
    if (!groupJid || groupJid !== this.preparedTargetJid) return;
    this.warmGeneration++;
    this.preparedSenderKeys?.invalidate(groupJid);

    this.groupMetadataCache.delete(groupJid);
    this.warmedGroupParticipantSignature = "";
    this.lastDeviceListRefreshAt = 0;
    this.nextDeviceAttemptAt = 0;
    this.lastGroupCryptoWarmAt = 0;
    this.warmedGroupDeviceCount = 0;
    this.warmedGroupDeviceJids = [];
    this.lastSenderKeyWarmAt = 0;
    this.invalidateInternalWarmState();

    if (this.criticalDispatchInProgress || !this.sock) return;

    this.deferSecondarySocketTask(() => {
      void this.runWarmKeepAlive("timer");
    });
  }

  private async handleMessages(messages: any[], connectionId: number, eventReceivedAt = Date.now()) {
    if (connectionId !== this.activeConnectionId) return;
    // Revocations remain relevant after sending has stopped, including in a
    // previous target group. Keep their audit work outside the relay path.
    this.deferSecondarySocketTask(() => {
      if (connectionId !== this.activeConnectionId) return;
      for (const msg of messages || []) this.handleDeletedMessageNotice(msg);
    });
    if (!this.monitoringEnabled) {
      this.scheduleReactionProcessing(messages);
      return;
    }

    const activeGroup = {
      jid: this.preparedTargetJid,
      label: this.monitoringMode === "test" ? "grupo de teste" : "grupo alvo"
    };
    if (!activeGroup.jid) {
      this.scheduleReactionProcessing(messages);
      return;
    }
    // Register every image before acting on an opening caption or notice.
    // Otherwise an early return on the first message drops the rest of an album.
    const imageMode = this.monitoringMode === "target" && this.preparedTargetDispatchMode === "ocr";
    const isOld = (msg: any) => this.armedAt && msg?.messageTimestamp
      && this.getMessageTimestampMs(msg) < Math.floor(this.armedAt / 1000) * 1000;
    if (imageMode) {
      let openingNotice = false;
      for (const msg of messages || []) {
        if (msg?.key?.remoteJid !== activeGroup.jid || isOld(msg)) continue;
        // A system notice can arrive without groups.update. Treat it only
        // as a hint and check the current permission after queuing all photos.
        if (msg.messageStubType === (proto?.WebMessageInfo?.StubType?.GROUP_CHANGE_ANNOUNCE ?? 26)) {
          const permission = msg.messageStubParameters?.[0];
          openingNotice = permission === "off" || permission === "false";
          continue;
        }
        if (!msg.message && msg.key.id) {
          this.pendingMediaIds.add(msg.key.id);
          if (this.pendingMediaIds.size > 100) this.pendingMediaIds.delete(this.pendingMediaIds.values().next().value!);
          continue;
        }
        const content = unwrapWhatsAppMessageContent(msg.message);
        if (isWhatsAppImageContent(content)) this.scheduleRouteImageProcessing({ ...msg, message: content }, activeGroup.jid);
      }
      if (openingNotice && this.groupState !== "open") {
        this.dispatchPendingOcrOnOpening("metadata_check", eventReceivedAt);
        this.scheduleReactionProcessing(messages);
        return;
      }
    }
    for (const msg of messages || []) {
      if (msg?.key?.remoteJid !== activeGroup.jid || isOld(msg)) continue;
      if (!imageMode && this.monitoringMode === "target"
        && msg.messageStubType === (proto?.WebMessageInfo?.StubType?.GROUP_CHANGE_ANNOUNCE ?? 26)) {
        this.scheduleReactionProcessing(messages);
        await this.checkManualGroupNotice(activeGroup.jid, "metadata_check", eventReceivedAt);
        return;
      }
      if (!msg.message) continue;
      const content = unwrapWhatsAppMessageContent(msg.message);

      const texto =
        content.conversation ||
        content.extendedTextMessage?.text ||
        content.imageMessage?.caption ||
        content.documentMessage?.caption ||
        content.videoMessage?.caption ||
        "";

      if (!texto) {
        continue;
      }

      const textoNormalizado = normalizarTexto(texto);

      const detectouAbertura = OPENING_TRIGGER_WORDS.some((palavra) => textoNormalizado.includes(palavra));

      if (detectouAbertura) {
        this.scheduleReactionProcessing(messages);
        if (imageMode) {
          // A caption such as "ainda não abriu" cannot grant permission.
          this.dispatchPendingOcrOnOpening("opening_message", eventReceivedAt);
          return;
        }
        if (this.sock?.ws?.isOpen === false || !this.grupoJaFechouDepoisDoInicio) {
          this.logger.info(
            "Palavra de abertura detectada, mas o grupo ainda não fechou após o bot iniciar. Nenhuma mensagem enviada."
          );
          return;
        }

        // Text can be a false positive ("ainda não abriu"). Only this fallback
        // waits on metadata. An official opening always takes the fast path.
        if (this.monitoringMode === "target") {
          await this.checkManualGroupNotice(activeGroup.jid, "opening_message", eventReceivedAt);
          return;
        }
        this.groupStateRevision++;
        this.lastOpeningSignalAt = eventReceivedAt;
        this.groupState = "open";
        const cycleId = ++this.sendCycleId;
        this.grupoJaFechouDepoisDoInicio = false;
        this.enviarMensagensRapidas(cycleId, this.monitoringMode === "test" ? "warmup" : "automatic", eventReceivedAt, "opening_message");
        this.logger.info("Abertura confirmada após aviso por texto. Disparo acionado.");
        return;
      }

    }

    this.scheduleReactionProcessing(messages);
  }

  private scheduleReactionProcessing(messages: any[]) {
    const reactions = (messages || []).filter((msg) => msg?.message?.reactionMessage);
    if (!reactions.length) return;

    this.pendingReactionBatch = [...(this.pendingReactionBatch || []), ...reactions].slice(-100);
    if (this.reactionProcessingScheduled) return;

    this.reactionProcessingScheduled = true;
    setTimeout(() => {
      const batch = this.pendingReactionBatch || [];
      this.pendingReactionBatch = undefined;
      this.reactionProcessingScheduled = false;

      if (this.criticalDispatchInProgress) {
        this.scheduleReactionProcessing(batch);
        return;
      }

      void this.handleReactions(batch).catch((error) => {
        this.logger.warning(`Reações processadas fora do caminho crítico falharam: ${this.getErrorMessage(error)}`);
      });
    }, this.criticalDispatchInProgress ? 3000 : this.monitoringEnabled ? 5000 : 0);
  }

  private scheduleRouteImageProcessing(msg: any, groupJid: string) {
    if (this.preparedTargetDispatchMode !== "ocr" || !this.monitoringEnabled || this.activeSendCycle) return;
    const messageId = String(msg?.key?.id || "");
    this.pendingMediaIds.delete(messageId);
    if (!messageId || this.processingImageIds.has(messageId)
      || this.ocrImageCandidateBatches.some((item) => item.messageIds.includes(messageId))) return;
    if (this.pendingOcrMessages.length && this.pendingOcrDispatchTrigger === "manual") {
      this.logger.info("[IA] Foto recebida após a confirmação manual. Mantive as rotas escolhidas pelo cliente.");
      return;
    }
    this.processingImageIds.add(messageId);
    this.pendingRouteImageBatch.push({ msg, groupJid, messageId });
    this.logger.info(`[IA] Imagem recebida no grupo alvo (${messageId}).`);
    if (!this.routeImageBatchProcessing) {
      this.showImageProgress(messageId, "queued", 1, this.pendingRouteImageBatch.length, "Foto na fila de análise.");
      this.schedulePendingRouteImageBatch();
    }
  }

  private showImageProgress(messageId: string, stage: NonNullable<OcrRouteSelectionState["progress"]>["stage"], current: number, total: number, message: string) {
    const prior = this.ocrRouteSelection;
    const base = prior.options.length ? prior : {
      analysisId: `${this.clientEmail}:${messageId}`, options: [], processedAt: new Date().toISOString()
    };
    this.ocrRouteSelection = {
      ...base, status: "analyzing", progress: { stage, current, total }, message,
      estimatedDurationSeconds: this.estimateOcrAnalysisSeconds()
    };
    this.emitSnapshot();
  }

  private cancelPendingRouteImageBatch() {
    if (this.routeImageBatchTimer) clearTimeout(this.routeImageBatchTimer);
    this.routeImageBatchTimer = undefined;
    this.routeImageAbort.abort();
    this.routeImageAbort = new AbortController();
    this.processingImageIds.clear();
    this.pendingMediaIds.clear();
    this.pendingRouteImageBatch = [];
    this.latestRouteImageSequence += 1;
    this.ocrImageCandidateBatches = [];
    this.pendingOcrOpeningContext = undefined;
    if (this.ocrRouteSelection.status === "analyzing") {
      this.ocrRouteSelection = {
        status: "error", options: [], analysisId: this.ocrRouteSelection.analysisId,
        processedAt: new Date().toISOString(), message: "Leitura interrompida porque o bot ou as preferências mudaram."
      };
    }
  }

  private schedulePendingRouteImageBatch(delay = ROUTE_IMAGE_BATCH_QUIET_MS) {
    if (!this.monitoringEnabled || this.routeImageBatchTimer || this.routeImageBatchProcessing || !this.pendingRouteImageBatch.length) return;
    this.routeImageBatchTimer = setTimeout(() => {
      this.routeImageBatchTimer = undefined;
      if (!this.monitoringEnabled || !this.pendingRouteImageBatch.length) return;
      if (!this.canProcessRouteImageBatch()) {
        if (this.ocrRouteSelection.progress?.stage !== "reconnecting") {
          this.showImageProgress(this.pendingRouteImageBatch[0].messageId, "reconnecting", 1, this.pendingRouteImageBatch.length,
            "Aguardando o WhatsApp reconectar para baixar as fotos.");
        }
        this.schedulePendingRouteImageBatch(ROUTE_IMAGE_RECONNECT_WAIT_MS);
        return;
      }
      if (this.activeSendCycle) { this.schedulePendingRouteImageBatch(); return; }
      const batch = this.pendingRouteImageBatch.splice(0, ROUTE_IMAGE_BATCH_MAX);
      const sequence = this.latestRouteImageSequence;
      this.routeImageBatchProcessing = true;
      this.logger.info(`[ROMANEIO] ${batch.length} imagem(ns) encaminhada(s) para análise.`);
      void this.processRouteImageBatch(batch, sequence)
        .finally(() => this.finishRouteImageBatch(batch, sequence))
        .catch((error) => this.logger.warning(`Falha ao concluir análise da imagem: ${this.getErrorMessage(error)}`));
    }, this.criticalDispatchInProgress ? 3000 : delay);
    if (delay === ROUTE_IMAGE_RECONNECT_WAIT_MS) this.routeImageBatchTimer.unref?.();
  }

  private canProcessRouteImageBatch() {
    return this.monitoringEnabled && this.status === "connected" && Boolean(this.sock) && this.sock?.ws?.isOpen !== false;
  }

  private finishRouteImageBatch(batch: Array<{ msg: any; groupJid: string; messageId: string }>, sequence = this.latestRouteImageSequence) {
    this.routeImageBatchProcessing = false;
    if (sequence === this.latestRouteImageSequence) {
      const queued = new Set(this.pendingRouteImageBatch.map((item) => item.messageId));
      for (const item of batch) if (!queued.has(item.messageId)) this.processingImageIds.delete(item.messageId);
    }
    if (this.pendingRouteImageBatch.length) {
      this.schedulePendingRouteImageBatch();
      return;
    }
    if (this.routeImageBatchTimer || sequence !== this.latestRouteImageSequence) return;
    this.dispatchOcrCandidatesAfterImageQueue();
  }

  private hasQueuedRouteImageWork() {
    return this.routeImageBatchProcessing || this.pendingRouteImageBatch.length > 0 || Boolean(this.routeImageBatchTimer);
  }

  private deferOcrOpeningUntilImageQueueSettles(openingSignal: OpeningSignal, eventDetectedAt: number) {
    if (!this.monitoringEnabled || this.monitoringMode !== "target" || this.preparedTargetDispatchMode !== "ocr" || !this.hasQueuedRouteImageWork()) return false;
    if (!this.pendingOcrOpeningContext || (openingSignal === "group_update" && this.pendingOcrOpeningContext.openingSignal !== "group_update")) {
      this.pendingOcrOpeningContext = { openingSignal, eventDetectedAt };
      this.logger.info(openingSignal === "group_update"
        ? "[IA] Grupo abriu durante a análise. Vou concluir as fotos em fila para escolher as melhores rotas."
        : "[IA] Aviso de abertura recebido durante a análise. Vou conferir a permissão do grupo ao concluir as fotos.");
    }
    return true;
  }

  private dispatchOcrCandidatesAfterImageQueue() {
    if (this.hasQueuedRouteImageWork() || !this.monitoringEnabled || this.monitoringMode !== "target" || this.preparedTargetDispatchMode !== "ocr") return false;
    if (!this.pendingOcrMessages.length) {
      if (this.pendingOcrOpeningContext) {
        this.pendingOcrOpeningContext = undefined;
        this.logger.info("[IA] Todas as fotos foram analisadas; não houve rota elegível para enviar.");
      }
      return false;
    }
    const context = this.pendingOcrOpeningContext;
    this.pendingOcrOpeningContext = undefined;
    // Without an opening during this batch, a cached open state may predate
    // a missed close. Never delay the official opening behind this check.
    void this.dispatchPreparedOcrIfGroupOpen(this.pendingOcrDispatchTrigger, context || { refreshState: true })
      .catch((error) => this.logger.warning(`[IA] Não consegui iniciar as rotas reunidas das imagens: ${this.getErrorMessage(error)}`));
    return true;
  }

  private rememberOcrImageCandidateBatch(
    groupJid: string,
    analysisId: string,
    messageIds: string[],
    options: OcrRouteOption[],
    source: string,
    text: string
  ) {
    const normalizedIds = [...new Set(messageIds.map((id) => String(id || "").trim()).filter(Boolean))].sort();
    if (!normalizedIds.length) return;
    const alreadyRemembered = new Set(this.ocrImageCandidateBatches.flatMap((item) => item.messageIds));
    const newIds = normalizedIds.filter((id) => !alreadyRemembered.has(id));
    if (!newIds.length) return;
    this.ocrImageCandidateBatches.push({
      groupJid,
      analysisId,
      messageIds: newIds,
      options: options.map((option) => ({ ...option, reasons: [...option.reasons] })),
      source,
      text: String(text || "").slice(0, 4000),
      addedAt: new Date().toISOString()
    });
    // Keep this bounded: only parsed route candidates and source IDs live in
    // memory, never the downloaded photo bytes.
    if (this.ocrImageCandidateBatches.length > 40) {
      const winners = new Set(this.getCombinedOcrImageOptions().map((option) => option.id));
      const discard = this.ocrImageCandidateBatches.findIndex((entry) => !entry.options.some((option) => winners.has(option.id)));
      if (discard >= 0) this.ocrImageCandidateBatches.splice(discard, 1);
    }
  }

  private getCombinedOcrImageOptions(config = this.configStore.load()): OcrRouteOption[] {
    const mode = config.ocrRouteChoiceMode || "quantity";
    const metric = config.ocrRouteChoiceMetric || "stops";
    const messageLimit = Math.max(1, Math.min(3, Number(config.ocrCageMessageLimit) || 3));
    const compareMetric = (left: OcrRouteOption, right: OcrRouteOption, preferredMetric = metric) => {
      const leftValue = preferredMetric === "packages" ? left.pacotes : left.paradas;
      const rightValue = preferredMetric === "packages" ? right.pacotes : right.paradas;
      const leftIdentified = preferredMetric === "packages" ? left.pacotesIdentificados ?? leftValue > 0 : left.paradasIdentificadas ?? leftValue > 0;
      const rightIdentified = preferredMetric === "packages" ? right.pacotesIdentificados ?? rightValue > 0 : right.paradasIdentificadas ?? rightValue > 0;
      if (leftIdentified && rightIdentified) return leftValue - rightValue;
      if (leftIdentified) return -1;
      if (rightIdentified) return 1;
      return 0;
    };
    const bestByPreference = new Map<number, OcrRouteOption>();
    for (const option of this.ocrImageCandidateBatches.flatMap((item) => item.options)) {
      if (option.manualOnly || !option.passedFilters || !Number.isInteger(option.preferenceIndex)) continue;
      const preferenceIndex = option.preferenceIndex!;
      const current = bestByPreference.get(preferenceIndex);
      const preferredMetric = mode === "preference" ? "stops" : metric;
      if (!current || compareMetric(option, current, preferredMetric) < 0) bestByPreference.set(preferenceIndex, option);
    }

    // The same cage may appear in more than one photo or match duplicate
    // configured neighborhoods. Keep one copy, favoring the highest preference.
    const bestByCage = new Map<string, OcrRouteOption>();
    for (const option of bestByPreference.values()) {
      const key = option.gaiola.trim().toUpperCase();
      const current = bestByCage.get(key);
      if (!current || (option.preferenceIndex ?? Number.MAX_SAFE_INTEGER) < (current.preferenceIndex ?? Number.MAX_SAFE_INTEGER)
        || (option.preferenceIndex === current.preferenceIndex && compareMetric(option, current, mode === "preference" ? "stops" : metric) < 0)) {
        bestByCage.set(key, option);
      }
    }
    return [...bestByCage.values()]
      .sort((left, right) => mode === "preference"
        ? (left.preferenceIndex ?? Number.MAX_SAFE_INTEGER) - (right.preferenceIndex ?? Number.MAX_SAFE_INTEGER)
        : compareMetric(left, right, metric) || (left.preferenceIndex ?? Number.MAX_SAFE_INTEGER) - (right.preferenceIndex ?? Number.MAX_SAFE_INTEGER))
      .slice(0, messageLimit)
      .map((option, index) => ({ ...option, rank: index + 1 }));
  }

  private getOcrImageCandidateSummary() {
    const messageIds = [...new Set(this.ocrImageCandidateBatches.flatMap((item) => item.messageIds))].sort();
    const sourceAnalysisIds = [...new Set(this.ocrImageCandidateBatches.map((item) => item.analysisId))];
    const analysisId = messageIds.length ? `${this.clientEmail}:${messageIds.join("+")}` : undefined;
    return {
      messageIds,
      sourceAnalysisIds,
      analysisId,
      imageCount: messageIds.length,
      text: this.ocrImageCandidateBatches.map((item) => item.text).filter(Boolean).join("\n").slice(-12000),
      source: [...new Set(this.ocrImageCandidateBatches.map((item) => item.source).filter(Boolean))].join(" + ") || "imagem"
    };
  }

  private applyCombinedOcrImageCandidates(
    config: BotConfig,
    timing: NonNullable<OcrRouteSelectionState["timing"]>,
    imagePreviewUrl: string | undefined,
    analysisMessage: string
  ) {
    const options = this.getCombinedOcrImageOptions(config);
    if (!options.length) return options;
    const summary = this.getOcrImageCandidateSummary();
    const first = options[0];
    if (first.sourceAnalysisId && this.ocrPreviewSourceId === first.sourceAnalysisId) {
      imagePreviewUrl = this.ocrRouteSelection.imagePreviewUrl || imagePreviewUrl;
    }
    this.ocrPreviewSourceId = first.sourceAnalysisId;
    this.lastOcrInsight = {
      analysisId: summary.analysisId,
      sourceAnalysisIds: summary.sourceAnalysisIds,
      source: summary.source,
      text: summary.text,
      line: options.map((option) => option.sourceLine || `${option.gaiola} ${option.bairro}`).join("\n"),
      route: first.rota,
      cidade: first.cidade,
      bairro: first.bairro,
      regiao: first.regiao,
      code: first.gaiola,
      paradas: first.paradas,
      pacotes: first.pacotes,
      confidence: first.score,
      processedAt: new Date().toISOString(),
      imagePreviewUrl,
      analysisOptions: options,
      analysisTiming: timing,
      analysisMessage,
      preparedMessages: options.map((option) => `${config.nomeEnvio} ${option.gaiola}`.trim())
    };
    this.ocrRouteSelection = {
      status: "ready",
      analysisId: summary.analysisId,
      source: summary.source,
      line: this.lastOcrInsight.line,
      detected: { rota: first.rota, bairro: first.bairro, gaiola: first.gaiola },
      options,
      imagePreviewUrl,
      timing,
      detectedRouteCount: options.length,
      processedAt: new Date().toISOString()
    };
    this.applyOcrRouteSelection(options, "automatic",
      `${options.length} rota(s) de ${summary.imageCount} imagem(ns) · ${options.map((option) => option.gaiola).join(", ")}. ${analysisMessage}`);
    if (this.pendingOcrReconnectDispatch) this.pendingOcrReconnectDispatch.analysisId = summary.analysisId;
    this.lastOcrDispatchKey = `${this.preparedTargetJid}:${summary.analysisId}:${options.map((item) => item.gaiola).join(",")}`;
    return options;
  }

  private async downloadRouteImage(message: unknown, socket: any): Promise<Buffer> {
    if (!downloadMediaMessage) throw new Error("WhatsApp ainda não está pronto para baixar mídia.");
    return downloadMediaMessage(message, "buffer", { options: { signal: AbortSignal.timeout(30_000) } }, {
      logger: P({ level: "silent" }),
      reuploadRequest: socket.updateMediaMessage
    });
  }

  private async readImageWithRecovery(imagePath: string, config: BotConfig, signal: AbortSignal, deadlineAt: number, retry: (reason: string) => void) {
    const preferences = this.getConfiguredOcrPreferences(config);
    const choose = (ocr: RouteOcrResult) => selectPreferredNeighborhoodFromOcr(ocr, preferences,
      config.ocrMaxStops, config.ocrMaxPackages, config.ocrRouteChoiceMode, config.ocrRouteChoiceMetric);
    const read = (maxReadings: number, fastFirst: boolean) => {
      const remaining = Math.min(125_000, deadlineAt - Date.now());
      const timeoutMessage = "A leitura da imagem ultrapassou o limite de tempo.";
      if (remaining <= 0) throw new ImageTimeoutError(timeoutMessage);
      return withImageDeadline(
        readRouteImageOcrWithoutBlockingSocket(imagePath, { maxReadings, fastFirst, preferCageCrop: false }),
        signal, remaining, timeoutMessage
      );
    };
    let initial: RouteOcrResult | undefined;
    try {
      initial = await read(1, true);
    } catch (error) {
      if (signal.aborted || error instanceof ImageTimeoutError) throw error;
      this.logger.warning(`[IA] A primeira leitura falhou: ${this.getErrorMessage(error)}`);
    }
    if (initial) {
      const decision = choose(initial);
      const selectedMetrics = decision.selections.map(({ detection }) => detection);
      const mixedStops = selectedMetrics.some(({ paradas }) => paradas !== undefined)
        && selectedMetrics.some(({ paradas }) => paradas === undefined);
      const mixedPackages = selectedMetrics.some(({ pacotes }) => pacotes !== undefined)
        && selectedMetrics.some(({ pacotes }) => pacotes === undefined);
      // Another ready route must not skip confirmation of a preferred O/0 cage.
      const pendingO = decision.detections.some(item => item.code.startsWith("O-") && !item.safeForAutomatic);
      if (decision.status === "selected" && decision.detection && !mixedStops && !mixedPackages && !pendingO) {
        // Only recheck regional preferences present in this image.
        const regionPending = new Set(preferences
          .filter(item => item.regiao && supportsNeighborhoodRegion(item.bairro))
          .map(item => normalizeNeighborhoodIdentity(canonicalConfiguredNeighborhood(item.bairro))));
        if (regionPending.size) {
          for (const candidate of decision.detections) {
            if (candidate.safeForAutomatic) regionPending.delete(normalizeNeighborhoodIdentity(candidate.bairro || ""));
          }
        }
        if (!regionPending.size || !findManualRouteCandidatesFromOcr(initial).some(candidate =>
          regionPending.has(normalizeNeighborhoodIdentity(canonicalConfiguredNeighborhood(candidate.bairro || ""))))) {
          return { ocr: initial, decision };
        }
      }
    }

    // Fast mode can stop at the first legible codes, even when the destinations
    // are unreadable. In that case run all treatments on the original image.
    const hasRoutes = Boolean(initial && findManualRouteCandidatesFromOcr(initial).some((route) => route.bairro));
    retry(hasRoutes ? "Conferindo bairros, regiões e quantidades." : "Primeira leitura sem rotas. Tentando outros contrastes.");
    try {
      const reinforced = await read(5, hasRoutes);
      if (!hasRoutes || findManualRouteCandidatesFromOcr(reinforced).length) {
        return { ocr: reinforced, decision: choose(reinforced) };
      }
    } catch (error) {
      if (signal.aborted || !hasRoutes) throw error;
      this.logger.warning(`[IA] Releitura indisponível: ${this.getErrorMessage(error)}. Mantive a primeira leitura.`);
    }
    return { ocr: initial!, decision: choose(initial!) };
  }

  private async processRouteImageBatch(batch: Array<{ msg: any; groupJid: string; messageId: string }>, sequence: number) {
    if (!batch.length || sequence !== this.latestRouteImageSequence) return;
    const groupJid = batch[0].groupJid;
    const config = this.configStore.load();
    const signal = this.routeImageAbort.signal;
    const preferences = this.getConfiguredOcrPreferences(config);
    const eventKey = [...new Set(batch.map((item) => item.messageId))].sort().join("+");
    const started = Date.now();
    const timing = { startedAt: new Date(started).toISOString(), downloadMs: 0, ocrMs: 0, comparisonMs: 0, totalMs: 0 };
    const current = () => !signal.aborted && sequence === this.latestRouteImageSequence && this.monitoringEnabled
      && this.preparedTargetDispatchMode === "ocr" && this.configStore.load().targetDispatchMode === "ocr";
    const report = (state: DispatchRaceEventState, key = eventKey) => this.dispatchRaceEventReporter?.({
      clientEmail: this.clientEmail, groupKey: groupJid, eventDetectedAt: started, eventKey: key, state
    });
    const groupName = this.groups.find((group) => group.id === groupJid)?.name || config.grupoAlvoNome || groupJid;
    const manualOptions = this.ocrRouteSelection.options.filter((option) => option.manualOnly);
    const previews = new Map<string, string>();
    const pendingPreviews: Promise<void>[] = [];
    let directory: string | undefined;
    let failedImages = 0;
    let lastReason = "";
    let lastText = "";
    let lastSource = "";
    let lastId = "";
    let ready = false;
    let batchResult: "failed" | "detected" | "unreadable" = "failed";
    const completedIds: string[] = [];
    report("processing");
    try {
      for (const [index, { msg, messageId }] of batch.entries()) {
        if (!current()) return;
        const analysisId = `${this.clientEmail}:${messageId}`;
        lastId = analysisId;
        const photoStart = Date.now();
        const progress = (stage: NonNullable<OcrRouteSelectionState["progress"]>["stage"], message: string) =>
          this.showImageProgress(messageId, stage, index + 1, batch.length, message);
        let step = "baixar a imagem";
        if (this.routeImageBatchProcessing && !this.canProcessRouteImageBatch()) {
          this.pendingRouteImageBatch.unshift(...batch.slice(index));
          break;
        }
        try {
          if (!config.nomeEnvio.trim()) throw new Error("Configure o nome de envio antes de analisar.");
          progress("downloading", "Baixando a foto completa do WhatsApp.");
          if (!this.sock) throw new Error("A conexão mudou antes de a leitura começar.");
          let buffer: Buffer | undefined;
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              buffer = await withImageDeadline(this.downloadRouteImage(msg, this.sock), signal, 31_000, "O download demorou demais.");
              if (!buffer?.length) throw new Error("O WhatsApp devolveu um arquivo vazio.");
              break;
            } catch (error) {
              if (!current() || attempt || (this.routeImageBatchProcessing && !this.canProcessRouteImageBatch())) throw error;
              progress("retrying", "O download falhou. Tentando baixar a foto novamente.");
              this.logger.warning(`[IA] Nova tentativa de download da foto ${messageId}.`);
              await new Promise((resolve) => setTimeout(resolve, 200));
              if (!current()) return;
            }
          }
          if (!current() || !buffer) return;
          step = "preparar a imagem";
          // Temporary files are isolated by client, even for identical WhatsApp IDs.
          directory ??= await fs.promises.mkdtemp(path.join(os.tmpdir(), "bot-route-analysis-"));
          const imagePath = path.join(directory, `${index}.jpg`);
          await fs.promises.writeFile(imagePath, buffer);
          if (!current()) return;
          const readingStart = Date.now();
          timing.downloadMs += readingStart - photoStart;
          // Preview encoding has its own input and never holds the dispatch queue.
          pendingPreviews.push(this.createRouteImagePreview(buffer).then((url) => {
            previews.set(analysisId, url);
            if (this.ocrPreviewSourceId === analysisId && !signal.aborted) {
              this.deferSecondarySocketTask(() => this.publishRouteImagePreview(analysisId, sequence, url));
            }
          }).catch(() => this.logger.warning("[IA] Prévia indisponível. A leitura usa a foto original.")));
          progress("reading", "Conferindo bairros e gaiolas na mesma linha.");
          step = "ler a imagem";
          const { ocr, decision } = await this.readImageWithRecovery(imagePath, config, signal, photoStart + 180_000, (reason) => {
            if (!current()) return;
            progress("retrying", reason);
            this.logger.info(`[IA] Releitura da foto ${messageId}. ${reason}`);
          });
          if (!current()) return;
          const comparedAt = Date.now();
          timing.ocrMs += comparedAt - readingStart;
          lastReason = decision.reason;
          lastText = ocr.text.slice(0, 1200);
          lastSource = ocr.source;
          const detected = decision.detection;
          if (decision.status === "selected" && detected) {
            const selections = (decision.selections.length ? decision.selections : [{
              preferenceIndex: decision.preferenceIndex!, detection: detected
            }]);
            const options: OcrRouteOption[] = selections.map(({ preferenceIndex, detection }, rank) => {
              const preference = preferences[preferenceIndex];
              return {
                id: `neighborhood::${analysisId}::${preferenceIndex}::${detection.code}`,
                sourceAnalysisId: analysisId, sourceLine: detection.line,
                rank: rank + 1, preferenceIndex, rota: detection.route, gaiola: detection.code,
                bairro: preference.bairro, cidade: detection.cidade,
                regiao: detection.regiao,
                distanciaKm: 0, pacotes: detection.pacotes || 0, paradas: detection.paradas || 0,
                pacotesIdentificados: detection.pacotes !== undefined, paradasIdentificadas: detection.paradas !== undefined,
                passedFilters: true,
                reasons: [`Preferência ${preferenceIndex + 1}: ${preference.bairro}`, detection.evidenceCount === 1 ? "Bairro e gaiola identificados juntos na linha da tabela." : "Bairro e gaiola conferidos na mesma linha em leituras concordantes.", detection.paradas ? `${detection.paradas} paradas identificadas após o AT.` : "", detection.pacotes ? `${detection.pacotes} pacotes identificados.` : ""].filter(Boolean),
                score: detection.confidence,
                observation: `${detection.regiao ? `Região: ${detection.regiao}. ` : ""}Selecionado diretamente da imagem, sem romaneio.`
              };
            });
            this.rememberOcrImageCandidateBatch(groupJid, analysisId, [messageId], options, ocr.source, ocr.text);
            batchResult = "detected";
            this.logger.success(`[IA] Foto ${messageId}. ${options.map((item) => item.bairro + " · " + item.gaiola).join(", ")}.`);
          } else {
            const detectedManual: OcrRouteOption[] = findManualRouteCandidatesFromOcr(ocr).slice(0, 40).map((candidate, index) => ({
              id: `manual-image::${analysisId}::${candidate.code}`,
              rank: index + 1, sourceAnalysisId: analysisId,
              rota: candidate.route || candidate.line,
              gaiola: candidate.code,
              bairro: candidate.bairro || "Destino não confirmado",
              cidade: candidate.cidade,
              regiao: candidate.regiao,
              distanciaKm: 0, pacotes: candidate.pacotes || 0, paradas: candidate.paradas || 0,
              pacotesIdentificados: candidate.pacotes !== undefined, paradasIdentificadas: candidate.paradas !== undefined,
              passedFilters: false,
              reasons: ["Rota detectada na imagem; exige confirmação manual antes do envio."],
              score: candidate.confidence,
              manualOnly: true,
              observation: candidate.line
            }));
            if (batchResult === "failed") batchResult = "unreadable";
            if (detectedManual.length) {
              for (const option of detectedManual) {
                if (manualOptions.length < 40 && !manualOptions.some((saved) => saved.gaiola === option.gaiola)) manualOptions.push(option);
              }
              this.rememberOcrImageCandidateBatch(groupJid, analysisId, [messageId], [], ocr.source, ocr.text);
            } else {
              failedImages++;
              lastReason = lastText.trim()
                ? "Encontrei texto, mas não identifiquei uma gaiola com destino. Reenvie a tabela completa e legível."
                : "Não consegui ler texto após a segunda tentativa. Reenvie a foto original como arquivo.";
            }
            this.logger.warning(`[IA] Foto ${messageId}. ${lastReason}`);
          }
          timing.comparisonMs += Date.now() - comparedAt;
        } catch (error) {
          if (!current()) return;
          if (step === "baixar a imagem" && this.routeImageBatchProcessing && !this.canProcessRouteImageBatch()) {
            this.pendingRouteImageBatch.unshift(...batch.slice(index));
            this.logger.info("[IA] Conexão interrompida durante o download. Fotos pendentes guardadas até a reconexão.");
            break;
          }
          failedImages++;
          const detail = this.getErrorMessage(error);
          lastReason = error instanceof ImageTimeoutError || !config.nomeEnvio.trim() || !this.sock
            ? detail : `Falha ao ${step}. Reenvie a foto original como arquivo.`;
          this.logger.warning(`[IA] Foto ${messageId}. Falha ao ${step}. ${detail}`);
        }
        completedIds.push(messageId);
      }
      if (!current() || !completedIds.length) return;
      timing.totalMs = Date.now() - started;
      const best = this.getCombinedOcrImageOptions(config)[0];
      // Keep one usage record per batch. An extra download or reading isn't a new analysis.
      const messageId = completedIds.sort().join("+");
      const picked = batchResult === "detected" ? best : undefined;
      this.emit("image-analysis", {
        id: `${this.clientEmail}:${messageId}`, messageId, result: batchResult, groupJid, groupName,
        analysisStartedAt: timing.startedAt, analysisFinishedAt: new Date().toISOString(),
        analysisDurationMs: timing.totalMs, route: picked?.rota,
        bairro: picked?.bairro, gaiola: picked?.gaiola, confidence: picked?.score
      });
      if (best) {
        const preview = previews.get(best.sourceAnalysisId || "");
        this.applyCombinedOcrImageCandidates(config, timing, preview,
          "Mantive as melhores rotas de todas as fotos conforme suas preferências.");
        ready = true;
      } else {
        const summary = this.getOcrImageCandidateSummary();
        const sourceId = manualOptions[0]?.sourceAnalysisId || lastId;
        const preview = previews.get(sourceId) || (this.ocrPreviewSourceId === sourceId ? this.ocrRouteSelection.imagePreviewUrl : undefined);
        this.ocrPreviewSourceId = sourceId;
        this.ocrRouteSelection = {
          status: manualOptions.length ? "ready" : "error", analysisId: summary.analysisId || lastId, options: manualOptions,
          manualLimit: Math.max(1, Math.min(3, Number(config.ocrCageMessageLimit) || 3)),
          source: lastSource, imagePreviewUrl: preview, line: lastText, timing,
          detectedRouteCount: manualOptions.length, processedAt: new Date().toISOString(),
          message: manualOptions.length
            ? `${lastReason} Detectei ${manualOptions.length} rota(s) para revisão manual.`
            : lastReason
        };
      }
      this.ocrRouteSelection.failedImages = failedImages;
      this.rememberCurrentOcrAnalysis();
      this.emitSnapshot();
      if (ready && !this.hasQueuedRouteImageWork()) await this.dispatchPreparedOcrIfGroupOpen("automatic");
    } catch (error) {
      if (!current()) return;
      const message = `Falha ao concluir a análise. ${this.getErrorMessage(error)}`;
      this.logger.warning(`[IA] ${message}`);
      this.ocrRouteSelection = { ...this.ocrRouteSelection, status: "error", progress: undefined, message };
      this.emitSnapshot();
    } finally {
      report(ready ? "ready" : "unavailable");
      const combinedKey = this.getDispatchRaceEventKey();
      if (ready && combinedKey && combinedKey !== eventKey) report("ready", combinedKey);
      if (current()) this.ocrAnalysisDurationsMs = [...this.ocrAnalysisDurationsMs, timing.totalMs].slice(-10);
      if (directory && path.dirname(directory) === path.resolve(os.tmpdir()) && path.basename(directory).startsWith("bot-route-analysis-")) {
        await fs.promises.rm(directory, { recursive: true, force: true }).catch(() => {
          this.logger.warning("Não consegui remover uma imagem temporária da análise.");
        });
      }
      if (!this.routeImageBatchProcessing) {
        await Promise.all(pendingPreviews);
        const source = this.ocrPreviewSourceId;
        if (source && previews.has(source) && current()) this.publishRouteImagePreview(source, sequence, previews.get(source)!);
      }
    }
  }

  private async createRouteImagePreview(imagePath: string | Buffer) {
    const { default: sharp } = await import("sharp");
    const preview = await sharp(imagePath).rotate().resize({ width: 960, withoutEnlargement: true })
      .jpeg({ quality: 60, mozjpeg: true }).toBuffer();
    return `data:image/jpeg;base64,${preview.toString("base64")}`;
  }

  private publishRouteImagePreview(analysisId: string, sequence: number, imagePreviewUrl: string) {
    if (this.stopping) return;
    // A slow preview belongs to its own analysis, even after another photo or
    // a confirmed send has replaced the current state. It must never alter a
    // newer analysis, nor delay the first relay while the image is encoded.
    const belongsToCurrentCombinedAnalysis = this.ocrPreviewSourceId === analysisId
      && sequence === this.latestRouteImageSequence;
    if (sequence === this.latestRouteImageSequence
      && (this.ocrRouteSelection.analysisId === analysisId || belongsToCurrentCombinedAnalysis)
      && this.ocrRouteSelection.imagePreviewUrl !== imagePreviewUrl) {
      this.ocrRouteSelection = { ...this.ocrRouteSelection, imagePreviewUrl };
      this.rememberCurrentOcrAnalysis();
    }
    if (this.lastOcrInsight && (this.lastOcrInsight.analysisId === analysisId || belongsToCurrentCombinedAnalysis)) {
      this.lastOcrInsight = { ...this.lastOcrInsight, imagePreviewUrl };
    }
    this.ocrAnalysisHistoryStore.setAnalysisPreview(analysisId, imagePreviewUrl);
    if (belongsToCurrentCombinedAnalysis && this.ocrRouteSelection.analysisId) {
      this.ocrAnalysisHistoryStore.setAnalysisPreview(this.ocrRouteSelection.analysisId, imagePreviewUrl);
      this.routeStore.setAnalysisPreview(this.ocrRouteSelection.analysisId, imagePreviewUrl);
    }
    this.routeStore.setAnalysisPreview(analysisId, imagePreviewUrl);
    this.emitSnapshot();
  }

  async confirmOcrRouteSelection(optionIds: string[]) {
    if (!this.monitoringEnabled || this.monitoringMode !== "target" || this.preparedTargetDispatchMode !== "ocr") {
      throw new Error("Ative o bot imagem antes de confirmar uma rota para envio.");
    }
    const selection = this.ocrRouteSelection;
    if (selection.status !== "ready" || !selection.options.length) {
      throw new Error("Nenhuma análise de imagem aguardando confirmação.");
    }

    const manualLimit = Math.max(1, Math.min(3, Number(this.configStore.load().ocrCageMessageLimit) || 3));
    const selected = optionIds
      .filter(Boolean)
      .slice(0, manualLimit)
      .map((id) => selection.options.find((option) => option.id === id))
      .filter(Boolean) as OcrRouteOption[];
    if (!selected.length) throw new Error("Selecione pelo menos uma rota.");
    if (selected.some((option) => !option.manualOnly && (!option.passedFilters || option.romaneioMatch === false))) {
      throw new Error("A rota selecionada não respeita todos os filtros ou não foi confirmada no romaneio.");
    }

    const first = selected[0];
    this.lastOcrInsight = {
      analysisId: selection.analysisId,
      source: selection.source || "revisão manual",
      text: selection.line,
      line: first.observation || selection.line,
      route: first.rota,
      cidade: first.cidade,
      bairro: first.bairro,
      regiao: first.regiao,
      code: first.gaiola,
      paradas: first.paradas,
      pacotes: first.pacotes,
      confidence: first.score,
      processedAt: new Date().toISOString(),
      imagePreviewUrl: selection.imagePreviewUrl,
      analysisOptions: selected,
      analysisTiming: selection.timing,
      analysisMessage: selection.message,
      preparedMessages: selected.map((option) => `${this.configStore.load().nomeEnvio} ${option.gaiola}`.trim())
    };
    this.applyOcrRouteSelection(selected, "manual");
    // The group may have closed while the customer was reviewing the photo.
    await this.dispatchPreparedOcrIfGroupOpen("manual", { refreshState: true });
    this.emitSnapshot();
  }

  private dispatchPendingOcrOnOpening(openingSignal: OpeningSignal, eventDetectedAt: number) {
    const dispatchState = () => this.ocrRouteSelection.dispatchState;
    if (this.deferOcrOpeningUntilImageQueueSettles(openingSignal, eventDetectedAt)) return false;
    if (!this.monitoringEnabled || !this.pendingOcrMessages.length || dispatchState() === "sending" || dispatchState() === "sent") return false;
    void this.dispatchPreparedOcrIfGroupOpen(this.pendingOcrDispatchTrigger, { openingSignal, eventDetectedAt })
      .catch(error => {
        this.logger.warning(`[IA] Não consegui iniciar a rota preparada na abertura: ${this.getErrorMessage(error)}`);
      });
    return dispatchState() === "sending";
  }

  private async dispatchPreparedOcrIfGroupOpen(trigger: "manual" | "automatic", context: { openingSignal?: OpeningSignal; eventDetectedAt?: number; refreshState?: boolean } = {}) {
    const activeGroup = this.getActiveMonitoringGroup();
    if (!activeGroup.jid || !this.pendingOcrMessages.length) return false;
    if (this.hasQueuedRouteImageWork()) {
      if (context.openingSignal && context.eventDetectedAt !== undefined && !this.pendingOcrOpeningContext) {
        this.pendingOcrOpeningContext = { openingSignal: context.openingSignal, eventDetectedAt: context.eventDetectedAt };
      }
      return false;
    }
    if (this.ocrRouteSelection.dispatchState === "sending" && this.activeSendCycle) return false;
    const analysisId = this.lastOcrInsight?.analysisId;
    const operation = this.monitoringOperation;
    const socket = this.sock;
    const connectionId = this.activeConnectionId;
    const stillCurrent = () => operation === this.monitoringOperation && this.monitoringEnabled && this.preparedTargetDispatchMode === "ocr"
      && !this.hasQueuedRouteImageWork()
      && this.pendingOcrMessages.length > 0 && this.lastOcrInsight?.analysisId === analysisId
      && this.getActiveMonitoringGroup().jid === activeGroup.jid;

    if (trigger === "automatic") {
      const violation = this.findOcrConditionViolation(this.lastOcrInsight?.analysisOptions || []);
      if (violation) {
        this.pendingOcrMessages = [];
        this.preparedMessages = [];
        this.preparedRelayMessages = [];
        this.pendingOcrReconnectDispatch = undefined;
        this.ocrRouteSelection = {
          ...this.ocrRouteSelection,
          status: "error",
          dispatchState: "failed",
          message: `${violation} Envio automático bloqueado pela condição do bairro.`
        };
        this.rememberCurrentOcrAnalysis();
        this.logger.warning(`[IA] ${violation} Envio automático bloqueado.`);
        this.emitSnapshot();
        return false;
      }
    }

    const previousDispatch = analysisId ? this.routeStore.findOcrAttempt(analysisId) : undefined;
    if (previousDispatch) {
      this.pendingOcrReconnectDispatch = undefined;
      this.showOcrDispatchResult(previousDispatch.confirmedCount, previousDispatch.totalCount, previousDispatch.dispatchTimeline);
      this.emitSnapshot();
      this.logger.info("[ROMANEIO] Tentativa anterior registrada. Reenvio automático cancelado para evitar duplicidade.");
      return false;
    }

    if (this.status !== "connected" || !this.sock || this.sock.ws?.isOpen === false) {
      this.deferOcrDispatchUntilReconnect(trigger);
      return false;
    }

    const needsConfirmation = context.openingSignal === "opening_message" || context.openingSignal === "metadata_check" || context.refreshState;
    let isOpen = this.groupState === "open" && !needsConfirmation;
    if (!isOpen) {
      try {
        const revision = this.groupStateRevision;
        const metadata = await this.refreshGroupMetadata(activeGroup.jid);
        if (!stillCurrent() || connectionId !== this.activeConnectionId || socket !== this.sock) return false;
        if (revision !== this.groupStateRevision) {
          isOpen = this.groupState === "open";
        } else if (metadata?.announce === false) {
          this.groupState = "open";
          isOpen = true;
        } else if (metadata?.announce === true) {
          this.groupState = "closed";
          this.grupoJaFechouDepoisDoInicio = true;
          isOpen = false;
        }
      } catch (error) {
        this.logger.warning(`[ROMANEIO] Não consegui confirmar a abertura do grupo: ${this.getErrorMessage(error)}. Rota guardada para a próxima confirmação.`);
      }
    }

    if (!stillCurrent() || connectionId !== this.activeConnectionId || socket !== this.sock) return false;
    if (this.ocrRouteSelection.dispatchState === "sending" && this.activeSendCycle) return false;

    if (!isOpen) {
      if (this.groupState === "open") this.groupState = "unknown";
      if (context.openingSignal === "opening_message") {
        this.logger.info("[IA] O aviso não confirmou a abertura do grupo. Rotas guardadas até o WhatsApp liberar o envio.");
      }
      if (this.pendingOcrReconnectDispatch) {
        this.pendingOcrReconnectDispatch = undefined;
        this.logger.info("[ROMANEIO] WhatsApp reconectou com o grupo fechado. A rota continua pronta para a próxima abertura.");
      }
      return false;
    }
    if (this.status !== "connected" || !this.sock || this.sock.ws?.isOpen === false) {
      this.deferOcrDispatchUntilReconnect(trigger);
      return false;
    }
    if (!this.monitoringEnabled || this.preparedTargetDispatchMode !== "ocr") return false;
    const cycleId = this.activeSendCycle ? this.sendCycleId : ++this.sendCycleId;
    const recoveryBeforeDispatch = this.pendingOcrReconnectDispatch;
    this.pendingOcrReconnectDispatch = undefined;
    const dispatched = this.enviarMensagensRapidas(cycleId, trigger, context.eventDetectedAt ?? Date.now(), context.openingSignal || "image_ready");
    if (!dispatched) {
      if (!this.pendingOcrReconnectDispatch && recoveryBeforeDispatch) {
        this.pendingOcrReconnectDispatch = recoveryBeforeDispatch;
      }
      this.logger.warning("[ROMANEIO] A rota ficou pronta com o grupo aberto, mas outro disparo ainda estava concluindo. Tentarei novamente imediatamente após ele terminar.");
      const activeCycle = this.activeSendCycle;
      if (activeCycle) {
        void activeCycle.then(() => {
          if (this.groupState === "open" && stillCurrent()) return this.dispatchPreparedOcrIfGroupOpen(trigger, context);
        }).catch((error) => this.logger.warning(`Não consegui retomar a rota preparada: ${this.getErrorMessage(error)}`));
      }
      return false;
    }
    this.grupoJaFechouDepoisDoInicio = false;
    const dispatchedAnalysisId = this.lastOcrInsight?.analysisId;
    const dispatchedMessages = [...this.pendingOcrMessages];
    const dispatchCycle = this.activeSendCycle;
    this.ocrRouteSelection = {
      ...this.ocrRouteSelection,
      dispatchState: "sending",
      dispatchGroupName: activeGroup.name || this.configStore.load().grupoAlvoNome || "grupo alvo",
      message: `Enviando agora: ${dispatchedMessages.join(" | ")}.`
    };
    this.logger.info(`[IA] Envio da rota preparada iniciado: ${this.openingSignalLabel(context.openingSignal || "image_ready")}.`);
    this.emitSnapshot();
    void dispatchCycle?.then(() => {
      if (cycleId !== this.sendCycleId) return;
      if (dispatchedAnalysisId && this.ocrRouteSelection.analysisId !== dispatchedAnalysisId) return;
      if (this.pendingOcrReconnectDispatch?.analysisId === dispatchedAnalysisId && this.pendingOcrReconnectDispatch) return;
      if (this.ocrRouteSelection.dispatchState !== "sending") return;
      const route = dispatchedAnalysisId
        ? this.routeStore.all().find((item) => item.ocr?.analysisId === dispatchedAnalysisId)
        : undefined;
      if (route?.dispatchTimeline && !route.dispatchTimeline.finishedAt) return;
      this.showOcrDispatchResult(route?.confirmedCount || 0, route?.totalCount || dispatchedMessages.length, route?.dispatchTimeline);
      this.emitSnapshot();
    }).catch((error) => {
      if (cycleId !== this.sendCycleId) return;
      if (dispatchedAnalysisId && this.ocrRouteSelection.analysisId !== dispatchedAnalysisId) return;
      if (this.pendingOcrReconnectDispatch?.analysisId === dispatchedAnalysisId && this.pendingOcrReconnectDispatch) return;
      this.ocrRouteSelection = {
        ...this.ocrRouteSelection,
        dispatchState: "failed",
        dispatchCompletedAt: new Date().toISOString(),
        message: `O envio não foi confirmado: ${this.getErrorMessage(error)}`
      };
      this.rememberCurrentOcrAnalysis();
      this.emitSnapshot();
    });
    return true;
  }

  private deferOcrDispatchUntilReconnect(
    trigger: "manual" | "automatic",
    interruptedCycleId?: number
  ) {
    if (!this.pendingOcrMessages.length || !this.monitoringEnabled) return;
    const alreadyQueued =
      this.pendingOcrReconnectDispatch?.analysisId === this.lastOcrInsight?.analysisId &&
      this.pendingOcrReconnectDispatch?.interruptedCycleId === interruptedCycleId;
    this.pendingOcrReconnectDispatch = {
      analysisId: this.lastOcrInsight?.analysisId,
      trigger,
      interruptedCycleId,
      queuedAt: new Date().toISOString()
    };
    if (!alreadyQueued) {
      this.logger.warning(
        "[ROMANEIO] A rota ficou pronta durante uma desconexão. Mantive o bot armado e enviarei após o WhatsApp reconectar."
      );
      this.addStatusEvent("reconnecting", "Rota da imagem preservada para envio após reconexão.");
    }
    this.ocrRouteSelection = {
      ...this.ocrRouteSelection,
      dispatchState: "waiting",
      message: "Rota pronta. Aguardando o WhatsApp reconectar para enviar com segurança."
    };
    this.emitSnapshot();
  }

  private async resumeOcrDispatchAfterReconnect() {
    const recovery = this.pendingOcrReconnectDispatch;
    if (!recovery) return false;
    if (!this.monitoringEnabled || !this.pendingOcrMessages.length) {
      this.pendingOcrReconnectDispatch = undefined;
      return false;
    }
    if (this.status !== "connected" || !this.sock) return true;

    if (this.activeSendCycle) {
      const activeCycle = this.activeSendCycle;
      void activeCycle.finally(() => {
        if (
          this.activeSendCycle !== activeCycle &&
          this.pendingOcrReconnectDispatch === recovery &&
          this.status === "connected"
        ) {
          void this.resumeOcrDispatchAfterReconnect();
        }
      }).catch(() => undefined);
      return true;
    }

    const previousAttempt = recovery.analysisId ? this.routeStore.findOcrAttempt(recovery.analysisId) : undefined;
    if (previousAttempt) {
      this.pendingOcrReconnectDispatch = undefined;
      this.showOcrDispatchResult(previousAttempt.confirmedCount, previousAttempt.totalCount, previousAttempt.dispatchTimeline);
      if (previousAttempt.confirmedCount) this.logger.success("[ROMANEIO] O WhatsApp confirmou a mensagem anterior. Reenvio cancelado.");
      else this.logger.warning("[ROMANEIO] A tentativa anterior ficou sem confirmação. Confira o grupo antes de reenviar.");
      this.emitSnapshot();
      return true;
    }

    this.prepareSendPlan();
    this.logger.info("[ROMANEIO] WhatsApp reconectado. Retomando a rota preservada da imagem.");
    await this.dispatchPreparedOcrIfGroupOpen(recovery.trigger);
    return true;
  }

  private applyOcrRouteSelection(selected: OcrRouteOption[], mode: "manual" | "automatic", message?: string) {
    const config = this.configStore.load();
    const violation = mode === "automatic" ? this.findOcrConditionViolation(selected, config) : undefined;
    if (violation) throw new Error(`${violation} Envio automático bloqueado pela condição do bairro.`);
    const messages = selected
      .map((option) => `${config.nomeEnvio} ${option.gaiola}`.trim())
      .filter(Boolean);
    if (!messages.length) throw new Error("Configure o nome de envio antes de confirmar a rota.");

    const activeGroup = this.getActiveMonitoringGroup(config);
    this.pendingOcrMessages = messages;
    this.pendingOcrDispatchTrigger = mode;
    this.preparedTargetJid = activeGroup.jid;
    this.preparedMessages = messages;
    if (activeGroup.jid) this.rebuildPreparedRelayMessages(activeGroup.jid, messages);

    this.ocrRouteSelection = {
      ...this.ocrRouteSelection,
      status: "confirmed",
      selectedOptionIds: selected.map((option) => option.id),
      preparedMessages: messages,
      dispatchState: "waiting",
      dispatchGroupName: activeGroup.name || config.grupoAlvoNome || "grupo alvo",
      message: message || (mode === "manual"
        ? "Rotas confirmadas. O bot enviará quando o grupo abrir."
        : `Rota pronta: ${messages.join(" | ")}. Aguardando o grupo abrir para enviar.`)
    };
    this.rememberCurrentOcrAnalysis();
    this.logger.success(mode === "manual"
      ? `[ROMANEIO] Cliente confirmou ${selected.length} rota(s): ${messages.join(" | ")}.`
      : `[IA] Bairro preferido selecionado: ${messages.join(" | ")}.`);
  }

  private findOcrConditionViolation(options: OcrRouteOption[], config = this.configStore.load()) {
    const preferences = (config.rotasMonitoradasDetalhadas || []).filter((preference) => preference.enabled !== false);
    for (const option of options) {
      const neighborhood = normalizeNeighborhoodIdentity(canonicalConfiguredNeighborhood(option.bairro));
      const sameNeighborhood = preferences.filter((candidate) =>
        normalizeNeighborhoodIdentity(canonicalConfiguredNeighborhood(candidate.bairro)) === neighborhood);
      const compatible = sameNeighborhood.filter((candidate) => !supportsNeighborhoodRegion(candidate.bairro) || !candidate.regiao || option.regiao
        && normalizeRegionIdentity(candidate.regiao) === normalizeRegionIdentity(option.regiao));
      if (sameNeighborhood.length && !compatible.length) {
        return `${option.bairro}: a região ${option.regiao || "não identificada"} não corresponde à região configurada. Envio automático bloqueado.`;
      }
      if (compatible.some((candidate) => {
        if (!candidate.conditionMetric || !(Number(candidate.conditionMax) > 0)) return true;
        const value = candidate.conditionMetric === "packages" ? option.pacotes : option.paradas;
        return value === undefined || value <= Number(candidate.conditionMax);
      })) continue;
      const preference = compatible[0];
      if (!preference?.conditionMetric || !(Number(preference.conditionMax) > 0)) continue;
      const label = preference.conditionMetric === "packages" ? "pacotes" : "paradas";
      const value = preference.conditionMetric === "packages" ? option.pacotes : option.paradas;
      if (value !== undefined && value > Number(preference.conditionMax)) {
        return `${option.bairro}: ${value} ${label}, acima do máximo individual de ${preference.conditionMax}.`;
      }
    }
    return undefined;
  }

  private isExactRomaneioAtDetection(detected: { code?: string; plannedAt?: string; confidence?: number }) {
    if (!this.romaneioStore || !detected.code || !detected.plannedAt || (detected.confidence || 0) < 45) return false;
    const wantedCode = normalizarTexto(detected.code);
    const wantedAt = normalizarTexto(detected.plannedAt);
    return this.romaneioStore.routes().some((route) =>
      normalizarTexto(route.gaiola) === wantedCode && normalizarTexto(route.plannedAt || "") === wantedAt);
  }

  private buildOcrRouteOptions(detected: { route?: string; bairro?: string; code?: string; plannedAt?: string; line?: string; confidence?: number }, allowAmbiguousCodeCorrection = false): OcrRouteOption[] {
    if (!detected.code) return [];
    const fallback = () => [this.toOcrFallbackOption(detected)];
    if (!this.romaneioStore) return fallback();

    try {
      const detectedCodes = getOcrGaiolaCodeCandidates(detected.code, allowAmbiguousCodeCorrection);
      const usePlannedAt = this.isExactRomaneioAtDetection(detected);
      const exactGaiolaOptions = detectedCodes
        .flatMap((code) => this.romaneioStore!.rankForDetected({ gaiola: code, bairro: detected.bairro })
          .filter((route) => !usePlannedAt || normalizarTexto(route.plannedAt || "") === normalizarTexto(detected.plannedAt || ""))
          .filter((route) => this.ocrRouteLooksCompatible(route, { ...detected, code })));

      const matched = exactGaiolaOptions
        .slice(0, 8)
        .map((route, index) => {
          const imageBairro = findNeighborhoodInOcrLine(
            detected.line || "",
            route.bairros.map((bairro) => bairro.nome)
          ) || extractNeighborhoodAfterCity(detected.line || "", route.cidade) || detected.bairro;
          return this.toOcrRouteOption(route, index + 1, imageBairro);
        });
      return matched.length ? matched : fallback();
    } catch (error) {
      this.logger.warning(`[ROMANEIO] Falha ao cruzar a análise da IA com o romaneio: ${this.getErrorMessage(error)}`);
      return fallback();
    }
  }

  private toOcrFallbackOption(detected: { route?: string; bairro?: string; code?: string; confidence?: number }): OcrRouteOption {
    const bairro = detected.bairro || detected.route || "Rota identificada";
    return {
      id: `ocr-sem-romaneio::${bairro}::${detected.code}`,
      rank: 1,
      rota: detected.route || bairro,
      gaiola: detected.code || "",
      bairro,
      distanciaKm: 0,
      pacotes: 0,
      paradas: 0,
      passedFilters: false,
      reasons: ["Sem correspondência no romaneio; não foi possível validar os filtros."],
      score: detected.confidence || 0,
      romaneioMatch: false,
      observation: "Rota identificada na imagem, mas não encontrada ou não correspondente no romaneio."
    };
  }

  private ocrRouteLooksCompatible(route: RomaneioRankedRoute, detected: { route?: string; bairro?: string; code?: string }) {
    const wantedBairro = normalizarTexto(detected.bairro || "");
    const wantedRoute = normalizarTexto(detected.route || "");
    const routeText = normalizarTexto(route.rota || "");
    const routeMatches = !wantedRoute ||
      Boolean(wantedBairro && wantedRoute.includes(wantedBairro)) ||
      routeText.includes(wantedRoute) ||
      wantedRoute.includes(routeText);
    const bairroMatches = !wantedBairro || route.bairros.some((bairro) => {
      const name = normalizarTexto(bairro.nome || "");
      return name.includes(wantedBairro) || wantedBairro.includes(name);
    });
    const gaiolaMatches = Boolean(detected.code) && normalizarTexto(route.gaiola) === normalizarTexto(detected.code);
    return gaiolaMatches && bairroMatches && routeMatches;
  }

  private toOcrRouteOption(route: RomaneioRankedRoute, rank: number, configuredBairro?: string): OcrRouteOption {
    const matchedBairro = configuredBairro
      ? route.bairros.find((item) => normalizarTexto(item.nome) === normalizarTexto(configuredBairro))
      : undefined;
    const bairro = matchedBairro || (configuredBairro ? { nome: configuredBairro, percentualNaRota: 0 } : undefined) || route.bairroMatch || route.bairros[0];
    return {
      id: `${route.rota}::${route.gaiola}::${route.plannedAt || ""}`,
      rank,
      rota: route.rota,
      gaiola: route.gaiola,
      bairro: bairro?.nome || "Bairro não informado",
      bairroPercentual: bairro?.percentualNaRota,
      cidade: route.cidade,
      distanciaKm: route.distanciaKm,
      pacotes: route.pacotes,
      paradas: route.paradas,
      passedFilters: route.passedFilters,
      reasons: route.reasons,
      score: route.score,
      romaneioMatch: true,
      observation: configuredBairro && !matchedBairro
        ? "Bairro lido na imagem; a gaiola existe no romaneio, mas o bairro não consta na composição dessa rota."
        : undefined
    };
  }

  private resetOcrRouteSelection() {
    this.lastOcrInsight = undefined;
    this.ocrPreviewSourceId = undefined;
    this.ocrRouteSelection = { status: "idle", options: [] };
  }

  private rememberCurrentOcrAnalysis() {
    this.ocrAnalysisHistoryStore.upsert(this.ocrRouteSelection);
  }

  private cacheRomaneioDocumentCandidates(messages: any[], connectionId: number) {
    if (connectionId !== this.activeConnectionId) return;
    const activeGroup = this.getActiveMonitoringGroup();
    if (!activeGroup.jid) return;

    for (const msg of messages || []) {
      if (msg?.key?.remoteJid !== activeGroup.jid) continue;
      const document = this.getDocumentMessage(msg);
      if (!document) continue;

      const fileName = String(document.fileName || "").trim();
      if (!this.isRomaneioFileName(fileName)) continue;
      if (!this.isMessageFromToday(msg)) continue;

      const id = String(msg?.key?.id || `${fileName}-${msg?.messageTimestamp || Date.now()}`);
      const timestampMs = this.getMessageTimestampMs(msg);
      const periodo = this.getRomaneioPeriod(timestampMs);
      this.romaneioDocumentCandidates.set(id, {
        candidate: {
          id,
          fileName,
          timestamp: new Date(timestampMs).toISOString(),
          periodo,
          periodoLabel: periodo === "manha" ? "Manhã" : "Tarde",
          sender: String(msg?.key?.participant || msg?.pushName || ""),
          groupJid: activeGroup.jid
        },
        message: msg
      });
      void this.persistRomaneioCandidateAutomatically(id);
    }

    this.purgeOldRomaneioCandidates();
  }

  private async persistRomaneioCandidateAutomatically(candidateId: string) {
    if (!this.romaneioStore || !downloadMediaMessage || this.processingRomaneioCandidateIds.has(candidateId)) return;
    const item = this.romaneioDocumentCandidates.get(candidateId);
    if (!item) return;
    const candidateTimestamp = new Date(item.candidate.timestamp).getTime();
    if (candidateTimestamp < this.latestAutomaticRomaneioTimestamp) return;

    this.processingRomaneioCandidateIds.add(candidateId);
    try {
      const buffer = await downloadMediaMessage(
        item.message,
        "buffer",
        {},
        {
          logger: P({ level: "silent" }),
          reuploadRequest: this.sock?.updateMediaMessage
        }
      );
      if (candidateTimestamp < this.latestAutomaticRomaneioTimestamp) return;
      const snapshot = this.romaneioStore.saveUpload(item.candidate.fileName, buffer);
      this.latestAutomaticRomaneioTimestamp = candidateTimestamp;
      this.logger.success(`[ROMANEIO] Arquivo recebido, processado e salvo automaticamente (${item.candidate.periodoLabel}): ${item.candidate.fileName}. Rotas: ${snapshot.status.totalRoutes}.`);
      this.emitSnapshot();
    } catch (error) {
      this.logger.warning(`[ROMANEIO] Não consegui persistir automaticamente ${item.candidate.fileName}: ${this.getErrorMessage(error)}.`);
    } finally {
      this.processingRomaneioCandidateIds.delete(candidateId);
    }
  }

  private getDocumentMessage(msg: any) {
    const message = msg?.message || {};
    return message.documentMessage ||
      message.documentWithCaptionMessage?.message?.documentMessage ||
      message.viewOnceMessage?.message?.documentMessage ||
      message.viewOnceMessageV2?.message?.documentMessage ||
      undefined;
  }

  private isRomaneioFileName(fileName: string) {
    const normalized = normalizarTexto(fileName);
    return normalized.includes("romaneio") && /\.xlsx$/i.test(fileName);
  }

  private isMessageFromToday(msg: any) {
    const date = new Date(this.getMessageTimestampMs(msg));
    const now = new Date();
    return date.getFullYear() === now.getFullYear() &&
      date.getMonth() === now.getMonth() &&
      date.getDate() === now.getDate();
  }

  private getMessageTimestampMs(msg: any) {
    const raw = msg?.messageTimestamp;
    const value = typeof raw === "number" ? raw : Number(raw?.low || raw || 0);
    return value > 10_000_000_000 ? value : value * 1000 || Date.now();
  }

  private getRomaneioPeriod(timestampMs: number): RomaneioCandidate["periodo"] {
    const hour = new Date(timestampMs).getHours();
    return hour >= 4 && hour < 9 ? "manha" : "tarde";
  }

  private purgeOldRomaneioCandidates() {
    const entries = Array.from(this.romaneioDocumentCandidates.entries())
      .filter(([, item]) => this.isMessageFromToday(item.message))
      .sort(([, a], [, b]) => new Date(b.candidate.timestamp).getTime() - new Date(a.candidate.timestamp).getTime())
      .slice(0, ROMANEIO_CANDIDATE_LIMIT);
    this.romaneioDocumentCandidates = new Map(entries);
  }

  private async handleReactions(messages: any[]) {
    const batch = messages || [];
    for (let index = 0; index < batch.length; index += 1) {
      if (this.criticalDispatchInProgress) {
        this.scheduleReactionProcessing(batch.slice(index));
        return;
      }

      const msg = batch[index];
      const reaction = msg?.message?.reactionMessage;
      const reactedMessageId = reaction?.key?.id;
      if (!reaction || !reactedMessageId) continue;

      const senderIdentifiers = await this.getReactionSenderIdentifiers(msg, reaction);
      const senderJid = senderIdentifiers[0] || "";
      const senderPhone = senderIdentifiers.find((identifier) => /^55\d{10,13}$/.test(identifier)) || senderIdentifiers[0] || "";
      const emoji = String(reaction.text || "");
      const action = emoji ? "add" : "remove";
      const timestampMs = Number(reaction.senderTimestampMs || msg.messageTimestamp || Date.now());
      const timestamp = new Date(timestampMs > 9999999999 ? timestampMs : timestampMs * 1000).toISOString();
      const routeReaction: RouteReaction = {
        id: `${reactedMessageId}:${senderJid}:${emoji}:${timestamp}`,
        timestamp,
        emoji,
        senderJid,
        senderPhone,
        senderIdentifiers,
        isAdmin: senderIdentifiers.some((identifier) => this.isAdminPhoneIdentifier(identifier)),
        leaderName: this.getLeaderNameFromIdentifiers(senderIdentifiers)
      };

      const reactedRoute = this.routeStore.all().find((route) => route.sentMessageIds.includes(String(reactedMessageId)));
      if (this.routeStore.recordReactionEvent(String(reactedMessageId), routeReaction, action)) {
        const validatedByLeader = action === "add" && routeReaction.isAdmin && isThumbsUpReaction(emoji) && this.routeStore.validateBySentMessageId(String(reactedMessageId), routeReaction.leaderName || senderPhone || "lider", {
          source: "leader_reaction_1h",
          reason: "Validada automaticamente por reação de joia do líder.",
          reactionAt: timestamp,
          leaderName: routeReaction.leaderName
        });
        this.logger.info(
          action === "remove"
            ? `Reação removida ${routeReaction.isAdmin ? `pelo líder ${routeReaction.leaderName || senderPhone}` : `por ${senderPhone || "remetente desconhecido"}`}. Mantive o evento para auditoria.`
            : routeReaction.isAdmin
            ? validatedByLeader
              ? `Rota validada automaticamente pela joia do líder ${routeReaction.leaderName || senderPhone}.`
              : `Reação do líder ${routeReaction.leaderName || senderPhone} foi encontrada.`
            : `Reação recebida em rota enviada (${senderPhone || "remetente desconhecido"}). IDs: ${senderIdentifiers.join(" / ") || "nenhum"}`
        );
        if (action === "remove" && routeReaction.isAdmin) {
          const incidentRequired = this.routeStore.requireClientIncident(String(reactedMessageId), {
            kind: "leader_reaction_removed",
            message: `O líder ${routeReaction.leaderName || senderPhone || "identificado"} reagiu e removeu a reação. Explique se a rota foi válida ou não para liberar o bot.`
          });
          if (incidentRequired) this.logger.warning("Bot bloqueado para o cliente até explicar a reação removida pelo líder.");
        }
        if (validatedByLeader && reactedRoute) {
          this.emit("route-auto-validated", {
            routeId: reactedRoute.id,
            analysisId: reactedRoute.ocr?.analysisId,
            leaderName: routeReaction.leaderName || senderPhone || "Líder identificado",
            route: this.routeStore.all().find((route) => route.id === reactedRoute.id)
          });
          void this.sendSelfNotification([
            "✅ ROTA CONFIRMADA",
            `Líder: ${routeReaction.leaderName || senderPhone || "identificado"}`,
            `Reação: ${emoji}`,
            `Grupo: ${reactedRoute.groupName}`,
            `Mensagem(ns): ${reactedRoute.messages.join(" | ")}`
          ].join("\n"));
        }
        this.emitSnapshot();
      }
    }
  }

  private handleDeletedMessageNotice(msg: any) {
    const content = msg?.message?.ephemeralMessage?.message || msg?.message;
    const protocol = content?.protocolMessage;
    if (!protocol) {
      // A synchronized history item can already be a tombstone. Its key is
      // the original message author, not evidence of who revoked it.
      this.handleDeletedMessageUpdate({ key: msg?.key, update: { messageStubType: msg?.messageStubType } });
      return;
    }
    const deletedMessageId = String(protocol?.key?.id || protocol?.messageKey?.id || "");
    if (!protocol || !deletedMessageId) return;
    const type = String(protocol?.type ?? protocol?.protocolMessageType ?? "").toLowerCase();
    const looksLikeDelete = type === "0" || type.includes("revoke") || type.includes("delete");
    if (!looksLikeDelete) return;
    this.recordRouteMessageDeletion({ ...protocol.key, ...protocol.messageKey, id: deletedMessageId,
      remoteJid: protocol.key?.remoteJid || protocol.messageKey?.remoteJid || msg.key?.remoteJid }, msg.key, "protocol");
  }

  private handleDeletedMessageUpdate(item: any) {
    const stub = String(item?.update?.messageStubType ?? "").toUpperCase();
    // Baileys turns protocol REVOKE into messages.update (REVOKE = 1).
    // A null message by itself can also be an expiry or unrelated update.
    if (!["1", "132", "REVOKE", "ADMIN_REVOKE"].includes(stub)) return;
    this.recordRouteMessageDeletion(item.key, item.update?.key, "update");
  }

  private recordRouteMessageDeletion(key: any, actorKey: any, source: "protocol" | "update") {
    const messageId = String(key?.id || "");
    if (!messageId) return;
    const actorJid = actorKey?.participant || (actorKey?.fromMe ? this.sock?.user?.id : undefined);
    const actorPhone = this.normalizePhone(String(actorJid || ""));
    const ownPhones = [this.sock?.user?.id, this.sock?.user?.lid].map((id) => this.normalizePhone(String(id || ""))).filter(Boolean);
    // fromMe on the *deleted message* only identifies its original author.
    // Attribute the deletion using the revocation envelope, never that key.
    const actor = actorKey?.fromMe || (actorPhone && ownPhones.includes(actorPhone)) ? "client" : actorJid ? "other" : "unknown";
    if (this.routeStore.recordDeletedMessage(messageId, { groupJid: key.remoteJid, actor, actorJid, source })) {
      this.logger.warning("Mensagem da rota apagada. Validação cancelada; exclusão registrada para ajustar o consumo, sem bloquear o cliente.");
      this.emitSnapshot();
    }
  }

  private getRaceHealth(p95FirstAckMs: number): BotPerformanceMetrics["raceHealth"] {
    if (this.status !== "connected" || !this.currentUserInTargetGroup) return "critical";
    if (!p95FirstAckMs) return "unknown";
    if (p95FirstAckMs <= 250) return "excellent";
    if (p95FirstAckMs <= 700) return "good";
    if (p95FirstAckMs <= 1200) return "poor";
    return "critical";
  }

  private estimateOcrAnalysisSeconds() {
    if (!this.ocrAnalysisDurationsMs.length) return 30;
    const sorted = [...this.ocrAnalysisDurationsMs].sort((a, b) => a - b);
    const p75Index = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.75));
    return Math.max(5, Math.ceil(sorted[p75Index] / 1000) + 2);
  }

  private async getReactionSenderIdentifiers(msg: any, reaction: any) {
    const candidates = [
      msg?.key?.participant,
      msg?.key?.participantPn,
      msg?.key?.participantLid,
      msg?.key?.senderPn,
      msg?.key?.remoteJid,
      msg?.participant,
      msg?.sender,
      msg?.author,
      reaction?.key?.participant,
      reaction?.key?.participantPn,
      reaction?.key?.participantLid,
      reaction?.senderJid,
      reaction?.participant,
      ...this.collectReactionIdentifierCandidates(msg),
      ...this.collectReactionIdentifierCandidates(reaction)
    ];

    const identifiers = new Set<string>();

    for (const item of candidates) {
      const raw = String(item || "");
      const normalized = this.normalizePhone(raw);
      if (normalized) identifiers.add(normalized);

      const phoneFromLid = await this.resolvePhoneFromLid(raw);
      if (phoneFromLid) identifiers.add(phoneFromLid);
    }

    const groupPhone = await this.getReactionPhoneFromGroupMetadata(msg, reaction);
    if (groupPhone) identifiers.add(groupPhone);

    return Array.from(identifiers);
  }

  private async getReactionPhoneFromGroupMetadata(msg: any, reaction: any) {
    const groupJid = String(msg?.key?.remoteJid || reaction?.key?.remoteJid || "");
    const participantIds = [
      msg?.key?.participant,
      msg?.key?.participantLid,
      reaction?.key?.participant,
      reaction?.key?.participantLid,
      reaction?.senderJid,
      reaction?.participant
    ]
      .map((item) => String(item || ""))
      .filter(Boolean);

    if (!groupJid.endsWith("@g.us") || !participantIds.length) return "";

    try {
      const cachedMetadata = this.groupMetadataCache.get(groupJid);
      const cachedPhone = this.findReactionPhoneInMetadata(cachedMetadata, participantIds);
      if (cachedPhone) return cachedPhone;

      // Reações recentes podem trazer o LID antes de o cache do grupo receber o
      // respectivo PN. Atualiza uma vez somente quando o cache não resolveu.
      const metadata = await this.refreshGroupMetadata(groupJid);
      return this.findReactionPhoneInMetadata(metadata, participantIds);
    } catch (error) {
      this.logger.warning(`Não consegui resolver telefone da reação pelo grupo: ${this.getErrorMessage(error)}`);
    }

    return "";
  }

  private findReactionPhoneInMetadata(metadata: any, participantIds: string[]) {
      const participants = Array.isArray(metadata?.participants) ? metadata.participants : [];

      for (const participant of participants) {
        const knownIds = [
          participant?.id,
          participant?.jid,
          participant?.lid,
          participant?.lidJid,
          participant?.phoneNumber,
          participant?.phone_number,
          participant?.pn
        ]
          .map((item) => String(item || ""))
          .filter(Boolean);

        const matches = participantIds.some((incomingId) => {
          const incomingPhone = this.normalizePhone(incomingId);
          return knownIds.some((knownId) => {
            const knownPhone = this.normalizePhone(knownId);
            return knownId === incomingId || Boolean(incomingPhone && knownPhone && incomingPhone === knownPhone);
          });
        });

        if (!matches) continue;

        const phone = [
          participant?.phoneNumber,
          participant?.phone_number,
          participant?.pn,
          participant?.jid,
          participant?.id
        ]
          .map((item) => this.normalizePhone(String(item || "")))
          .find((item) => item.startsWith("55") && item.length >= 12);

        if (phone) return phone;
      }
    return "";
  }

  private async resolvePhoneFromLid(value: string) {
    if (!value || !value.includes("@lid")) return "";

    const lidJid = value.includes("@") ? value : `${this.normalizePhone(value)}@lid`;

    try {
      const mappedPhone = await this.sock?.signalRepository?.lidMapping?.getPNForLID?.(lidJid);
      return this.normalizePhoneFromUnknown(mappedPhone);
    } catch (error) {
      this.logger.warning(`Não consegui traduzir ID interno do WhatsApp para telefone: ${this.getErrorMessage(error)}`);
      return "";
    }
  }

  private collectReactionIdentifierCandidates(input: unknown, depth = 0): string[] {
    if (!input || depth > 3) return [];
    if (typeof input === "string") {
      const phone = this.normalizePhone(input);
      return input.includes("@") || phone.length >= 10 ? [input] : [];
    }
    if (typeof input !== "object") return [];

    const values: string[] = [];
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
      if (/timestamp|ephemeral|messageStub/i.test(key)) continue;
      if (typeof value === "string") {
        const phone = this.normalizePhone(value);
        if (value.includes("@") || phone.length >= 10) values.push(value);
      } else if (value && typeof value === "object") {
        values.push(...this.collectReactionIdentifierCandidates(value, depth + 1));
      }
    }
    return values;
  }

  private isAdminPhoneIdentifier(value: string) {
    const phone = this.normalizePhone(value);
    if (!phone) return false;
    return Array.from(this.adminPhoneNumbers).some((adminPhone) => this.samePhone(phone, adminPhone));
  }

  private getLeaderNameFromIdentifiers(values: string[]) {
    for (const value of values) {
      const phone = this.normalizePhone(value);
      for (const [leaderPhone, leaderName] of this.leaderContacts.entries()) {
        if (this.samePhone(phone, leaderPhone)) return leaderName;
      }
    }
    return undefined;
  }

  private samePhone(left: string, right: string) {
    const a = this.normalizePhone(left);
    const b = this.normalizePhone(right);
    if (!a || !b) return false;
    if (a === b) return true;
    if (a.startsWith("55") && a.slice(2) === b) return true;
    if (b.startsWith("55") && b.slice(2) === a) return true;
    const aTail = a.slice(-11);
    const bTail = b.slice(-11);
    return aTail.length >= 10 && bTail.length >= 10 && aTail === bTail;
  }

  private enviarMensagensRapidas(
    cycleId: number,
    trigger: RouteDispatch["trigger"] = this.monitoringMode === "test" ? "warmup" : "automatic",
    eventDetectedAt = Date.now(),
    openingSignal?: OpeningSignal
  ) {
    if (!this.preparedTargetJid || !this.preparedMessages.length) {
      this.prepareSendPlan();
    }

    if (!this.monitoringEnabled && trigger === "automatic") {
      this.logger.warning("Abertura ignorada: o bot está parado no painel do cliente.");
      return false;
    }

    if (!this.preparedTargetJid) {
      this.logger.error("Grupo alvo ainda não foi configurado.");
      return false;
    }

    if (!this.preparedMessages.length) {
      this.logger.error("Nenhuma mensagem está pronta.");
      return false;
    }

    let mensagens = [...this.preparedMessages];

    if (this.monitoringMode === "target" && this.preparedTargetDispatchMode !== "ocr" && mensagens.length > MAX_OUTGOING_MESSAGES) {
      mensagens = mensagens.slice(0, MAX_OUTGOING_MESSAGES);
      this.logger.warning(
        `Limite máximo de ${MAX_OUTGOING_MESSAGES} mensagens ativo. Enviando apenas as duas primeiras.`
      );
    }

    if (this.activeSendCycle) {
      this.logger.warning("Já existe um disparo em andamento. O novo gatilho foi ignorado para evitar duplicidade.");
      return false;
    }

    const requiresRecentDuplicateGuard = openingSignal === "already_open";
    if (requiresRecentDuplicateGuard && this.dispatchQueueStore.hasRecentEquivalent(this.preparedTargetJid, mensagens)) {
      this.logger.warning("Disparo imediato bloqueado: esta mesma rota já foi enviada recentemente e o grupo ainda não passou por um novo ciclo de fechamento.");
      return false;
    }

    // Reserve a pista crítica antes até da renovação do envelope.
    this.criticalDispatchInProgress = true;
    this.lastOpeningSignalAt = eventDetectedAt;
    // O envelope precisa nascer agora para ter ID/timestamp novos. Somente a
    // primeira mensagem entra no caminho crítico; as demais são construídas
    // depois que a primeira chamada já alcançou o socket.
    this.rebuildPreparedRelayMessages(this.preparedTargetJid, mensagens, true);
    const sendStartedAt = Date.now();
    const timeline = this.createDispatchTimeline(
      eventDetectedAt,
      sendStartedAt,
      this.monitoringMode === "target" ? "race" : "normal",
      openingSignal
    );
    this.performanceMetrics.activeQueue = mensagens.length;
    this.activeSendCycleId = cycleId;
    this.activeSendTrigger = trigger;
    this.acceptedMessageCountByCycle.set(cycleId, 0);
    if (this.monitoringMode === "target") this.activeSignalProfileTimeline = timeline;
    // Inicia o relay antes das gravações de auditoria.
    const dispatchJid = this.preparedTargetJid;
    const sendCycle =
      this.monitoringMode === "test"
        ? this.sendFastSequence(dispatchJid, mensagens, cycleId, eventDetectedAt, sendStartedAt, trigger)
        : this.preparedNuclearMode
        ? this.sendNuclearTargetSequence(dispatchJid, mensagens, cycleId, eventDetectedAt, sendStartedAt, trigger, timeline)
        : this.sendAggressiveTargetSequence(dispatchJid, mensagens, cycleId, eventDetectedAt, sendStartedAt, trigger, timeline);
    // A faixa seguinte do relay também usa microtasks. Auditoria entra depois,
    // impedindo JSON, histórico e painel de atrasarem a rajada no socket.
    queueMicrotask(() => {
      // A close in this same event loop turn can cancel the dispatch before
      // it is queued. A phantom "sending" item would block the reconnect.
      if (cycleId !== this.sendCycleId && !timeline.firstRelayCalledAt && this.monitoringMode === "target") return;
      this.enqueueDispatch(cycleId, dispatchJid, mensagens, trigger);
      const routeId = this.registerRouteDispatch(cycleId, dispatchJid, mensagens, trigger, timeline);
      this.attachRaceTrackingRoute(cycleId, routeId);
      this.markQueuedDispatchSending(cycleId, routeId);
    });

    const trackedSendCycle = sendCycle.finally(() => {
      if (this.activeSendCycle === trackedSendCycle) {
        this.activeSendCycle = undefined;
        if (this.activeSendCycleId === cycleId) this.activeSendCycleId = undefined;
        if (this.activeSendTrigger === trigger) this.activeSendTrigger = undefined;
        this.criticalDispatchInProgress = false;
      }
    });
    this.activeSendCycle = trackedSendCycle;

    const timedAnalysisId = this.ocrRouteSelection.analysisId;
    const timedAnalysis = this.ocrRouteSelection.timing;
    if (this.monitoringMode === "target" && this.preparedTargetDispatchMode === "ocr" && timedAnalysisId && timedAnalysis) {
      void trackedSendCycle.finally(() => {
        if (cycleId !== this.sendCycleId && !timeline.firstRelayCalledAt) return;
        if (this.ocrRouteSelection.analysisId !== timedAnalysisId) return;
        const finishedAt = Date.now();
        const startedAt = Date.parse(timedAnalysis.startedAt) || sendStartedAt;
        const completedTiming = {
          ...timedAnalysis,
          dispatchMs: Math.max(0, finishedAt - sendStartedAt),
          totalMs: Math.max(0, finishedAt - startedAt)
        };
        this.ocrRouteSelection = { ...this.ocrRouteSelection, timing: completedTiming };
        this.rememberCurrentOcrAnalysis();
        this.logger.info(`[ROMANEIO] Tempo da imagem até concluir a tentativa: ${completedTiming.totalMs}ms.`);
        this.emitSnapshot();
      }).catch(() => undefined);
    }

    this.logger.info(
      `${this.monitoringMode === "test" ? "Aquecimento real do teste" : this.preparedNuclearMode ? "Modo nuclear máximo" : "Modo instantâneo agressivo"}: ${mensagens.length} mensagens preparadas: ${mensagens.join(" | ")}`
    );
    return true;
  }

  private ensurePreparedRelayMessages(jid: string, mensagens: string[]) {
    if (!this.sock || !jid) return;
    const signature = this.getRelaySignature(jid, mensagens);
    if (
      this.preparedRelaySignature === signature &&
      this.preparedRelayMessages.length === mensagens.length
    ) {
      return;
    }
    this.rebuildPreparedRelayMessages(jid, mensagens);
  }

  private rebuildPreparedRelayMessages(jid: string, mensagens: string[], firstOnly = false) {
    if (!this.sock || !jid) {
      this.preparedRelayMessages = [];
      this.preparedRelaySignature = "";
      this.preparedRelayBuiltAt = 0;
      return;
    }
    const messagesToBuild = firstOnly ? mensagens.slice(0, 1) : mensagens;
    this.preparedRelayMessages = messagesToBuild.map((mensagem) => this.buildRelayTextMessage(this.sock, jid, mensagem));
    this.preparedRelaySignature = this.getRelaySignature(jid, mensagens);
    this.preparedRelayBuiltAt = Date.now();
  }

  private getRelaySignature(jid: string, mensagens: string[]) {
    return `${jid}::${mensagens.join("\u001f")}`;
  }

  private registerRouteDispatch(
    cycleId: number,
    jid: string,
    mensagens: string[],
    trigger: RouteDispatch["trigger"] = this.monitoringMode === "test" ? "warmup" : "automatic",
    dispatchTimeline?: RouteDispatchTimeline
  ) {
    const config = this.configStore.load();
    const sentMessageIds = this.preparedRelayMessages.map((item) => String(item?.key?.id || "")).filter(Boolean);
    const route = this.routeStore.create({
      id: `${Date.now()}-${cycleId}`,
      clientEmail: this.clientEmail,
      groupJid: jid,
      groupName: this.monitoringMode === "test" ? config.grupoTesteNome || jid : config.grupoAlvoNome || jid,
      mode: this.monitoringMode,
      trigger,
      messages: mensagens,
      sentMessageIds,
      confirmedCount: 0,
      totalCount: mensagens.length,
      status: "sending",
      dispatchTimeline,
      ocr: this.monitoringMode === "target" && config.targetDispatchMode === "ocr" ? this.lastOcrInsight : undefined
    });
    this.activeRouteByCycle.set(cycleId, route.id);
    this.routeMessageIdsByCycle.set(cycleId, sentMessageIds);
    return route.id;
  }

  private groupDispatchStatus(confirmed: number, total: number, timeline?: RouteDispatchTimeline) {
    if (!confirmed) return "failed";
    if (confirmed < total) return "partial";
    return timeline?.deliveredMessages?.length === total ? "sent" : "accepted";
  }

  private showOcrDispatchResult(confirmed: number, total: number, timeline?: RouteDispatchTimeline) {
    const dispatchState = this.groupDispatchStatus(confirmed, total, timeline);
    const delivered = timeline?.deliveredMessages?.length || 0;
    const message = dispatchState === "sent"
      ? `Recebemos recibo de entrega no grupo para ${total}/${total} mensagem(ns).`
      : dispatchState === "accepted"
      ? `O WhatsApp aceitou ${confirmed}/${total}. Entrega no grupo confirmada para ${delivered}/${total}. Confira o grupo antes de reenviar.`
      : dispatchState === "partial"
      ? `O WhatsApp confirmou apenas ${confirmed}/${total}. Recibos de entrega no grupo · ${delivered}/${total}. Confira o grupo antes de reenviar.`
      : !timeline?.unconfirmedMessages?.length && timeline?.events?.some(event => event.label === "Recusa 420")
      ? "O WhatsApp recusou a mensagem (420). Nenhum envio confirmado. Confira a Timeline e o grupo antes de rearmar."
      : "Nenhum envio confirmado pelo WhatsApp. Consulte a Timeline e confira o grupo antes de tentar novamente.";
    this.ocrRouteSelection = { ...this.ocrRouteSelection, dispatchState, deliveryCount: delivered, dispatchCompletedAt: new Date().toISOString(), message };
    this.rememberCurrentOcrAnalysis();
  }

  private updateRouteDispatch(cycleId: number, confirmedCount: number, totalCount: number, dispatchTimeline?: RouteDispatchTimeline, finalizeQueue = false) {
    const routeId = this.activeRouteByCycle.get(cycleId);
    if (!routeId) return;
    const previousRoute = this.routeStore.all().find((route) => route.id === routeId);
    const patch: Parameters<RouteStore["update"]>[1] = {
      confirmedCount,
      status: finalizeQueue ? this.groupDispatchStatus(confirmedCount, totalCount, dispatchTimeline) : "sending"
    };
    const sentMessageIds = this.routeMessageIdsByCycle.get(cycleId);
    if (sentMessageIds) patch.sentMessageIds = sentMessageIds;
    if (dispatchTimeline) patch.dispatchTimeline = dispatchTimeline;
    this.routeStore.update(routeId, patch);
    // A cancelled priority wait or a rejected relay must not overwrite a newer opening.
    const superseded = cycleId !== this.sendCycleId && this.activeSendCycleId !== cycleId && !confirmedCount && !dispatchTimeline?.unconfirmedMessages?.length
      && !this.hasUnresolvedRelay(cycleId);
    if (finalizeQueue && !superseded && previousRoute?.ocr?.analysisId && previousRoute.ocr.analysisId === this.ocrRouteSelection.analysisId
      && this.pendingOcrReconnectDispatch?.analysisId !== previousRoute.ocr.analysisId) {
      this.showOcrDispatchResult(confirmedCount, totalCount, dispatchTimeline);
    }
    if (finalizeQueue && confirmedCount > 0 && previousRoute?.mode === "target" && previousRoute.ocr
      && previousRoute.ocr.analysisId === this.lastOcrInsight?.analysisId) {
      this.ocrImageCandidateBatches = [];
      this.pendingOcrOpeningContext = undefined;
    }
    if (finalizeQueue) this.markQueuedDispatchFinished(cycleId, confirmedCount, totalCount);
    if (finalizeQueue && confirmedCount > 0 && previousRoute?.mode === "target" && previousRoute.status === "sending") {
      void this.sendSelfNotification([
        "Resumo do disparo",
        `Grupo: ${previousRoute.groupName}`,
        `Confirmadas pelo WhatsApp: ${confirmedCount}/${totalCount}`,
        `Com recibo no grupo: ${dispatchTimeline?.deliveredMessages?.length || 0}/${totalCount}`
      ].join("\n"));
    }
    this.emitSnapshot();
  }

  private async sendSelfNotification(text: string) {
    const sock = this.sock;
    const ownJid = String(sock?.user?.id || "").replace(/:\d+@/, "@");
    if (!sock?.sendMessage || !ownJid || this.status !== "connected") {
      this.logger.warning("Aviso pessoal não enviado: número conectado indisponível.");
      return false;
    }

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await sock.sendMessage(ownJid, { text });
        this.logger.success("Aviso enviado ao WhatsApp do próprio cliente.");
        return true;
      } catch (error) {
        if (attempt === 3) {
          this.logger.warning(`Não consegui enviar o aviso pessoal: ${this.getErrorMessage(error)}.`);
          return false;
        }
        await this.delay(300 * attempt);
      }
    }
    return false;
  }

  private appendRouteMessageId(cycleId: number, messageId?: string) {
    if (!messageId) return;
    const current = this.routeMessageIdsByCycle.get(cycleId) || [];
    if (current.includes(messageId)) return;
    const next = [...current, messageId];
    this.routeMessageIdsByCycle.set(cycleId, next);
    const routeId = this.activeRouteByCycle.get(cycleId);
    if (routeId) {
      this.routeStore.update(routeId, { sentMessageIds: next });
    }
  }

  private async sendFastSequence(jid: string, mensagens: string[], cycleId: number, eventDetectedAt = Date.now(), sendStartedAt = Date.now(), trigger: RouteDispatch["trigger"] = "warmup") {
    try {
      const sock = this.sock;
      if (!sock) {
        this.logger.error("Não há conexão ativa no momento do disparo.");
        this.updateRouteDispatch(cycleId, 0, mensagens.length, undefined, true);
        this.recordDispatchMetrics({ eventDetectedAt, sendStartedAt, sendFinishedAt: Date.now(), confirmed: 0, total: mensagens.length, trigger, mode: this.monitoringMode });
        return;
      }

      if (mensagens.length === 1) {
        const sent = await this.sendSingleInstant(sock, jid, mensagens[0], cycleId);
        if (sent) {
          this.logger.success("Disparo concluído: 1/1 mensagem confirmada.");
        } else {
          this.logger.warning("Disparo terminou com atenção: 0/1 mensagem confirmada.");
        }
        this.updateRouteDispatch(cycleId, sent ? 1 : 0, 1, undefined, true);
        this.recordDispatchMetrics({ eventDetectedAt, sendStartedAt, sendFinishedAt: Date.now(), confirmed: sent ? 1 : 0, total: 1, trigger, mode: this.monitoringMode });
        return;
      }

      let confirmed = 0;

      for (const [index, mensagem] of mensagens.entries()) {
        const messageNumber = index + 1;
        if (cycleId !== this.sendCycleId || (!this.monitoringEnabled && trigger === "automatic")) break;

        try {
          await this.relayPreparedTextMessage(sock, jid, mensagem, index);
          this.logger.success(`Mensagem ${messageNumber} confirmada: ${mensagem}`);
          confirmed += 1;
        } catch (error) {
          const message = this.getErrorMessage(error);
          this.logger.warning(`Mensagem ${messageNumber} falhou no tiro instantâneo (${message}). Retentando...`);

          if (!this.isRetryableSendError(message)) {
            this.logger.error(`Erro ao enviar mensagem ${messageNumber}: ${message}`);
            break;
          }

          const retried = await this.sendMessageWithRetry(jid, mensagem, messageNumber, cycleId, true);
          if (!retried) {
            break;
          }

          confirmed += 1;
        }

        if (messageNumber === 1 && confirmed === 1 && mensagens.length > 1) {
          this.logger.info("Mensagem 1 confirmada. Enviando mensagem 2 imediatamente.");
        }
      }

      if (confirmed === mensagens.length) {
        this.logger.success(`Disparo concluído: ${confirmed}/${mensagens.length} mensagens confirmadas.`);
      } else {
        this.logger.warning(`Disparo terminou com atenção: ${confirmed}/${mensagens.length} mensagens confirmadas.`);
      }
      this.updateRouteDispatch(cycleId, confirmed, mensagens.length, undefined, true);
      this.recordDispatchMetrics({ eventDetectedAt, sendStartedAt, sendFinishedAt: Date.now(), confirmed, total: mensagens.length, trigger, mode: this.monitoringMode });
    } catch (error) {
      this.logger.error(`Erro inesperado no disparo turbo: ${this.getErrorMessage(error)}`);
      this.updateRouteDispatch(cycleId, 0, mensagens.length, undefined, true);
      this.recordDispatchMetrics({ eventDetectedAt, sendStartedAt, sendFinishedAt: Date.now(), confirmed: 0, total: mensagens.length, trigger, mode: this.monitoringMode });
    }
  }

  private async sendNuclearTargetSequence(
    jid: string,
    mensagens: string[],
    cycleId: number,
    eventDetectedAt = Date.now(),
    sendStartedAt = Date.now(),
    trigger: RouteDispatch["trigger"] = "automatic",
    timeline = this.createDispatchTimeline(eventDetectedAt, sendStartedAt, "race")
  ) {
    this.logger.info("☢️ Modo nuclear máximo: rajada paralela imediata após evento de abertura.");
    await this.sendAggressiveTargetSequence(jid, mensagens, cycleId, eventDetectedAt, sendStartedAt, trigger, timeline);
  }

  private async sendAggressiveTargetSequence(
    jid: string,
    mensagens: string[],
    cycleId: number,
    eventDetectedAt = Date.now(),
    sendStartedAt = Date.now(),
    trigger: RouteDispatch["trigger"] = "automatic",
    timeline = this.createDispatchTimeline(eventDetectedAt, sendStartedAt, "race")
  ) {
    let dispatchGateToken = "";
    let dispatchGateSettled = false;
    try {
      const sock = this.sock;
      if (!sock) {
        this.logger.error("Não há conexão ativa no momento do disparo.");
        this.updateRouteDispatch(cycleId, 0, mensagens.length, timeline, true);
        this.recordDispatchMetrics({ eventDetectedAt, sendStartedAt, sendFinishedAt: Date.now(), confirmed: 0, total: mensagens.length, timeline, trigger, mode: this.monitoringMode });
        this.stopMonitoringAfterTargetDispatch(cycleId);
        return;
      }

      const priority = this.getDispatchPriorityProfile();
      timeline.dispatchPriority = priority;
      const coordinatedByServer = this.shouldApplyDispatchPriorityDelay(trigger) && Boolean(this.dispatchGateRequester);
      if (coordinatedByServer) {
        const coordinationStartedAt = Date.now();
        const grant = await this.dispatchGateRequester!({
          clientEmail: this.clientEmail,
          groupKey: jid,
          eventDetectedAt,
          eventKey: this.getDispatchRaceEventKey(),
          targetDispatchMode: this.preparedTargetDispatchMode
        });
        timeline.coordinationWaitMs = Math.max(0, Date.now() - coordinationStartedAt);
        timeline.priorityDelayMs = Math.max(0, grant.waitedMs || 0);
        this.addTimelineEvent(timeline, "Coordenação de envio concluída", Date.now(), "info", `${timeline.coordinationWaitMs}ms no total; ${timeline.priorityDelayMs}ms aguardando prioridade.`);
        dispatchGateToken = grant.token;
        if (cycleId !== this.sendCycleId || (trigger === "automatic" && !this.monitoringEnabled)) {
          throw new Error("O ciclo do grupo foi encerrado antes do envio.");
        }
      } else if (this.shouldApplyDispatchPriorityDelay(trigger) && priority.delayMs > 0) {
        timeline.priorityDelayMs = priority.delayMs;
        this.addTimelineEvent(timeline, "Prioridade de corrida aplicada", Date.now(), "info", `Nível ${priority.level}: ${priority.delayMs}ms`);
        await this.delay(priority.delayMs);
        if (cycleId !== this.sendCycleId || (trigger === "automatic" && !this.monitoringEnabled)) {
          throw new Error("Ciclo cancelado durante prioridade de corrida.");
        }
      }

      const speculativeSecondLane = mensagens.length > 1 && this.shouldUseSpeculativeSecondLane(trigger);
      const recovery: TargetRecovery = { socket: sock, connectionId: this.activeConnectionId, armed: this.monitoringEnabled };
      timeline.secondLaneMode = speculativeSecondLane ? "speculative" : "ack-gated";
      let releaseFirstMessageLane = () => undefined;
      const firstMessageLane = new Promise<void>((resolve) => {
        releaseFirstMessageLane = resolve;
      });
      const jobs = mensagens.map((mensagem, index) => {
        const messageNumber = index + 1;
        const fullMessage =
          this.preparedRelayMessages[index] ||
          this.buildRelayTextMessage(sock, jid, mensagem);

        const firstAttempt = (async () => {
          if (cycleId !== this.sendCycleId || (trigger === "automatic" && !this.monitoringEnabled)) {
            throw new Error("Ciclo cancelado pelo painel ou por nova abertura.");
          }
          if (index > 0) await firstMessageLane;
          const baseStaggerMs = trigger === "manual" ? MANUAL_ROUTE_SELECTION_STAGGER_MS : TARGET_PARALLEL_STAGGER_MS;
          // A primeira mensagem decide a corrida e nunca deve esperar. Se o WhatsApp
          // já recusou rajadas, a adaptação protege apenas as mensagens seguintes.
          const adaptiveStaggerMs =
            index > 0 && trigger === "automatic" && this.monitoringMode === "target"
              ? this.adaptiveOpeningSettleMs
              : 0;
          const staggerMs = index === 0 ? 0 : baseStaggerMs * index + adaptiveStaggerMs;
          if (staggerMs > 0) await this.delay(staggerMs);
          if (recovery.check) await recovery.check;
          if (recovery.blocked) throw new Error(recovery.blocked);
          if (cycleId !== this.sendCycleId || this.stopping || this.sock !== sock || (trigger === "automatic" && !this.monitoringEnabled)) {
            throw new Error("Ciclo cancelado antes do relay.");
          }
          if (sock.ws?.isOpen === false) throw new Error("Socket closed before relay");
          const calledAt = Date.now();
          if (!timeline.firstRelayCalledAt) {
            timeline.firstRelayCalledAt = new Date(calledAt).toISOString();
            timeline.firstRelayCallMs = Math.max(0, calledAt - sendStartedAt);
          }
          this.addTimelineEvent(timeline, `Relay ${messageNumber} chamado`, calledAt, "info", String(fullMessage?.key?.id || ""));
          this.trackOutboundRaceMessage(jid, String(fullMessage?.key?.id || ""), messageNumber, cycleId, timeline, calledAt);
          const relay = this.relayPreparedMessage(sock, jid, fullMessage);
          if (index === 0 && speculativeSecondLane) releaseFirstMessageLane();
          await relay;
          return String(fullMessage?.key?.id || "");
        })();

        const finalPromise = firstAttempt
          .catch((error) => {
            if (error instanceof UnconfirmedSend) {
              (timeline.unconfirmedMessages ??= []).push(messageNumber);
              throw error;
            }
            const failedId = String(fullMessage?.key?.id || "");
            this.outboundRaceTracking.delete(failedId);
            if (error instanceof RejectedSend) {
              const ids = this.routeMessageIdsByCycle.get(cycleId);
              if (ids?.includes(failedId)) this.routeMessageIdsByCycle.set(cycleId, ids.filter(id => id !== failedId));
            }
            return this.retryTargetMessageAfterFailure(jid, mensagens[index], messageNumber, cycleId, error, timeline, recovery);
          })
          .then((messageId) => {
            if (index === 0 && dispatchGateToken) {
              dispatchGateSettled = true;
              if (messageId) this.dispatchGateRelayReporter?.(dispatchGateToken, this.clientEmail, Date.now());
              else this.dispatchGateFailureReporter?.(dispatchGateToken, this.clientEmail, Date.now());
            }
            if (!messageId) return messageId;
            const acceptedCount = (this.acceptedMessageCountByCycle.get(cycleId) || 0) + 1;
            this.acceptedMessageCountByCycle.set(cycleId, acceptedCount);
            if (this.pendingOcrReconnectDispatch?.interruptedCycleId === cycleId) {
              this.pendingOcrReconnectDispatch = undefined;
              this.logger.success(
                "[ROMANEIO] O WhatsApp aceitou a mensagem antes de concluir a queda. Reenvio após reconexão cancelado."
              );
            }
            const ackAt = Date.now();
            if (!timeline.firstAckAt) {
              timeline.firstAckAt = new Date(ackAt).toISOString();
              timeline.firstAckMs = Math.max(0, ackAt - sendStartedAt);
              timeline.ackWaitMs = Math.max(0, ackAt - new Date(timeline.firstRelayCalledAt || timeline.sendStartedAt).getTime());
            }
            this.appendRouteMessageId(cycleId, messageId);
            this.addTimelineEvent(timeline, `Mensagem ${messageNumber} confirmada`, ackAt, "success");
            this.logger.info(`Mensagem alvo ${messageNumber} aceita pelo servidor do WhatsApp.`);
            return messageId;
          })
          .catch((error) => {
            if (index === 0 && dispatchGateToken && !dispatchGateSettled) {
              dispatchGateSettled = true;
              this.dispatchGateFailureReporter?.(dispatchGateToken, this.clientEmail, Date.now());
            }
            throw error;
          });
        if (index === 0) {
          void finalPromise.then(releaseFirstMessageLane, releaseFirstMessageLane);
        }

        // Observe falhas imediatamente; o relatório final preserva o motivo
        // mesmo enquanto outra mensagem aguarda confirmação.
        const settledFinalPromise = Promise.allSettled([finalPromise]).then(([result]) => result);

        const timedInitialAttempt = index === 0
          ? this.withTimeout(firstAttempt, TARGET_ACK_TIMEOUT_MS)
          : firstMessageLane.then(() => this.withTimeout(firstAttempt, TARGET_ACK_TIMEOUT_MS));
        const initialPromise = timedInitialAttempt.then(
          () => ({ status: "acked" as const, messageNumber }),
          (error) => {
            const message = this.getErrorMessage(error);
            if (message === "ack-timeout") {
              if (index === 0) releaseFirstMessageLane();
              timeline.timeoutUsed = true;
              this.addTimelineEvent(timeline, `ACK ${messageNumber} pendente`, Date.now(), "warning", `${TARGET_ACK_TIMEOUT_MS}ms sem confirmação`);
              return { status: "timeout" as const, messageNumber };
            }
            this.addTimelineEvent(timeline, `Falha rápida ${messageNumber}`, Date.now(), "warning", message);
            return { status: "failed" as const, messageNumber, error };
          }
        );

        return { initialPromise, finalPromise: settledFinalPromise };
      });

      const initialResults = await Promise.all(jobs.map((job) => job.initialPromise));
      const quickConfirmed = initialResults.filter((result) => result.status === "acked").length;
      const pendingAck = initialResults.filter((result) => result.status === "timeout").length;
      const quickFailed = initialResults.filter((result) => result.status === "failed").length;

      this.logger.info(
        `Modo corrida: chamadas feitas em ${Date.now() - sendStartedAt}ms. ACK rápido ${quickConfirmed}/${mensagens.length}, pendente ${pendingAck}, falha rápida ${quickFailed}.`
      );
      this.performanceMetrics.activeQueue = pendingAck + quickFailed;
      this.addTimelineEvent(timeline, "Chamadas finalizadas", Date.now(), pendingAck || quickFailed ? "warning" : "success", `${quickConfirmed}/${mensagens.length} ACK rápido`);
      this.updateRouteDispatch(cycleId, quickConfirmed, mensagens.length, timeline);
      this.emitSnapshot();
      this.addStatusEvent("dispatch", `${triggerLabelForEvent(trigger)} chamado: ${quickConfirmed}/${mensagens.length} ACK rápido, ${pendingAck} pendente.`);
      const confirmed = await this.finishTargetDispatch({
        jobs: jobs.map((job) => job.finalPromise),
        cycleId,
        total: mensagens.length,
        eventDetectedAt,
        sendStartedAt,
        trigger,
        timeline
      });
      // If a close superseded this attempt while the ACK was in flight, a
      // positive or ambiguous result still consumes this arm, never a new one.
      const closedDuringRelay = this.activeSendCycleId === cycleId && this.grupoJaFechouDepoisDoInicio
        && this.sock === sock && (confirmed > 0 || timeline.unconfirmedMessages?.length);
      this.stopMonitoringAfterTargetDispatch(closedDuringRelay ? this.sendCycleId : cycleId, confirmed, mensagens.length);
    } catch (error) {
      if (dispatchGateToken && !dispatchGateSettled) {
        dispatchGateSettled = true;
        this.dispatchGateFailureReporter?.(dispatchGateToken, this.clientEmail, Date.now());
      }
      if (cycleId !== this.sendCycleId && !timeline.firstRelayCalledAt) {
        // An old grant may finish after a successful recovery. Close its
        // audit record without replacing the result of the newer attempt.
        timeline.finishedAt = new Date().toISOString();
        this.addTimelineEvent(timeline, "Ciclo encerrado antes do envio", Date.now(), "info");
        this.updateRouteDispatch(cycleId, 0, mensagens.length, timeline, true);
        this.activeRouteByCycle.delete(cycleId);
        this.routeMessageIdsByCycle.delete(cycleId);
        this.acceptedMessageCountByCycle.delete(cycleId);
        if (this.activeSignalProfileTimeline === timeline) this.activeSignalProfileTimeline = undefined;
        return;
      }
      this.logger.error(`Erro inesperado no disparo agressivo: ${this.getErrorMessage(error)}`);
      this.addTimelineEvent(timeline, "Erro inesperado", Date.now(), "error", this.getErrorMessage(error));
      this.updateRouteDispatch(cycleId, 0, mensagens.length, timeline, true);
      this.updateAdaptiveOpeningSettle(timeline);
      this.recordDispatchMetrics({ eventDetectedAt, sendStartedAt, sendFinishedAt: Date.now(), confirmed: 0, total: mensagens.length, timeline, trigger, mode: this.monitoringMode });
      this.stopMonitoringAfterTargetDispatch(cycleId);
      if (this.activeSignalProfileTimeline === timeline) this.activeSignalProfileTimeline = undefined;
    }
  }

  private async finishTargetDispatch(input: {
    jobs: Promise<PromiseSettledResult<string | false>>[];
    cycleId: number;
    total: number;
    eventDetectedAt: number;
    sendStartedAt: number;
    trigger: RouteDispatch["trigger"];
    timeline: RouteDispatchTimeline;
  }) {
    const results = await Promise.all(input.jobs);
    let confirmed = 0;
    results.forEach((result, index) => {
      const messageNumber = index + 1;
      if (result.status === "fulfilled" && result.value) {
        confirmed += 1;
        return;
      }

      const message = result.status === "rejected" ? this.getErrorMessage(result.reason) : "Não confirmou após retry.";
      this.addTimelineEvent(input.timeline, `Mensagem ${messageNumber} falhou`, Date.now(), "error", message);
      this.logger.warning(`Mensagem alvo ${messageNumber} não confirmou no modo corrida: ${message}`);
    });

    confirmed = Math.max(confirmed, input.timeline.acceptedMessages?.length || 0);
    const finishedAt = Date.now();
    input.timeline.finishedAt = new Date(finishedAt).toISOString();
    input.timeline.totalDurationMs = Math.max(0, finishedAt - input.sendStartedAt);

    if (confirmed === input.total) {
      this.logger.info(
        `Confirmação final do WhatsApp em ${input.timeline.totalDurationMs}ms: ${confirmed}/${input.total}. ` +
        `Primeiro relay saiu em ${input.timeline.firstRelayCallMs ?? 0}ms.`
      );
    } else {
      this.logger.warning(`Disparo modo corrida terminou com atenção em ${input.timeline.totalDurationMs}ms: ${confirmed}/${input.total}.`);
    }

    this.updateRouteDispatch(input.cycleId, confirmed, input.total, input.timeline, true);
    this.updateAdaptiveOpeningSettle(input.timeline);
    this.recordDispatchMetrics({
      eventDetectedAt: input.eventDetectedAt,
      sendStartedAt: input.sendStartedAt,
      sendFinishedAt: finishedAt,
      confirmed,
      total: input.total,
      timeline: input.timeline,
      trigger: input.trigger,
      mode: this.monitoringMode
    });
    this.addStatusEvent("dispatch", `${triggerLabelForEvent(input.trigger)} · ${confirmed}/${input.total} aceita(s) pelo WhatsApp.`);
    this.activeRouteByCycle.delete(input.cycleId);
    this.routeMessageIdsByCycle.delete(input.cycleId);
    this.acceptedMessageCountByCycle.delete(input.cycleId);
    if (this.activeSignalProfileTimeline === input.timeline) this.activeSignalProfileTimeline = undefined;
    return confirmed;
  }

  // A close can arrive before a negative ACK. The original close handler
  // could not safely release the pending lane until the refusal arrived.
  private async resolveLateGroupRejection(jid: string, cycleId: number, recovery: TargetRecovery) {
    if (!recovery.armed || !this.monitoringEnabled || this.activeSendCycleId !== cycleId
      || !this.grupoJaFechouDepoisDoInicio || this.hasUnresolvedRelay(cycleId)
      || recovery.blocked || recovery.check || recovery.connectionId !== this.activeConnectionId
      || recovery.socket !== this.sock || jid !== this.preparedTargetJid) return;
    if (this.groupState === "closed") {
      this.releaseUnsentCycleOnClose();
      this.scheduleClosingWarmup();
    } else if (this.groupState === "open") {
      const openingCycle = this.sendCycleId;
      recovery.check = this.checkGroupAfterRejection(jid, openingCycle, recovery);
      await recovery.check;
      if (recovery.blocked || openingCycle !== this.sendCycleId || this.activeSendCycleId !== cycleId) return;
      this.releaseUnsentCycleOnClose();
      this.handleGroupsUpdate([{ id: jid, announce: false }], recovery.connectionId, this.lastOpeningSignalAt);
    }
  }

  private async retryTargetMessageAfterFailure(
    jid: string,
    mensagem: string,
    messageNumber: number,
    cycleId: number,
    error: unknown,
    timeline: RouteDispatchTimeline,
    recovery: TargetRecovery = { socket: this.sock, connectionId: this.activeConnectionId, armed: this.monitoringEnabled }
  ): Promise<string | false> {
    if (this.stopping) return false;
    if (cycleId !== this.sendCycleId) {
      if (error instanceof RejectedSend) {
        if (error.code === "420" && !error.waitRequested) await this.resolveLateGroupRejection(jid, cycleId, recovery);
        throw error;
      }
      return false;
    }
    const firstMessage = this.getErrorMessage(error);
    if (error instanceof UnconfirmedSend) throw error;
    if (error instanceof RejectedSend) {
      this.groupMetadataCache.delete(jid);
      this.preparedSenderKeys?.invalidate(jid);
      if (error.waitRequested || ["403", "429", "463"].includes(error.code)) recovery.blocked = firstMessage;
      if (recovery.blocked || !["420", "500", "503"].includes(error.code)) throw error;
      if (error.code === "420") {
        if (recovery.check) throw error;
        this.addTimelineEvent(timeline, "Recusa 420", Date.now(), "warning", "Conferindo a permissão atual do grupo antes de tentar novamente.");
        this.logger.warning("WhatsApp recusou a mensagem (420). Vou conferir o grupo antes de uma única nova tentativa.");
        recovery.check = this.checkGroupAfterRejection(jid, cycleId, recovery);
      }
    }
    if (this.isConnectionUnavailableError(firstMessage)) {
      if (this.hasUnresolvedRelay(cycleId) || this.acceptedMessageCountByCycle.get(cycleId)) throw error;
      if (this.preparedTargetDispatchMode === "ocr") {
        this.deferOcrDispatchUntilReconnect(
          this.activeSendTrigger === "manual" ? "manual" : "automatic",
          cycleId
        );
      } else if (this.activeSendTrigger === "automatic" && !timeline.firstRelayCalledAt && this.monitoringEnabled) {
        this.grupoJaFechouDepoisDoInicio = true;
        this.logger.warning("Conexão indisponível antes do envio. Códigos guardados até confirmar a abertura.");
      } else {
        throw error;
      }
      if (cycleId === this.sendCycleId) this.sendCycleId += 1;
      return false;
    }
    if (!(error instanceof RejectedSend) && !this.isRetryableSendError(firstMessage)) throw error;

    const firstNotAcceptable = this.isNotAcceptableError(firstMessage);
    if (firstNotAcceptable) {
      timeline.notAcceptableCount += 1;
      this.scheduleNotAcceptableDiagnosis(jid, cycleId);
    }

    const delays = error instanceof RejectedSend ? [error.code === "420" ? 0 : 250] : firstNotAcceptable ? NOT_ACCEPTABLE_RETRY_DELAYS_MS : GENERIC_RETRY_DELAYS_MS;
    for (let attempt = 0; attempt < delays.length; attempt += 1) {
      if (cycleId !== this.sendCycleId) return false;
      if (delays[attempt]) await this.delay(delays[attempt]);
      if (recovery.check) await recovery.check;
      if (recovery.blocked) throw new Error(recovery.blocked);
      if (cycleId !== this.sendCycleId || this.stopping) return false;
      if (recovery.socket !== this.sock || recovery.connectionId !== this.activeConnectionId
        || (recovery.armed && !this.monitoringEnabled) || this.sock?.ws?.isOpen === false) return false;
      if (timeline.acceptedMessages?.includes(messageNumber) || timeline.unconfirmedMessages?.includes(messageNumber)) return false;
      try {
        if (!this.sock) throw new Error("Não há conexão ativa para retry.");
        const sent = this.buildRelayTextMessage(this.sock, jid, mensagem);
        const messageId = String(sent.key.id);
        timeline.retryUsed = true;
        this.addTimelineEvent(timeline, `Retry ${messageNumber}.${attempt + 1}`, Date.now(), "info", firstMessage);
        this.trackOutboundRaceMessage(jid, messageId, messageNumber, cycleId, timeline, Date.now());
        try {
          await this.relayPreparedMessage(this.sock, jid, sent, false);
        } catch (retryError) {
          if (retryError instanceof UnconfirmedSend) (timeline.unconfirmedMessages ??= []).push(messageNumber);
          else this.outboundRaceTracking.delete(messageId);
          throw retryError;
        }
        this.appendRouteMessageId(cycleId, messageId);
        return messageId || false;
      } catch (nextError) {
        if (nextError instanceof UnconfirmedSend) throw nextError;
        if (nextError instanceof RejectedSend) {
          if (nextError.waitRequested || ["403", "420", "429", "463"].includes(nextError.code)) recovery.blocked = nextError.message;
          throw nextError;
        }
        const nextMessage = this.getErrorMessage(nextError);
        if (this.isNotAcceptableError(nextMessage)) {
          timeline.notAcceptableCount += 1;
          this.scheduleNotAcceptableDiagnosis(jid, cycleId);
        }
        if (!this.isRetryableSendError(nextMessage) || attempt === delays.length - 1) {
          throw nextError;
        }
      }
    }

    return false;
  }

  private withTimeout<T>(promise: Promise<T>, timeoutMs: number, message = "ack-timeout"): Promise<T> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        }
      );
    });
  }

  private stopMonitoringAfterTargetDispatch(cycleId: number, confirmed = 0, total = 0) {
    if (cycleId !== this.sendCycleId) return;
    if (this.targetSimulationCycles.has(cycleId)) return;
    if (this.monitoringMode !== "target") return;
    if (!this.monitoringEnabled) return;
    if (this.pendingOcrReconnectDispatch?.interruptedCycleId === cycleId) {
      this.logger.warning("[ROMANEIO] Disparo interrompido pela conexão. Bot continua armado aguardando reconexão.");
      this.emitSnapshot();
      return;
    }

    this.monitoringEnabled = false;
    this.armedAt = undefined;
    this.cancelPendingRouteImageBatch();
    this.invalidateInternalWarmState();
    this.clearHealthCheckTimer();
    this.clearWarmKeepAliveTimer();
    if (!confirmed) this.logger.error("Nenhuma mensagem confirmada pelo WhatsApp. Bot parado. Confira o grupo e a falha na Timeline antes de rearmar.");
    else this.logger.info(`WhatsApp aceitou ${confirmed}/${total} mensagem(ns). Bot parado para evitar duplicidade.`);
    this.keepIdlePreparationAlive();
    this.emitSnapshot();
  }

  private async sendSingleInstant(sock: any, jid: string, mensagem: string, cycleId: number) {
    if (cycleId !== this.sendCycleId) return false;

    try {
      await this.relayPreparedTextMessage(sock, jid, mensagem, 0);
      this.logger.success(`Mensagem 1 confirmada: ${mensagem}`);
      return true;
    } catch (error) {
      const message = this.getErrorMessage(error);
      this.logger.warning(`Mensagem 1 falhou no tiro instantâneo (${message}). Retentando...`);

      if (!this.isRetryableSendError(message)) {
        this.logger.error(`Erro ao enviar mensagem 1: ${message}`);
        return false;
      }

      return this.sendMessageWithRetry(jid, mensagem, 1, cycleId, true);
    }
  }

  private async sendBurstMessage(
    jid: string,
    mensagem: string,
    messageNumber: number,
    cycleId: number,
    initialDelay: number
  ) {
    if (initialDelay > 0) {
      await this.delay(initialDelay);
    }

    if (cycleId !== this.sendCycleId) return false;

    const sent = await this.sendMessageWithRetry(jid, mensagem, messageNumber, cycleId);
    if (!sent) {
      this.logger.warning(
        `Mensagem ${messageNumber} não confirmou mesmo na rajada instantânea.`
      );
    }

    return sent;
  }

  private async relayTextMessage(sock: any, jid: string, mensagem: string) {
    const fullMessage = this.buildRelayTextMessage(sock, jid, mensagem);
    await this.relayPreparedMessage(sock, jid, fullMessage);
    return fullMessage;
  }

  private async relayPreparedTextMessage(sock: any, jid: string, mensagem: string, index: number) {
    const fullMessage = this.preparedRelayMessages[index] || this.buildRelayTextMessage(sock, jid, mensagem);
    await this.relayPreparedMessage(sock, jid, fullMessage);
    return fullMessage;
  }

  private trackOutboundRaceMessage(jid: string, messageId: string, number: number, cycleId: number, timeline: RouteDispatchTimeline, relayCalledAt: number) {
    if (!messageId) return;
    const tracking = { jid, number, cycleId, timeline, relayCalledAt, routeId: this.activeRouteByCycle.get(cycleId) };
    this.outboundRaceTracking.set(messageId, tracking);
    const cleanupTimer = setTimeout(() => {
      if (this.outboundRaceTracking.get(messageId) === tracking) this.outboundRaceTracking.delete(messageId);
    }, 5 * 60_000);
    cleanupTimer.unref?.();
  }

  private hasUnresolvedRelay(cycleId?: number) {
    return cycleId !== undefined && [...this.outboundRaceTracking.values()].some((entry) => entry.cycleId === cycleId);
  }

  private attachRaceTrackingRoute(cycleId: number, routeId: string) {
    for (const tracking of this.outboundRaceTracking.values()) {
      if (tracking.cycleId === cycleId) tracking.routeId = routeId;
    }
  }

  private recordGroupConfirmation(jid: string, id: string, delivered: boolean) {
    const tracking = this.outboundRaceTracking.get(id);
    if (!tracking || tracking.jid !== jid) return;
    const { timeline, number, routeId } = tracking;
    const accepted = timeline.acceptedMessages ??= [];
    const receipts = timeline.deliveredMessages ??= [];
    if (accepted.includes(number) && (!delivered || receipts.includes(number))) return;
    const now = Date.now();
    if (!accepted.includes(number)) {
      this.recordSocketResponse();
      accepted.push(number);
      timeline.unconfirmedMessages = timeline.unconfirmedMessages?.filter((value) => value !== number);
      if (!timeline.firstAckAt) {
        timeline.firstAckAt = new Date(now).toISOString();
        timeline.firstAckMs = Math.max(0, now - Date.parse(timeline.sendStartedAt));
        timeline.ackWaitMs = Math.max(0, now - tracking.relayCalledAt);
      }
    }
    if (delivered) {
      receipts.push(number);
      if (!timeline.firstGroupEchoAt) {
        timeline.firstGroupEchoAt = new Date(now).toISOString();
        timeline.firstGroupEchoMs = Math.max(0, now - Date.parse(timeline.sendStartedAt));
        this.performanceMetrics.lastFirstGroupEchoMs = timeline.firstGroupEchoMs;
      }
      this.addTimelineEvent(timeline, `Recibo de entrega da mensagem ${number}`, now, "success");
      this.logger.success(`Mensagem alvo ${number} com recibo de entrega no grupo.`);
    } else if (timeline.finishedAt) {
      this.addTimelineEvent(timeline, `Confirmação tardia da mensagem ${number}`, now, "success");
    }
    if (!routeId || !timeline.finishedAt) return;

    // Late evidence belongs to the original attempt, even after another arm.
    const route = this.routeStore.all().find((item) => item.id === routeId && item.groupJid === jid);
    if (!route) return;
    const confirmedCount = Math.max(route.confirmedCount, accepted.length);
    const status = this.groupDispatchStatus(confirmedCount, route.totalCount, timeline);
    const sentMessageIds = route.sentMessageIds.includes(id) ? route.sentMessageIds : [...route.sentMessageIds, id];
    this.routeStore.update(routeId, { confirmedCount, status, sentMessageIds, dispatchTimeline: timeline });
    const queued = this.dispatchQueueStore.all().find((item) => item.routeId === routeId);
    if (queued && queued.confirmedCount !== confirmedCount) {
      this.dispatchQueueStore.markFinished(queued.id, confirmedCount === route.totalCount ? "sent" : "partial", confirmedCount);
    }
    if (route.ocr?.analysisId && this.ocrRouteSelection.analysisId === route.ocr.analysisId) {
      this.showOcrDispatchResult(confirmedCount, route.totalCount, timeline);
    }
    this.emitSnapshot();
  }

  private buildRelayTextMessage(sock: any, jid: string, mensagem: string) {
    const messageId = generateMessageIDV2(sock.user?.id);
    return generateWAMessageFromContent(
      jid,
      { conversation: mensagem },
      {
        userJid: sock.user?.id,
        messageId,
        timestamp: new Date()
      }
    );
  }

  private relayPreparedMessage(sock: any, jid: string, fullMessage: any, useCache = true) {
    const messageId = String(fullMessage?.key?.id || "");
    return this.groupConfirmations.send(sock, jid, messageId, () => sock.relayMessage(jid, fullMessage.message, {
      messageId,
      useUserDevicesCache: useCache,
      useCachedGroupMetadata: useCache
    }));
  }

  private montarMensagens(config = this.configStore.load()) {
    const { nomeEnvio, codigosMensagensAlvo, codigosMensagensTeste } = config;
    this.mensagensProntasAlvo = (codigosMensagensAlvo || [])
      .map((codigo) => `${nomeEnvio} ${codigo}`)
      .filter(Boolean);
    this.mensagensProntasTeste = (codigosMensagensTeste || [])
      .map((codigo) => `${nomeEnvio} ${codigo}`)
      .filter(Boolean);
  }

  private syncMessagesFromConfig(config = this.configStore.load()) {
    // reload messages from config for both alvo and teste
    this.montarMensagens(config);
  }

  private prepareSendPlan() {
    const config = this.configStore.load();
    this.preparedNuclearMode = Boolean(config.nuclearMode);
    this.preparedTargetDispatchMode = config.targetDispatchMode;
    this.syncMessagesFromConfig(config);
    const activeGroup = this.getActiveMonitoringGroup(config);

    this.preparedTargetJid = activeGroup.jid;
    this.preparedMessages = this.monitoringMode === "test"
      ? this.buildWarmupMessages()
      : config.targetDispatchMode === "ocr"
      ? this.pendingOcrMessages.length
      ? [...this.pendingOcrMessages]
      : []
      : [...this.mensagensProntasAlvo];

    if (this.monitoringMode === "target" && config.targetDispatchMode !== "ocr" && this.preparedMessages.length > MAX_OUTGOING_MESSAGES) {
      this.preparedMessages = this.preparedMessages.slice(0, MAX_OUTGOING_MESSAGES);
      this.logger.warning(
        `Limite máximo de ${MAX_OUTGOING_MESSAGES} mensagens ativo. As duas primeiras mensagens serão preparadas para envio.`
      );
    }

    if (this.sock && this.preparedTargetJid) {
      this.ensurePreparedRelayMessages(this.preparedTargetJid, this.preparedMessages);
    } else {
      this.preparedRelayMessages = [];
      this.preparedRelaySignature = "";
      this.preparedRelayBuiltAt = 0;
    }

    return Boolean(
      this.preparedTargetJid &&
      (this.preparedMessages.length || (this.monitoringMode === "target" && config.targetDispatchMode === "ocr"))
    );
  }

  private resetWarmupState() {
    this.warmupMessagesSent = 0;
    this.warmupCompleted = false;
    this.emitSnapshot();
  }

  private async sendMessageWithRetry(
    jid: string,
    mensagem: string,
    messageNumber: number,
    cycleId: number,
    skipInstantAttempt = false
  ) {
    const config = this.configStore.load();
    const minDelay = Math.max(0, config.minSendDelayMs || 0);
    let delays = [minDelay, 10, 20, 35, 55, 85, 130, 210, 320]
      .filter((delay, index, items) => delay > 0 || index === 0)
      .filter((delay, index, items) => items.indexOf(delay) === index);

    for (let attempt = skipInstantAttempt ? 1 : 0; attempt <= delays.length; attempt += 1) {
      if (cycleId !== this.sendCycleId) {
        this.logger.warning(`Mensagem ${messageNumber} cancelada porque começou outro ciclo de abertura.`);
        return false;
      }

      if (attempt > 0) {
        await this.delay(delays[attempt - 1]);
      }

      if (cycleId !== this.sendCycleId) {
        this.logger.warning(`Mensagem ${messageNumber} cancelada porque começou outro ciclo de abertura.`);
        return false;
      }

      try {
        if (attempt > 0) {
          this.logger.info(`Tentando novamente mensagem ${messageNumber} (${attempt + 1}/${delays.length + 1}).`);
        }

        await this.relayTextMessage(this.sock, jid, mensagem);
        this.logger.success(`Mensagem ${messageNumber} confirmada: ${mensagem}`);
        return true;
      } catch (error) {
        const message = this.getErrorMessage(error);

        if (!this.isRetryableSendError(message) || attempt === delays.length) {
          this.logger.error(`Erro ao enviar mensagem ${messageNumber}: ${message}`);
          if (this.isNotAcceptableError(message)) {
            this.scheduleNotAcceptableDiagnosis(jid, cycleId);
          }
          return false;
        }

        this.logger.warning(`WhatsApp ainda não aceitou mensagem ${messageNumber} (${message}). Retentando...`);
        if (this.isNotAcceptableError(message)) {
          delays = NOT_ACCEPTABLE_RETRY_DELAYS_MS;
          this.scheduleNotAcceptableDiagnosis(jid, cycleId);
        }
      }
    }

    return false;
  }

  private isRetryableSendError(errorMessage: string) {
    const normalizedMessage = errorMessage.toLowerCase();
    return (
      normalizedMessage.includes("not-acceptable") ||
      normalizedMessage.includes("timed out") ||
      normalizedMessage.includes("timeout") ||
      normalizedMessage.includes("temporarily")
    );
  }

  private isConnectionUnavailableError(errorMessage: string) {
    const normalizedMessage = errorMessage.toLowerCase();
    return (
      normalizedMessage.includes("connection closed") ||
      normalizedMessage.includes("connection is closed") ||
      normalizedMessage.includes("socket closed") ||
      normalizedMessage.includes("socket is closed") ||
      normalizedMessage.includes("websocket") ||
      normalizedMessage.includes("not connected") ||
      normalizedMessage.includes("não há conexão ativa")
    );
  }

  private isNotAcceptableError(errorMessage: string) {
    return errorMessage.toLowerCase().includes("not-acceptable");
  }

  private scheduleNotAcceptableDiagnosis(jid: string, cycleId: number) {
    if (this.diagnosedNotAcceptableCycles.has(cycleId)) return;
    setTimeout(() => {
      void this.diagnoseNotAcceptable(jid, cycleId);
    }, 2500);
  }

  private updateAdaptiveOpeningSettle(timeline?: RouteDispatchTimeline) {
    if (!timeline || this.monitoringMode !== "target") return;
    if (timeline.notAcceptableCount >= 2) {
      this.adaptiveOpeningSettleMs = Math.min(60, this.adaptiveOpeningSettleMs + 15);
      return;
    }
    if (timeline.notAcceptableCount === 0 && this.adaptiveOpeningSettleMs > 0) {
      this.adaptiveOpeningSettleMs = Math.max(0, this.adaptiveOpeningSettleMs - 15);
    }
  }

  private shouldUseSpeculativeSecondLane(trigger: RouteDispatch["trigger"]) {
    if (
      trigger !== "automatic" ||
      this.monitoringMode !== "target" ||
      this.getCurrentInternalWarmState() !== "ready"
    ) {
      return false;
    }

    // A conexão já está aquecida: não aguarde três corridas anteriores para
    // liberar a segunda rota. Ela sai logo depois da primeira chamada; qualquer
    // recusa continua coberta pelo retry, sem atrasar a rota que abriu a corrida.
    return true;
  }

  private maybeAlertNotAcceptable(count: number) {
    if (count < NOT_ACCEPTABLE_ALERT_THRESHOLD) return;
    const now = Date.now();
    if (now - this.lastNotAcceptableAlertAt < 1000 * 60 * 5) return;
    this.lastNotAcceptableAlertAt = now;
    this.logger.warning(
      `Alerta de velocidade: WhatsApp recusou envio ${count} vez(es) como not-acceptable neste disparo. O bot ativou retry/adaptação automática.`
    );
    this.addStatusEvent("error", `not-acceptable alto: ${count} tentativa(s) recusadas pelo WhatsApp.`);
  }

  private startHealthCheck() {
    this.clearHealthCheckTimer();
    this.healthCheckTimer = setInterval(() => {
      void this.runHealthCheck().catch(error => this.logger.warning(`[WhatsApp] Falha ao verificar a conexão. ${this.getErrorMessage(error)}`));
    }, HEALTH_CHECK_INTERVAL_MS);
    this.healthCheckTimer.unref?.();
  }

  private startWarmKeepAlive(reason: "armado" | "reconexão" | "timer" = "armado") {
    this.clearWarmKeepAliveTimer();
    const config = this.configStore.load();

    const intervalMs = this.getWarmKeepAliveIntervalMs(config);
    this.warmKeepAliveIntervalMs = intervalMs;
    this.warmKeepAliveTimer = setInterval(() => {
      const warm = this.warmKeepAliveRun;
      if (warm && warm.socket === this.sock && warm.generation === this.warmGeneration && warm.group === this.preparedTargetJid) {
        void this.checkOpeningDuringWarmup(warm.group).catch(error =>
          this.logger.warning(`Não foi possível conferir a abertura durante a preparação. ${this.getErrorMessage(error)}`));
        return;
      }
      void this.runWarmKeepAlive("timer");
    }, intervalMs);
    this.warmKeepAliveTimer.unref?.();

    const initialWarmup = this.runWarmKeepAlive(reason, config);
    void initialWarmup.catch(() => undefined);
    return initialWarmup;
  }

  // A device lookup may outlast the next timer. Only recheck permissions,
  // without starting another warmup or racing an existing metadata request.
  private async checkOpeningDuringWarmup(group: string) {
    if (!group || this.metadataRequests.has(group) || this.stopping || this.status !== "connected"
      || !this.monitoringEnabled || this.monitoringMode !== "target" || this.sock?.ws?.isOpen === false
      || this.criticalDispatchInProgress || this.activeSendCycle || Date.now() - this.lastOpeningSignalAt < 3_000
      || this.processingImageIds.size || this.ocrRouteSelection.status === "analyzing"
      || group !== this.getActiveMonitoringGroup().jid) return;

    if (this.preparedTargetDispatchMode === "ocr") {
      if (this.ocrRouteSelection.status === "confirmed" && this.ocrRouteSelection.dispatchState === "waiting") {
        await this.dispatchPreparedOcrIfGroupOpen(this.pendingOcrDispatchTrigger, { openingSignal: "metadata_check", refreshState: true });
      }
    } else if (this.grupoJaFechouDepoisDoInicio && this.preparedMessages.length) {
      await this.checkManualGroupNotice(group, "metadata_check", Date.now());
    }
  }

  private getDispatchRaceEventKey() {
    if (this.preparedTargetDispatchMode !== "ocr") return undefined;
    const analysisId = String(this.lastOcrInsight?.analysisId || "");
    const clientPrefix = `${this.clientEmail}:`;
    return analysisId.startsWith(clientPrefix) ? analysisId.slice(clientPrefix.length) : analysisId || undefined;
  }

  private scheduleClosingWarmup() {
    if (this.closingWarmupTimer) clearTimeout(this.closingWarmupTimer);
    this.closingWarmupTimer = setTimeout(() => {
      this.closingWarmupTimer = undefined;
      if (this.groupState !== "closed" || this.criticalDispatchInProgress || this.activeSendCycle) return;
      void this.runWarmKeepAlive("fechamento");
    }, 25);
    this.closingWarmupTimer.unref?.();
  }

  private runWarmKeepAlive(
    reason: "timer" | "armado" | "reconexão" | "fechamento" = "timer",
    config = this.configStore.load()
  ) {
    const socket = this.sock, generation = this.warmGeneration, group = this.getActiveMonitoringGroup(config).jid;
    const existing = this.warmKeepAliveRun;
    if (existing && existing.socket === socket && existing.generation === generation && existing.group === group) return existing.promise;
    const promise = this.runWarmKeepAliveNow(reason, config, socket, generation, group);
    const run = { socket, generation, group, promise };
    this.warmKeepAliveRun = run;
    void promise.finally(() => { if (this.warmKeepAliveRun === run) this.warmKeepAliveRun = undefined; }).catch(() => undefined);
    return promise;
  }

  private async runWarmKeepAliveNow(
    reason: "timer" | "armado" | "reconexão" | "fechamento",
    config: BotConfig,
    socket: any,
    generation: number,
    group: string
  ) {
    const current = () => this.sock === socket && this.warmGeneration === generation && this.status === "connected" && !this.stopping
      && this.getActiveMonitoringGroup().jid === group;
    if (!socket || !current()) return false;
    if (this.criticalDispatchInProgress || this.activeSendCycle) return false;
    if (reason === "timer" && Date.now() - this.lastOpeningSignalAt < 3_000) return false;
    if (reason === "timer" && (this.processingImageIds.size > 0 || this.ocrRouteSelection.status === "analyzing")) {
      return false;
    }
    // Fallback for a missing WhatsApp opening event. The event callbacks still
    // send immediately; only an armed, confirmed, waiting image is rechecked.
    if (reason === "timer" && this.monitoringEnabled && this.monitoringMode === "target"
      && this.preparedTargetDispatchMode === "ocr" && this.pendingOcrMessages.length
      && this.ocrRouteSelection.status === "confirmed" && this.ocrRouteSelection.dispatchState === "waiting") {
      // runWarmKeepAlive already coalesces checks for this socket and group.
      // A query on a previous connection must never lock the new one.
      try {
        if (await this.dispatchPreparedOcrIfGroupOpen(this.pendingOcrDispatchTrigger, { openingSignal: "metadata_check", refreshState: true })) return true;
      } catch (error) {
        this.logger.warning(`[IA] Falha na checagem de abertura da rota pendente: ${this.getErrorMessage(error)}`);
      }
      if (!current() || !this.monitoringEnabled || this.activeSendCycle) return false;
    }
    const nextInterval = this.getWarmKeepAliveIntervalMs(config);
    if (this.warmKeepAliveIntervalMs && nextInterval !== this.warmKeepAliveIntervalMs) {
      void this.startWarmKeepAlive(reason === "reconexão" ? "reconexão" : reason === "timer" ? "timer" : "armado");
      return true;
    }

    const startedAt = Date.now();
    const forceFullWarm = reason !== "timer";
    if (forceFullWarm) {
      this.internalWarmState = "warming";
      this.emitSnapshot();
    }
    try {
      const activeGroup = this.getActiveMonitoringGroup(config);
      if (!activeGroup.jid) {
        this.internalWarmState = "cold";
        return false;
      }

      let metadata = this.groupMetadataCache.get(activeGroup.jid);
      const checkManual = reason === "timer" && this.monitoringEnabled && this.monitoringMode === "target"
        && this.preparedTargetDispatchMode === "manual" && this.preparedMessages.length > 0;
      const shouldRefreshFullMetadata =
        forceFullWarm ||
        (checkManual && (this.grupoJaFechouDepoisDoInicio || this.groupState === "unknown")) ||
        !metadata ||
        Date.now() - this.lastFullMetadataWarmAt >= FULL_METADATA_KEEP_ALIVE_INTERVAL_MS;

      if (shouldRefreshFullMetadata) {
        const cycle = this.sendCycleId, revision = this.groupStateRevision, operation = this.monitoringOperation;
        metadata = await this.refreshGroupMetadata(activeGroup.jid);
        if (!current()) return false;
        this.lastFullMetadataWarmAt = Date.now();
        if (checkManual && cycle === this.sendCycleId && revision === this.groupStateRevision && operation === this.monitoringOperation) {
          this.applyManualGroupPermission(activeGroup.jid, metadata, "metadata_check", Date.now());
          if (this.activeSendCycle) return true;
        }
      }
      if (!current()) return false;
      if (this.criticalDispatchInProgress || this.activeSendCycle) {
        this.internalWarmState = "cold";
        this.emitSnapshot();
        return false;
      }
      const shouldWarmActiveChat =
        forceFullWarm ||
        Date.now() - this.lastActiveChatWarmAt >= ACTIVE_CHAT_KEEP_ALIVE_INTERVAL_MS;
      const cryptoDue = this.deviceListRefreshDue() ||
        Date.now() - this.lastGroupCryptoWarmAt >= CRYPTO_SESSION_KEEP_ALIVE_INTERVAL_MS;
      const shouldWarmCrypto = forceFullWarm || (cryptoDue && Date.now() >= this.nextDeviceAttemptAt);
      const shouldWarmSenderKey =
        forceFullWarm ||
        Date.now() - this.lastSenderKeyWarmAt >= SENDER_KEY_KEEP_ALIVE_INTERVAL_MS;
      const shouldMeasureSocketRtt =
        forceFullWarm ||
        Date.now() - this.lastSocketRttAt >= SOCKET_RTT_KEEP_ALIVE_INTERVAL_MS;
      const cryptoSupported =
        typeof this.sock.getUSyncDevices === "function" &&
        typeof this.sock.assertSessions === "function";
      let cryptoReady = !cryptoSupported || (this.lastGroupCryptoWarmAt > 0 && !cryptoDue);
      let senderKeyReady =
        this.lastSenderKeyWarmAt > 0 &&
        Date.now() - this.lastSenderKeyWarmAt < SENDER_KEY_KEEP_ALIVE_INTERVAL_MS;
      const warmJobs: Promise<unknown>[] = [];
      if (shouldWarmActiveChat) {
        // Presence is optional. It must not delay readiness or a manual send.
        void this.prewarmActiveChat(activeGroup.jid).then(() => {
          if (current()) this.lastActiveChatWarmAt = Date.now();
        }).catch(() => undefined);
      }
      if (shouldWarmCrypto && cryptoSupported) {
        warmJobs.push(this.prewarmGroupCrypto(metadata, forceFullWarm).then((ready) => {
          cryptoReady = ready;
        }));
      }
      if (shouldWarmSenderKey) {
        warmJobs.push(this.prewarmGroupSenderKeyMemory(activeGroup.jid).then((ready) => {
          senderKeyReady = ready;
        }));
      }
      if (shouldMeasureSocketRtt) void this.measureSocketRtt();
      if (!warmJobs.length && !shouldWarmActiveChat) {
        if (!cryptoReady) return false;
        await this.prepareSenderKeyFanout(activeGroup.jid, metadata);
        return current() && this.getCurrentInternalWarmState() === "ready";
      }
      await Promise.all(warmJobs);
      if (!current()) return false;

      if (cryptoReady && senderKeyReady && !this.criticalDispatchInProgress && !this.activeSendCycle) {
        await this.prepareSenderKeyFanout(activeGroup.jid, metadata);
      }
      if (!current()) return false;

      if (this.criticalDispatchInProgress || this.activeSendCycle || !cryptoReady || !senderKeyReady) {
        this.internalWarmState = "cold";
        this.emitSnapshot();
        return false;
      }
      this.prepareSendPlan();
      const finishedAt = Date.now();
      this.lastKeepAliveAt = new Date(finishedAt).toISOString();
      this.lastKeepAliveDurationMs = Date.now() - startedAt;
      this.lastInternalWarmAt = this.lastKeepAliveAt;
      this.lastInternalWarmDurationMs = this.lastKeepAliveDurationMs;
      this.internalWarmState = "ready";
      this.keepAliveCount += 1;
      if (forceFullWarm) {
        this.logger.info(
          `Preparação interna concluída em ${this.lastInternalWarmDurationMs}ms: ` +
          `${this.warmedGroupDeviceCount} dispositivo(s) prontos, sem enviar mensagem.`
        );
      }
      if (forceFullWarm) this.emitSnapshot();
      return true;
    } catch (error) {
      if (!current()) return false;
      this.lastKeepAliveDurationMs = Date.now() - startedAt;
      this.lastInternalWarmDurationMs = this.lastKeepAliveDurationMs;
      this.internalWarmState = "cold";
      if (forceFullWarm) {
        this.logger.warning(`Preparação interna incompleta: ${this.getErrorMessage(error)}.`);
      }
      this.emitSnapshot();
      return false;
    }
  }

  private async waitForInitialInternalWarmup(warmup: Promise<boolean>) {
    return Promise.race([
      warmup,
      this.delay(INITIAL_INTERNAL_WARM_WAIT_MS).then(() => false)
    ]);
  }

  private getWarmKeepAliveIntervalMs(config = this.configStore.load()) {
    const configuredInterval = Math.max(15000, config.keepAliveIntervalMs || DEFAULT_KEEP_ALIVE_INTERVAL_MS);
    if (this.monitoringMode !== "target") return Math.max(60000, configuredInterval);
    if (!this.monitoringEnabled) return Math.min(configuredInterval, 30_000);
    return Math.min(configuredInterval, this.isCriticalWarmWindow() ? CRITICAL_KEEP_ALIVE_INTERVAL_MS : RACE_KEEP_ALIVE_INTERVAL_MS);
  }

  private keepIdlePreparationAlive() {
    if (this.status !== "connected" || !this.sock || this.stopping) return;
    this.startHealthCheck();
    // Keep sessions fresh after a pause/finished route without arming the bot
    // again or publishing a chat message. Disconnect/financial block still
    // closes the socket and clears this timer through stop().
    void this.startWarmKeepAlive("timer").catch(error => this.logger.warning(`Preparação interna pausada: ${this.getErrorMessage(error)}.`));
  }

  private invalidateInternalWarmState(clearCaches = false) {
    this.internalWarmState = "cold";
    if (!clearCaches) return;
    this.warmGeneration++;
    this.preparedSenderKeys?.invalidate();
    this.warmedGroupDeviceJids = [];
    this.lastInternalWarmAt = undefined;
    this.lastInternalWarmDurationMs = 0;
    this.lastActiveChatWarmAt = 0;
    this.lastFullMetadataWarmAt = 0;
    this.warmedGroupParticipantSignature = "";
    this.lastDeviceListRefreshAt = 0;
    this.nextDeviceAttemptAt = 0;
    this.lastGroupCryptoWarmAt = 0;
    this.lastGroupCryptoWarmDurationMs = 0;
    this.warmedGroupDeviceCount = 0;
    this.lastSenderKeyWarmAt = 0;
    this.lastSenderKeyWarmDurationMs = 0;
    this.lastSocketRttAt = 0;
    this.lastSocketRttMs = undefined;
  }

  private isCriticalWarmWindow(date = new Date()) {
    const parts = new Intl.DateTimeFormat("pt-BR", {
      timeZone: "America/Belem",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false
    }).formatToParts(date);
    const hour = Number(parts.find((part) => part.type === "hour")?.value || 0);
    const minute = Number(parts.find((part) => part.type === "minute")?.value || 0);
    const current = hour * 60 + minute;

    return CRITICAL_WINDOWS.some((window) => {
      const start = this.timeToMinutes(window.start);
      const end = this.timeToMinutes(window.end);
      return current >= start && current <= end;
    });
  }

  private timeToMinutes(value: string) {
    const [hour, minute] = value.split(":").map((item) => Number(item || 0));
    return hour * 60 + minute;
  }

  private async checkSocketResponse(socket: any, current: () => boolean) {
    if (socket.ws?.isOpen === false) throw new Error("WebSocket do WhatsApp não está aberto.");
    // Frames and pongs prove the receive path only. Let normal background
    // queries verify the return path first, even on a very busy group.
    const silent = () => this.lastSocketActivityAt > 0 && Date.now() - this.lastSocketActivityAt >= HEALTH_CHECK_INTERVAL_MS;
    const unverifiedMs = Date.now() - this.lastVerifiedRoundTripAt;
    const overdue = this.lastVerifiedRoundTripAt > 0 && (unverifiedMs > MAX_UNVERIFIED_CONNECTION_MS
      || (this.missedRoundTrips > 0 && unverifiedMs >= SOCKET_STALL_MS));
    if (!silent() && !overdue) return;

    await this.measureSocketRtt();
    if (!current()) return;
    if (this.socketProbeFailures > 0 && silent()) throw new Error("WhatsApp sem resposta à verificação de conexão.");
    if (this.missedRoundTrips < 2 || Date.now() - this.lastVerifiedRoundTripAt < SOCKET_STALL_MS) return;

    const group = this.getActiveMonitoringGroup().jid;
    if (!group || typeof socket.groupMetadata !== "function") return;
    try {
      await this.refreshGroupMetadata(group);
    } catch (error) {
      if (!current() || !this.missedRoundTrips || group !== this.getActiveMonitoringGroup().jid) return;
      // A permission or membership error is a response, not a dead link.
      if (/tempo esgotado|timed?\s*out|etimedout/i.test(this.getErrorMessage(error))) {
        this.groupCheckTimeouts++;
        throw new Error("WhatsApp recebe dados, mas não responde ao ping nem à consulta do grupo.");
      }
    }
    if (current()) this.groupCheckTimeouts = 0;
  }

  private async runHealthCheck() {
    if (this.stopping || this.status !== "connected" || !this.sock) return;
    if (this.criticalDispatchInProgress || this.activeSendCycle) return;
    const socket = this.sock;
    const connectionId = this.activeConnectionId;
    const operation = this.monitoringOperation, armed = this.monitoringEnabled;
    const current = () => socket === this.sock && connectionId === this.activeConnectionId && !this.stopping
      && operation === this.monitoringOperation && armed === this.monitoringEnabled
      && this.status === "connected" && !this.criticalDispatchInProgress && !this.activeSendCycle;

    try {
      this.performanceMetrics.eventLoopLagMs = await this.measureEventLoopLag();
      if (!current()) return;
      if (armed && this.monitoringMode === "test") await this.prewarmConnection();
      else await this.checkSocketResponse(socket, current);
      if (current()) this.consecutiveHealthCheckFailures = 0;
    } catch (error) {
      if (!current()) return;
      this.consecutiveHealthCheckFailures += 1;
      const detail = this.getErrorMessage(error);
      if (this.shouldRecoverSocket(socket)) {
        this.lastSocketRecoveryAt = Date.now();
        this.logger.warning(`[WhatsApp] ${detail} Reconectando com a sessão salva${armed ? " e mantendo o bot armado" : ""}.`);
        // Use the normal transport-loss flow. stop/restart would clear pending
        // pictures and routes. Never log out or clear credentials here.
        await this.handleConnectionUpdate({
          connection: "close",
          lastDisconnect: { error: new Boom(detail, { statusCode: 408 }) }
        }, connectionId);
        return;
      }
      if (this.consecutiveHealthCheckFailures === 1 || this.consecutiveHealthCheckFailures % 3 === 0) {
        this.logger.warning(`[WhatsApp] Falha de conexão em ${this.consecutiveHealthCheckFailures} verificação(ões). ${detail} Aguardando nova verificação.`);
      }
    }
  }

  private shouldRecoverSocket(socket: any) {
    const now = Date.now();
    if (process.env.BOT_SOCKET_WATCHDOG === "false" || (this.monitoringEnabled && this.monitoringMode !== "target")
      || this.consecutiveHealthCheckFailures < 2 || this.criticalDispatchInProgress || this.activeSendCycle
      || this.routeImageBatchProcessing || now - this.lastOpeningSignalAt < 15_000
      || (this.lastSocketRecoveryAt && now - this.lastSocketRecoveryAt < SOCKET_RECOVERY_COOLDOWN_MS)) return false;
    // A missing close notification can leave queued photos waiting forever.
    if (socket.ws?.isOpen === false) return true;
    if (this.processingImageIds.size || this.ocrRouteSelection.status === "analyzing") return false;
    const silent = this.lastSocketActivityAt && now - this.lastSocketActivityAt >= SOCKET_STALL_MS && this.socketProbeFailures >= 3;
    const oneWay = this.groupCheckTimeouts >= 2 && this.missedRoundTrips >= 3 && now - this.lastVerifiedRoundTripAt >= SOCKET_STALL_MS;
    return Boolean(silent || oneWay);
  }

  private measureEventLoopLag() {
    const startedAt = Date.now();
    return new Promise<number>((resolve) => setImmediate(() => resolve(Math.max(0, Date.now() - startedAt))));
  }

  private async prewarmConnection(message?: string) {
    if (!this.sock || this.status !== "connected") return false;

    const config = this.configStore.load();
    const activeGroup = this.getActiveMonitoringGroup(config);
    if (!activeGroup.jid) return false;

    if (message) this.logger.info(message);

    this.syncMessagesFromConfig();
    const cachedMetadata = this.groupMetadataCache.get(activeGroup.jid);
    const shouldRefreshFullMetadata =
      !cachedMetadata ||
      Date.now() - this.lastFullMetadataWarmAt >= FULL_METADATA_KEEP_ALIVE_INTERVAL_MS;
    const metadata = shouldRefreshFullMetadata
      ? await this.refreshGroupMetadata(activeGroup.jid)
      : cachedMetadata;
    if (shouldRefreshFullMetadata) this.lastFullMetadataWarmAt = Date.now();
    if (metadata?.announce === true) {
      this.groupState = "closed";
    } else if (metadata?.announce === false) {
      this.groupState = "open";
    }
    if (!this.updateMembershipFromMetadata(activeGroup.jid, metadata)) {
      this.logger.warning(`A conta conectada não apareceu na lista do ${activeGroup.label}. Verifique se ela ainda está no grupo.`);
      return false;
    }

    this.prepareSendPlan();
    if (shouldRefreshFullMetadata) {
      await Promise.all([
        this.prewarmActiveChat(activeGroup.jid),
        this.prewarmGroupCrypto(metadata)
      ]);
    }
    return true;
  }

  private async prewarmConnectionSafely(message?: string) {
    try {
      return await this.prewarmConnection(message);
    } catch (error) {
      const config = this.configStore.load();
      const activeGroup = this.getActiveMonitoringGroup(config);
      if (activeGroup.jid) this.groupMetadataCache.delete(activeGroup.jid);
      this.currentUserInTargetGroup = false;
      this.groupState = "unknown";
      this.logger.warning(
        `Pré-aquecimento ignorado sem derrubar o servidor: ${this.getErrorMessage(error)}. ` +
        "O WhatsApp será reconectado automaticamente se necessário."
      );
      this.emitSnapshot();
      return false;
    }
  }

  private async prewarmActiveChat(jid: string) {
    if (!this.sock || !jid) return;

    const jobs = [
      this.sock.presenceSubscribe?.(jid),
      this.sock.sendPresenceUpdate?.("available")
    ].filter(Boolean);

    if (!jobs.length) return;

    await Promise.race([
      Promise.allSettled(jobs),
      this.delay(2500)
    ]).catch(() => undefined);
  }

  private deferSecondarySocketTask(task: () => void) {
    const run = () => {
      if (this.criticalDispatchInProgress) {
        const retry = setTimeout(run, 50);
        retry.unref?.();
        return;
      }
      try { task(); }
      catch (error) { this.logger.warning(`Tarefa secundária adiada após erro: ${this.getErrorMessage(error)}`); }
    };
    if (this.criticalDispatchInProgress || (this.monitoringEnabled && this.monitoringMode === "target")) {
      const timer = setTimeout(run, this.criticalDispatchInProgress ? 50 : 150);
      timer.unref?.();
      return;
    }
    setImmediate(run);
  }

  isCriticalDispatchActive() {
    return this.criticalDispatchInProgress;
  }

  private deviceListRefreshDue() {
    return this.monitoringEnabled && this.monitoringMode === "target" && this.lastDeviceListRefreshAt > 0
      && Date.now() - this.lastDeviceListRefreshAt >= deviceListRefreshMs;
  }

  private async prewarmGroupCrypto(metadata: any, force = false) {
    if (!this.sock || !metadata?.id || !Array.isArray(metadata.participants)) return false;
    if (typeof this.sock.getUSyncDevices !== "function" || typeof this.sock.assertSessions !== "function") return false;

    const participantJids = metadata.participants
      .map((participant: any) => String(participant?.id || ""))
      .filter(Boolean)
      .sort();
    if (!participantJids.length) return false;

    const signature = `${metadata.id}::${participantJids.join("|")}`;
    const refreshDevices = force || this.deviceListRefreshDue()
      || Boolean(this.warmedGroupParticipantSignature && this.warmedGroupParticipantSignature !== signature);
    const isFresh = signature === this.warmedGroupParticipantSignature &&
      Date.now() - this.lastGroupCryptoWarmAt < CRYPTO_SESSION_KEEP_ALIVE_INTERVAL_MS;
    if (!refreshDevices && isFresh) return true;
    const socket = this.sock;
    const generation = this.warmGeneration;
    const existing = this.groupCryptoWarmInFlight;
    if (existing && existing.socket === socket && existing.generation === generation && existing.signature === signature) return existing.promise;
    const current = () => socket === this.sock && generation === this.warmGeneration && !this.stopping;

    const startedAt = Date.now();
    const warmPromise = (async () => {
      try {
        // A lista de aparelhos pode mudar sem mudança de membros no grupo.
        const devices = await this.withTimeout<any[]>(socket.getUSyncDevices(participantJids, !refreshDevices, false),
          SOCKET_QUERY_TIMEOUT_MS, "Tempo esgotado ao consultar os dispositivos do grupo.");
        if (!current()) return false;
        // Opening may arrive while device discovery awaits the network. Let
        // the real relay own session preparation instead of starting a rival.
        if (this.criticalDispatchInProgress || this.activeSendCycle) return false;
        const deviceJids = (devices || [])
          .map((device: any) => String(device?.jid || ""))
          .filter(Boolean);
        if (!deviceJids.length) throw new Error("Lista de dispositivos vazia.");
        await this.withTimeout(socket.assertSessions(deviceJids, false), SOCKET_QUERY_TIMEOUT_MS, "Tempo esgotado ao verificar os dispositivos.");
        if (!current() || this.criticalDispatchInProgress || this.activeSendCycle) return false;
        this.warmedGroupDeviceJids = deviceJids;
        this.warmedGroupParticipantSignature = signature;
        this.lastGroupCryptoWarmAt = Date.now();
        if (refreshDevices || !this.lastDeviceListRefreshAt) this.lastDeviceListRefreshAt = startedAt;
        this.nextDeviceAttemptAt = 0;
        this.lastGroupCryptoWarmDurationMs = this.lastGroupCryptoWarmAt - startedAt;
        this.warmedGroupDeviceCount = deviceJids.length;
        if (force) {
          this.logger.info(`Criptografia do grupo pré-aquecida: ${participantJids.length} participante(s), ${deviceJids.length} dispositivo(s), ${this.lastGroupCryptoWarmDurationMs}ms.`);
        }
        return true;
      } catch (error) {
        if (!current()) return false;
        this.nextDeviceAttemptAt = Date.now() + 30_000;
        this.lastGroupCryptoWarmAt = 0;
        this.lastGroupCryptoWarmDurationMs = Date.now() - startedAt;
        this.logger.warning(`Pré-aquecimento criptográfico não concluído: ${this.getErrorMessage(error)}.`);
        return false;
      }
    })();

    const running = { socket, generation, signature, promise: warmPromise };
    this.groupCryptoWarmInFlight = running;
    try {
      return await warmPromise;
    } finally {
      if (this.groupCryptoWarmInFlight === running) this.groupCryptoWarmInFlight = undefined;
    }
  }

  private async prewarmGroupSenderKeyMemory(jid: string) {
    const socket = this.sock, generation = this.warmGeneration;
    const keys = socket?.authState?.keys;
    if (!jid || typeof keys?.get !== "function") {
      this.lastSenderKeyWarmAt = Date.now();
      this.lastSenderKeyWarmDurationMs = 0;
      return true;
    }

    const startedAt = Date.now();
    try {
      await this.withTimeout(keys.get("sender-key-memory", [jid]), SOCKET_QUERY_TIMEOUT_MS, "Tempo esgotado ao preparar o grupo.");
      if (socket !== this.sock || generation !== this.warmGeneration || this.stopping) return false;
      this.lastSenderKeyWarmAt = Date.now();
      this.lastSenderKeyWarmDurationMs = this.lastSenderKeyWarmAt - startedAt;
      return true;
    } catch (error) {
      if (socket !== this.sock || generation !== this.warmGeneration || this.stopping) return false;
      this.lastSenderKeyWarmDurationMs = Date.now() - startedAt;
      this.logger.warning(`Memória criptográfica do grupo não foi aquecida: ${this.getErrorMessage(error)}.`);
      return false;
    }
  }

  private closePreparedSenderKeys() {
    const prepared = this.preparedSenderKeys;
    this.preparedSenderKeys = undefined;
    const closing = Promise.all([this.preparedSenderKeyClose, prepared?.close()]).then(() => undefined);
    this.preparedSenderKeyClose = closing;
    return closing;
  }

  private installPreparedSenderKeys(socket: any) {
    this.preparedSenderKeys?.dispose();
    this.preparedSenderKeys = undefined;
    const repository = socket.signalRepository;
    if (typeof repository?.encryptGroupMessage === "function") {
      const encrypt = repository.encryptGroupMessage;
      repository.encryptGroupMessage = async (input: unknown) => {
        const timeline = this.activeSignalProfileTimeline, started = process.hrtime.bigint();
        try { return await encrypt.call(repository, input); }
        finally { if (timeline) timeline.groupEncryptionMs = roundMetric((timeline.groupEncryptionMs || 0) + Number(process.hrtime.bigint() - started) / 1_000_000); }
      };
    }
    if (process.env.BOT_PREPARE_FIRST_RELAY === "false" || !PreparedSenderKeys.supported(socket)) return;
    this.preparedSenderKeys = new PreparedSenderKeys(socket, {
      canonical: message => proto.Message.encode(message).finish()
    }, (hit, first, last) => {
      const timeline = this.activeSignalProfileTimeline;
      if (!timeline) return;
      if (hit) timeline.senderKeyCacheHits = (timeline.senderKeyCacheHits || 0) + 1;
      else timeline.senderKeyCacheMisses = (timeline.senderKeyCacheMisses || 0) + 1;
      const window = this.participantEncryptionWindows.get(timeline) || { first, last };
      window.first = Math.min(window.first, first); window.last = Math.max(window.last, last);
      this.participantEncryptionWindows.set(timeline, window);
      timeline.participantEncryptionMs = Math.max(0, window.last - window.first);
    });
  }

  private async prepareSenderKeyFanout(group: string, metadata: any) {
    const socket = this.sock, prepared = this.preparedSenderKeys;
    if (!prepared || !this.warmedGroupDeviceJids.length || !this.warmedGroupParticipantSignature.startsWith(`${group}::`)
      || this.groupState === "open" || metadata?.announce === false) return 0;
    const valid = () => this.sock === socket && this.status === "connected" && !this.stopping
      && !this.criticalDispatchInProgress && !this.activeSendCycle && this.groupState !== "open"
      && this.getActiveMonitoringGroup().jid === group;
    if (!valid()) return 0;
    try { return await prepared.prepare(group, metadata, this.warmedGroupDeviceJids, valid); }
    catch (error) {
      if (!valid()) return 0;
      this.logger.warning(`Preparação local do primeiro envio incompleta; o envio normal continua disponível: ${this.getErrorMessage(error)}.`);
      return 0;
    }
  }

  private recordSocketResponse() {
    this.lastVerifiedRoundTripAt = this.lastSocketActivityAt = Date.now();
    this.socketProbeFailures = this.missedRoundTrips = this.groupCheckTimeouts = this.consecutiveHealthCheckFailures = 0;
  }

  private trackSocketActivity(socket: any) {
    this.removeSocketActivityListener?.();
    const activity = () => {
      if (this.sock !== socket || this.stopping) return;
      this.lastSocketActivityAt = Date.now();
      this.socketProbeFailures = 0;
    };
    socket.ws?.on?.("message", activity);
    socket.ws?.on?.("pong", activity);
    this.removeSocketActivityListener = () => {
      socket.ws?.off?.("message", activity);
      socket.ws?.off?.("pong", activity);
    };
  }

  private measureSocketRtt(): Promise<void> {
    const socket = this.sock;
    if (this.socketProbe && this.socketProbe.socket === socket) return this.socketProbe.promise;
    this.lastSocketRttAt = Date.now();
    if (!socket || typeof socket.query !== "function" || typeof socket.generateMessageTag !== "function") {
      return Promise.resolve();
    }
    const promise = this.probeSocket(socket);
    const probe = { socket, promise };
    this.socketProbe = probe;
    void promise.finally(() => { if (this.socketProbe === probe) this.socketProbe = undefined; }).catch(() => undefined);
    return promise;
  }

  private async probeSocket(socket: any) {
    const lastActivity = this.lastSocketActivityAt;
    const lastResponse = this.lastVerifiedRoundTripAt;
    const startedAt = process.hrtime.bigint();
    try {
      const query = socket.query({
        tag: "iq",
        attrs: {
          id: socket.generateMessageTag(),
          to: "s.whatsapp.net",
          type: "get",
          xmlns: "w:p"
        },
        content: [{ tag: "ping", attrs: {} }]
      }, 1_500);
      // Baileys can resolve a timed-out query without a response node.
      const response = await this.withTimeout(query, 1_500);
      if (response == null) throw new Error("Ping sem resposta.");
      if (this.sock !== socket || this.stopping) return;
      this.lastSocketRttMs = roundMetric(Number(process.hrtime.bigint() - startedAt) / 1_000_000);
      this.recordSocketResponse();
    } catch {
      if (this.sock !== socket || this.stopping || this.lastVerifiedRoundTripAt !== lastResponse) return;
      this.missedRoundTrips++;
      this.lastSocketRttMs = undefined;
      if (this.lastSocketActivityAt !== lastActivity) return;
      this.socketProbeFailures++;
      this.recoverUnresponsiveSocket(socket);
    }
  }

  private recoverUnresponsiveSocket(socket: any) {
    const now = Date.now();
    // A passive probe alone is diagnostic. Only independent health checks
    // with sustained loss of traffic can initiate connection recovery.
    if (process.env.BOT_SOCKET_WATCHDOG === "false" || this.sock !== socket || this.stopping || this.status !== "connected"
      || this.socketProbeFailures < 3 || !this.lastSocketActivityAt || now - this.lastSocketActivityAt < 45_000
      || this.groupState !== "closed" || this.criticalDispatchInProgress || this.activeSendCycle
      || this.processingImageIds.size || this.ocrRouteSelection.status === "analyzing"
      || now - this.lastOpeningSignalAt < 15_000
      || (this.lastSocketAlertAt && now - this.lastSocketAlertAt < SOCKET_RECOVERY_COOLDOWN_MS)) return;
    this.lastSocketAlertAt = now;
    this.socketRecoveryCount++;
    this.logger.warning("[WhatsApp] Três consultas sem resposta. Verificando se a conexão ainda recebe dados.");
  }
  private getReadinessChecks(): BotReadinessCheck[] {
    const config = this.configStore.load();
    const activeGroup = this.getActiveMonitoringGroup(config);

    return [
      {
        id: "whatsapp",
        label: "WhatsApp conectado",
        ok: this.status === "connected"
      },
      {
        id: "test_group",
        label: "Grupo de teste configurado",
        ok: Boolean(config.grupoTesteJid || config.grupoTesteNome)
      },
      {
        id: "group",
        label: this.monitoringMode === "test" ? "Grupo monitorado: teste" : "Grupo monitorado: alvo",
        ok: Boolean(activeGroup.jid)
      },
      {
        id: "participant",
        label: "Conta confirmada no grupo",
        ok: this.currentUserInTargetGroup
      },
      {
        id: "messages",
        label: this.monitoringMode === "test" ? "Mensagens de teste prontas" : config.targetDispatchMode === "ocr" ? "Nome de envio configurado" : "Mensagens do alvo prontas",
        ok: this.hasReadyMessages(this.monitoringMode)
      },
      {
        id: "group_state",
        label: "Estado do grupo validado",
        ok: this.groupState !== "unknown"
      },
      {
        id: "internal_warm",
        label: "Preparação interna aquecida",
        ok: this.getCurrentInternalWarmState() === "ready"
      },
      {
        id: "armed",
        label: "Bot armado para disparar",
        ok: this.monitoringEnabled
      }
    ];
  }

  private hasReadyMessages(mode: MonitoringMode = this.monitoringMode) {
    const config = this.configStore.load();
    const codes = mode === "test" ? config.codigosMensagensTeste : config.codigosMensagensAlvo;
    if (mode === "target" && config.targetDispatchMode === "ocr") return Boolean(config.nomeEnvio.trim());
    if ((codes || []).some((item) => item.trim())) return true;
    return false;
  }

  private getConfiguredOcrPreferences(config = this.configStore.load()): MonitoredRoute[] {
    const savedDetailed = config.rotasMonitoradasDetalhadas.filter((item) => item.bairro.trim());
    if (savedDetailed.length) return savedDetailed.filter((item) => item.enabled !== false).map((item) => ({ ...item, cidade: "" }));
    return config.rotasMonitoradas.map((query) => {
      const parts = query.split("/").map((part) => part.trim());
      return { cidade: "", bairro: parts.length === 2 ? parts[1] : query.trim() };
    }).filter((item) => item.bairro);
  }

  private describeConfiguredOcrRoutes(config = this.configStore.load()) {
    const detailed = (config.rotasMonitoradasDetalhadas || [])
      .filter((item) => item.bairro?.trim())
      .map((item) => item.regiao ? `${item.bairro} (${item.regiao})` : item.bairro);
    if (detailed.length) return detailed.join(" | ");
    return (config.rotasMonitoradas || []).join(" | ") || "nenhuma rota configurada";
  }

  private async checkGroupAfterRejection(jid: string, cycleId: number, recovery: TargetRecovery) {
    const current = () => cycleId === this.sendCycleId && !this.stopping && (!recovery.armed || this.monitoringEnabled)
      && this.activeConnectionId === recovery.connectionId && this.sock === recovery.socket
      && this.status === "connected" && this.sock?.ws?.isOpen !== false
      && this.preparedTargetJid === jid && this.getActiveMonitoringGroup().jid === jid;
    await this.delay(REJECTION_420_WAIT_MS);
    if (!current() || recovery.blocked) {
      recovery.blocked ??= "Recusa 420. O ciclo ou a conexão mudou. Nova tentativa cancelada.";
      return;
    }
    // Supersede any query started before the rejection, including warmup.
    this.invalidateInternalWarmState(true);
    const generation = this.warmGeneration;
    let metadata;
    try {
      metadata = await this.refreshGroupMetadata(jid);
    } catch {
      recovery.blocked = "Recusa 420. Falha ao consultar o grupo. Não foi possível autorizar um novo envio.";
      return;
    }
    if (!current() || generation !== this.warmGeneration || metadata?.id !== jid || !this.currentUserInTargetGroup) {
      recovery.blocked = "Recusa 420. Não foi possível confirmar a conta e o grupo desta tentativa.";
      return;
    }
    if (metadata.announce === true) {
      recovery.blocked = "Recusa 420. O WhatsApp confirmou que o grupo está fechado.";
      // Use the same transition as an official close. Never requeue a batch
      // with an accepted message or an outstanding ACK.
      if (recovery.armed && !this.hasUnresolvedRelay(cycleId)) {
        this.handleGroupsUpdate([{ id: jid, announce: true }], recovery.connectionId);
      }
      return;
    }
    if (metadata.announce !== false || this.groupState === "closed") {
      recovery.blocked = "Recusa 420. A abertura do grupo não foi confirmada.";
      return;
    }
    // Baileys marks distribution recipients before sendNode, even if the
    // server then rejects the message. Reset only that group's delivery
    // markers, never its sender key, device sessions or account credentials.
    const keys = recovery.socket.authState?.keys;
    if (!recovery.blocked && !this.hasUnresolvedRelay(cycleId) && keys?.set) {
      try {
        await this.withTimeout(keys.set({ "sender-key-memory": { [jid]: null } }), SOCKET_QUERY_TIMEOUT_MS);
      } catch {
        recovery.blocked = "Recusa 420. Falha ao atualizar a preparação do grupo. Nova tentativa cancelada.";
        return;
      }
    }
    if (!current() || generation !== this.warmGeneration || recovery.blocked) {
      recovery.blocked ??= "Recusa 420. O grupo ou a conexão mudou durante a preparação.";
      return;
    }
    this.logger.info("Grupo aberto e participação confirmada após a recusa 420. Tentando novamente sem cache.");
  }

  private async diagnoseNotAcceptable(jid: string, cycleId: number) {
    if (this.diagnosedNotAcceptableCycles.has(cycleId)) return;
    this.diagnosedNotAcceptableCycles.add(cycleId);

    try {
      const metadata = await this.refreshGroupMetadata(jid);
      const currentUserIds = this.getCurrentUserIds();
      const currentUserNumbers = currentUserIds.map((id) => id.split(":")[0].split("@")[0]).filter(Boolean);
      const participant = metadata?.participants?.find((item: any) => {
        const id = String(item.id || "");
        const number = id.split(":")[0].split("@")[0];
        return currentUserIds.includes(id) || currentUserNumbers.includes(number);
      });

      const groupState = metadata?.announce === false ? "aberto para todos" : "fechado/somente admins";
      const participantState = participant
        ? `conta encontrada no grupo (${participant.admin || "membro"})`
        : "conta não encontrada na lista de participantes";

      this.logger.warning(
        `Diagnóstico not-acceptable: WhatsApp informa grupo ${groupState}; ${participantState}.`
      );

      if (metadata?.announce !== false) {
        this.logger.error(
          "O WhatsApp ainda está vendo o grupo como fechado no momento do disparo. Nesse estado o servidor recusa a mensagem."
        );
      }
    } catch (error) {
      this.logger.warning(`Não consegui diagnosticar o grupo após not-acceptable: ${this.getErrorMessage(error)}`);
    }
  }

  private isInvalidSession(statusCode?: number, errorMessage = "") {
    const normalizedMessage = errorMessage.toLowerCase();

    return [
      DisconnectReason?.loggedOut,
      DisconnectReason?.multideviceMismatch
    ].filter((code): code is number => typeof code === "number").includes(statusCode as number) ||
      normalizedMessage.includes("logged out") ||
      normalizedMessage.includes("bad session") ||
      /bad[\s_-]?session/.test(normalizedMessage) ||
      normalizedMessage.includes("multidevice mismatch") ||
      normalizedMessage.includes("invalid session") ||
      normalizedMessage.includes("session invalid") ||
      normalizedMessage.includes("invalid credentials");
  }

  private isRestartRequired(statusCode?: number, errorMessage = "") {
    const normalizedMessage = errorMessage.toLowerCase();
    return statusCode === DisconnectReason?.restartRequired || statusCode === 515 || normalizedMessage.includes("restart required");
  }

  private isExplicitLogout(statusCode?: number, errorMessage = "") {
    const normalizedMessage = errorMessage.toLowerCase();
    return statusCode === DisconnectReason?.loggedOut ||
      normalizedMessage.includes("logged out") ||
      normalizedMessage.includes("logged-out");
  }

  private isConnectionConflict(statusCode?: number, errorMessage = "") {
    const normalizedMessage = errorMessage.toLowerCase();
    return statusCode === DisconnectReason?.connectionReplaced || (
      statusCode === 401 && (normalizedMessage.includes("conflict") || normalizedMessage.includes("connection replaced"))
    );
  }

  private disposeSocket(socket: any) {
    if (!socket) return;
    this.groupConfirmations.detach(socket);
    try {
      socket.ev?.removeAllListeners?.("creds.update");
      socket.ev?.removeAllListeners?.("connection.update");
      socket.ev?.removeAllListeners?.("groups.update");
      socket.ev?.removeAllListeners?.("group-participants.update");
      socket.ev?.removeAllListeners?.("messages.upsert");
      socket.ev?.removeAllListeners?.("messages.update");
      socket.ev?.removeAllListeners?.("messaging-history.set");
      socket.end?.(undefined);
      socket.ws?.close?.();
    } catch {
      // O socket já pode ter sido encerrado pelo próprio WhatsApp.
    }
  }

  private isQrRefAttemptLimit(statusCode?: number, errorMessage = "") {
    const normalizedMessage = errorMessage.toLowerCase();

    return (
      statusCode === DisconnectReason?.timedOut &&
      normalizedMessage.includes("qr") &&
      normalizedMessage.includes("attempt")
    ) || (
      statusCode === 408 &&
      normalizedMessage.includes("qr refs attempts ended")
    );
  }

  private hasAuthSession() {
    return (
      fs.existsSync(path.join(this.authDir, "auth.sqlite")) ||
      fs.existsSync(path.join(this.authDir, "creds.json"))
    );
  }

  private async logoutAndClearSession() {
    if (this.sock) {
      try {
        this.logger.info("Solicitando logout ao WhatsApp para remover este dispositivo conectado...");
        await this.sock.logout?.();
        this.logger.success("Logout solicitado ao WhatsApp.");
      } catch (error) {
        this.logger.warning(
          `Não foi possível confirmar logout no WhatsApp: ${this.getErrorMessage(error)}. Limpando sessão local mesmo assim.`
        );
      }
    }

    if (this.isRunning()) {
      await this.stop();
    } else {
      this.monitoringEnabled = false;
      this.clearReconnectTimer();
      this.clearHealthCheckTimer();
      this.clearWarmKeepAliveTimer();
    }

    this.clearQrCode();
    this.removeAuthDir();
    this.groupState = "unknown";
    this.currentUserInTargetGroup = false;
    this.preparedTargetJid = "";
    this.preparedMessages = [];
    this.preparedRelayMessages = [];
    this.preparedRelaySignature = "";
    this.preparedRelayBuiltAt = 0;
  }

  private isFatalRuntimeError(errorMessage = "") {
    const normalizedMessage = errorMessage.toLowerCase();
    return (
      normalizedMessage.includes("crypto is not defined") ||
      normalizedMessage.includes("referenceerror")
    );
  }

  private async getWhatsAppVersion() {
    await loadBaileys();
    try {
      this.selectedWhatsAppVersion = await getWhatsAppVersionResolver((message) => this.logger.info(message)).resolve();
      const { version, origin, ageMs, lastAcceptedAt } = this.selectedWhatsAppVersion;
      this.logger.info(`[WA-VERSION] selecionada versão=${version.join(".")} origem=${origin} idadeMs=${ageMs} aceitaAnteriormente=${Boolean(lastAcceptedAt)}.`);
      return version;
    } catch (error) {
      throw new Error(this.getErrorMessage(error));
    }
  }

  private getDisconnectDescription(statusCode?: number, errorMessage = "") {
    const code = statusCode || "desconhecido";
    const message = errorMessage && errorMessage !== "undefined" ? ` Erro: ${errorMessage}` : "";
    return `Código: ${code}.${message}`;
  }

  private getCurrentUserIds() {
    return [
      this.sock?.user?.id,
      this.sock?.user?.lid,
      this.sock?.authState?.creds?.me?.id,
      this.sock?.authState?.creds?.me?.lid
    ]
      .map((id) => String(id || ""))
      .filter(Boolean);
  }

  private updateMembershipFromMetadata(jid: string, metadata: any) {
    if (jid !== this.getActiveMonitoringGroup().jid || (metadata?.id && metadata.id !== jid)) return this.currentUserInTargetGroup;
    // Compare actual PN/LID identities, removing only device suffixes. Bare
    // digits from different address domains do not identify the same account.
    const canonical = (value: unknown) => String(value || "").trim().toLowerCase().replace(/:\d+(?=@)/, "");
    const ownIds = new Set(this.getCurrentUserIds().map(canonical));
    this.currentUserInTargetGroup = Array.isArray(metadata?.participants) && metadata.participants.some((participant: any) =>
      [participant?.id, participant?.phoneNumber, participant?.lid].some(id => Boolean(id) && ownIds.has(canonical(id))));
    return this.currentUserInTargetGroup;
  }

  private refreshGroupMetadata(jid: string): Promise<any> {
    const socket = this.sock, generation = this.warmGeneration;
    const existing = this.metadataRequests.get(jid);
    if (existing && existing.socket === socket && existing.generation === generation) return existing.promise;
    const promise = this.fetchGroupMetadata(jid, socket, generation);
    const request = { socket, generation, promise };
    this.metadataRequests.set(jid, request);
    void promise.finally(() => { if (this.metadataRequests.get(jid) === request) this.metadataRequests.delete(jid); }).catch(() => undefined);
    return promise;
  }

  private async fetchGroupMetadata(jid: string, socket: any, generation: number) {
    try {
      const revision = this.groupStateRevision;
      let metadata = await this.withTimeout<any>(socket.groupMetadata(jid), SOCKET_QUERY_TIMEOUT_MS, "Tempo esgotado ao consultar o grupo.");
      if (socket !== this.sock || generation !== this.warmGeneration || this.stopping) return undefined;
      if (metadata && jid === this.preparedTargetJid && revision !== this.groupStateRevision && this.groupState !== "unknown") {
        metadata = { ...metadata, announce: this.groupState === "closed" };
      }
      if (metadata) {
        if (metadata.id && metadata.id !== jid) throw new Error("A consulta retornou outro grupo do WhatsApp.");
        if (metadata.id === jid) {
          this.recordSocketResponse();
          if (jid === this.preparedTargetJid && Array.isArray(metadata.participants)) this.lastFullMetadataWarmAt = Date.now();
        }
        this.groupMetadataCache.set(jid, metadata);
        this.updateMembershipFromMetadata(jid, metadata);
      }

      return metadata;
    } catch (error) {
      const message = this.getErrorMessage(error);
      if (message.toLowerCase().includes("item-not-found")) {
        this.logger.warning("Grupo salvo não foi encontrado pelo WhatsApp. Atualize a lista e salve o grupo novamente.");
        return undefined;
      }

      throw error;
    }
  }

  private delay(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private isRunning() {
    return Boolean(this.sock) || ["connecting", "connected", "waiting_qr", "reconnecting"].includes(this.status);
  }

  private removeAuthDir() {
    try {
      this.destroyAuthState?.();
      this.destroyAuthState = undefined;
      this.closeAuthState = undefined;
      this.flushAuthState = undefined;
      if (fs.existsSync(this.authDir)) {
        fs.rmSync(this.authDir, { recursive: true, force: true });
      }
      this.authWasRegistered = false;
    } catch (error) {
      this.logger.error(`Erro ao apagar auth: ${this.getErrorMessage(error)}`);
    }
  }

  private clearPendingCredsSave() {
    if (this.pendingCredsSave) {
      clearTimeout(this.pendingCredsSave);
      this.pendingCredsSave = undefined;
    }
    this.credsSaveDirty = false;
    this.saveCredsNow = undefined;
  }

  private clearQrCode(resetAttempt = true) {
    this.qrCode = "";
    this.qrGeneratedAt = undefined;
    this.qrExpiresAt = undefined;
    if (resetAttempt) this.qrAttempt = 0;
  }

  private resetPartialQrAuth() {
    this.clearPendingCredsSave();
    this.removeAuthDir();
    this.reconnectAttempts = 0;
    this.unknownDisconnects = 0;
    this.qrReceivedInCurrentConnection = false;
    this.clearQrCode();
    this.setStatus("reconnecting");
  }

  private setStatus(status: BotStatus) {
    this.status = status;
    this.emitSnapshot();
  }

  private addStatusEvent(type: BotStatusEvent["type"], message: string) {
    const event: BotStatusEvent = {
      id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
      timestamp: new Date().toISOString(),
      type,
      message
    };
    this.statusEvents = [event, ...this.statusEvents].slice(0, 300);
    this.saveStatusEvents();
    this.emitSnapshot();
  }

  private loadStatusEvents() {
    try {
      if (!fs.existsSync(this.statusEventsPath)) return [];
      const data = JSON.parse(fs.readFileSync(this.statusEventsPath, "utf-8"));
      return Array.isArray(data)
        ? data.map((item: any) => ({
            id: typeof item.id === "string" ? item.id : `${Date.now()}-${Math.random().toString(16).slice(2)}`,
            timestamp: typeof item.timestamp === "string" ? item.timestamp : new Date().toISOString(),
            type: ["connected", "disconnected", "reconnecting", "armed", "disarmed", "dispatch", "error"].includes(item.type) ? item.type : "error",
            message: typeof item.message === "string" ? item.message : ""
          })).filter((item: BotStatusEvent) => item.message).slice(0, 300)
        : [];
    } catch {
      return [];
    }
  }

  private saveStatusEvents() {
    try {
      fs.mkdirSync(path.dirname(this.statusEventsPath), { recursive: true });
      fs.writeFileSync(this.statusEventsPath, JSON.stringify(this.statusEvents, null, 2));
    } catch {
      // Status timeline is diagnostic; do not interrupt the bot.
    }
  }

  private emitSnapshot() {
    // No servidor web, o fanout é agrupado e obter o snapshot aqui repetiria
    // serialização pesada dezenas de vezes. No desktop, preserve o payload.
    this.emit("snapshot", this.deferSnapshotPayload ? undefined : this.getSnapshot());
  }

  private clearReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private clearHealthCheckTimer() {
    if (this.healthCheckTimer) {
      clearInterval(this.healthCheckTimer);
      this.healthCheckTimer = undefined;
    }
  }

  private clearWarmKeepAliveTimer() {
    if (this.warmKeepAliveTimer) {
      clearInterval(this.warmKeepAliveTimer);
      this.warmKeepAliveTimer = undefined;
    }
    if (this.closingWarmupTimer) {
      clearTimeout(this.closingWarmupTimer);
      this.closingWarmupTimer = undefined;
    }
    this.warmKeepAliveIntervalMs = 0;
  }

  private getErrorMessage(error: unknown) {
    if (error instanceof Error) return error.message;
    return String(error);
  }

  private normalizePhoneFromUnknown(value: unknown): string {
    if (!value) return "";
    if (typeof value === "string" || typeof value === "number") {
      return this.normalizePhone(String(value));
    }

    if (typeof value === "object") {
      const record = value as Record<string, unknown>;
      const directValues = [
        record.user,
        record.phone,
        record.phoneNumber,
        record.phone_number,
        record.pn,
        record.id,
        record.jid,
        record._serialized
      ];

      for (const item of directValues) {
        const phone = this.normalizePhoneFromUnknown(item);
        if (phone) return phone;
      }

      for (const item of Object.values(record)) {
        const phone = this.normalizePhoneFromUnknown(item);
        if (phone) return phone;
      }
    }

    return "";
  }

  private normalizePhone(value: string) {
    return String(value || "").split("@")[0].split(":")[0].replace(/\D/g, "");
  }
}

class ImageTimeoutError extends Error {}

async function withImageDeadline<T>(task: Promise<T>, signal: AbortSignal, milliseconds: number, message: string) {
  let timer: NodeJS.Timeout | undefined;
  let cancel: () => void;
  const deadline = new Promise<never>((_, reject) => {
    cancel = () => reject(new Error("Análise interrompida."));
    if (signal.aborted) return cancel();
    signal.addEventListener("abort", cancel, { once: true });
    timer = setTimeout(() => reject(new ImageTimeoutError(message)), milliseconds);
    timer.unref?.();
  });
  try {
    return await Promise.race([task, deadline]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel!);
  }
}

function unwrapWhatsAppMessageContent(message: any) {
  let content = message;
  const seen = new Set<any>();
  for (let depth = 0; depth < 8 && content && !seen.has(content); depth += 1) {
    seen.add(content);
    const nested = content.ephemeralMessage?.message
      || content.associatedChildMessage?.message
      || content.viewOnceMessage?.message
      || content.viewOnceMessageV2?.message
      || content.viewOnceMessageV2Extension?.message
      || content.documentWithCaptionMessage?.message
      || content.editedMessage?.message;
    if (!nested || nested === content) break;
    content = nested;
  }
  return content || {};
}

function isWhatsAppImageContent(content: any) {
  if (content?.imageMessage) return true;
  const mimeType = String(content?.documentMessage?.mimetype || "").toLowerCase();
  return mimeType.startsWith("image/") || ((!mimeType || mimeType === "application/octet-stream")
    && /\.(?:jpe?g|png|webp)$/i.test(String(content?.documentMessage?.fileName || "")));
}

function roundMetric(value: number) {
  return Math.round(value * 1000) / 1000;
}

function getOcrGaiolaCodeCandidates(code: string, allowAmbiguousCorrection = false) {
  const normalized = String(code || "").trim().toUpperCase();
  if (!normalized) return [];
  const candidates = [normalized];
  if (allowAmbiguousCorrection && /^H-1$/i.test(normalized)) candidates.push("I-1");
  return [...new Set(candidates)];
}

function isThumbsUpReaction(emoji: string) {
  return /^👍(?:🏻|🏼|🏽|🏾|🏿)?$/u.test(String(emoji || "").trim());
}
