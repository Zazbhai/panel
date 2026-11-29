const { createServer } = require("node:http");
const {
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual
} = require("node:crypto");
const { readFile, writeFile, rename, unlink, open } = require("node:fs/promises");
const { gzipSync } = require("node:zlib");
const { getEnabledTemplates, matchServiceMessage } = require("./service-matching-core");
const { mergeSmsFormats, normalizeServiceName, normalizeServiceNames } = require("./service-sms-format-import");
const path = require("node:path");
const { AsyncRuntimeStore } = require("./runtime-store.cjs");

const envFileResult = require("dotenv").config({ path: path.join(__dirname, ".env") });
if (envFileResult.error && envFileResult.error.code !== "ENOENT") {
  throw envFileResult.error;
}

const defaultDatabaseUrl = "https://satanoopfirebase-47068-default-rtdb.firebaseio.com";
const rawDatabaseUrl = process.env.FIREBASE_DATABASE_URL || defaultDatabaseUrl;
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || "0.0.0.0";
const clientScriptPath = path.join(__dirname, "index.js");
const activeDevicesPath = path.join(__dirname, "active-devices.html");
const activeDevicesScriptPath = path.join(__dirname, "active-devices.js");
const dashboardPath = activeDevicesPath;
const servicesPath = path.join(__dirname, "services.html");
const servicesScriptPath = path.join(__dirname, "services.js");
const rotationPath = path.join(__dirname, "rotation.html");
const rotationScriptPath = path.join(__dirname, "rotation.js");
const stocksPath = path.join(__dirname, "stocks.html");
const stocksScriptPath = path.join(__dirname, "stocks.js");
const serviceMessagesPath = path.join(__dirname, "service-messages.html");
const serviceMessagesScriptPath = path.join(__dirname, "service-messages.js");
const serviceMatchingScriptPath = path.join(__dirname, "service-matching.js");
const recentOrdersPath = path.join(__dirname, "recent-orders.html");
const recentOrdersScriptPath = path.join(__dirname, "recent-orders.js");
const servicesDataPath = path.join(__dirname, "services.json");
const smsFormatsDataPath = path.join(__dirname, "service-sms-formats.json");
const rotationDataPath = path.join(__dirname, "rotation.json");
const runtimeDataPath = path.join(__dirname, "runtime.sqlite");
const inventoryWorkerLockPath = path.join(__dirname, ".inventory-worker.lock");
const otpWebhookWorkerLockPath = path.join(__dirname, ".otp-webhook-worker.lock");
let runtimeStorePromise = null;
// Claims use a dedicated SQLite worker so a long background inventory write
// cannot sit in front of a customer allocation in the main store queue.
let allocationRuntimeStorePromise = null;
const maximumServicesRequestBytes = 16 * 1024 * 1024;
const maximumRotationRequestBytes = 1024 * 1024;
const maximumDatabaseBatchRequestBytes = 3 * 1024 * 1024;
const databasePingConcurrency = readPositiveIntegerEnv("NUMBER_DATABASE_CONCURRENCY", 16, 1, 64);
const rotationDatabaseCheckConcurrency = readPositiveIntegerEnv(
  "ROTATION_DATABASE_CHECK_CONCURRENCY", 64, 1, 256
);
const apiDocsPath = path.join(__dirname, "api-docs.html");
const apiClientScriptPath = path.join(__dirname, "api-client.js");
const dashboardApiKey = process.env.DASHBOARD_API_KEY;
const dashboardAdminKey = process.env.DASHBOARD_ADMIN_KEY;
const adminSessionCookieName = "dashboard_admin_session";
const adminSessionDurationSeconds = 30 * 24 * 60 * 60;
const loginAttemptWindowMs = 15 * 60 * 1000;
const maximumLoginAttempts = 10;
const numberReservationDurationMs = 10 * 60 * 1000;
const reservedNumbers = new Map();
const activeNumberCacheTtlMs = 30000;
const numberFetchTimeoutMs = 30000;
const numberStatusCheckTimeoutMs = readPositiveIntegerEnv("NUMBER_STATUS_CHECK_TIMEOUT_MS", 1500, 500, 10000);
const numberBackgroundDatabaseTimeoutMs = readPositiveIntegerEnv(
  "NUMBER_BACKGROUND_DATABASE_TIMEOUT_MS", 10000, 1000, 30000
);
const numberStatusCheckDatabaseLimit = readPositiveIntegerEnv("NUMBER_STATUS_CHECK_DATABASE_LIMIT", 64, 1, 128);
// A full sweep spans many databases; keep each verified status usable long
// enough for the leader to complete its next rolling pass.
const activeClientsCacheTtlMs = readPositiveIntegerEnv("ACTIVE_CLIENT_STATUS_TTL_MS", 300000, 10000, 900000);
// Coalesce rapid repeated getStatus reads while keeping OTP detection fresh.
const numberMessagesCacheTtlMs = readPositiveIntegerEnv(
  "NUMBER_MESSAGES_CACHE_TTL_MS", 1000, 250, 10000
);
// Message histories can grow large. A recent-key window keeps status polling
// fast while retaining the legacy full-history mode when set to 0.
const numberMessagesLimitToLast = readPositiveIntegerEnv(
  "NUMBER_MESSAGES_LIMIT_TO_LAST", 0, 0, 5000
);
const sharedDatabaseErrorTtlMs = 750;
const maximumDatabaseJsonBytes = 4 * 1024 * 1024;
const maximumProviderResponseBytes = 1024 * 1024;
const maximumSharedDatabaseJsonEntryBytes = 1024 * 1024;
const maximumSharedDatabaseJsonCacheBytes = 8 * 1024 * 1024;
const sharedDatabaseJsonCacheLimit = 256;
const maximumConcurrentDatabaseReads = readPositiveIntegerEnv("MAX_CONCURRENT_DATABASE_READS", 32, 1, 2048);
// Reserve enough shared Firebase capacity for live allocation and OTP polling
// while a discovery sweep fans out across the database rotation.
const defaultForegroundDatabaseReadReserve = Math.min(64, Math.max(2, Math.ceil(maximumConcurrentDatabaseReads * 0.25)));
const foregroundDatabaseReadReserve = Math.min(maximumConcurrentDatabaseReads - 1, readPositiveIntegerEnv(
  "FOREGROUND_DATABASE_READ_RESERVE", defaultForegroundDatabaseReadReserve, 1,
  Math.max(1, maximumConcurrentDatabaseReads - 1)
));
const backgroundDatabaseReadLimit = Math.max(1, maximumConcurrentDatabaseReads - foregroundDatabaseReadReserve);
const numberStatusCheckConcurrency = Math.min(maximumConcurrentDatabaseReads,
  readPositiveIntegerEnv("NUMBER_STATUS_CHECK_CONCURRENCY", 16, 1, 16));
const numberStatusCheckDeviceConcurrency = readPositiveIntegerEnv(
  "NUMBER_STATUS_CHECK_DEVICE_CONCURRENCY", 16, 1, 16
);
const numberMappingPrefetchRatePerMinute = readPositiveIntegerEnv(
  "NUMBER_MAPPING_PREFETCH_RATE_PER_MINUTE", 1000, 60, 10000
);
const defaultNumberMappingPrefetchConcurrency = Math.min(
  backgroundDatabaseReadLimit,
  64,
  Math.max(8, Math.ceil(numberMappingPrefetchRatePerMinute
    * numberBackgroundDatabaseTimeoutMs / 60000))
);
const numberMappingPrefetchConcurrency = readPositiveIntegerEnv(
  "NUMBER_MAPPING_PREFETCH_CONCURRENCY", defaultNumberMappingPrefetchConcurrency,
  1, 1000
);
const numberMappingPrefetchIntervalMs = readPositiveIntegerEnv("NUMBER_MAPPING_PREFETCH_INTERVAL_MS", 15000, 5000, 300000);
const numberMappingPrefetchTaskTimeoutMs = readPositiveIntegerEnv(
  "NUMBER_MAPPING_PREFETCH_TASK_TIMEOUT_MS", 12000, 3000, 120000
);
const numberMappingPrefetchWatchdogMs = readPositiveIntegerEnv(
  "NUMBER_MAPPING_PREFETCH_WATCHDOG_MS", 180000, 30000, 600000
);
const numberMappingDiscoveryConcurrency = readPositiveIntegerEnv(
  "NUMBER_MAPPING_DISCOVERY_CONCURRENCY", 2, 1, 8
);
const numberMappingDiscoveryTaskTimeoutMs = readPositiveIntegerEnv(
  "NUMBER_MAPPING_DISCOVERY_TASK_TIMEOUT_MS", 60000, 10000, 300000
);
const numberMappingFailureCooldownMs = readPositiveIntegerEnv(
  "NUMBER_MAPPING_FAILURE_COOLDOWN_MS", 300000, 30000, 3600000
);
const numberPoolDatabaseConcurrency = readPositiveIntegerEnv(
  "NUMBER_POOL_DATABASE_CONCURRENCY", Math.min(16, backgroundDatabaseReadLimit),
  1, backgroundDatabaseReadLimit
);
const priorityStockDatabaseConcurrency = readPositiveIntegerEnv(
  "PRIORITY_STOCK_DATABASE_CONCURRENCY", Math.min(32, backgroundDatabaseReadLimit),
  1, backgroundDatabaseReadLimit
);
const priorityStockDatabaseLimit = readPositiveIntegerEnv(
  "PRIORITY_STOCK_DATABASE_LIMIT", 1024, 8, 4096
);
const priorityStockScanCandidates = readPositiveIntegerEnv(
  "PRIORITY_STOCK_SCAN_CANDIDATES", 10000, 32, 10000
);
const numberMappingDeviceConcurrency = readPositiveIntegerEnv(
  "NUMBER_MAPPING_DEVICE_CONCURRENCY",
  Math.max(1, Math.min(4, backgroundDatabaseReadLimit)),
  1, 16
);
const numberMappingVerifyBatchSize = readPositiveIntegerEnv("NUMBER_MAPPING_VERIFY_BATCH_SIZE", 64, 1, 512);
const numberMappingVerifyIntervalMs = readPositiveIntegerEnv("NUMBER_MAPPING_VERIFY_INTERVAL_MS", 300000, 60000, 86400000);
const maximumConcurrentProviderReads = readPositiveIntegerEnv("MAX_CONCURRENT_PROVIDER_READS", 16, 1, 64);
const slowDatabaseCooldownMs = 30000;
const recentOrdersCacheTtlMs = 3000;
const servicesCacheTtlMs = 5000;
const rotationStateCacheTtlMs = 250;
const numberPoolSize = readPositiveIntegerEnv("NUMBER_POOL_SIZE", 5000, 1, 5000);
const numberPoolWorkerCount = readPositiveIntegerEnv("NUMBER_POOL_WORKERS", 4, 1, 32);
const numberReadyQueueSize = readPositiveIntegerEnv("NUMBER_READY_QUEUE_SIZE", 5000, 16, 5000);
const numberReadyQueueRefillThreshold = Math.max(1, Math.floor(numberReadyQueueSize / 4));
const numberPoolClaimCandidates = readPositiveIntegerEnv("NUMBER_POOL_CLAIM_CANDIDATES", 2000, 32, 4000);
const numberPoolMaxCandidatePages = readPositiveIntegerEnv("NUMBER_POOL_MAX_CANDIDATE_PAGES", 256, 2, 4096);
const numberPoolTarget = readPositiveIntegerEnv("NUMBER_POOL_TARGET", 5000, 1, 5000);
const numberPoolRefillThreshold = Math.max(1, Math.floor(numberPoolSize / 4));
const numberPoolWarmServices = readPositiveIntegerEnv("NUMBER_POOL_WARM_SERVICES", 8, 0, 128);
const requestedNumberPoolServices = new Set();
const numberPoolRefillCooldownMs = readPositiveIntegerEnv("NUMBER_POOL_REFILL_COOLDOWN_MS", 1000, 250, 30000);
const numberPoolEmptyCooldownMs = readPositiveIntegerEnv("NUMBER_POOL_EMPTY_COOLDOWN_MS", 5000, 1000, 60000);
const numberPoolWarmupIntervalMs = readPositiveIntegerEnv("NUMBER_POOL_WARMUP_INTERVAL_MS", 10000, 1000, 60000);
const priorityStockWorkerCount = readPositiveIntegerEnv("PRIORITY_STOCK_WORKERS", 10, 1, 16);
const priorityStockServiceCount = readPositiveIntegerEnv("PRIORITY_STOCK_SERVICE_COUNT", 3, 1, 10);
const priorityStockTarget = readPositiveIntegerEnv("PRIORITY_STOCK_TARGET", 8000, 1, 10000);
const priorityStockIntervalMs = readPositiveIntegerEnv("PRIORITY_STOCK_INTERVAL_MS", 5000, 1000, 60000);
const priorityStockJobTimeoutMs = readPositiveIntegerEnv("PRIORITY_STOCK_JOB_TIMEOUT_MS", 300000, 1000, 300000);
// Keep the public allocation SLA bounded even when a request lands during
// stock discovery or SQLite contention. Safe warm claims return well below
// this limit; anything that cannot be claimed quickly returns NO_NUMBERS.
const numberRequestTimeoutMs = readPositiveIntegerEnv("NUMBER_REQUEST_TIMEOUT_MS", 3000, 1000, 30000);
const partnerOrderVerifyUrl = process.env.PARTNER_ORDER_VERIFY_URL
  || "https://candysms.website/api/private/order-verify";
const partnerOrderVerifyKey = process.env.PARTNER_ORDER_VERIFY_KEY
  || process.env.ORDER_HISTORY_SECRET
  || process.env.PARTNER_ORDER_HISTORY_KEY
  || process.env.CANDYSMS_API_KEY
  || "";
const partnerOrderVerifyRequired = !["false", "0", "no", "off"]
  .includes(String(process.env.PARTNER_ORDER_VERIFY_REQUIRED ?? "true").trim().toLowerCase());
const partnerOrderVerifyTimeoutMs = readPositiveIntegerEnv("PARTNER_ORDER_VERIFY_TIMEOUT_MS", 3000, 500, 10000);
const partnerOrderVerifyAttempts = readPositiveIntegerEnv("PARTNER_ORDER_VERIFY_ATTEMPTS", 5, 1, 5);
const partnerOrderVerifyRetryDelayMs = readPositiveIntegerEnv(
  "PARTNER_ORDER_VERIFY_RETRY_DELAY_MS", 500, 0, 5000
);
const otpWebhookEnabled = !["false", "0", "no", "off", "disabled"]
  .includes(String(process.env.OTP_WEBHOOK_ENABLED ?? "true").trim().toLowerCase());
const otpWebhookUrl = process.env.OTP_WEBHOOK_URL || "";
const otpWebhookSecret = process.env.OTP_WEBHOOK_SECRET || "";
const otpWebhookIntervalMs = readPositiveIntegerEnv("OTP_WEBHOOK_POLL_INTERVAL_MS", 5000, 1000, 60000);
const otpWebhookConcurrency = readPositiveIntegerEnv("OTP_WEBHOOK_POLL_CONCURRENCY", 16, 1, 64);
const otpWebhookDeliveryConcurrency = readPositiveIntegerEnv("OTP_WEBHOOK_DELIVERY_CONCURRENCY", 8, 1, 32);
const otpWebhookBatchSize = readPositiveIntegerEnv("OTP_WEBHOOK_BATCH_SIZE", 100, 1, 200);
const failedLoginAttempts = new Map();
const activeNumberCache = new Map();
const numberPools = new Map();
const readyNumberQueues = new Map();
const readyNumberQueueLoads = new Map();
const readyNumberQueueRefreshAfter = new Map();
const activeNumberPoolRefills = new Map();
const numberPoolFailures = new Map();
const serviceAllocationOperations = new Map();
const slowDatabases = new Map();
const inventoryFailureBackoff = new Map();
const automaticRotationRemovalThreshold = 3;
const automaticRotationRemovalQueue = new Set();
let automaticRotationRemovalPromise = null;
// A compact freshness marker for clients.json. Large clients.json payloads are
// intentionally excluded from the shared object cache, but their online state
// still remains valid for the short allocation window after a pool scan.
const activeClientsSnapshotFreshUntil = new Map();
const activeClientOnlineIds = new Map();
let recentOrdersCache = null;
let stockSummaryCache = null;
let stockSummaryPending = null;
let databaseStockSummaryCache = null;
let databaseStockSummaryPending = null;
let numberMappingPrefetchPromise = null;
let manualInventoryCheckPromise = null;
let manualInventoryCheckState = {
  status: "idle", total: 0, completed: 0, failed: 0, failures: [], checkedAt: null,
  removalHandled: false, removed: []
};
let numberMappingPrefetchAbortController = null;
let numberMappingPrefetchLastProgressAt = 0;
let numberMappingPrefetchRunId = 0;
let numberPoolWarmupPromise = null;
let numberPoolWarmupTimer = null;
let priorityStockTimer = null;
let otpWebhookTimer = null;
let otpWebhookDeliveryTimer = null;
let otpWebhookStartTimer = null;
let otpWebhookPollPromise = null;
let otpWebhookDeliveryPromise = null;
let otpWebhookQueueLogAt = 0;
let otpWebhookPollLogAt = 0;
let priorityStockPromise = null;
let priorityServiceRankCache = null;
let priorityStockScanCursor = 0;
const priorityStockServices = new Set();
const noNumberLogAt = new Map();
let priorityStockState = { status: "idle", checkedAt: null, services: [] };
let numberMappingPrefetchWatchdogTimer = null;
let numberMappingRetryTimer = null;
let inventoryWorkerLockHandle = null;
let otpWebhookWorkerLockHandle = null;
let numberMappingProgressPublishPromise = null;
let numberMappingProgressPublishAt = 0;
let numberMappingProgressPublishPending = false;
let numberMappingPrefetchState = {
  status: "idle", total: 0, completed: 0, failed: 0, statusFailed: 0, discoveryFailed: 0, mappings: 0,
  discoveryTotal: 0, discoveryCompleted: 0, numberMismatches: 0, startedAt: null, completedAt: null
};
const numberMessageVerificationAt = new Map();
const numberMessageVerificationFailedAt = new Map();
const numberMessageVerificationCursor = new Map();

function publishNumberMappingProgress(force = false) {
  const now = Date.now();
  if (!force && now - numberMappingProgressPublishAt < 1000) return;
  numberMappingProgressPublishAt = now;
  numberMappingProgressPublishPending = true;
  if (numberMappingProgressPublishPromise) return numberMappingProgressPublishPromise;
  numberMappingProgressPublishPromise = getRuntimeStore()
    .then(async (store) => {
      while (numberMappingProgressPublishPending) {
        numberMappingProgressPublishPending = false;
        const progress = { ...numberMappingPrefetchState, updatedAt: Date.now(), processId: process.pid };
        await store.call("saveInventoryProgress", { progress });
      }
    })
    .catch((error) => console.warn("Could not publish inventory progress:", error.code || error.message))
    .finally(() => { numberMappingProgressPublishPromise = null; });
}
let configuredServicesCache = null;
let configuredServicesReadPromise = null;
const compressedStaticAssets = new Map();
const sharedDatabaseJsonCache = new Map();
const sharedDatabaseJsonInflight = new Map();
const sharedDatabaseJsonErrors = new Map();
let sharedDatabaseJsonCacheBytes = 0;
let activeDatabaseReads = 0;
const queuedDatabaseReads = [];
let databaseReadSequence = 0;
let activeProviderReads = 0;
const queuedProviderReads = [];
let rotationSettingsCache = null;
let rotationStateCache = null;
let rotationOperation = Promise.resolve();
let deviceStatsJob = null;

function readPositiveIntegerEnv(name, fallback, minimum, maximum) {
  const value = Number(process.env[name]);
  if (!Number.isInteger(value) || value < minimum || value > maximum) return fallback;
  return value;
}

if (typeof dashboardApiKey !== "string" || dashboardApiKey.length < 32 || /\s/.test(dashboardApiKey)) {
  throw new Error("Set DASHBOARD_API_KEY to a secret of at least 32 non-whitespace characters.");
}
if (typeof dashboardAdminKey !== "string" || dashboardAdminKey.length < 32 || /\s/.test(dashboardAdminKey)) {
  throw new Error(`Set DASHBOARD_ADMIN_KEY to a separate private secret of at least 32 non-whitespace characters. Generate one with: node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))".`);
}

function normalizeDatabaseUrl(value) {
  const parsedUrl = new URL(value);
  const isFirebaseHost = parsedUrl.hostname.endsWith(".firebaseio.com")
    || parsedUrl.hostname.endsWith(".firebasedatabase.app");
  if (
    parsedUrl.protocol !== "https:" ||
    !isFirebaseHost ||
    parsedUrl.username ||
    parsedUrl.password ||
    parsedUrl.port ||
    parsedUrl.search ||
    parsedUrl.hash
  ) {
    throw new Error("Use an HTTPS Firebase database URL without a port, query, or fragment.");
  }
  parsedUrl.pathname = parsedUrl.pathname.replace(/\/+$/, "");
  return parsedUrl.toString().replace(/\/$/, "");
}

let databaseUrl;
try {
  databaseUrl = normalizeDatabaseUrl(rawDatabaseUrl);
} catch (error) {
  throw new Error(`Invalid FIREBASE_DATABASE_URL: ${error.message}`);
}

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be an integer between 1 and 65535.");
}

function sendJson(response, statusCode, data, headers = {}) {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers
  });
  response.end(JSON.stringify(data));
}

function sendText(response, statusCode, text) {
  response.writeHead(statusCode, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store"
  });
  response.end(text);
}

function logNoNumberResponse(service, reason) {
  const now = Date.now();
  if ((noNumberLogAt.get(service) || 0) > now - 30000) return;
  noNumberLogAt.set(service, now);
  while (noNumberLogAt.size > 500) noNumberLogAt.delete(noNumberLogAt.keys().next().value);
  void getRuntimeStore()
    .then((store) => store.call("serviceStockDiagnostics", {
      service: normalizeServiceName(service).toLowerCase(),
      onlineTtl: activeClientsCacheTtlMs,
      mappingTtl: 86400000
    }))
    .then((inventory) => {
      console.warn(`[getNumber] NO_NUMBERS for ${service}: ${reason}; service inventory ${JSON.stringify(inventory)}.`);
    })
    .catch((error) => console.warn(`[getNumber] NO_NUMBERS for ${service}: ${reason}; inventory diagnostics unavailable (${error.code || error.name || "storage error"}).`));
}

function makeAbortError(message = "The number request timed out before a number was reserved.") {
  const error = new Error(message);
  error.name = "TimeoutError";
  error.code = "ALLOCATION_TIMEOUT";
  error.status = 503;
  error.retryAfterMs = 1000;
  return error;
}

function isTemporaryUpstreamError(error) {
  return [429, 500, 502, 503, 504].includes(error?.status)
    || ["AbortError", "TimeoutError"].includes(error?.name)
    || error?.name === "TypeError"
    || error?.code === "UPSTREAM_TIMEOUT";
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw makeAbortError();
}

function waitForAbortable(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    // The operation may already have rejected before this wrapper sees the
    // cancellation. Observe that rejection even though the caller stops now.
    void Promise.resolve(promise).catch(() => {});
    return Promise.reject(makeAbortError());
  }
  return new Promise((resolve, reject) => {
    const abort = () => {
      cleanup();
      reject(makeAbortError());
    };
    const cleanup = () => signal.removeEventListener("abort", abort);
    signal.addEventListener("abort", abort, { once: true });
    promise.then((value) => {
      cleanup();
      resolve(value);
    }, (error) => {
      cleanup();
      reject(error);
    });
  });
}

function getCompressedStaticAsset(assetPath, content) {
  const contentHash = createHash("sha256").update(content).digest("hex");
  let cached = compressedStaticAssets.get(assetPath);
  if (!cached || cached.contentHash !== contentHash) {
    cached = { contentHash, body: gzipSync(content) };
    compressedStaticAssets.set(assetPath, cached);
  }
  return cached.body;
}

function hasValidApiKey(requestUrl) {
  const providedKeys = requestUrl.searchParams.getAll("api_key");
  if (providedKeys.length !== 1) return false;
  const providedKey = providedKeys[0];
  const providedBuffer = Buffer.from(providedKey);
  const expectedBuffer = Buffer.from(dashboardApiKey);
  return providedBuffer.length === expectedBuffer.length
    && timingSafeEqual(providedBuffer, expectedBuffer);
}

function isSameOriginRequest(request) {
  if (!request.headers.origin || !request.headers.host) return false;
  try {
    const origin = new URL(request.headers.origin);
    return ["http:", "https:"].includes(origin.protocol)
      && origin.host.toLowerCase() === request.headers.host.toLowerCase();
  } catch {
    return false;
  }
}

function getAdminSessionCookie(request) {
  const cookies = (request.headers.cookie || "").split(";")
    .map((cookie) => cookie.trim())
    .filter((cookie) => cookie.startsWith(`${adminSessionCookieName}=`));
  if (cookies.length !== 1) return null;
  return cookies[0].slice(adminSessionCookieName.length + 1);
}

function hasValidAdminSession(request) {
  const token = getAdminSessionCookie(request);
  if (!token) return false;
  const parts = token.split(".");
  if (parts.length !== 3 || !/^\d+$/.test(parts[0])
    || !/^[A-Za-z0-9_-]{40,50}$/.test(parts[1])
    || !/^[A-Za-z0-9_-]{40,50}$/.test(parts[2])) return false;

  const expiresAt = Number(parts[0]);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now
    || expiresAt > now + adminSessionDurationSeconds) return false;

  const payload = `${parts[0]}.${parts[1]}`;
  const expectedSignature = createHmac("sha256", dashboardAdminKey)
    .update(payload)
    .digest();
  const providedSignature = Buffer.from(parts[2], "base64url");
  return providedSignature.length === expectedSignature.length
    && timingSafeEqual(providedSignature, expectedSignature);
}

function createAdminSession() {
  const expiresAt = Math.floor(Date.now() / 1000) + adminSessionDurationSeconds;
  const payload = `${expiresAt}.${randomBytes(32).toString("base64url")}`;
  const signature = createHmac("sha256", dashboardAdminKey)
    .update(payload)
    .digest("base64url");
  return { token: `${payload}.${signature}`, expiresAt };
}

function adminSessionCookie(request, value, expiresAt, maxAge) {
  const secure = request.socket.encrypted ? "; Secure" : "";
  const expires = expiresAt ? new Date(expiresAt * 1000).toUTCString() : "Thu, 01 Jan 1970 00:00:00 GMT";
  return `${adminSessionCookieName}=${value}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}; Expires=${expires}${secure}`;
}

function isLoginRateLimited(request) {
  const address = request.socket.remoteAddress || "unknown";
  const attempt = failedLoginAttempts.get(address);
  if (!attempt || attempt.resetAt <= Date.now()) {
    failedLoginAttempts.delete(address);
    return false;
  }
  return attempt.count >= maximumLoginAttempts;
}

function recordFailedLogin(request) {
  const address = request.socket.remoteAddress || "unknown";
  const now = Date.now();
  const previous = failedLoginAttempts.get(address);
  const attempt = !previous || previous.resetAt <= now
    ? { count: 1, resetAt: now + loginAttemptWindowMs }
    : { ...previous, count: previous.count + 1 };
  failedLoginAttempts.set(address, attempt);
}

function clearFailedLogins(request) {
  failedLoginAttempts.delete(request.socket.remoteAddress || "unknown");
}

function hasValidAdminKey(value) {
  const providedDigest = createHash("sha256").update(value).digest();
  const expectedDigest = createHash("sha256").update(dashboardAdminKey).digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}
async function readJsonBody(request, maximumBytes) {
  const contentType = request.headers["content-type"] || "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    const error = new Error("Send the request as JSON.");
    error.statusCode = 415;
    throw error;
  }

  const chunks = [];
  let byteLength = 0;
  let tooLarge = false;
  for await (const chunk of request) {
    byteLength += chunk.length;
    if (byteLength > maximumBytes) {
      tooLarge = true;
    } else {
      chunks.push(chunk);
    }
  }
  if (tooLarge) {
    const error = new Error("The request body is too large.");
    error.statusCode = 413;
    throw error;
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const error = new Error("Send a valid JSON request body.");
    error.statusCode = 400;
    throw error;
  }
}

function normalizeConfiguredServices(services) {
  if (!Array.isArray(services)) return services;
  const normalized = services.map((service) => {
    if (!service || typeof service !== "object" || Array.isArray(service)) return service;
    const { template: legacyTemplate, ...rest } = service;
    const templates = Array.isArray(service.templates)
      ? service.templates
      : typeof legacyTemplate === "string"
        ? [{ text: legacyTemplate, enabled: true }]
        : service.templates;
    return {
      ...rest,
      templates,
      minOtpLength: service.minOtpLength === undefined ? 4 : service.minOtpLength,
      maxOtpLength: service.maxOtpLength === undefined ? 8 : service.maxOtpLength,
      senderFilter: service.senderFilter === undefined ? "" : service.senderFilter,
      sendFullText: service.sendFullText === true
    };
  });
  return normalizeServiceNames(normalized);
}

function validateServiceList(services) {
  if (!Array.isArray(services)) return "Provide services as an array.";
  const names = new Set();
  const ids = new Set();
  for (const service of services) {
    if (!service || typeof service !== "object" || Array.isArray(service)
      || typeof service.id !== "string" || !service.id.trim() || service.id.length > 100
      || typeof service.name !== "string" || !service.name.trim() || service.name.length > 60
      || /\s/.test(service.name)
      || !Array.isArray(service.templates) || (service.enabled === true && service.templates.length === 0)
      || !Number.isInteger(service.minOtpLength) || service.minOtpLength < 1 || service.minOtpLength > 32
      || !Number.isInteger(service.maxOtpLength) || service.maxOtpLength < service.minOtpLength || service.maxOtpLength > 32
      || typeof service.senderFilter !== "string" || service.senderFilter.length > 100
      || typeof service.sendFullText !== "boolean"
      || typeof service.enabled !== "boolean") {
      return "Each service needs a name, enabled state, templates, OTP length range, sender filter, and full text setting.";
    }
    if (service.templates.some((template) => !template
      || typeof template !== "object" || Array.isArray(template)
      || typeof template.text !== "string" || !template.text.trim()
      || template.text.length > 5000 || !/(?:\{\{OTP\}\}|\[OTP\])/i.test(template.text)
      || typeof template.enabled !== "boolean")) {
      return "Each template needs message text, an OTP placeholder, and an enabled state.";
    }
    const name = service.name.trim().toLowerCase();
    if (names.has(name)) return "Service names must be unique.";
    if (ids.has(service.id)) return "Service IDs must be unique.";
    names.add(name);
    ids.add(service.id);
  }
  return null;
}

async function loadConfiguredServices() {
  let contents;
  try {
    contents = await readFile(servicesDataPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      const value = { initialized: false, services: [] };
      configuredServicesCache = { value, expiresAt: Date.now() + servicesCacheTtlMs };
      return value;
    }
    throw error;
  }

  let services;
  try {
    services = normalizeConfiguredServices(JSON.parse(contents));
  } catch {
    throw new Error("The configured services file contains invalid JSON.");
  }
  const validationError = validateServiceList(services);
  if (validationError) throw new Error(validationError);
  const value = { initialized: true, services };
  configuredServicesCache = { value, expiresAt: Date.now() + servicesCacheTtlMs };
  return value;
}

async function readConfiguredServices() {
  if (configuredServicesCache && configuredServicesCache.expiresAt > Date.now()) {
    return configuredServicesCache.value;
  }
  if (configuredServicesReadPromise) return configuredServicesReadPromise;

  const pending = loadConfiguredServices();
  configuredServicesReadPromise = pending;
  try {
    return await pending;
  } finally {
    if (configuredServicesReadPromise === pending) configuredServicesReadPromise = null;
  }
}

async function saveConfiguredServices(services) {
  await writeJsonAtomically(servicesDataPath, services);
  configuredServicesCache = null;
  priorityServiceRankCache = null;
}

async function writeJsonAtomically(filePath, value) {
  const temporaryPath = `${filePath}.${randomBytes(12).toString("hex")}.tmp`;
  try {
    await writeFile(temporaryPath, JSON.stringify(value, null, 2), "utf8");
    await rename(temporaryPath, filePath);
  } finally {
    await unlink(temporaryPath).catch((error) => {
      if (error.code !== "ENOENT") console.error("Could not remove temporary data file:", error.message);
    });
  }
}

function normalizeRotatingDatabaseUrls(values, allowEmpty = false) {
  if (!Array.isArray(values) || (!allowEmpty && values.length === 0)) {
    throw new Error("Provide at least one database URL.");
  }
  const urls = [];
  const seen = new Set();
  for (let index = 0; index < values.length; index += 1) {
    if (typeof values[index] !== "string" || !values[index].trim() || values[index].trim().length > 2048) {
      throw new Error(`Database URL ${index + 1} is empty or invalid.`);
    }
    let normalized;
    try {
      normalized = normalizeDatabaseUrl(values[index].trim());
    } catch (error) {
      throw new Error(`Database URL ${index + 1} is invalid: ${error.message}`);
    }
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    urls.push(normalized);
  }
  return urls;
}

async function validateAndPingRotatingDatabases(values, knownValues = []) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error("Provide at least one database URL.");
  }
  const databaseUrls = [];
  const seen = new Set();
  const removed = [];
  const deferred = [];
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    const label = typeof value === "string" ? value.trim() : "";
    if (!label || label.length > 2048) {
      removed.push({ url: label || `Line ${index + 1}`, reason: "invalid URL" });
      continue;
    }
    let normalized;
    try {
      normalized = normalizeDatabaseUrl(label);
    } catch (error) {
      removed.push({ url: label, reason: error.message });
      continue;
    }
    if (seen.has(normalized)) {
      removed.push({ url: label, reason: "duplicate URL" });
      continue;
    }
    seen.add(normalized);
    databaseUrls.push(normalized);
  }

  const knownUrls = new Set();
  for (const value of Array.isArray(knownValues) ? knownValues : []) {
    try { knownUrls.add(normalizeDatabaseUrl(value)); } catch { /* legacy invalid entry */ }
  }
  // Existing rotation entries are already accepted. Re-ping only URLs newly
  // submitted by the user, including when the submitted list is unchanged.
  const urlsToCheck = databaseUrls.filter((url) => !knownUrls.has(url));
  const checks = [];
  for (let index = 0; index < urlsToCheck.length; index += rotationDatabaseCheckConcurrency) {
    const batch = urlsToCheck.slice(index, index + rotationDatabaseCheckConcurrency);
    const batchChecks = await Promise.all(batch.map(async (url) => {
      try {
        return await withDatabaseReadSlot(async () => {
          const response = await fetch(`${url}/clients.json?shallow=true`, {
            signal: AbortSignal.timeout(6000)
          });
          if (!response.ok) return { url, reason: `Firebase returned HTTP ${response.status}` };
          try {
            await readUpstreamJson(response, 1024 * 1024);
          } catch {
            return { url, reason: "Firebase returned invalid or oversized JSON" };
          }
          return { url, working: true };
        }, null, 1);
      } catch (error) {
        return {
          url,
          reason: error.name === "TimeoutError" ? "connection timed out" : "connection failed"
        };
      }
    }));
    checks.push(...batchChecks);
  }
  const workingUrls = [];
  for (const check of checks) {
    if (check.working) {
      workingUrls.push(check.url);
    } else {
      // A database can be temporarily unavailable and recover later. Keep it
      // in rotation, but place it after currently working databases.
      deferred.push({ url: check.url, reason: check.reason });
    }
  }
  // Adding one database to a large existing rotation should not require a
  // network ping for every already accepted URL. Existing URLs are retained
  // in the submitted order; only the newly added URLs need validation.
  if (knownUrls.size) {
    workingUrls.push(...databaseUrls.filter((url) => knownUrls.has(url)));
  }
  const deferredSet = new Set(deferred.map((item) => item.url));
  const workingSet = new Set(workingUrls);
  const orderedWorkingUrls = databaseUrls.filter((url) => workingSet.has(url));
  const orderedDeferredUrls = databaseUrls.filter((url) => deferredSet.has(url));
  return {
    databaseUrls: [...orderedWorkingUrls, ...orderedDeferredUrls],
    removed,
    deferred
  };
}

async function pingDatabaseUrl(url) {
  try {
    return await withDatabaseReadSlot(async () => {
      const response = await fetch(`${url}/clients.json?shallow=true`, {
        signal: AbortSignal.timeout(6000)
      });
      if (response.status !== 200) {
        return { ok: false, reason: `Firebase returned HTTP ${response.status}; only HTTP 200 URLs are accepted.` };
      }
      try {
        await readUpstreamJson(response, 1024 * 1024);
      } catch {
        return { ok: false, reason: "Firebase returned invalid or oversized JSON." };
      }
      return { ok: true };
    }, null, 1);
  } catch (error) {
    return {
      ok: false,
      reason: error.name === "TimeoutError"
        ? "Firebase connection timed out."
        : "Firebase connection failed."
    };
  }
}

function normalizeOrderOtpHistory(order) {
  const legacyHistory = order.receivedOtp === null || order.receivedOtp === undefined
    ? []
    : [{ code: order.receivedOtp, receivedAt: order.receivedAt, messageKey: null }];
  const history = order.receivedOtps === undefined ? legacyHistory : order.receivedOtps;
  if (!Array.isArray(history)
    || history.some((entry) => !entry
      || typeof entry !== "object"
      || Array.isArray(entry)
      || typeof entry.code !== "string"
      || !/^[A-Za-z0-9]{1,32}$/.test(entry.code)
      || !Number.isFinite(entry.receivedAt)
      || (entry.messageKey !== null && typeof entry.messageKey !== "string"))) {
    throw new Error("The recent orders data has an invalid OTP history.");
  }
  return history.map((entry) => ({
    code: entry.code,
    receivedAt: entry.receivedAt,
    messageKey: entry.messageKey || null
  }));
}

function normalizeOrderMessageHistory(order) {
  const history = order.messageHistory === undefined ? [] : order.messageHistory;
  if (!Array.isArray(history)
    || history.some((entry) => !entry
      || typeof entry !== "object"
      || Array.isArray(entry)
      || typeof entry.key !== "string"
      || !Number.isFinite(entry.timestamp)
      || !entry.message
      || typeof entry.message !== "object"
      || Array.isArray(entry.message))) {
    throw new Error("The recent orders data has an invalid message history.");
  }
  return history.map((entry) => ({
    key: entry.key,
    timestamp: entry.timestamp,
    message: entry.message
  }));
}

async function readLegacyRotationState() {
  if (rotationStateCache && rotationStateCache.expiresAt > Date.now()) {
    return cloneRotationState(rotationStateCache.value);
  }
  let contents;
  try {
    contents = await readFile(rotationDataPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      const state = { initialized: false, databaseUrls: [databaseUrl], serviceUsage: Object.create(null), orders: [] };
      rotationStateCache = { value: cloneRotationState(state), expiresAt: Date.now() + rotationStateCacheTtlMs };
      return state;
    }
    throw error;
  }

  let stored;
  try {
    stored = JSON.parse(contents);
  } catch {
    throw new Error("The database rotation file contains invalid JSON.");
  }
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
    throw new Error("The database rotation file has an invalid format.");
  }
  const databaseUrls = normalizeRotatingDatabaseUrls(stored.databaseUrls, true);
  if (!stored.serviceUsage || typeof stored.serviceUsage !== "object" || Array.isArray(stored.serviceUsage)) {
    throw new Error("The database rotation usage data has an invalid format.");
  }
  const serviceUsage = Object.create(null);
  for (const [service, state] of Object.entries(stored.serviceUsage)) {
    if (!service || service !== service.toLowerCase()
      || !state || typeof state !== "object" || Array.isArray(state)
      || typeof state.cursorUrl !== "string"
      || !Array.isArray(state.usedNumbers)
      || !Number.isInteger(state.cycle) || state.cycle < 0
      || state.usedNumbers.some((number) => typeof number !== "string" || !/^\d{10}$/.test(number))) {
      throw new Error("The database rotation usage data has an invalid format.");
    }
    serviceUsage[service] = {
      cursorUrl: databaseUrls.includes(state.cursorUrl) ? state.cursorUrl : databaseUrls[0] || "",
      usedNumbers: [...new Set(state.usedNumbers)],
      cycle: state.cycle
    };
  }
  const orders = [];
  const orderIds = new Set();
  const activeNumbers = new Set();
  if (stored.orders !== undefined && !Array.isArray(stored.orders)) {
    throw new Error("The recent orders data has an invalid format.");
  }
  for (const order of stored.orders || []) {
    let orderDatabase;
    try {
      orderDatabase = normalizeDatabaseUrl(order && order.databaseUrl);
    } catch {
      throw new Error("The recent orders data has an invalid format.");
    }
    let receivedOtps;
    try {
      receivedOtps = normalizeOrderOtpHistory(order);
    } catch {
      throw new Error("The recent orders data has an invalid format.");
    }
    const latestOtp = receivedOtps.at(-1) || null;
    let messageHistory;
    try {
      messageHistory = normalizeOrderMessageHistory(order);
    } catch {
      throw new Error("The recent orders data has an invalid format.");
    }
    const numberActive = Boolean(order
      && order.numberActive === true
      && order.status !== "cancelled"
      && order.status !== "expired"
      && Number.isFinite(order.expiresAt)
      && order.expiresAt > Date.now());
    if (!order || typeof order !== "object" || Array.isArray(order)
      || typeof order.orderId !== "string" || !/^[a-f0-9]{24}$/.test(order.orderId)
      || orderIds.has(order.orderId)
      || typeof order.deviceId !== "string" || !isValidDatabaseKey(order.deviceId)
      || typeof order.number !== "string" || !/^\d{10}$/.test(order.number)
      || typeof order.service !== "string" || !order.service
      || order.service !== order.service.toLowerCase() || order.service.length > 60
      || !Number.isFinite(order.createdAt) || !Number.isFinite(order.expiresAt)
      || order.expiresAt <= order.createdAt
      || !["active", "completed", "cancelled", "expired"].includes(order.status)
      || !(order.receivedOtp === null || (typeof order.receivedOtp === "string" && /^[A-Za-z0-9]{1,32}$/.test(order.receivedOtp)))
      || !(order.receivedAt === null || Number.isFinite(order.receivedAt))
      || (order.receivedOtp === null) !== (order.receivedAt === null)
      || order.receivedOtp !== (latestOtp ? latestOtp.code : null)
      || order.receivedAt !== (latestOtp ? latestOtp.receivedAt : null)
      || (order.numberActive !== undefined && typeof order.numberActive !== "boolean")
      || (order.receivedOtp !== null && order.status !== "completed")
      || (order.status === "completed" && order.receivedOtp === null)
      || (order.status === "active" && activeNumbers.has(order.number))) {
      throw new Error("The recent orders data has an invalid format.");
    }
    orderIds.add(order.orderId);
    if (order.status === "active") activeNumbers.add(order.number);
    const expiresAt = order.status === "active"
      ? Math.min(order.expiresAt, order.createdAt + numberReservationDurationMs)
      : order.expiresAt;
    orders.push({
      orderId: order.orderId,
      deviceId: order.deviceId,
      number: order.number,
      databaseUrl: orderDatabase,
      service: order.service,
      createdAt: order.createdAt,
      expiresAt,
      status: order.status,
      receivedOtp: order.receivedOtp,
      receivedAt: order.receivedAt,
      receivedOtps,
      messageHistory,
      numberActive
    });
  }
  const state = { initialized: true, databaseUrls, serviceUsage, orders, runtimeStoreVersion: stored.runtimeStoreVersion };
  rotationStateCache = { value: cloneRotationState(state), expiresAt: Date.now() + rotationStateCacheTtlMs };
  return state;
}

function cloneRotationState(state) {
  return {
    initialized: state.initialized,
    runtimeStoreVersion: state.runtimeStoreVersion,
    databaseUrls: [...state.databaseUrls],
    serviceUsage: Object.assign(Object.create(null), Object.fromEntries(
      Object.entries(state.serviceUsage).map(([service, usage]) => [service, {
        ...usage,
        usedNumbers: [...usage.usedNumbers]
      }])
    )),
    orders: state.orders.map((order) => ({
      ...order,
      receivedOtps: order.receivedOtps.map((otp) => ({ ...otp })),
      messageHistory: order.messageHistory.map((entry) => ({ ...entry }))
    }))
  };
}

async function getRuntimeStore() {
  if (!runtimeStorePromise) {
    runtimeStorePromise = (async () => {
      const legacy = await readLegacyRotationState();
      const store = new AsyncRuntimeStore(runtimeDataPath);
      try {
        if (legacy.runtimeStoreVersion === 1 && !await store.call("metadata")) {
          throw new Error("runtime.sqlite is missing or empty after migration. Restore the runtime database backup to preserve permanent service locks.");
        }
        await store.call("initialize", legacy);
        // Keep the pre-migration JSON as a rollback/backup copy. Never overwrite it.
        if (legacy.orders.length || Object.keys(legacy.serviceUsage).length) {
          try {
            await writeFile(path.join(__dirname, "rotation.pre-sqlite.json"),
              await readFile(rotationDataPath, "utf8"), { flag: "wx" });
          } catch (error) { if (error.code !== "EEXIST") throw error; }
        }
        const metadata = await store.call("metadata");
        if (legacy.initialized) {
          // rotation.json remains the editable list of databases. Orders/locks are SQLite-owned.
          metadata.databaseUrls = legacy.databaseUrls;
          metadata.initialized = true;
          await store.call("setMetadata", metadata);
          await writeRotationSettings(metadata);
        }
        rotationStateCache = null;
        return store;
      } catch (error) {
        await store.close().catch(() => {});
        throw error;
      }
    })();
  }
  return runtimeStorePromise;
}

async function getAllocationRuntimeStore() {
  const primary = await getRuntimeStore();
  // Lightweight in-memory test stores intentionally expose only `call`.
  // Keep them on one shared instance; a second fixture store would not share
  // the seeded inventory.
  if (!(primary instanceof AsyncRuntimeStore) || typeof primary.ready === "undefined") return primary;
  if (!allocationRuntimeStorePromise) {
    allocationRuntimeStorePromise = (async () => {
      // The primary store has completed schema/migration work before this
      // worker is opened. It only needs to service short claim transactions.
      const fast = new AsyncRuntimeStore(runtimeDataPath, { busyTimeoutMs: 1000 });
      await fast.ready;
      return fast;
    })().catch((error) => {
      allocationRuntimeStorePromise = null;
      throw error;
    });
  }
  try {
    return await allocationRuntimeStorePromise;
  } catch (error) {
    // A worker startup failure should not make a healthy primary store
    // unusable. The caller can continue with its normal serialized worker.
    console.warn("Fast allocation store unavailable; using the primary store:", error.message);
    return primary;
  }
}

async function writeRotationSettings(state) {
  await writeJsonAtomically(rotationDataPath, {
    databaseUrls: state.databaseUrls, serviceUsage: {}, orders: [], runtimeStoreVersion: 1
  });
}

async function readRotationState() {
  return (await getRuntimeStore()).call("snapshot");
}

async function readRotationMetadata() {
  return (await getRuntimeStore()).call("metadata");
}

async function saveRotationState(state) {
  const store = await getRuntimeStore();
  await store.call("saveSnapshot", state);
  await writeRotationSettings(state);
  recentOrdersCache = null;
  rotationSettingsCache = null;
  rotationStateCache = null;
}

async function saveRotationMetadata(state) {
  // Settings changes never load or rewrite order history.
  await writeRotationSettings(state);
  await (await getRuntimeStore()).call("setMetadata", { ...state, initialized: true });
  rotationSettingsCache = null;
}

async function withRotationLock(operation) {
  const previous = rotationOperation;
  let release;
  rotationOperation = new Promise((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
}

function isValidPhoneNumber(value) {
  if (typeof value !== "string" || !/^\+?[\d\s().-]+$/.test(value)) return false;
  const digits = value.replace(/\D/g, "");
  return digits.length >= 7 && digits.length <= 15;
}

function getRequestedDatabaseUrl(requestUrl, response) {
  const values = requestUrl.searchParams.getAll("database");
  if (values.length !== 1) {
    sendJson(response, 400, { error: "Provide one Firebase database URL." });
    return null;
  }

  try {
    return normalizeDatabaseUrl(values[0]);
  } catch (error) {
    sendJson(response, 400, { error: error.message });
    return null;
  }
}

function isValidDatabaseKey(key) {
  return Boolean(key)
    && !/[.#$\[\]\/]/.test(key)
    && Buffer.byteLength(key, "utf8") <= 768;
}

function isClientOnlineByDefault(client) {
  // Firebase records from older clients may omit `status`. Only an explicit
  // boolean false means offline; an unknown/missing status remains usable.
  return Boolean(client && typeof client === "object" && !Array.isArray(client)
    && client.status !== false);
}

function normalizeClientPhoneNumber(value) {
  if (value === null || value === undefined) return null;
  let digits = String(value).replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  return /^\d{10}$/.test(digits) && /^[6-9]/.test(digits) ? digits : null;
}

function extractClientPhoneNumber(client) {
  if (!client || typeof client !== "object" || Array.isArray(client)) return null;
  const direct = normalizeClientPhoneNumber(client.mobNo)
    || normalizeClientPhoneNumber(client.phoneNumber)
    || normalizeClientPhoneNumber(client.mobile)
    || normalizeClientPhoneNumber(client.number);
  if (direct) return direct;
  if (Array.isArray(client.sims)) {
    for (const sim of client.sims) {
      const number = normalizeClientPhoneNumber(sim?.phoneNumber)
        || normalizeClientPhoneNumber(sim?.mobile)
        || normalizeClientPhoneNumber(sim?.number);
      if (number) return number;
    }
  }
  return null;
}

function getMessageText(message) {
  return [message.message, message.body, message.text, message.msg, message.sms]
    .find((value) => typeof value === "string" && value.length > 0) || "";
}

function getMessagesEndpoint(database, deviceId) {
  const endpoint = `${database}/messages/${encodeURIComponent(deviceId)}.json`;
  return numberMessagesLimitToLast > 0
    ? `${endpoint}?orderBy=%22%24key%22&limitToLast=${numberMessagesLimitToLast}`
    : endpoint;
}

function getMessageTimestamp(key, message) {
  for (const candidate of [message.timestamp, message.id, key]) {
    const numeric = typeof candidate === "number"
      ? candidate
      : /^\d+$/.test(String(candidate)) ? Number(candidate) : NaN;
    if (!Number.isFinite(numeric)) continue;
    const timestamp = new Date(Math.abs(numeric) < 100000000000 ? numeric * 1000 : numeric);
    if (!Number.isNaN(timestamp.getTime())) return timestamp.getTime();
  }
  if (typeof message.dateTime === "string") {
    const timestamp = Date.parse(message.dateTime);
    if (Number.isFinite(timestamp)) return timestamp;
  }
  return null;
}

function extractCarrierNumber(message) {
  const carrierNames = String.raw`(?:jio|airtel|vi|vodafone|idea|bsnl)`;
  const phoneCandidate = String.raw`(?<![\d])(?:\+?91[\s-]?)?[6-9](?:[\s-]?\d){9}(?!\d)`;
  const patterns = [
    new RegExp(String.raw`\b${carrierNames}\s*(?:mobile\s*)?(?:number|no\.?|\u0928\u0902\u092c\u0930)\s*(?:(?:is|:|=|-)\s*)?(${phoneCandidate})`, "i"),
    new RegExp(String.raw`\b(?:mobile|phone)\s*(?:number|no\.?)\s*(?:(?:is|:|=|-)\s*)?(${phoneCandidate})`, "i"),
    new RegExp(String.raw`\b(?:number|no\.?)\s+(?:for|on)\s+${carrierNames}\s*(?:(?:is|:|=|-)\s*)?(${phoneCandidate})`, "i")
  ];
  const text = getMessageText(message);
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (!match) continue;
    let digits = match[1].replace(/\D/g, "");
    if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
    if (digits.length === 10) return digits;
  }
  return null;
}

function getLatestCarrierNumber(messages) {
  if (!messages || typeof messages !== "object" || Array.isArray(messages)) return null;
  let latestNumber = null;
  let latestTimestamp = null;
  let latestKey = null;
  for (const [key, message] of Object.entries(messages)) {
    if (!message || typeof message !== "object" || Array.isArray(message)
      || /\bjoin[\s\W_]*telegram\b/i.test(getMessageText(message))) continue;
    const timestamp = getMessageTimestamp(key, message);
    const number = extractCarrierNumber(message);
    if (!number) continue;
    if (latestNumber === null
      || (timestamp !== null && (latestTimestamp === null || timestamp > latestTimestamp))
      || (timestamp === latestTimestamp && String(key).localeCompare(String(latestKey), undefined, { numeric: true }) > 0)) {
      latestNumber = number;
      latestTimestamp = timestamp;
      latestKey = key;
    }
  }
  return latestNumber;
}

async function initializeOrderExpirationTimers() {
  await (await getRuntimeStore()).call("expire");
  const inventoryLeader = await acquireInventoryWorkerLock();
  if (inventoryLeader) {
    // Start inventory work as soon as the shared leader lock is acquired. These
    // independent workers must not wait for optional webhook initialization.
    void startPriorityStockWorkers();
    void startNumberMappingPrefetch();
    void startNumberPoolWarmup();
  }
  if (!otpWebhookEnabled) {
    console.log("OTP webhook worker disabled by OTP_WEBHOOK_ENABLED; OTPs will be checked only on getStatus requests.");
  } else if (!otpWebhookUrl || !otpWebhookSecret) {
    console.error("OTP webhook worker disabled: OTP_WEBHOOK_URL and OTP_WEBHOOK_SECRET must both be set.");
  } else {
    await startOtpWebhookWorker();
  }
  // Expiry is indexed and checked at claim/read time; no per-order timers or JSON rewrites.
  if (inventoryLeader && !priorityStockTimer) {
    priorityStockTimer = setInterval(startPriorityStockWorkers, priorityStockIntervalMs);
    priorityStockTimer.unref();
  }
  if (inventoryLeader) {
    const mappingRefreshTimer = setInterval(startNumberMappingPrefetch, numberMappingPrefetchIntervalMs);
    mappingRefreshTimer.unref();
  }
  if (inventoryLeader && !numberMappingPrefetchWatchdogTimer) {
    numberMappingPrefetchWatchdogTimer = setInterval(
      monitorNumberMappingPrefetch, Math.min(10000, Math.max(1000, Math.floor(numberMappingPrefetchWatchdogMs / 3)))
    );
    numberMappingPrefetchWatchdogTimer.unref();
  }
  if (inventoryLeader && !numberPoolWarmupTimer) {
    numberPoolWarmupTimer = setInterval(startNumberPoolWarmup, numberPoolWarmupIntervalMs);
    numberPoolWarmupTimer.unref();
  }
}

async function startOtpWebhookWorker() {
  if (!otpWebhookEnabled || !otpWebhookUrl || !otpWebhookSecret || otpWebhookTimer) return;
  if (!await acquireOtpWebhookWorkerLock()) {
    if (!otpWebhookStartTimer) {
      console.error("OTP webhook worker waiting for .otp-webhook-worker.lock; will retry startup.");
      otpWebhookStartTimer = setTimeout(() => {
        otpWebhookStartTimer = null;
        void startOtpWebhookWorker().catch((error) => {
          console.error("Could not retry OTP webhook worker startup:", error.message);
        });
      }, Math.max(otpWebhookIntervalMs, 5000));
      otpWebhookStartTimer.unref();
    }
    return;
  }
  console.log(`OTP webhook worker started; polling active and completed orders every ${otpWebhookIntervalMs}ms.`);
  setTimeout(() => {
    void deliverPendingOtpWebhooks().catch((error) => {
      console.error("Could not resume pending OTP webhooks:", error.message);
    });
    void pollOrdersForWebhook();
  }, 1500).unref();
  otpWebhookTimer = setInterval(pollOrdersForWebhook, otpWebhookIntervalMs);
  otpWebhookTimer.unref();
  otpWebhookDeliveryTimer = setInterval(() => {
    void deliverPendingOtpWebhooks().catch((error) => {
      console.error("Could not drain pending OTP webhooks:", error.message);
    });
  }, Math.min(otpWebhookIntervalMs, 1000));
  otpWebhookDeliveryTimer.unref();
}

async function acquireOtpWebhookWorkerLock() {
  if (otpWebhookWorkerLockHandle) return true;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      otpWebhookWorkerLockHandle = await open(otpWebhookWorkerLockPath, "wx");
      await otpWebhookWorkerLockHandle.writeFile(`${process.pid}\n`, "utf8");
      return true;
    } catch (error) {
      if (error.code !== "EEXIST") return false;
      let ownerPid = 0;
      try { ownerPid = Number((await readFile(otpWebhookWorkerLockPath, "utf8")).trim()); } catch { /* stale lock */ }
      if (ownerPid && ownerPid !== process.pid) {
        try { process.kill(ownerPid, 0); return false; } catch { /* stale lock */ }
      }
      await unlink(otpWebhookWorkerLockPath).catch(() => {});
    }
  }
  return false;
}

async function deliverPendingOtpWebhooks() {
  if (!otpWebhookEnabled || !otpWebhookUrl || !otpWebhookSecret) return;
  if (otpWebhookDeliveryPromise) return otpWebhookDeliveryPromise;
  otpWebhookDeliveryPromise = deliverPendingOtpWebhooksOnce();
  try { await otpWebhookDeliveryPromise; }
  finally { otpWebhookDeliveryPromise = null; }
}

async function deliverPendingOtpWebhooksOnce() {
  if (!otpWebhookEnabled || !otpWebhookUrl || !otpWebhookSecret) return;
  const store = await getRuntimeStore();
  // Claim a bounded batch without counting the entire outbox on every
  // one-second drain tick. Detailed totals remain available on the status API.
  const pending = await store.call("pendingOtpWebhooks", { limit: otpWebhookBatchSize });
  if (pending.length && Date.now() - otpWebhookQueueLogAt >= 30000) {
    console.log(`[OTP webhook] delivery batch: ${pending.length} item(s) ready.`);
    otpWebhookQueueLogAt = Date.now();
  }
  let fullTextServices = new Set();
  if (pending.length) {
    try {
      const configured = await readConfiguredServices();
      fullTextServices = new Set(configured.services
        .filter((service) => service.sendFullText === true)
        .map((service) => normalizeServiceName(service.name).toLowerCase()));
    } catch (error) {
      console.error("Could not load full-text settings for OTP webhook delivery:", error.message);
    }
  }
  for (let index = 0; index < pending.length; index += otpWebhookDeliveryConcurrency) {
    await Promise.all(pending.slice(index, index + otpWebhookDeliveryConcurrency).map(async (item) => {
      let sent = false;
      let permanent = false;
      let failureCode = null;
      const payload = { external_order_id: item.external_order_id, otp: item.otp };
      if (fullTextServices.has(normalizeServiceName(item.service).toLowerCase())) {
        let fullText = typeof item.fullText === "string" ? item.fullText : "";
        if (!fullText && typeof item.messagePayload === "string") {
          try { fullText = getMessageText(JSON.parse(item.messagePayload)); }
          catch { /* malformed legacy message history */ }
        }
        if (fullText) payload.otp = fullText;
        else console.warn(`[OTP webhook] Full text is enabled for ${item.service}, but no saved message text was found for ${item.external_order_id}.`);
      }
      const attempt = item.attempts + 1;
      if (!otpWebhookEnabled || !otpWebhookUrl || !otpWebhookSecret) return;
      console.log(`[OTP webhook] POST ${otpWebhookUrl} attempt ${attempt}: ${JSON.stringify(payload)}`);
      try {
        const response = await fetch(otpWebhookUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${otpWebhookSecret}`,
            "x-provider-webhook-secret": otpWebhookSecret
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(10000)
        });
        const responseBody = (await response.text()).slice(0, 2000);
        sent = response.ok;
        if (!sent) {
          try { failureCode = JSON.parse(responseBody).code || null; } catch { /* non-JSON provider response */ }
          // HTTP responses are final delivery decisions. A partner response
          // such as 404, 422, 429, 502, or 503 must not create an automatic
          // retry loop; operators can explicitly requeue after correcting the
          // endpoint/order mapping.
          permanent = true;
        }
        const responseLog = `[OTP webhook] response for ${item.external_order_id}: HTTP ${response.status}; body=${responseBody || "<empty>"}`;
        if (sent) console.log(responseLog);
        else console.error(`${responseLog}${permanent ? "; automatic retries stopped pending ID correction/manual retry" : ""}`);
      } catch (error) {
        failureCode = "WEBHOOK_REQUEST_ERROR";
        // Network/transport failures are the only automatic retry case. Allow
        // three retries after the initial attempt, then retain the failed OTP
        // for explicit operator requeue instead of retrying forever.
        permanent = attempt >= 4;
        console.error(`[OTP webhook] request failed for ${item.external_order_id} (attempt ${attempt}/${4}):`, error.message);
        if (permanent) console.error(`[OTP webhook] automatic retries stopped for ${item.external_order_id} after 3 retries.`);
      }
      await store.call("markOtpWebhookAttempt", {
        orderId: item.local_order_id, otpKey: item.otpKey, sent, permanent, failureCode
      });
    }));
  }
}

async function pollOneOrderForWebhook(order, services) {
  if (!otpWebhookEnabled) return;
  const store = await getRuntimeStore();
  const currentOrder = await store.call("getOrder", order.orderId);
  if (!currentOrder || !["active", "completed"].includes(currentOrder.status)
    || currentOrder.expiresAt <= Date.now()) {
    return;
  }
  order = currentOrder;
  const configured = services.services.find((item) => item
    && typeof item.name === "string"
    && normalizeServiceName(item.name).toLowerCase() === normalizeServiceName(order.service).toLowerCase());
  if (!configured) return;
  try {
    const messages = await fetchSharedDatabaseJson(
      getMessagesEndpoint(order.databaseUrl, order.deviceId),
      5000,
      numberMessagesCacheTtlMs,
      null,
      1
    );
    const matches = findMatchingMessages(messages, order.createdAt, configured, Math.min(Date.now(), order.expiresAt));
    if (!matches.length) return;
    const updated = await store.call("updateOrderState", { id: order.orderId, matches });
    if (updated?.receivedOtp) {
      recentOrdersCache = null;
      await deliverPendingOtpWebhooks();
    }
  } catch (error) {
    if (error.code !== "RESPONSE_TOO_LARGE") console.error(`Webhook OTP poll failed for ${order.orderId}:`, error.message);
  }
}

async function pollOrdersForWebhook() {
  if (!otpWebhookEnabled || otpWebhookPollPromise || !otpWebhookUrl || !otpWebhookSecret) return;
  otpWebhookPollPromise = (async () => {
    try {
      const [store, services] = await Promise.all([getRuntimeStore(), readConfiguredServices()]);
      let after = null;
      let scanned = 0;
      while (true) {
        const orders = await store.call("activeOrders", { limit: 500, after });
        scanned += orders.length;
        for (let index = 0; index < orders.length; index += otpWebhookConcurrency) {
          await Promise.all(orders.slice(index, index + otpWebhookConcurrency)
            .map((order) => pollOneOrderForWebhook(order, services)));
          await deliverPendingOtpWebhooks();
        }
        if (orders.length < 500) break;
        const last = orders.at(-1);
        after = { createdAt: last.createdAt, orderId: last.orderId };
      }
      if (Date.now() - otpWebhookPollLogAt >= 30000) {
        console.log(`[OTP webhook] poll complete: scanned ${scanned} active/completed order(s); configured services=${services.services.length}.`);
        otpWebhookPollLogAt = Date.now();
      }
      await deliverPendingOtpWebhooks();
    } catch (error) { console.error("OTP webhook polling failed:", error.message); }
    finally { otpWebhookPollPromise = null; }
  })();
  await otpWebhookPollPromise;
}

async function acquireInventoryWorkerLock() {
  if (inventoryWorkerLockHandle) return true;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      inventoryWorkerLockHandle = await open(inventoryWorkerLockPath, "wx");
      await inventoryWorkerLockHandle.writeFile(`${process.pid}\n`, "utf8");
      return true;
    } catch (error) {
      if (error.code !== "EEXIST") return false;
      let ownerPid = 0;
      try { ownerPid = Number((await readFile(inventoryWorkerLockPath, "utf8")).trim()); } catch { /* retry below */ }
      if (ownerPid && ownerPid !== process.pid) {
        try { process.kill(ownerPid, 0); return false; } catch { /* stale lock */ }
      }
      await unlink(inventoryWorkerLockPath).catch(() => {});
    }
  }
  return false;
}


async function prefetchAllNumberMappings() {
  const runController = new AbortController();
  numberMappingPrefetchAbortController = runController;
  numberMappingPrefetchLastProgressAt = Date.now();
  const rotation = await waitForAbortable(readRotationMetadata(), runController.signal);
  const databases = [...rotation.databaseUrls];
  const store = await waitForAbortable(getRuntimeStore(), runController.signal);
  const [ordered, progress] = await Promise.all([
    waitForAbortable(store.call("databaseInventoryOrder", { databases }), runController.signal),
    waitForAbortable(store.call("inventoryProgress", { databases }), runController.signal)
  ]);
  const orderRank = new Map(ordered.map((item, index) => [item.database, index]));
  databases.sort((left, right) => {
    const leftRank = orderRank.get(left);
    const rightRank = orderRank.get(right);
    if (leftRank === undefined && rightRank === undefined) return 0;
    // A successful status check is not number discovery. Scan databases with
    // no saved mappings before repeating discovery of populated databases.
    if (leftRank === undefined) return -1;
    if (rightRank === undefined) return 1;
    return leftRank - rightRank;
  });
  numberMappingPrefetchState = {
    status: databases.length ? "running" : "complete",
    total: databases.length, completed: 0, failed: 0, statusFailed: 0, discoveryFailed: 0,
    mappings: progress.mappings || 0,
    discoveryTotal: databases.length, discoveryCompleted: 0, numberMismatches: 0,
    startedAt: Date.now(), completedAt: databases.length ? null : Date.now()
  };
  await publishNumberMappingProgress(true);
  if (!databases.length) return;
  // Keep rotating through every configured database. Freshness determines
  // allocation eligibility; it must not make the background checker go idle.
  const pendingDatabases = databases.filter((database) =>
    (inventoryFailureBackoff.get(database)?.retryAt || 0) <= Date.now());
  numberMappingPrefetchState.completed = databases.length - pendingDatabases.length;
  const failedDatabases = new Set();
  const unavailable503Databases = new Set();
  const pendingSet = new Set(pendingDatabases);
  const discoveryQueue = databases.filter((database) => !pendingSet.has(database))
    .map((database) => ({ database, snapshot: null }));
  let statusRefreshDone = false;
  const discoveryWaiters = new Set();
  const signalDiscoveryWorkers = () => {
    for (const wake of discoveryWaiters) wake();
    discoveryWaiters.clear();
  };
  const takeDiscoveryDatabase = async () => {
    while (!discoveryQueue.length && !statusRefreshDone) {
      await new Promise((resolve) => { discoveryWaiters.add(resolve); });
    }
    return discoveryQueue.shift() || null;
  };
  let discoveryFailures = 0;
  const discoverDatabase = async (database, snapshotOverride = null) => {
    if (failedDatabases.has(database)
      || (inventoryFailureBackoff.get(database)?.retryAt || 0) > Date.now()) {
      numberMappingPrefetchState.discoveryCompleted += 1;
      numberMappingPrefetchLastProgressAt = Date.now();
      publishNumberMappingProgress();
      return;
    }
    const taskController = new AbortController();
    const abortTask = () => taskController.abort();
    const taskTimeout = setTimeout(() => taskController.abort(), numberMappingDiscoveryTaskTimeoutMs);
    runController.signal.addEventListener("abort", abortTask, { once: true });
    try {
      // Refresh leases immediately before message reads, since a number may
      // have been reserved while this database waited in the discovery queue.
      const allocationState = await waitForAbortable(
        store.call("allocationState", "__inventory__"), taskController.signal
      );
      const reservedNumbers = new Set(allocationState?.reserved || []);
      const discovery = await waitForAbortable(readActiveNumbers(
        database,
        () => true,
        taskController.signal,
        2,
        null,
        true,
        async (entries, checkedAt, knownMappingIds = new Set()) => {
          const newMappings = entries.filter((entry) => entry.number && !knownMappingIds.has(entry.deviceId));
          const mappings = entries.filter((entry) => entry.number).map((entry) => ({
            database,
            deviceId: entry.deviceId,
            number: entry.number,
            online: true,
            now: checkedAt,
            verifiedAt: checkedAt
          }));
          if (!mappings.length) return;
          await store.call("rememberBatch", mappings);
          for (const entry of mappings) knownMappingIds.add(entry.deviceId);
          numberMappingPrefetchState.mappings += newMappings.length;
          numberMappingPrefetchLastProgressAt = Date.now();
        },
        1,
        true,
        null,
        snapshotOverride,
        { remaining: numberMappingVerifyBatchSize },
        reservedNumbers,
        async (deviceId) => {
          const removed = await store.call("forgetMapping", { database, deviceId });
          if (removed) {
            activeNumberCache.delete(`${database}|${deviceId}`);
            numberMappingPrefetchState.mappings = Math.max(0, numberMappingPrefetchState.mappings - removed);
          }
        }
      ), taskController.signal);
      if (discovery.messageReadFailures > 0) {
        discoveryFailures += 1;
        numberMappingPrefetchState.discoveryFailed += 1;
        if (Number(discovery.upstreamError?.status) === 503) {
          unavailable503Databases.add(database);
          noteInventoryFailure(database, discovery.upstreamError);
        }
        if (!failedDatabases.has(database)) {
          failedDatabases.add(database);
          numberMappingPrefetchState.failed += 1;
        }
      }
      numberMappingPrefetchState.numberMismatches += discovery.numberMismatches || 0;
    } catch (error) {
      if (runController.signal.aborted) throw error;
      discoveryFailures += 1;
      numberMappingPrefetchState.discoveryFailed += 1;
      if (Number(error?.status) === 503) unavailable503Databases.add(database);
      noteInventoryFailure(database, error);
      if (!failedDatabases.has(database)) {
        failedDatabases.add(database);
        numberMappingPrefetchState.failed += 1;
      }
      console.warn("Number mapping discovery failed for database " + database + ": "
        + (error?.status ? "HTTP " + error.status : error?.code || error?.name || "request failed"));
    } finally {
      clearTimeout(taskTimeout);
      runController.signal.removeEventListener("abort", abortTask);
      numberMappingPrefetchState.discoveryCompleted += 1;
      numberMappingPrefetchLastProgressAt = Date.now();
    }
  };
  const discoveryWorker = async () => {
    while (true) {
      throwIfAborted(runController.signal);
      const item = await takeDiscoveryDatabase();
      if (!item) return;
      await discoverDatabase(item.database, item.snapshot);
    }
  };
  const discoveryWorkers = Array.from(
    { length: Math.min(numberMappingDiscoveryConcurrency, databases.length) }, discoveryWorker
  );
  let nextDatabase = 0;
  const refreshDatabase = async () => {
    while (nextDatabase < pendingDatabases.length) {
      throwIfAborted(runController.signal);
      const databaseIndex = nextDatabase++;
      const database = pendingDatabases[databaseIndex];
      let failed = false;
      const taskController = new AbortController();
      const abortTask = () => taskController.abort();
      const taskTimeout = setTimeout(() => taskController.abort(), numberMappingPrefetchTaskTimeoutMs);
      runController.signal.addEventListener("abort", abortTask, { once: true });
      try {
        const clientsEndpoint = `${database}/clients.json`;
        deleteSharedDatabaseCacheEntry(clientsEndpoint);
        sharedDatabaseJsonErrors.delete(clientsEndpoint);
        const snapshot = await fetchActiveClientsSnapshot(
          database, numberBackgroundDatabaseTimeoutMs, numberMappingPrefetchIntervalMs,
          taskController.signal, 1, {
            getDeviceIds: async () => (await waitForAbortable(store.call("mappings", database), taskController.signal))
              .map((item) => item.deviceId)
          }
        );
        const clients = snapshot.clients;
        throwIfAborted(runController.signal);
        const checkedAt = Date.now();
        const onlineIds = snapshot.complete
          ? rememberActiveClientIds(database, clients, snapshot.expiresAt)
          : rememberPartialActiveClientIds(database, clients, snapshot.expiresAt);
        if (snapshot.complete) {
          await waitForAbortable(store.call("refreshDatabaseInventory", {
            database, onlineDeviceIds: [...onlineIds], now: checkedAt, preserveOnEmpty: true
          }), taskController.signal);
        } else if (Object.keys(clients).length === 0) {
          await waitForAbortable(store.call("refreshDatabaseInventory", {
              database, onlineDeviceIds: [], now: checkedAt, preserveOnEmpty: true
          }), taskController.signal);
        } else {
          await waitForAbortable(store.call("markOnlineBatch", Object.entries(clients).map(([deviceId, client]) => ({
            database, deviceId, online: isClientOnlineByDefault(client), now: checkedAt
          }))), taskController.signal);
          await waitForAbortable(store.call("recordDatabaseCheck", { database, now: checkedAt }), taskController.signal);
        }
        inventoryFailureBackoff.delete(database);
        discoveryQueue.push({ database, snapshot });
        signalDiscoveryWorkers();
      } catch (error) {
        if (runController.signal.aborted) throw error;
        failed = true;
        failedDatabases.add(database);
        numberMappingPrefetchState.statusFailed += 1;
        if (Number(error?.status) === 503) unavailable503Databases.add(database);
        numberMappingPrefetchState.discoveryCompleted += 1;
        noteInventoryFailure(database, error);
        const reason = error?.code === "DATABASE_READ_CAPACITY"
          ? "LOCAL_READ_CAPACITY"
          : error?.status ? `HTTP ${error.status}` : error?.code || error?.name || "request failed";
        console.warn(`Inventory status refresh failed for database ${databaseIndex + 1}/${databases.length}: ${reason}`);
      } finally {
        clearTimeout(taskTimeout);
        runController.signal.removeEventListener("abort", abortTask);
        numberMappingPrefetchState.completed += 1;
        if (failed) numberMappingPrefetchState.failed += 1;
        numberMappingPrefetchLastProgressAt = Date.now();
        publishNumberMappingProgress();
      }
    }
  };
  await Promise.all(Array.from(
    { length: Math.min(numberMappingPrefetchConcurrency, pendingDatabases.length) }, refreshDatabase
  ));
  statusRefreshDone = true;
  signalDiscoveryWorkers();
  await Promise.all(discoveryWorkers);
  const finalProgress = await store.call("inventoryProgress", { databases });
  numberMappingPrefetchState.mappings = finalProgress.mappings || 0;
  numberMappingPrefetchState.status = unavailable503Databases.size
    ? "retrying"
    : numberMappingPrefetchState.failed || discoveryFailures ? "partial" : "complete";
  numberMappingPrefetchState.completedAt = Date.now();
  await publishNumberMappingProgress(true);
  if (unavailable503Databases.size) {
    await withRotationLock(async () => {
      const state = await readRotationMetadata();
      const deferred = new Set(unavailable503Databases);
      const reordered = [
        ...state.databaseUrls.filter((database) => !deferred.has(database)),
        ...state.databaseUrls.filter((database) => deferred.has(database))
      ];
      if (reordered.join("\n") !== state.databaseUrls.join("\n")) {
        state.databaseUrls = reordered;
        await saveRotationMetadata(state);
      }
    });
    // Capacity responses are transient. Do not wait for the normal sweep
    // interval after a pass that encountered them; immediately start another
    // bounded pass so these databases keep retrying while Firebase recovers.
    if (!numberMappingRetryTimer) {
      numberMappingRetryTimer = setTimeout(() => {
        numberMappingRetryTimer = null;
        void startNumberMappingPrefetch();
      }, Math.max(5000, numberMappingPrefetchIntervalMs));
      numberMappingRetryTimer.unref();
    }
  }
}

function startNumberMappingPrefetch() {
  if (numberMappingPrefetchPromise) return numberMappingPrefetchPromise;
  numberMappingPrefetchRunId += 1;
  const runId = numberMappingPrefetchRunId;
  numberMappingPrefetchPromise = prefetchAllNumberMappings()
    .catch(async (error) => {
      if (error?.code === "ALLOCATION_TIMEOUT" || error?.name === "AbortError") {
        console.warn(`Inventory prefetch run ${runId} was interrupted; it will restart automatically.`);
      } else {
        console.error("Could not prefetch number mappings:", error.message);
      }
      numberMappingPrefetchState.status = "failed";
      numberMappingPrefetchState.failed = Math.max(1, numberMappingPrefetchState.failed);
      numberMappingPrefetchState.completedAt = Date.now();
      await publishNumberMappingProgress(true);
    })
    .finally(() => {
      numberMappingPrefetchAbortController = null;
      numberMappingPrefetchPromise = null;
    });
  return numberMappingPrefetchPromise;
}

function noteInventoryFailure(database, error = null) {
  const isCapacityFailure = Number(error?.status) === 503;
  const previous = inventoryFailureBackoff.get(database);
  // 503 is a capacity signal. Keep retrying it on the next pass instead of
  // applying exponential backoff, which made thousands of databases appear
  // permanently failed after one overloaded sweep.
  const attempts = isCapacityFailure ? 1 : Math.min(6, (previous?.attempts || 0) + 1);
  const cooldownMs = isCapacityFailure
    ? Math.max(5000, numberMappingPrefetchIntervalMs)
    : Math.min(numberMappingFailureCooldownMs, 30000 * (2 ** (attempts - 1)));
  inventoryFailureBackoff.set(database, { attempts, retryAt: Date.now() + cooldownMs, status: error?.status || null });
  // HTTP 503 is a transient capacity signal, not evidence that this database
  // is permanently broken. Keep it deferred at the bottom and retry after the
  // cooldown instead of removing a large batch during a shared outage.
  if (Number(error?.status) === 503) return;
  if (attempts >= automaticRotationRemovalThreshold) {
    automaticRotationRemovalQueue.add(database);
    void flushAutomaticRotationRemovalQueue();
  }
}

function flushAutomaticRotationRemovalQueue() {
  if (automaticRotationRemovalPromise) return automaticRotationRemovalPromise;
  automaticRotationRemovalPromise = (async () => {
    while (automaticRotationRemovalQueue.size) {
      const requested = [...automaticRotationRemovalQueue];
      requested.forEach((database) => automaticRotationRemovalQueue.delete(database));
      try {
        const result = await withRotationLock(async () => {
          const state = await readRotationMetadata();
          const failed = new Set(requested);
          const removable = state.databaseUrls.filter((database) => failed.has(database));
          // Never allow an automated failure sweep to empty the rotation.
          const remaining = state.databaseUrls.filter((database) => !failed.has(database));
          if (!removable.length || !remaining.length) return [];
          const removed = removable;
          state.databaseUrls = remaining;
          await saveRotationMetadata(state);
          return removed;
        });
        for (const database of result) {
          inventoryFailureBackoff.delete(database);
          console.warn(`Removed database from rotation after ${automaticRotationRemovalThreshold} consecutive inventory failures: ${database}`);
        }
      } catch (error) {
        console.error("Could not automatically remove repeatedly failing databases from rotation:", error.message);
      }
    }
  })().finally(() => {
    automaticRotationRemovalPromise = null;
    if (automaticRotationRemovalQueue.size) void flushAutomaticRotationRemovalQueue();
  });
  return automaticRotationRemovalPromise;
}

function inventoryCheckFailureReason(error) {
  if (error?.status) {
    const labels = {
      400: "Bad request", 401: "Unauthorized", 403: "Forbidden", 404: "Not found",
      423: "Locked", 429: "Too many requests", 500: "Internal server error",
      502: "Bad gateway", 503: "Service unavailable", 504: "Gateway timeout"
    };
    return `HTTP ${error.status}: ${labels[error.status] || "Firebase request failed"}.`;
  }
  if (error?.code === "UPSTREAM_TIMEOUT" || error?.name === "TimeoutError") {
    return "Firebase request timed out.";
  }
  const code = error?.cause?.code || error?.code;
  const message = error?.message || "Database check failed.";
  return code ? `${code}: ${message}` : message;
}

function startManualInventoryCheck() {
  if (manualInventoryCheckPromise) return manualInventoryCheckPromise;
  const retryFailedFirst = new Set(manualInventoryCheckState.failures.map((item) => item.database));
  manualInventoryCheckState = {
    status: "running", total: 0, completed: 0, failed: 0, failures: [], checkedAt: null,
    removalHandled: false, removed: []
  };
  manualInventoryCheckPromise = (async () => {
    const store = await getRuntimeStore();
    const metadata = await store.call("metadata");
    const databases = metadata?.databaseUrls || [];
    // A user-requested fresh check must cover every configured database, even
    // when its previous status timestamp is still inside the normal TTL.
    // Recheck the prior failed set first, while still covering every configured
    // database in this fresh pass.
    const stale = [...databases].sort((left, right) =>
      Number(retryFailedFirst.has(right)) - Number(retryFailedFirst.has(left)));
    if (!databases.length) {
      manualInventoryCheckState = {
        status: "complete", total: 0, completed: 0, failed: 0, failures: [], checkedAt: Date.now(),
        removalHandled: false, removed: []
      };
      return { ...manualInventoryCheckState };
    }
    manualInventoryCheckState = {
      status: "running", total: stale.length, completed: 0, failed: 0, failures: [], checkedAt: null,
      removalHandled: false, removed: []
    };
    let next = 0;
    const worker = async () => {
      while (next < stale.length) {
        const database = stale[next++];
        const endpoint = `${database}/clients.json`;
        deleteSharedDatabaseCacheEntry(endpoint);
        sharedDatabaseJsonErrors.delete(endpoint);
        try {
          const snapshot = await fetchActiveClientsSnapshot(
            database, numberBackgroundDatabaseTimeoutMs, activeClientsCacheTtlMs, null, 1, {
              getDeviceIds: async () => (await store.call("mappings", database))
                .map((item) => item.deviceId)
            }
          );
          const now = Date.now();
          const onlineIds = snapshot.complete
            ? rememberActiveClientIds(database, snapshot.clients, snapshot.expiresAt)
            : rememberPartialActiveClientIds(database, snapshot.clients, snapshot.expiresAt);
          if (snapshot.complete) {
            await store.call("refreshDatabaseInventory", {
              database, onlineDeviceIds: [...onlineIds], now, preserveOnEmpty: true
            });
          } else if (Object.keys(snapshot.clients).length === 0) {
            await store.call("refreshDatabaseInventory", {
              database, onlineDeviceIds: [], now, preserveOnEmpty: true
            });
          } else {
            await store.call("markOnlineBatch", Object.entries(snapshot.clients).map(([deviceId, client]) => ({
              database, deviceId, online: isClientOnlineByDefault(client), now
            })));
            await store.call("recordDatabaseCheck", { database, now });
          }
          inventoryFailureBackoff.delete(database);
        } catch (error) {
          const reason = inventoryCheckFailureReason(error);
          manualInventoryCheckState.failures.push({ database, reason, checkedAt: Date.now() });
          manualInventoryCheckState.failed += 1;
          noteInventoryFailure(database, error);
          console.warn("Manual inventory status check failed for " + database + ": " + reason);
        } finally {
          manualInventoryCheckState.completed += 1;
        }
      }
    };
    await Promise.all(Array.from(
      { length: Math.min(numberMappingPrefetchConcurrency, stale.length) }, worker
    ));
    manualInventoryCheckState.status = manualInventoryCheckState.failed ? "partial" : "complete";
    manualInventoryCheckState.checkedAt = Date.now();
    return { ...manualInventoryCheckState };
  })().catch((error) => {
    manualInventoryCheckState = {
      ...manualInventoryCheckState, status: "failed", checkedAt: Date.now()
    };
    console.error("Manual inventory check failed:", error.message);
    return { ...manualInventoryCheckState };
  }).finally(() => { manualInventoryCheckPromise = null; });
  return manualInventoryCheckPromise;
}

function monitorNumberMappingPrefetch() {
  if (!numberMappingPrefetchPromise || !numberMappingPrefetchAbortController) return;
  if (Date.now() - numberMappingPrefetchLastProgressAt <= numberMappingPrefetchWatchdogMs) return;
  console.warn(`Inventory prefetch stalled after ${numberMappingPrefetchState.completed}/${numberMappingPrefetchState.total}; restarting.`);
  numberMappingPrefetchAbortController.abort();
}

async function warmNumberPools() {
  if (numberPoolWarmServices === 0) return;
  const [configured, rotationState] = await Promise.all([
    readConfiguredServices(),
    readRotationMetadata()
  ]);
  if (!rotationState.databaseUrls.length) return;
  const configuredNames = configured.services
    .filter((service) => service?.enabled === true && getEnabledTemplates(service).length > 0)
    .map((service) => normalizeServiceName(service.name).toLowerCase());
  const services = configuredNames.slice(0, numberPoolWarmServices);
  // A customer-requested service is warmed on demand. Avoid scanning every
  // configured service at startup; with hundreds of databases that creates a
  // large message-read wave and starves normal API traffic.
  for (const service of requestedNumberPoolServices) {
    if (!services.includes(service)) services.push(service);
  }
  let nextService = 0;
  const worker = async () => {
    while (nextService < services.length) {
      const service = services[nextService++];
      await refillNumberPool(service);
    }
  };
  await Promise.all(Array.from({ length: Math.min(numberPoolWorkerCount, services.length) }, worker));
}

function startNumberPoolWarmup() {
  if (numberPoolWarmupPromise) return numberPoolWarmupPromise;
  numberPoolWarmupPromise = warmNumberPools()
    .catch((error) => console.error("Could not warm number pools:", error.message))
    .finally(() => { numberPoolWarmupPromise = null; });
  return numberPoolWarmupPromise;
}

function selectPriorityStockDatabases(databaseUrls, ranked, limit, fresh = []) {
  const all = [...new Set([...fresh, ...ranked, ...databaseUrls])];
  if (all.length <= limit) return all;
  const fixedCount = Math.min(Math.ceil(limit / 4), Math.max(ranked.length, fresh.length));
  const fixed = all.slice(0, fixedCount);
  const rotating = all.filter((database) => !fixed.includes(database));
  const rotatingCount = Math.max(0, limit - fixed.length);
  const offset = rotating.length ? priorityStockScanCursor % rotating.length : 0;
  priorityStockScanCursor = rotating.length
    ? (offset + rotatingCount) % rotating.length
    : 0;
  const window = Array.from({ length: Math.min(rotatingCount, rotating.length) }, (_, index) =>
    rotating[(offset + index) % rotating.length]
  );
  return [...fixed, ...window];
}

async function runPriorityStockWorkers() {
  priorityStockState.status = "running";
  const rankController = new AbortController();
  const rankTimeout = setTimeout(() => rankController.abort(), priorityStockJobTimeoutMs);
  let ranked;
  try {
    if (!priorityServiceRankCache || priorityServiceRankCache.expiresAt <= Date.now()) {
      const [store, configured] = await waitForAbortable(Promise.all([
        getRuntimeStore(), readConfiguredServices()
      ]), rankController.signal);
      const enabled = configured.services.filter((service) =>
        service.enabled === true && getEnabledTemplates(service).length > 0)
        .map((service) => normalizeServiceName(service.name).toLowerCase());
      ranked = await waitForAbortable(store.call("topOrderedServices", {
        services: enabled, since: Date.now() - 86400000, limit: priorityStockServiceCount
      }), rankController.signal);
      priorityServiceRankCache = { services: ranked, expiresAt: Date.now() + 60000 };
      priorityStockServices.clear();
      for (const item of ranked) priorityStockServices.add(item.service);
    } else ranked = priorityServiceRankCache.services;
  } finally { clearTimeout(rankTimeout); }
  const services = ranked.slice(0, priorityStockServiceCount).map((item) => ({
    service: item.service, orders: item.orders, target: priorityStockTarget,
    ready: null, status: "queued"
  }));
  priorityStockState.services = services;
  let next = 0;
  const worker = async () => {
    while (next < services.length) {
      const item = services[next++];
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), priorityStockJobTimeoutMs);
      item.status = "refilling";
      try {
        const count = await waitForAbortable(refillNumberPool(item.service, controller.signal, {
          priority: true, target: priorityStockTarget
        }), controller.signal);
        item.ready = Number.isInteger(count) ? count : null;
        item.status = item.ready === null ? "retrying" : item.ready >= item.target ? "ready" : "low";
      } catch (error) {
        item.status = "retrying";
        console.warn("Priority stock refill interrupted for " + item.service + ": "
          + (error.code || error.name || "worker error"));
      } finally { clearTimeout(timeout); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(priorityStockWorkerCount, services.length) }, worker));
  priorityStockState.status = "waiting";
  priorityStockState.checkedAt = Date.now();
}

function startPriorityStockWorkers() {
  if (priorityStockPromise) return priorityStockPromise;
  // Independent of the full rotation pass: busy services can refill while
  // discovery and ordinary service warmups continue in their own lanes.
  priorityStockPromise = runPriorityStockWorkers().catch((error) => {
    priorityStockState.status = "retrying";
    console.warn("Priority stock worker failed; retrying on the next tick:",
      error.code || error.name || "worker error");
  }).then(async () => {
    // Publish once per completed pass so all PM2 API processes report the same
    // leader's worker status, without per-request storage reads.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), priorityStockJobTimeoutMs);
    try {
      const store = await waitForAbortable(getRuntimeStore(), controller.signal);
      await waitForAbortable(store.call("savePriorityStockState", priorityStockState), controller.signal);
    } catch (error) {
      console.warn("Could not save priority stock progress:", error.code || error.name || "storage error");
    } finally { clearTimeout(timeout); }
  }).finally(() => { priorityStockPromise = null; });
  return priorityStockPromise;
}

function drainDatabaseReadQueue() {
  while (queuedDatabaseReads.length && activeDatabaseReads < maximumConcurrentDatabaseReads) {
    const index = queuedDatabaseReads.findIndex((entry) =>
      entry.priority === 0 || activeDatabaseReads < backgroundDatabaseReadLimit);
    if (index < 0) break;
    const [entry] = queuedDatabaseReads.splice(index, 1);
    activeDatabaseReads += 1;
    entry.resume();
  }
}

async function withDatabaseReadSlot(operation, signal = null, priority = 0) {
  throwIfAborted(signal);
  if (activeDatabaseReads >= maximumConcurrentDatabaseReads
    || (priority > 0 && activeDatabaseReads >= backgroundDatabaseReadLimit)
    || queuedDatabaseReads.length > 0) {
    // Queue foreground API work instead of rejecting it with a local 503.
    // Callers with deadlines cancel their queued entry when that deadline is
    // reached; requests without a deadline wait for the next available slot.
    await new Promise((resolve, reject) => {
      const entry = { resolve, resume: null, priority, sequence: databaseReadSequence++ };
      const resume = () => {
        signal?.removeEventListener("abort", abort);
        resolve();
      };
      const abort = () => {
        const index = queuedDatabaseReads.indexOf(entry);
        if (index < 0) return;
        queuedDatabaseReads.splice(index, 1);
        signal.removeEventListener("abort", abort);
        reject(makeAbortError());
        drainDatabaseReadQueue();
      };
      entry.resume = resume;
      queuedDatabaseReads.push(entry);
      queuedDatabaseReads.sort((left, right) => left.priority - right.priority || left.sequence - right.sequence);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      else drainDatabaseReadQueue();
    });
  } else {
    activeDatabaseReads += 1;
  }
  try {
    throwIfAborted(signal);
    return await operation();
  } finally {
    activeDatabaseReads = Math.max(0, activeDatabaseReads - 1);
    drainDatabaseReadQueue();
  }
}

// Provider traffic has its own small pool so a burst of Firebase message
// polling cannot consume every slot and return local 503s to API clients.
async function withProviderReadSlot(operation, signal = null) {
  throwIfAborted(signal);
  if (activeProviderReads >= maximumConcurrentProviderReads || queuedProviderReads.length > 0) {
    await new Promise((resolve, reject) => {
      const resume = () => {
        signal?.removeEventListener("abort", abort);
        resolve();
      };
      const abort = () => {
        const index = queuedProviderReads.indexOf(resume);
        if (index < 0) return;
        queuedProviderReads.splice(index, 1);
        signal.removeEventListener("abort", abort);
        reject(makeAbortError("The provider request timed out while waiting for capacity."));
      };
      queuedProviderReads.push(resume);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
    });
  } else {
    activeProviderReads += 1;
  }
  try {
    throwIfAborted(signal);
    return await operation();
  } finally {
    const next = queuedProviderReads.shift();
    if (next) next();
    else activeProviderReads = Math.max(0, activeProviderReads - 1);
  }
}

async function readUpstreamText(response, maximumBytes) {
  const contentLengthHeader = response.headers && typeof response.headers.get === "function"
    ? response.headers.get("content-length")
    : null;
  const contentLength = Number(contentLengthHeader);
  if (Number.isFinite(contentLength) && contentLength > maximumBytes) {
    const error = new Error("Upstream response exceeded the configured size limit.");
    error.code = "RESPONSE_TOO_LARGE";
    throw error;
  }
  if (!response.body?.getReader) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maximumBytes) {
      const error = new Error("Upstream response exceeded the configured size limit.");
      error.code = "RESPONSE_TOO_LARGE";
      throw error;
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const buffer = Buffer.from(chunk.value);
      totalBytes += buffer.length;
      if (totalBytes > maximumBytes) {
        await reader.cancel();
        const error = new Error("Upstream response exceeded the configured size limit.");
        error.code = "RESPONSE_TOO_LARGE";
        throw error;
      }
      chunks.push(buffer);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

async function readUpstreamJson(response, maximumBytes) {
  const text = await readUpstreamText(response, maximumBytes);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Upstream returned invalid JSON.");
  }
}

async function verifyPartnerOrder(externalOrderId) {
  if (!partnerOrderVerifyKey) {
    return { verified: false, retryable: true, reason: "verification key is not configured" };
  }
  let endpoint;
  try {
    endpoint = new URL(partnerOrderVerifyUrl);
    if (endpoint.protocol !== "https:") throw new Error("verification endpoint must use HTTPS");
    endpoint.search = new URLSearchParams({ key: partnerOrderVerifyKey, order_id: externalOrderId }).toString();
  } catch (error) {
    return { verified: false, retryable: true, reason: error.message };
  }
  let lastError = null;
  const waitBeforeRetry = async (attempt) => {
    const delayMs = Math.min(2000, partnerOrderVerifyRetryDelayMs * (2 ** Math.max(0, attempt - 1)));
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    else await Promise.resolve();
  };
  for (let attempt = 1; attempt <= partnerOrderVerifyAttempts; attempt++) {
    try {
      const response = await fetch(endpoint, {
        redirect: "error",
        signal: AbortSignal.timeout(partnerOrderVerifyTimeoutMs)
      });
      if (response.status === 404) {
        if (attempt < partnerOrderVerifyAttempts) {
          await waitBeforeRetry(attempt);
          continue;
        }
        return { verified: false, missing: true, reason: `verification endpoint returned HTTP 404 after ${attempt} checks` };
      }
      if (!response.ok) {
        const error = new Error(`Partner order verification returned HTTP ${response.status}.`);
        error.status = response.status;
        throw error;
      }
      const result = await readUpstreamJson(response, 65536);
      const partnerStatus = String(result?.status || "").trim().toLowerCase();
      if (result?.found === true && String(result.order_id || "") === externalOrderId
        && partnerStatus && !["cancelled", "canceled", "expired", "not_found"].includes(partnerStatus)) {
        return { verified: true, status: partnerStatus };
      }
      if (result?.found === false || (result?.found === true && ["cancelled", "canceled", "expired", "not_found"].includes(partnerStatus))) {
        if (attempt < partnerOrderVerifyAttempts) {
          await waitBeforeRetry(attempt);
          continue;
        }
        const returnedId = String(result?.order_id || "").trim();
        const detail = returnedId && returnedId !== externalOrderId
          ? `returned order_id=${returnedId}`
          : `status=${partnerStatus || "not found"}`;
        return { verified: false, missing: true, reason: `partner still reports order missing after ${attempt} checks (${detail})` };
      }
      throw new Error("Partner order verification returned an invalid or mismatched order ID.");
    } catch (error) {
      lastError = error;
      // A timeout, network error, malformed body, or 5xx is inconclusive. Keep
      // the local lease so a real partner order cannot be detached from it.
      if (attempt < partnerOrderVerifyAttempts) {
        await waitBeforeRetry(attempt);
      }
    }
  }
  return { verified: false, retryable: true, reason: lastError?.message || "verification did not complete" };
}

async function fetchDatabaseJson(endpoint, timeoutMs = 15000, parentSignal = null, onResponseBytes = null, priority = 0) {
  return withDatabaseReadSlot(async () => {
    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const abortForParent = () => controller.abort();
    if (parentSignal) {
      if (parentSignal.aborted) controller.abort();
      else parentSignal.addEventListener("abort", abortForParent, { once: true });
    }
    try {
      const response = await fetch(endpoint, { signal: controller.signal });
      if (!response.ok) {
        const error = new Error("Firebase request failed.");
        error.status = response.status;
        const retryAfter = response.headers && typeof response.headers.get === "function"
          ? response.headers.get("retry-after")
          : null;
        if (retryAfter) {
          const retryAfterSeconds = Number(retryAfter);
          error.retryAfterMs = Number.isFinite(retryAfterSeconds)
            ? Math.max(0, retryAfterSeconds * 1000)
            : Math.max(0, Date.parse(retryAfter) - Date.now());
        }
        throw error;
      }
      try {
        const contentLengthHeader = response.headers && typeof response.headers.get === "function"
          ? response.headers.get("content-length")
          : null;
        const contentLength = Number(contentLengthHeader);
        if (Number.isFinite(contentLength) && contentLength > maximumDatabaseJsonBytes) {
          const error = new Error("Firebase response exceeded the configured size limit.");
          error.code = "RESPONSE_TOO_LARGE";
          throw error;
        }
        if (!response.body?.getReader) {
          onResponseBytes?.(Number.isFinite(contentLength) ? contentLength : 0);
          return await response.json();
        }
        const reader = response.body.getReader();
        const chunks = [];
        let totalBytes = 0;
        try {
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            const buffer = Buffer.from(chunk.value);
            totalBytes += buffer.length;
            if (totalBytes > maximumDatabaseJsonBytes) {
              await reader.cancel();
              const error = new Error("Firebase response exceeded the configured size limit.");
              error.code = "RESPONSE_TOO_LARGE";
              throw error;
            }
            chunks.push(buffer);
          }
        } finally {
          reader.releaseLock();
        }
        onResponseBytes?.(totalBytes);
        return JSON.parse(Buffer.concat(chunks, totalBytes).toString("utf8"));
      } catch (error) {
        if (error.code === "RESPONSE_TOO_LARGE") throw error;
        if (error.name === "AbortError" || error.name === "TimeoutError") throw error;
        throw new Error("Firebase returned invalid JSON.");
      }
    } catch (error) {
      if (timedOut) {
        const timeoutError = new Error("Firebase request timed out.");
        timeoutError.name = "TimeoutError";
        timeoutError.code = "UPSTREAM_TIMEOUT";
        throw timeoutError;
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      if (parentSignal) parentSignal.removeEventListener("abort", abortForParent);
    }
  }, parentSignal, priority);
}

function deleteSharedDatabaseCacheEntry(key) {
  const cached = sharedDatabaseJsonCache.get(key);
  if (!cached) return;
  sharedDatabaseJsonCacheBytes = Math.max(0, sharedDatabaseJsonCacheBytes - cached.bytes);
  sharedDatabaseJsonCache.delete(key);
}

// Large databases can exceed the response limit when clients.json is read in
// full. Firebase's shallow form gives us only the client IDs, after which the
// bounded per-client reads below avoid downloading unrelated records.
async function fetchActiveClientsSnapshot(database, timeoutMs, ttlMs, parentSignal = null, priority = 0, options = {}) {
  const endpoint = `${database}/clients.json`;
  if (options.preferShallow !== true) {
    try {
      const clients = await fetchInventoryJson(endpoint, timeoutMs, ttlMs, parentSignal, priority);
      if (!clients || typeof clients !== "object" || Array.isArray(clients)) {
        throw new Error("Firebase returned an invalid clients list.");
      }
      const cached = sharedDatabaseJsonCache.get(endpoint);
      return {
        clients,
        complete: true,
        expiresAt: cached?.expiresAt > Date.now() ? cached.expiresAt : Date.now() + ttlMs
      };
    } catch (error) {
      // A manually opened URL can work while a full-tree inventory read gets
      // rate-limited under sweep load. Fall back to the much smaller shallow
      // key index, then fetch only saved client records when possible.
      if (error?.code !== "RESPONSE_TOO_LARGE" && Number(error?.status) !== 503) throw error;
    }
  }
  {
    const shallow = await fetchInventoryJson(
      `${endpoint}?shallow=true`, timeoutMs, ttlMs, parentSignal, priority
    );
    if (!shallow || typeof shallow !== "object" || Array.isArray(shallow)) {
      throw new Error("Firebase returned an invalid shallow clients list.");
    }
    const ids = Object.keys(shallow).filter(isValidDatabaseKey);
    // An empty saved-mapping list must not turn a large database into an
    // empty snapshot. Treat it as unrestricted so discovery can find the first
    // phone number for a database that has no saved mappings yet.
    const requestedDeviceIds = options.deviceIds
      ?? (options.getDeviceIds ? await options.getDeviceIds() : null);
    const requestedIds = Array.isArray(requestedDeviceIds) && requestedDeviceIds.length
      ? new Set(requestedDeviceIds)
      : null;
    const idsToRead = requestedIds ? ids.filter((deviceId) => requestedIds.has(deviceId)) : ids;
    const clients = {};
    let next = 0;
    let firstError = null;
    const readClient = async () => {
      while (next < idsToRead.length) {
        throwIfAborted(parentSignal);
        const deviceId = idsToRead[next++];
        try {
          const client = await fetchInventoryJson(
            `${database}/clients/${encodeURIComponent(deviceId)}.json`,
            timeoutMs, ttlMs, parentSignal, priority
          );
          if (client && typeof client === "object" && !Array.isArray(client)) {
            clients[deviceId] = client;
          }
        } catch (clientError) {
          firstError ||= clientError;
        }
      }
    };
    await Promise.all(Array.from(
      { length: Math.min(numberMappingDeviceConcurrency, idsToRead.length) }, readClient
    ));
    return { clients, complete: !requestedIds && !firstError, expiresAt: Date.now() + ttlMs };
  }
}

function pruneSharedDatabaseJsonCache(now = Date.now()) {
  for (const [key, entry] of sharedDatabaseJsonCache) {
    if (entry.expiresAt <= now) deleteSharedDatabaseCacheEntry(key);
  }
  for (const [key, entry] of sharedDatabaseJsonErrors) {
    if (entry.expiresAt <= now) sharedDatabaseJsonErrors.delete(key);
  }
  while (sharedDatabaseJsonCache.size > sharedDatabaseJsonCacheLimit
    || sharedDatabaseJsonCacheBytes > maximumSharedDatabaseJsonCacheBytes) {
    const first = sharedDatabaseJsonCache.keys().next();
    if (first.done) break;
    deleteSharedDatabaseCacheEntry(first.value);
  }
  while (sharedDatabaseJsonErrors.size > sharedDatabaseJsonCacheLimit) {
    const first = sharedDatabaseJsonErrors.keys().next();
    if (first.done) break;
    sharedDatabaseJsonErrors.delete(first.value);
  }
}

function subscribeToSharedDatabaseRead(entry, parentSignal) {
  entry.subscribers += 1;
  let abortListener = null;
  const subscriberAbort = parentSignal && new Promise((resolve, reject) => {
    abortListener = () => {
      const error = new Error("Database read was cancelled.");
      error.name = "AbortError";
      reject(error);
    };
    if (parentSignal.aborted) abortListener();
    else parentSignal.addEventListener("abort", abortListener, { once: true });
  });
  const result = subscriberAbort
    ? Promise.race([entry.promise, subscriberAbort])
    : entry.promise;
  return result.finally(() => {
    if (parentSignal && abortListener) {
      parentSignal.removeEventListener("abort", abortListener);
    }
    entry.subscribers = Math.max(0, entry.subscribers - 1);
    if (!entry.settled && entry.subscribers === 0) entry.controller.abort();
  });
}

async function fetchSharedDatabaseJson(endpoint, timeoutMs, ttlMs, parentSignal = null, priority = 0) {
  const now = Date.now();
  const cached = sharedDatabaseJsonCache.get(endpoint);
  if (cached && cached.expiresAt > now) return cached.value;
  if (cached) deleteSharedDatabaseCacheEntry(endpoint);

  const recentError = sharedDatabaseJsonErrors.get(endpoint);
  if (recentError && recentError.expiresAt > now) throw recentError.error;
  if (recentError) sharedDatabaseJsonErrors.delete(endpoint);

  const pending = sharedDatabaseJsonInflight.get(endpoint);
  if (pending && !pending.settled && !pending.controller.signal.aborted
    && pending.priority <= priority) {
    return subscribeToSharedDatabaseRead(pending, parentSignal);
  }
  // A background inventory scan may have cancelled its own last subscriber
  // after finding a different candidate. Never attach a status API request to
  // that doomed fetch; start a fresh read for the live caller instead.
  if (pending && sharedDatabaseJsonInflight.get(endpoint) === pending) {
    sharedDatabaseJsonInflight.delete(endpoint);
  }

  let responseBytes = 0;
  const entry = { controller: new AbortController(), subscribers: 0, settled: false, priority, promise: null };
  entry.promise = fetchDatabaseJson(endpoint, timeoutMs, entry.controller.signal, (bytes) => {
    responseBytes = bytes;
  }, priority)
    .then((value) => {
      sharedDatabaseJsonErrors.delete(endpoint);
      if (responseBytes <= maximumSharedDatabaseJsonEntryBytes) {
        deleteSharedDatabaseCacheEntry(endpoint);
        sharedDatabaseJsonCache.set(endpoint, {
          value,
          bytes: responseBytes,
          expiresAt: Date.now() + ttlMs
        });
        sharedDatabaseJsonCacheBytes += responseBytes;
        pruneSharedDatabaseJsonCache();
      }
      return value;
    })
    .catch((error) => {
      if (entry.controller.signal.aborted) throw error;
      const cooldownMs = Math.max(
        sharedDatabaseErrorTtlMs,
        isTemporaryUpstreamError(error) ? numberPoolEmptyCooldownMs : 0,
        Math.min(error.retryAfterMs || 0, 10000)
      );
      sharedDatabaseJsonErrors.set(endpoint, {
        error,
        expiresAt: Date.now() + cooldownMs
      });
      pruneSharedDatabaseJsonCache();
      throw error;
    })
    .finally(() => {
      entry.settled = true;
      if (sharedDatabaseJsonInflight.get(endpoint) === entry) {
        sharedDatabaseJsonInflight.delete(endpoint);
      }
    });
  const request = entry.promise;
  sharedDatabaseJsonInflight.set(endpoint, entry);
  return subscribeToSharedDatabaseRead(entry, parentSignal);
}

function cacheActiveNumber(database, candidate) {
  const key = `${database}|${candidate.deviceId}`;
  activeNumberCache.set(key, {
    number: candidate.number,
    verifiedAt: Date.now(),
    expiresAt: Date.now() + activeNumberCacheTtlMs
  });
  if (activeNumberCache.size > 5000) {
    const iterator = activeNumberCache.keys();
    while (activeNumberCache.size > 4000) {
      const next = iterator.next();
      if (next.done) break;
      activeNumberCache.delete(next.value);
    }
  }
}

function rememberActiveClientIds(database, clients, expiresAt) {
  const onlineIds = new Set();
  if (clients && typeof clients === "object" && !Array.isArray(clients)) {
    for (const [deviceId, client] of Object.entries(clients)) {
      if (isValidDatabaseKey(deviceId) && client && typeof client === "object"
        && !Array.isArray(client) && isClientOnlineByDefault(client)) {
        onlineIds.add(deviceId);
      }
    }
  }
  activeClientOnlineIds.delete(database);
  activeClientOnlineIds.set(database, { onlineIds, checkedIds: null, complete: true, expiresAt });
  while (activeClientOnlineIds.size > 500) {
    activeClientOnlineIds.delete(activeClientOnlineIds.keys().next().value);
  }
  return onlineIds;
}

function rememberPartialActiveClientIds(database, clients, expiresAt) {
  const checkedIds = new Set(Object.keys(clients));
  const onlineIds = new Set(Object.entries(clients)
    .filter(([deviceId, client]) => checkedIds.has(deviceId) && isClientOnlineByDefault(client))
    .map(([deviceId]) => deviceId));
  activeClientOnlineIds.set(database, { onlineIds, checkedIds, complete: false, expiresAt });
  while (activeClientOnlineIds.size > 500) {
    activeClientOnlineIds.delete(activeClientOnlineIds.keys().next().value);
  }
  return onlineIds;
}

async function fetchInventoryJson(endpoint, timeoutMs, ttlMs, parentSignal = null, priority = 0) {
  if (priority <= 0) return fetchSharedDatabaseJson(endpoint, timeoutMs, ttlMs, parentSignal, priority);
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fetchSharedDatabaseJson(endpoint, timeoutMs, ttlMs, parentSignal, priority);
    } catch (error) {
      if (Number(error?.status) !== 503 || attempt >= 1) throw error;
      sharedDatabaseJsonErrors.delete(endpoint);
      const delayMs = 500 + randomInt(2000);
      await waitForAbortable(new Promise((resolve) => setTimeout(resolve, delayMs)), parentSignal);
    }
  }
}

async function readActiveNumbers(database, isAvailable = () => true, parentSignal = null, requiredCandidates = 1, excludedNumbers = null, scanAll = false, onDiscover = null, readPriority = scanAll ? 1 : 0, preserveEmptySnapshot = false, messageReadBudget = null, snapshotOverride = null, verificationBudget = null, verificationExcludedNumbers = null, onInvalidMapping = null) {
  const databaseTimeoutMs = readPriority > 0 ? numberBackgroundDatabaseTimeoutMs : numberFetchTimeoutMs;
  const store = await getRuntimeStore();
  // Request-path checks only need to revalidate saved devices. Full discovery
  // deliberately reads every shallow client ID so new mappings are found.
  const knownMappings = await store.call("mappings", database);
  const knownMappingIds = new Set(knownMappings.map((item) => item.deviceId));
  const clientSnapshot = snapshotOverride || await fetchActiveClientsSnapshot(
    database, databaseTimeoutMs, activeClientsCacheTtlMs, parentSignal, readPriority,
    scanAll || !knownMappings.length ? {} : { deviceIds: knownMappings.map((item) => item.deviceId) }
  );
  const clients = clientSnapshot.clients;
  const snapshotCheckedAt = Date.now();
  const snapshotExpiresAt = clientSnapshot.expiresAt;
  throwIfAborted(parentSignal);
  if (parentSignal?.aborted) return { numbers: [], messageReadFailures: 0 };
  if (!clients || typeof clients !== "object" || Array.isArray(clients)) {
    return { numbers: [], messageReadFailures: 0 };
  }
  const activeClients = Object.entries(clients)
    .filter(([id, client]) => isValidDatabaseKey(id)
      && client
      && typeof client === "object"
      && !Array.isArray(client)
      && isClientOnlineByDefault(client));
  if (clientSnapshot.complete) rememberActiveClientIds(database, clients, snapshotExpiresAt);
  else rememberPartialActiveClientIds(database, clients, snapshotExpiresAt);
  const numbers = new Map();
  let messageReadFailures = 0;
  let numberMismatches = 0;
  let upstreamError = null;
  const batchController = new AbortController();
  const abortForParent = () => batchController.abort();
  if (parentSignal) {
    if (parentSignal.aborted) batchController.abort();
    else parentSignal.addEventListener("abort", abortForParent, { once: true });
  }
  const now = Date.now();
  const uncachedClients = [];
  const directDiscovered = [];
  const directNumbers = new Map();
  const verificationIds = new Set();
  // Known mappings survive restarts and are shared across services. Discovery
  // verifies a bounded rolling subset of eligible saved mappings, while still
  // avoiding an unbounded SMS-history download for every device in one pass.
  // Record the successful clients snapshot even for a previously unmapped
  // database, so mappings discovered below immediately qualify for ready stock.
  const activeIds = new Set(activeClients.map(([id]) => id));
  if (clientSnapshot.complete) {
    await store.call("markDatabaseOnline", {
      database, onlineDeviceIds: [...activeIds], now: snapshotCheckedAt,
      preserveOnEmpty: preserveEmptySnapshot || Object.keys(clients).length === 0
    });
    activeClientsSnapshotFreshUntil.set(database, snapshotExpiresAt);
  } else if (Object.keys(clients).length === 0) {
    await store.call("refreshDatabaseInventory", {
      database, onlineDeviceIds: [], now: snapshotCheckedAt, preserveOnEmpty: true
    });
    activeClientsSnapshotFreshUntil.set(database, snapshotExpiresAt);
  } else {
    await store.call("markOnlineBatch", Object.entries(clients).map(([deviceId, client]) => ({
      database, deviceId, online: isClientOnlineByDefault(client), now: snapshotCheckedAt
    })));
    await store.call("recordDatabaseCheck", { database, now: snapshotCheckedAt });
  }
  if (activeClients.length === 0) {
    if (parentSignal) parentSignal.removeEventListener("abort", abortForParent);
    return { numbers: [], messageReadFailures: 0 };
  }
  const durableMappings = new Map(knownMappings
    .map((item) => [item.deviceId, { number: item.number, verifiedAt: item.verifiedAt, expiresAt: item.verifiedAt + 86400000 }]));
  const verificationStart = scanAll && verificationBudget && activeClients.length
    ? (numberMessageVerificationCursor.get(database) || 0) % activeClients.length
    : 0;
  const orderedActiveClients = verificationStart
    ? [...activeClients.slice(verificationStart), ...activeClients.slice(0, verificationStart)]
    : activeClients;
  if (scanAll && verificationBudget && activeClients.length) {
    numberMessageVerificationCursor.set(database,
      (verificationStart + Math.max(1, verificationBudget.remaining)) % activeClients.length);
  }
  for (const [deviceId, client] of orderedActiveClients) {
    const clientNumber = extractClientPhoneNumber(client);
    if (clientNumber) {
      directNumbers.set(deviceId, clientNumber);
      const candidate = { deviceId, number: clientNumber, verifiedAt: snapshotCheckedAt };
      cacheActiveNumber(database, candidate);
      if (!numbers.has(clientNumber)) numbers.set(clientNumber, candidate);
      const verificationKey = `${database}|${deviceId}`;
      const previousMapping = activeNumberCache.get(verificationKey)?.number
        || durableMappings.get(deviceId)?.number
        || null;
      const previousVerificationFailure = numberMessageVerificationFailedAt.get(verificationKey) || 0;
      const recentlyInvalidated = previousVerificationFailure > 0
        && (numberMessageVerificationAt.get(verificationKey) || 0) > now - numberMappingVerifyIntervalMs;
      const verifyMessages = scanAll
        && (knownMappingIds.has(deviceId) || previousVerificationFailure > 0)
        && !recentlyInvalidated
        && verificationBudget?.remaining > 0
        && !verificationExcludedNumbers?.has(previousMapping || clientNumber)
        && (numberMessageVerificationAt.get(verificationKey) || 0) <= now - numberMappingVerifyIntervalMs;
      if (recentlyInvalidated) continue;
      if (verifyMessages) {
        numberMessageVerificationAt.set(verificationKey, now);
        verificationBudget.remaining -= 1;
        verificationIds.add(deviceId);
        uncachedClients.push([deviceId]);
      } else directDiscovered.push(candidate);
      continue;
    }
    const key = `${database}|${deviceId}`;
    const verificationKey = `${database}|${deviceId}`;
    const recentlyInvalidated = numberMessageVerificationFailedAt.has(verificationKey)
      && (numberMessageVerificationAt.get(verificationKey) || 0) > now - numberMappingVerifyIntervalMs;
    if (recentlyInvalidated) continue;
    const memory = activeNumberCache.get(key);
    const cached = memory?.expiresAt > now ? memory : durableMappings.get(deviceId);
    if (cached && cached.expiresAt > now) {
      if (cached.number) {
        const candidate = { deviceId, number: cached.number, verifiedAt: cached.verifiedAt };
        numbers.set(cached.number, candidate);
        const verificationKey = `${database}|${deviceId}`;
        const verifyCached = verificationBudget?.remaining > 0
          && !verificationExcludedNumbers?.has(cached.number)
          && (numberMessageVerificationAt.get(verificationKey) || 0) <= now - numberMappingVerifyIntervalMs;
        if (verifyCached) {
          // Keep the saved candidate available while the message read confirms
          // or replaces it. A transient message failure must not erase stock.
          numberMessageVerificationAt.set(verificationKey, now);
          verificationBudget.remaining -= 1;
          verificationIds.add(deviceId);
          uncachedClients.push([deviceId]);
          continue;
        }
        const eligible = (value) => isAvailable(value) && !excludedNumbers?.has(value.number);
        if (!scanAll && requiredCandidates <= 1 && eligible({ ...candidate, database })) {
          if (parentSignal) parentSignal.removeEventListener("abort", abortForParent);
          return { numbers: [candidate], messageReadFailures };
        }
      }
      continue;
    }
    uncachedClients.push([deviceId]);
  }
  if (directDiscovered.length && typeof onDiscover === "function") {
    await onDiscover(directDiscovered, snapshotCheckedAt, knownMappingIds);
  }
  const invalidateVerifiedMapping = async (deviceId, error) => {
    await onInvalidMapping?.(deviceId, error);
    numberMessageVerificationFailedAt.set(`${database}|${deviceId}`, Date.now());
    knownMappingIds.delete(deviceId);
    durableMappings.delete(deviceId);
    activeNumberCache.delete(`${database}|${deviceId}`);
    for (const [number, candidate] of numbers) {
      if (candidate.deviceId === deviceId) numbers.delete(number);
    }
  };
  if (!scanAll && requiredCandidates <= 1) {
    const direct = [...numbers.values()].find((candidate) =>
      isAvailable({ ...candidate, database }) && !excludedNumbers?.has(candidate.number));
    if (direct) {
      if (parentSignal) parentSignal.removeEventListener("abort", abortForParent);
      return { numbers: [direct], messageReadFailures };
    }
  }
  if (!scanAll && requiredCandidates > 1
    && !(messageReadBudget?.remaining > 0 && uncachedClients.length > 0)
    && [...numbers.values()].filter((candidate) => isAvailable(candidate) && !excludedNumbers?.has(candidate.number)).length >= requiredCandidates) {
    if (parentSignal) parentSignal.removeEventListener("abort", abortForParent);
    return { numbers: [...numbers.values()], messageReadFailures };
  }
  const offset = randomInt(Math.max(1, uncachedClients.length));
  const candidates = uncachedClients.length
    ? uncachedClients.map((_, index) => uncachedClients[(offset + index) % uncachedClients.length])
    : [];
  let messageReads = 0;
  if (scanAll) {
    let nextDevice = 0;
    const scanDevice = async () => {
      while (!batchController.signal.aborted && nextDevice < candidates.length) {
        const [deviceId] = candidates[nextDevice++];
        let candidate;
        try {
          const messageNumber = getLatestCarrierNumber(await fetchSharedDatabaseJson(
              getMessagesEndpoint(database, deviceId),
              databaseTimeoutMs, numberMessagesCacheTtlMs, batchController.signal, readPriority
            ));
          const clientNumber = directNumbers.get(deviceId) || null;
          if (verificationIds.has(deviceId) && !messageNumber) {
            await invalidateVerifiedMapping(deviceId, null);
            continue;
          }
          numberMessageVerificationFailedAt.delete(`${database}|${deviceId}`);
          if (clientNumber && messageNumber && clientNumber !== messageNumber) numberMismatches += 1;
          candidate = { deviceId, number: clientNumber || messageNumber, verifiedAt: snapshotCheckedAt };
        } catch (error) {
          if (batchController.signal.aborted) return;
          messageReadFailures += 1;
          if (!upstreamError && (error.status || error.code)) upstreamError = error;
          if (verificationIds.has(deviceId)) await invalidateVerifiedMapping(deviceId, error);
          continue;
        }
        if (batchController.signal.aborted) return;
        if (!candidate.number) {
          if (verificationIds.has(deviceId)) await invalidateVerifiedMapping(deviceId, null);
          continue;
        }
        for (const [number, existing] of numbers) {
          if (existing.deviceId === deviceId && number !== candidate.number) numbers.delete(number);
        }
        cacheActiveNumber(database, candidate);
        numbers.set(candidate.number, candidate);
        if (typeof onDiscover === "function") {
          await onDiscover([candidate], snapshotCheckedAt, knownMappingIds);
        }
      }
    };
    try {
      await Promise.all(Array.from(
        { length: Math.min(numberMappingDeviceConcurrency, candidates.length) }, scanDevice
      ));
      return { numbers: [...numbers.values()], messageReadFailures, numberMismatches, upstreamError };
    } finally {
      batchController.abort();
      parentSignal?.removeEventListener("abort", abortForParent);
    }
  }
  for (let index = 0; index < candidates.length;) {
    const remainingBudget = messageReadBudget ? messageReadBudget.remaining : Infinity;
    const batchSize = requiredCandidates > 1
      ? Math.min(8, 48 - messageReads, remainingBudget)
      : Math.min(8, remainingBudget);
    if (batchSize <= 0) break;
    const batch = candidates.slice(index, index + batchSize);
    index += batch.length;
    messageReads += batch.length;
    if (messageReadBudget) messageReadBudget.remaining -= batch.length;
    const reads = batch.map(async ([deviceId]) => ({
      deviceId,
      number: getLatestCarrierNumber(await fetchSharedDatabaseJson(
      getMessagesEndpoint(database, deviceId),
        databaseTimeoutMs,
        numberMessagesCacheTtlMs,
        batchController.signal,
        readPriority
      ))
    }));
    if (!scanAll && requiredCandidates <= 1) try {
      const available = await Promise.any(reads.map(async (read) => {
        const candidate = await read;
        cacheActiveNumber(database, candidate);
        if (candidate.number
          && isAvailable({ ...candidate, database })
          && !excludedNumbers?.has(candidate.number)) {
          batchController.abort();
          return candidate;
        }
        throw new Error("No eligible number in this device record.");
      }));
      return { numbers: [available], messageReadFailures };
    } catch {
      // No eligible number in this batch; inspect its results for recycling and errors.
    }
    const results = await Promise.allSettled(reads);
    const discovered = [];
    for (const result of results) {
      if (result.status === "rejected") {
        messageReadFailures += 1;
        if (!upstreamError && (result.reason?.status || result.reason?.code)) {
          upstreamError = result.reason;
        }
      } else if (result.value.number && !numbers.has(result.value.number)) {
        cacheActiveNumber(database, result.value);
        numbers.set(result.value.number, result.value);
        discovered.push(result.value);
      } else if (result.status === "fulfilled") {
        cacheActiveNumber(database, result.value);
      }
    }
    if (discovered.length && typeof onDiscover === "function") {
      await onDiscover(discovered, snapshotCheckedAt);
    }
    if (parentSignal?.aborted) {
      if (parentSignal) parentSignal.removeEventListener("abort", abortForParent);
      return { numbers: [...numbers.values()], messageReadFailures, upstreamError };
    }
    if (!scanAll && [...numbers.values()].filter((candidate) =>
      isAvailable(candidate) && !excludedNumbers?.has(candidate.number)).length >= requiredCandidates) {
      if (parentSignal) parentSignal.removeEventListener("abort", abortForParent);
      return { numbers: [...numbers.values()], messageReadFailures };
    }
  }
  if (parentSignal) parentSignal.removeEventListener("abort", abortForParent);
  return { numbers: [...numbers.values()], messageReadFailures, upstreamError };
}

function recordSlowDatabase(database, error) {
  const message = error?.name === "TimeoutError" || error?.name === "AbortError"
    ? "Database timed out"
    : "Database request failed";
  slowDatabases.set(database, { expiresAt: Date.now() + slowDatabaseCooldownMs, message });
}

function requestNumberPoolRefresh(service) {
  if (typeof service !== "string" || !service) return;
  void refillNumberPool(service);
}

async function readRotatingDeviceStats() {
  const databaseUrls = await withRotationLock(async () => {
    const state = await readRotationMetadata();
    return [...state.databaseUrls];
  });
  const failedDatabases = [];
  const failedDatabaseUrls = [];
  let scannedDatabases = 0;
  let deviceCount = 0;
  let activeDeviceCount = 0;

  for (let index = 0; index < databaseUrls.length; index += databasePingConcurrency) {
    const batch = databaseUrls.slice(index, index + databasePingConcurrency);
    const results = await Promise.allSettled(batch.map(async (url) => ({
      url,
      records: await fetchDatabaseJson(`${url}/clients.json`, 15000, null, null, 1)
    })));
    for (let offset = 0; offset < results.length; offset += 1) {
      const result = results[offset];
      const url = batch[offset];
      if (result.status === "rejected") {
        const status = result.reason && result.reason.status;
        const reason = status === 404
          ? "clients.json was not found (HTTP 404); deferred to the end of rotation."
          : result.reason.message;
        failedDatabases.push({ url, reason });
        failedDatabaseUrls.push(url);
        continue;
      }
      const records = result.value.records;
      if (records === null) {
        failedDatabaseUrls.push(url);
        failedDatabases.push({ url, reason: "clients.json is missing; deferred to the end of rotation." });
        continue;
      }
      if (records !== null && (typeof records !== "object" || Array.isArray(records))) {
        failedDatabases.push({ url, reason: "Firebase returned an invalid clients list." });
        failedDatabaseUrls.push(url);
        continue;
      }
      scannedDatabases += 1;
      if (!records) continue;
      for (const [deviceId, client] of Object.entries(records)) {
        if (!isValidDatabaseKey(deviceId)) continue;
        deviceCount += 1;
        if (client && typeof client === "object" && !Array.isArray(client)
          && isClientOnlineByDefault(client)) {
          activeDeviceCount += 1;
        }
      }
    }
  }

  const deferredDatabaseUrls = failedDatabaseUrls.length
    ? await withRotationLock(async () => {
      const state = await readRotationMetadata();
      const failed = new Set(failedDatabaseUrls);
      const reordered = [
        ...state.databaseUrls.filter((url) => !failed.has(url)),
        ...state.databaseUrls.filter((url) => failed.has(url))
      ];
      if (reordered.join("\n") !== state.databaseUrls.join("\n")) {
        state.databaseUrls = reordered;
        await saveRotationMetadata(state);
      }
      return state.databaseUrls.filter((url) => failed.has(url));
    })
    : [];

  return {
    databaseCount: databaseUrls.length,
    remainingDatabaseCount: databaseUrls.length,
    scannedDatabases,
    failedDatabases,
    removedDatabases: [],
    deferredDatabases: deferredDatabaseUrls,
    deviceCount,
    activeDeviceCount,
    offlineDeviceCount: deviceCount - activeDeviceCount
  };
}

async function runRotatingDeviceStatsJob(jobId) {
  try {
    const result = await readRotatingDeviceStats();
    deviceStatsJob = {
      id: jobId,
      status: "completed",
      result,
      error: result.failedDatabases.length > 0 && result.scannedDatabases === 0
        ? "Could not read clients.json from any configured database."
        : null,
      finishedAt: Date.now()
    };
  } catch (error) {
    console.error("Could not count devices across rotating databases:", error.message);
    deviceStatsJob = {
      id: jobId,
      status: "failed",
      result: null,
      error: "Could not count devices across configured databases.",
      finishedAt: Date.now()
    };
  }
}

async function readActiveNumberInventories(service, rotationState, requiredCandidates = 1, excludedNumbers = null, parentSignal = null, background = false, scanAll = false, readPriority = background ? 1 : 0, databaseConcurrency = numberPoolDatabaseConcurrency, messageReadBudget = null) {
  const configuredUrls = rotationState.databaseUrls;
  const serviceState = Object.hasOwn(rotationState.serviceUsage, service) ? rotationState.serviceUsage[service] : {
    cursorUrl: configuredUrls[0], usedNumbers: [], cycle: 0
  };
  const startIndex = Math.max(0, configuredUrls.indexOf(serviceState.cursorUrl));
  const orderedUrls = configuredUrls.map((_, index) => configuredUrls[(startIndex + index) % configuredUrls.length]);
  const usedNumbers = new Set(serviceState.usedNumbers);
  const lockedNumbers = new Set(rotationState.orders
    .filter((order) => order.service === service && order.receivedOtp !== null)
    .map((order) => order.number));
  const unavailableReservations = new Set(rotationState.reserved || reservedNumbers.keys());
  const isAvailable = (candidate) => !usedNumbers.has(candidate.number)
    && !lockedNumbers.has(candidate.number)
    && !unavailableReservations.has(candidate.number);
  const now = Date.now();
  const healthyUrls = orderedUrls.filter((database) => (slowDatabases.get(database)?.expiresAt || 0) <= now);
  const coolingUrls = orderedUrls.filter((database) => (slowDatabases.get(database)?.expiresAt || 0) > now)
    .sort((left, right) => (slowDatabases.get(left)?.expiresAt || 0) - (slowDatabases.get(right)?.expiresAt || 0));
  // Background stock scans must keep trying the full bounded scan window.
  // Skipping every temporarily slow URL whenever one healthy URL exists can
  // make a refill stop after checking only a small slice of rotation.
  const scanGroups = background
    ? [healthyUrls, coolingUrls].filter((group) => group.length)
    : [healthyUrls.length ? healthyUrls : coolingUrls.slice(0, 1)].filter((group) => group.length);
  const inventories = [];
  const discoveryStore = background ? await getRuntimeStore() : null;
  const failures = [];
  let complete = !background && scanGroups[0]?.length === orderedUrls.length;
  let stoppedEarly = false;
  const controller = new AbortController();
  const abortForParent = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort();
    else parentSignal.addEventListener("abort", abortForParent, { once: true });
  }
  let foundAvailable = false;
  let availableCandidateCount = 0;
  let scanUrls = [];
  let nextIndex = 0;
  const scanDatabase = async () => {
    while (!controller.signal.aborted) {
      const index = nextIndex++;
      if (index >= scanUrls.length) return;
      const database = scanUrls[index];
      try {
        const inventory = {
          database,
          ...await readActiveNumbers(database, isAvailable, controller.signal, requiredCandidates, excludedNumbers, scanAll,
            discoveryStore ? async (entries, checkedAt) => {
              throwIfAborted(controller.signal);
              await discoveryStore.call("rememberBatch", entries.filter((entry) => entry.number).map((entry) => ({
                database, deviceId: entry.deviceId, number: entry.number, now: checkedAt, verifiedAt: checkedAt
              })));
            } : null, readPriority, false, messageReadBudget)
        };
        if (controller.signal.aborted) return;
        inventories.push(inventory);
        availableCandidateCount += inventory.numbers.filter((candidate) =>
          isAvailable(candidate) && !excludedNumbers?.has(candidate.number)).length;
        if (availableCandidateCount >= requiredCandidates) {
          foundAvailable = true;
          stoppedEarly = true;
          complete = false;
          controller.abort();
          return;
        }
        if (inventory.messageReadFailures > 0) {
          const error = new Error("Some device message reads failed.");
          recordSlowDatabase(database, error);
          failures.push({ database, error });
          complete = false;
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        recordSlowDatabase(database, error);
        failures.push({ database, error });
        complete = false;
      }
    }
  };
  for (const group of scanGroups) {
    scanUrls = group;
    nextIndex = 0;
    await Promise.all(Array.from(
      { length: Math.min(requiredCandidates > 1 ? databaseConcurrency : databasePingConcurrency, scanUrls.length) },
      scanDatabase
    ));
    if (foundAvailable) break;
  }
  if (background && !foundAvailable && scanGroups.length > 0
    && scanGroups.reduce((sum, group) => sum + group.length, 0) === orderedUrls.length) {
    complete = true;
  }
  if (parentSignal) parentSignal.removeEventListener("abort", abortForParent);
  throwIfAborted(parentSignal);
  if (foundAvailable) complete = false;
  return { inventories, complete, stoppedEarly, failures };
}

function findAvailableNumberCandidate(service, rotationState, inventories, allowRecycle = true) {
  const configuredUrls = rotationState.databaseUrls;
  const serviceState = Object.hasOwn(rotationState.serviceUsage, service) ? rotationState.serviceUsage[service] : {
    cursorUrl: configuredUrls[0], usedNumbers: [], cycle: 0
  };
  const startIndex = Math.max(0, configuredUrls.indexOf(serviceState.cursorUrl));
  const orderedUrls = configuredUrls.map((_, index) => configuredUrls[(startIndex + index) % configuredUrls.length]);
  const inventoryByUrl = new Map(inventories.map((inventory) => [inventory.database, inventory]));
  const orderedInventories = orderedUrls.map((database) => inventoryByUrl.get(database)).filter(Boolean);
  const usedNumbers = new Set(serviceState.usedNumbers);
  const lockedNumbers = new Set(rotationState.orders
    .filter((order) => order.service === service && order.receivedOtp !== null)
    .map((order) => order.number));

  for (const inventory of orderedInventories) {
    const { database } = inventory;
    const available = inventory.numbers.filter((candidate) =>
      !usedNumbers.has(candidate.number)
      && !lockedNumbers.has(candidate.number)
      && !reservedNumbers.has(candidate.number));
    if (available.length > 0) {
      return { database, candidate: available[randomInt(available.length)], serviceState };
    }
  }

  const failedInventory = orderedInventories.find((inventory) => inventory.messageReadFailures > 0);
  if (failedInventory) {
    const error = new Error(`Could not read every active client in database ${failedInventory.database}.`);
    error.status = failedInventory.upstreamError?.status;
    error.retryAfterMs = failedInventory.upstreamError?.retryAfterMs;
    error.code = failedInventory.upstreamError?.code;
    throw error;
  }

  const allNumbers = new Set(orderedInventories.flatMap((inventory) =>
    inventory.numbers.map((candidate) => candidate.number)));
  if (!allowRecycle) return null;
  const recyclableNumbers = [...allNumbers].filter((number) => !lockedNumbers.has(number));
  if (recyclableNumbers.length === 0) return null;
  if (recyclableNumbers.some((number) => !usedNumbers.has(number))) return null;

  const recycledServiceState = {
    cursorUrl: serviceState.cursorUrl,
    usedNumbers: [],
    cycle: serviceState.cycle + 1
  };
  for (const inventory of orderedInventories) {
    const available = inventory.numbers.filter((candidate) =>
      !lockedNumbers.has(candidate.number) && !reservedNumbers.has(candidate.number));
    if (available.length > 0) {
      return {
        database: inventory.database,
        candidate: available[randomInt(available.length)],
        serviceState: recycledServiceState
      };
    }
  }
  rotationState.serviceUsage[service] = recycledServiceState;
  return null;
}

async function rememberInventories(store, inventories) {
  const entries = inventories.flatMap((inventory) => inventory.numbers
    .filter((candidate) => candidate.number)
    .map((candidate) => ({ database: inventory.database, deviceId: candidate.deviceId, number: candidate.number, verifiedAt: candidate.verifiedAt })));
  if (entries.length) await store.call("rememberBatch", entries);
}

async function withServiceAllocationLock(service, operation, signal = null) {
  const previous = serviceAllocationOperations.get(service) || Promise.resolve();
  let release;
  const turn = new Promise((resolve) => { release = resolve; });
  const current = previous.then(() => turn);
  serviceAllocationOperations.set(service, current);
  current.then(() => {
    if (serviceAllocationOperations.get(service) === current) serviceAllocationOperations.delete(service);
  });
  try {
    await waitForAbortable(previous, signal);
    throwIfAborted(signal);
    return await operation();
  } finally {
    release();
  }
}

async function fillNumberPool(service, parentSignal = null, preparation = {}) {
  throwIfAborted(parentSignal);
  const store = await waitForAbortable(getRuntimeStore(), parentSignal);
  const call = (method, ...args) => waitForAbortable(store.call(method, ...args), parentSignal);
  const { databaseUrls } = await call("metadata");
  if (!databaseUrls.length) return 0;
  const target = preparation.target || numberPoolTarget;
  const options = { service, databases: databaseUrls, limit: target,
    onlineTtl: activeClientsCacheTtlMs, freshOnly: true };
  const readyCountForService = () => preparation.priority
    ? call("readyStockCount", options)
    : call("candidates", options).then((items) => items.length);
  const preparedCount = await readyCountForService();
  if (preparedCount >= target) return preparedCount;
  // Advance service cycles during background preparation, so a pool of used
  // but unlocked numbers is ready for fallback before an API call arrives.
  if (await call("advanceCycle", { service, databases: databaseUrls })) {
    const recycledCount = await readyCountForService();
    if (recycledCount >= target) return recycledCount;
  }
  const state = await call("allocationState", service);
  let scanState = state;
  if (preparation.priority && databaseUrls.length > priorityStockDatabaseLimit) {
    const inventoryOrder = await call("databaseInventoryOrder", { databases: databaseUrls });
    const ranked = inventoryOrder.map((item) => item.database);
    const mapped = new Set(ranked);
    // Status-only sweeps can already have checked a newly imported database.
    // Keep it in the discovery lane until it has actual number mappings.
    const fresh = databaseUrls.filter((database) => !mapped.has(database));
    const selected = selectPriorityStockDatabases(
      databaseUrls, ranked, priorityStockDatabaseLimit, fresh
    );
    scanState = { ...state, databaseUrls: selected };
  }
  const scanCandidates = preparation.priority
    ? Math.min(priorityStockScanCandidates, Math.max(numberPoolSize, target))
    : Math.max(numberPoolSize, target);
  const messageReadBudget = preparation.priority ? { remaining: scanCandidates } : null;
  const scan = await readActiveNumberInventories(service, scanState, scanCandidates,
    null, parentSignal, true, preparation.priority ? false : true, preparation.priority ? 1 : 2,
    preparation.priority ? priorityStockDatabaseConcurrency : numberPoolDatabaseConcurrency,
    messageReadBudget);
  throwIfAborted(parentSignal);
  await waitForAbortable(rememberInventories(store, scan.inventories), parentSignal);
  let readyCount = await readyCountForService();
  if (readyCount < target
    && await call("advanceCycle", { service, databases: databaseUrls })) {
    readyCount = await readyCountForService();
  }
  if (scan.failures.length && readyCount < target && !preparation.priority) {
    const error = scan.failures[0].error || new Error("The configured databases could not be checked.");
    error.status ||= 503;
    error.code ||= "UPSTREAM_UNAVAILABLE";
    error.retryAfterMs ||= 1000;
    throw error;
  }
  return readyCount;
}

function readyNumberKey(candidate) {
  return `${candidate.database}|${candidate.deviceId}|${candidate.number}`;
}

async function refreshReadyNumberQueue(service, store = null) {
  const key = normalizeServiceName(service).toLowerCase();
  const active = readyNumberQueueLoads.get(key);
  if (active) return active;
  const load = (async () => {
    const runtime = store || await getRuntimeStore();
    const metadata = await runtime.call("metadata");
    if (!metadata?.databaseUrls?.length) { readyNumberQueues.set(key, []); return 0; }
    const candidates = await runtime.call("candidates", {
      service: key, databases: metadata.databaseUrls, limit: numberReadyQueueSize,
      onlineTtl: activeClientsCacheTtlMs, freshOnly: true
    });
    const verifiedDatabases = new Set(await runtime.call("verifiedDatabases", {
      databases: metadata.databaseUrls, ttl: activeClientsCacheTtlMs
    }));
    // `candidates` comes from the shared SQLite inventory. Its online flag and
    // checked_at are durable, so API workers can use status verified by the
    // background leader even when their own in-memory snapshot is empty.
    const verifiedCandidates = candidates.filter((candidate) => candidate.reused !== true
      && verifiedDatabases.has(candidate.database));
    const queue = readyNumberQueues.get(key) || [];
    const seen = new Set(queue.map((candidate) => readyNumberKey(candidate)));
    for (const candidate of verifiedCandidates) {
      const candidateKey = readyNumberKey(candidate);
      if (seen.has(candidateKey)) continue;
      seen.add(candidateKey);
      queue.push(candidate);
    }
    readyNumberQueues.set(key, queue);
    return queue.length;
  })().finally(() => {
    readyNumberQueueLoads.delete(key);
  });
  readyNumberQueueLoads.set(key, load);
  return load;
}

function requestReadyNumberQueueRefresh(service) {
  const now = Date.now();
  if ((readyNumberQueueRefreshAfter.get(service) || 0) > now) return;
  readyNumberQueueRefreshAfter.set(service, now + numberPoolRefillCooldownMs);
  void refreshReadyNumberQueue(service).catch((error) => {
    if (error?.status !== 503) console.error(`Could not refresh ready number queue for ${service}:`, error.message);
  });
}

// Keep one discovery job per service so warmups can fetch from multiple services
// in parallel without duplicate scans for the same service. The shared Firebase
// read gate still caps total upstream work.
function refillNumberPool(service, parentSignal = null, preparation = {}) {
  const key = normalizeServiceName(service).toLowerCase();
  if (priorityStockServices.has(key)) preparation = { ...preparation, priority: true, target: priorityStockTarget };
  const active = activeNumberPoolRefills.get(key);
  if (active) {
    if (preparation.priority !== true) return active;
    const target = preparation.target || priorityStockTarget;
    return active.then((result) => {
      if (Number.isInteger(result) && result >= target) return result;
      return refillNumberPool(key, parentSignal, preparation);
    });
  }
  const pool = numberPools.get(key) || { retryAt: 0 };
  if (pool.retryAt > Date.now() && preparation.priority !== true) return Promise.resolve(pool.lastResult);
  pool.retryAt = Date.now() + numberPoolRefillCooldownMs;
  numberPools.set(key, pool);
  const controller = new AbortController();
  const abort = () => controller.abort();
  parentSignal?.addEventListener("abort", abort, { once: true });
  if (parentSignal?.aborted) abort();
  const timeout = setTimeout(abort, priorityStockJobTimeoutMs);
  const target = preparation.target || numberPoolTarget;
  const refill = new Promise((resolve) => setImmediate(resolve))
    .then(() => waitForAbortable(fillNumberPool(key, controller.signal, preparation), controller.signal))
    .then((result) => {
      pool.lastResult = result;
      requestReadyNumberQueueRefresh(key);
      numberPoolFailures.delete(key);
      pool.retryAt = Date.now() + (result >= target
        ? numberPoolRefillCooldownMs
        : numberPoolEmptyCooldownMs);
      return result;
    })
    .catch((error) => {
      pool.lastResult = null;
      pool.retryAt = Date.now() + Math.max(numberPoolEmptyCooldownMs, error.retryAfterMs || 0);
      numberPoolFailures.set(key, {
        error,
        expiresAt: Date.now() + Math.max(1000, error.retryAfterMs || 5000)
      });
      console.error(`Could not refill number inventory for ${key}:`, error.message);
      return null;
    })
    .finally(() => {
      clearTimeout(timeout);
      controller.abort();
      parentSignal?.removeEventListener("abort", abort);
      activeNumberPoolRefills.delete(key);
    });
  activeNumberPoolRefills.set(key, refill);
  return refill;
}

async function refreshCandidateDatabaseStatus(store, service, database, candidates, signal) {
  let snapshot = activeClientOnlineIds.get(database);
  if (snapshot && snapshot.expiresAt <= Date.now()) {
    activeClientOnlineIds.delete(database);
    snapshot = null;
  }
  if (snapshot) {
    if (!snapshot.complete) {
      const knownOnlineCandidates = candidates.filter((candidate) => snapshot.checkedIds.has(candidate.deviceId)
        && snapshot.onlineIds.has(candidate.deviceId));
      if (knownOnlineCandidates.length) return knownOnlineCandidates;
      snapshot = null;
    }
    if (snapshot?.complete) {
      await store.call("markDatabaseOnline", {
        database, onlineDeviceIds: [...snapshot.onlineIds], now: Date.now()
      });
      return store.call("candidates", {
        service, databases: [database], limit: numberPoolClaimCandidates,
        onlineTtl: activeClientsCacheTtlMs, freshOnly: true
      });
    }
  }

  // A whole clients.json can be slow and large on production databases. Verify
  // only the already-saved device IDs, racing a small parallel group.
  const controller = new AbortController();
  const abortForParent = () => controller.abort();
  signal?.addEventListener("abort", abortForParent, { once: true });
  if (signal?.aborted) controller.abort();
  let upstreamError = null;
  let nextCandidate = 0;
  const onlineCandidates = [];
  const checkCandidate = async () => {
    while (!controller.signal.aborted && nextCandidate < candidates.length && !onlineCandidates.length) {
      const candidate = candidates[nextCandidate++];
      try {
        const client = await fetchSharedDatabaseJson(
          `${database}/clients/${encodeURIComponent(candidate.deviceId)}.json`,
          numberStatusCheckTimeoutMs, activeClientsCacheTtlMs, controller.signal
        );
        const online = isClientOnlineByDefault(client);
        await store.call("markOnline", { ...candidate, online });
        const checkedAt = Date.now();
        let partial = activeClientOnlineIds.get(database);
        if (!partial || partial.expiresAt <= checkedAt || partial.complete) {
          partial = { onlineIds: new Set(), checkedIds: new Set(), complete: false,
            expiresAt: checkedAt + activeClientsCacheTtlMs };
        }
        partial.checkedIds.add(candidate.deviceId);
        if (online) partial.onlineIds.add(candidate.deviceId);
        else partial.onlineIds.delete(candidate.deviceId);
        activeClientOnlineIds.set(database, partial);
        while (activeClientOnlineIds.size > 500) {
          activeClientOnlineIds.delete(activeClientOnlineIds.keys().next().value);
        }
        if (online) {
          onlineCandidates.push(candidate);
          controller.abort();
        }
      } catch (error) {
        if (!controller.signal.aborted && (error.status || error.code || error.name === "TimeoutError")) {
          upstreamError ||= error;
        }
      }
    }
  };
  try {
    await Promise.all(Array.from(
      { length: Math.min(numberStatusCheckDeviceConcurrency, candidates.length) }, checkCandidate
    ));
    if (onlineCandidates.length) return onlineCandidates;
    if (upstreamError) throw upstreamError;
    return [];
  } finally {
    signal?.removeEventListener("abort", abortForParent);
    controller.abort();
  }
}

async function findAvailableActiveNumber(
  service,
  signal = null,
  onCommit = null,
  deadline = Date.now() + numberRequestTimeoutMs,
  options = {}
) {
  const cachedOnly = options.cachedOnly === true;
  return (async () => {
    throwIfAborted(signal);
    const store = await waitForAbortable(getRuntimeStore(), signal);
    const claimStore = await waitForAbortable(getAllocationRuntimeStore(), signal);
    // Shared, recently verified stock must be tried before queue maintenance,
    // candidate pagination, or any Firebase read. Selection and lease creation
    // happen together inside SQLite so other PM2 processes see the claim.
    const finishReadyCommit = onCommit?.();
    let readyOrder;
    try {
      readyOrder = await claimStore.call("claimReady", {
        service, deadline: deadline - 100, duration: numberReservationDurationMs,
        onlineTtl: activeClientsCacheTtlMs,
        initialStatus: options.initialStatus || "active"
      });
    } finally {
      if (typeof finishReadyCommit === "function") finishReadyCommit(Boolean(readyOrder));
    }
    if (readyOrder) {
      recentOrdersCache = null;
      requestNumberPoolRefresh(service);
      return readyOrder;
    }
    const claimCandidatesAtomically = async (candidates) => {
      throwIfAborted(signal);
      const finishCommit = onCommit?.();
      let order;
      try {
        order = await claimStore.call("claimAny", {
          service, candidates, deadline: deadline - 100, now: Date.now(),
          duration: numberReservationDurationMs, onlineTtl: activeClientsCacheTtlMs,
          initialStatus: options.initialStatus || "active"
        });
      } finally {
        if (typeof finishCommit === "function") finishCommit(Boolean(order));
      }
      if (order) {
        recentOrdersCache = null;
        requestReadyNumberQueueRefresh(service);
      }
      return order;
    };
    const queueKey = normalizeServiceName(service).toLowerCase();
    let readyQueue = readyNumberQueues.get(queueKey) || [];
    if (readyQueue.length < numberReadyQueueRefillThreshold) {
      // Refresh the process-local queue for later requests, but do not make
      // this allocation wait on a second SQLite round trip after claimReady
      // already found no shared ready stock. Continue directly to candidates.
      void refreshReadyNumberQueue(queueKey, store).catch(() => null);
    }
    while (readyQueue.length) {
      const queuedCandidate = readyQueue.shift();
      const queuedOrder = await claimCandidatesAtomically([queuedCandidate]);
      if (queuedOrder) return queuedOrder;
    }
    const tryInventory = async () => {
      const metadata = await store.call("metadata");
      const verifiedDatabases = new Set(await store.call("verifiedDatabases", {
        databases: metadata.databaseUrls, ttl: activeClientsCacheTtlMs
      }));
      let lastVerificationError = null;
      let databasesChecked = 0;
      const candidateDatabaseUrls = () => metadata.databaseUrls.filter((database) =>
        (slowDatabases.get(database)?.expiresAt || 0) <= Date.now());
      const claimCandidates = async (candidates) => {
        if (!candidates.length) return null;
        throwIfAborted(signal);
        const finish = (order) => {
          requestNumberPoolRefresh(service);
          if (order && (readyNumberQueues.get(queueKey)?.length || 0) < numberReadyQueueRefillThreshold) {
            requestReadyNumberQueueRefresh(queueKey);
          }
          return order;
        };

        // A fresh pool snapshot already confirmed these devices are online.
        const freshCutoff = Date.now() - activeClientsCacheTtlMs;
        const freshCandidates = candidates.filter((candidate) =>
          candidate.reused !== true && verifiedDatabases.has(candidate.database)
          && Number(candidate.checkedAt) > freshCutoff);
        const freshOrder = freshCandidates.length
          ? await claimCandidatesAtomically(freshCandidates)
          : null;
        if (freshOrder) return finish(freshOrder);

        // Race a small set of status checks. A slow device must not hold up an
        // already-confirmed candidate, and losing reads should leave the queue.
        const staleCandidates = candidates
          .filter((candidate) => !freshCandidates.includes(candidate));
        // Interleave databases before verification. A large stock table often
        // contains many mappings from one database; checking only its first
        // few rows can make an unavailable database look like an empty pool.
        const byDatabase = new Map();
        for (const candidate of staleCandidates) {
          const list = byDatabase.get(candidate.database) || [];
          list.push(candidate);
          byDatabase.set(candidate.database, list);
        }
        const selectedGroups = [...byDatabase.entries()].slice(
          0, Math.max(0, numberStatusCheckDatabaseLimit - databasesChecked)
        );
        if (!selectedGroups.length) return null;
        const verificationController = new AbortController();
        const abortVerification = () => verificationController.abort();
        signal?.addEventListener("abort", abortVerification, { once: true });
        if (signal?.aborted) abortVerification();
        let verifiedAny = false;
        const checks = new Map();
        const checkedDatabaseUrls = new Set();
        let nextGroup = 0;
        const startNextCheck = () => {
          if (verificationController.signal.aborted || nextGroup >= selectedGroups.length) return;
          const index = nextGroup++;
          const [database, databaseCandidates] = selectedGroups[index];
          if (!checkedDatabaseUrls.has(database)) {
            checkedDatabaseUrls.add(database);
            databasesChecked += 1;
          }
          checks.set(index, (async () => {
            try {
              const onlineCandidates = await refreshCandidateDatabaseStatus(
                store, service, database, databaseCandidates, verificationController.signal
              );
              return { candidates: onlineCandidates, database, databaseCandidates, index };
            } catch (error) {
              if (!verificationController.signal.aborted) {
                lastVerificationError ||= error;
                recordSlowDatabase(database, error);
              }
              return { candidates: [], index };
            }
          })());
        };
        try {
          for (let index = 0; index < numberStatusCheckConcurrency; index += 1) startNextCheck();
          while (checks.size) {
            const verified = await Promise.race(checks.values());
            checks.delete(verified.index);
            throwIfAborted(signal);
            // Claims remain serial and atomic. If another service wins this
            // number, consume the next ready check instead of failing early.
            if (verified.candidates.length) {
              verifiedAny = true;
              const order = await claimCandidatesAtomically(verified.candidates);
              if (order) return finish(order);
              const issuedDeviceIds = new Set(verified.candidates.map((candidate) => candidate.deviceId));
              const remaining = verified.databaseCandidates.filter((candidate) => !issuedDeviceIds.has(candidate.deviceId));
              if (remaining.length) selectedGroups.push([verified.database, remaining]);
            }
            // A finished empty or failed check immediately frees its lane.
            // Other slow databases need not finish before we try the next.
            startNextCheck();
          }
        } finally {
          signal?.removeEventListener("abort", abortVerification);
          verificationController.abort();
        }
        // Every verified candidate may have been claimed by another request.
        // Let the outer page loop fetch the next stock page instead of
        // exposing a transient contention error as a customer-facing 503.
        return null;
      };
      const triedPages = new Set();
      const maximumPages = Math.max(numberPoolMaxCandidatePages,
        Math.ceil(numberPoolClaimCandidates / numberPoolRefillThreshold));
      for (let page = 0; page < maximumPages; page += 1) {
        if (Date.now() >= deadline - 250) break;
        const eligibleDatabases = candidateDatabaseUrls();
        if (!eligibleDatabases.length) break;
        const candidates = await store.call("candidates", {
          service, databases: eligibleDatabases, limit: numberPoolClaimCandidates, includeOffline: true,
          offset: page * numberPoolClaimCandidates
        });
        const signature = candidates.map((candidate) => candidate.database + "|" + candidate.deviceId + "|" + candidate.number).join("\n");
        if (!signature || triedPages.has(signature)) break;
        triedPages.add(signature);
        const order = await claimCandidates(candidates);
        if (order) return order;
        if (databasesChecked >= numberStatusCheckDatabaseLimit) break;
      }
      const eligibleDatabases = candidateDatabaseUrls();
      if (!eligibleDatabases.length) {
        if (lastVerificationError) throw lastVerificationError;
        return null;
      }
      if (!await store.call("advanceCycle", { service, databases: eligibleDatabases })) {
        if (lastVerificationError && !candidateDatabaseUrls().length) throw lastVerificationError;
        return null;
      }
      const candidates = await store.call("candidates", {
        service, databases: eligibleDatabases, limit: numberPoolClaimCandidates, includeOffline: true
      });
      return claimCandidates(candidates);
    };
    let order = await tryInventory();
    if (order) return order;
    throwIfAborted(signal);
    // Number discovery is performed by background refills. Keep this
    // request path limited to the persisted candidate pool; never block a
    // caller while scanning the rotating Firebase databases.
    if (!cachedOnly) {
      order = await withServiceAllocationLock(service, async () => {
        // Another cold request may have completed discovery while this request
        // waited; recheck its shared pool before starting another Firebase scan.
        const readyOrder = await tryInventory();
        if (readyOrder) return readyOrder;
        const state = await store.call("allocationState", service);
        const scan = await readActiveNumberInventories(service, state, 1, null, signal);
        throwIfAborted(signal);
        await rememberInventories(store, scan.inventories);
        const allocated = await tryInventory();
        if (allocated) return allocated;
        if (scan.failures.length) throw scan.failures[0].error;
        return null;
      }, signal);
      if (order) return order;
    }
    // API allocation is deliberately mapping-only: never read message history
    // while a customer is waiting. Background refills extract and persist new
    // number mappings; this request only checks the saved device online state.
    // A customer request never starts message-history discovery. The startup
    // warmup and low-stock refill hooks keep this inventory populated ahead of
    // demand.
    return null;
  })();
}

function findMatchingMessages(messages, afterTimestamp, service, untilTimestamp = Infinity) {
  if (!messages || typeof messages !== "object" || Array.isArray(messages)) return [];
  const matches = [];
  for (const [key, message] of Object.entries(messages)) {
    if (!message || typeof message !== "object" || Array.isArray(message)) continue;
    const timestamp = getMessageTimestamp(key, message);
    const text = getMessageText(message);
    if (timestamp === null || timestamp < afterTimestamp || timestamp > untilTimestamp
      || /\bjoin[\s\W_]*telegram\b/i.test(text)) continue;
    const match = matchServiceMessage(service, text, message);
    if (match) matches.push({ key, timestamp, message, code: match.code });
  }
  matches.sort((left, right) => {
    if (left.timestamp !== right.timestamp) return left.timestamp - right.timestamp;
    return String(left.key).localeCompare(String(right.key), undefined, { numeric: true });
  });
  return matches;
}

function findOtpCodes(messages, afterTimestamp, service, untilTimestamp = Infinity) {
  return findMatchingMessages(messages, afterTimestamp, service, untilTimestamp)
    .map((match) => ({
      code: match.code,
      receivedAt: match.timestamp,
      messageKey: match.key
    }));
}

function findOtpCode(messages, afterTimestamp, service) {
  const matches = findOtpCodes(messages, afterTimestamp, service);
  return matches.length ? matches[matches.length - 1].code : null;
}

function appendOrderOtp(order, match) {
  if (!Array.isArray(order.receivedOtps)) order.receivedOtps = [];
  const duplicate = order.receivedOtps.some((entry) => entry.messageKey
    ? entry.messageKey === match.messageKey
    : entry.code === match.code && entry.receivedAt === match.receivedAt);
  if (duplicate) return false;
  order.receivedOtps.push({
    code: match.code,
    receivedAt: match.receivedAt,
    messageKey: match.messageKey || null
  });
  order.receivedOtps.sort((left, right) => left.receivedAt - right.receivedAt);
  const latest = order.receivedOtps.at(-1);
  order.receivedOtp = latest.code;
  order.receivedAt = latest.receivedAt;
  order.status = "completed";
  return true;
}

function appendOrderMessage(order, match) {
  if (!Array.isArray(order.messageHistory)) order.messageHistory = [];
  if (order.messageHistory.some((entry) => entry.key === match.key)) return false;
  order.messageHistory.push({
    key: match.key,
    timestamp: match.timestamp,
    message: match.message
  });
  return true;
}

function getStoredOrderMessageText(order) {
  const history = Array.isArray(order?.messageHistory) ? order.messageHistory : [];
  const latestOtp = Array.isArray(order?.receivedOtps) ? order.receivedOtps.at(-1) : null;
  const entry = latestOtp?.messageKey
    ? history.find((item) => item && item.key === latestOtp.messageKey)
    : history.find((item) => getMessageText(item?.message || {}).includes(order?.receivedOtp || ""));
  return getMessageText(entry?.message || {});
}

async function getStatusOkText(order, configured = null) {
  let sendFullText = false;
  try {
    const settings = configured || await readConfiguredServices();
    const service = settings.services.find((item) => item
      && typeof item.name === "string"
      && normalizeServiceName(item.name).toLowerCase()
        === normalizeServiceName(order.service).toLowerCase());
    sendFullText = service?.sendFullText === true;
  } catch {
    // Keep the legacy OTP response if service settings cannot be read.
  }
  const value = sendFullText ? getStoredOrderMessageText(order) : "";
  return `STATUS_OK:${value || order.receivedOtp}`;
}

async function performRebuy(oldOrderId) {
  const failure = (reason = "source offline") => ({
    success: false, error: `rebuy Unsuccessful ${reason}`
  });
  let store;
  let oldOrder;
  let sourceConfigured;
  try {
    store = await getRuntimeStore();
    const source = await store.call("rebuySource", { oldOrderId });
    oldOrder = source?.order || null;
    sourceConfigured = source?.sourceConfigured === true;
  } catch (error) {
    console.error("Could not read rebuy order:", error.message);
    return failure();
  }
  if (!oldOrder) return failure("order unavailable");
  if (oldOrder.status === "active") return failure("order still active");
  if (oldOrder.receivedOtp !== null) return failure("number unavailable");
  if (!sourceConfigured) return failure();

  const now = Date.now();
  const snapshot = activeClientOnlineIds.get(oldOrder.databaseUrl);
  let sourceOnline;
  if (snapshot?.complete === true && snapshot.expiresAt > now) {
    sourceOnline = snapshot.onlineIds.has(oldOrder.deviceId);
  } else {
    try {
      const endpoint = `${oldOrder.databaseUrl}/clients/${encodeURIComponent(oldOrder.deviceId)}.json?shallow=true`;
      const client = await fetchDatabaseJson(endpoint, numberStatusCheckTimeoutMs);
      sourceOnline = Boolean(client && typeof client === "object" && !Array.isArray(client)
        && isClientOnlineByDefault(client));
    } catch {
      sourceOnline = false;
    }
  }
  if (!sourceOnline) return failure();
  try {
    const result = await store.call("rebuyOrder", {
      oldOrderId: oldOrder.orderId, now, onlineTtl: activeClientsCacheTtlMs
    });
    if (!result?.ok) {
      return failure(result?.code === "REBUY_NUMBER_LOCKED" ? "number unavailable" : "source offline");
    }
    recentOrdersCache = null;
    return {
      success: true,
      orderId: result.order.orderId,
      number: result.order.number,
      service: result.order.service,
      databaseUrl: result.order.databaseUrl,
      deviceId: result.order.deviceId,
      message: "rebuy Successful"
    };
  } catch (error) {
    console.error("Could not create rebuy order:", error.message);
    return failure();
  }
}

async function handleLocalOtpRequest(requestUrl, response) {
  const actions = requestUrl.searchParams.getAll("action");
  if (actions.length !== 1) {
    sendText(response, 400, "BAD_ACTION");
    return;
  }
  const action = actions[0];

  if (action === "getHealth") {
    sendText(response, 200, "OK");
    return;
  }
  if (action === "getBalance") {
    sendText(response, 200, "ACCESS_BALANCE:1");
    return;
  }

  if (action === "rebuy") {
    const ids = requestUrl.searchParams.getAll("id");
    if (ids.length !== 1 || !/^[a-f0-9]{24}$/.test(ids[0].trim())) {
      sendText(response, 400, "BAD_ID");
      return;
    }
    const result = await performRebuy(ids[0].trim());
    if (!result.success) {
      sendText(response, 200, result.error);
      return;
    }
    sendText(response, 200, `ACCESS_NUMBER:${result.orderId}:${result.number}`);
    return;
  }

  if (action === "getNumber") {
    const services = requestUrl.searchParams.getAll("service");
    if (services.length !== 1 || !services[0].trim() || services[0].trim().length > 60) {
      sendText(response, 400, "BAD_SERVICE");
      return;
    }
    const externalIds = requestUrl.searchParams.getAll("external_order_id");
    if (externalIds.length > 1) {
      sendText(response, 400, "BAD_EXTERNAL_ORDER_ID");
      return;
    }
    const externalOrderId = externalIds[0]?.trim() || null;
    if (externalOrderId && (externalOrderId.length > 128 || /[\r\n]/.test(externalIds[0]))) {
      sendText(response, 400, "BAD_EXTERNAL_ORDER_ID");
      return;
    }
    if (externalOrderId && partnerOrderVerifyRequired && !partnerOrderVerifyKey) {
      sendJson(response, 503, {
        error: "Client order verification is not configured.",
        code: "ORDER_VERIFY_NOT_CONFIGURED"
      });
      return;
    }
    const service = normalizeServiceName(services[0].trim()).toLowerCase();
    const allocationDeadline = Date.now() + numberRequestTimeoutMs;
    const allocationController = new AbortController();
    const allocationTimer = setTimeout(() => allocationController.abort(), numberRequestTimeoutMs);
    let configuredServices;
    try {
      configuredServices = await waitForAbortable(readConfiguredServices(), allocationController.signal);
      throwIfAborted(allocationController.signal);
    } catch (error) {
      clearTimeout(allocationTimer);
      if (error.code === "ALLOCATION_TIMEOUT" || Date.now() >= allocationDeadline) {
        logNoNumberResponse(services[0].trim(), "timed out while loading service settings");
        sendText(response, 200, "NO_NUMBERS");
        return;
      }
      console.error("Could not read configured services:", error.message);
      sendJson(response, 500, { error: "Could not read configured services." });
      return;
    }
    if (!configuredServices.services.some((item) => normalizeServiceName(item.name).toLowerCase() === service
      && item.enabled === true && getEnabledTemplates(item).length > 0)) {
      clearTimeout(allocationTimer);
      sendText(response, 200, "BAD_SERVICE");
      return;
    }
    if (externalOrderId) {
      try {
        const existingOrder = await (await getRuntimeStore()).call("findOrderByExternalId", { externalOrderId });
        if (existingOrder) {
          if (normalizeServiceName(existingOrder.service).toLowerCase() !== service) {
            clearTimeout(allocationTimer);
            sendJson(response, 409, {
              error: "This client order ID is already linked to a different service.",
              code: "ORDER_ID_SERVICE_CONFLICT"
            });
            return;
          }
          if (["active", "completed", "pending_verification"].includes(existingOrder.status)
            && existingOrder.expiresAt > Date.now()) {
            const verification = await verifyPartnerOrder(externalOrderId);
            if (verification.verified) {
              const activated = await (await getRuntimeStore()).call("markPartnerOrderVerified", {
                orderId: existingOrder.orderId, externalOrderId
              });
              if (!activated.ok) {
                const cleanup = await (await getRuntimeStore()).call("discardUnverifiedOrder", {
                  orderId: existingOrder.orderId
                });
                if (cleanup.ok) {
                  requestReadyNumberQueueRefresh(service);
                  requestNumberPoolRefresh(service);
                  recentOrdersCache = null;
                }
                clearTimeout(allocationTimer);
                logNoNumberResponse(service, "the linked client order could not be activated");
                sendText(response, 200, "NO_NUMBERS");
                return;
              }
              clearTimeout(allocationTimer);
              sendText(response, 200, `ACCESS_NUMBER:${existingOrder.orderId}:${existingOrder.number}`);
              return;
            }
            if (verification.missing) {
              const cleanup = await (await getRuntimeStore()).call("discardUnverifiedOrder", {
                orderId: existingOrder.orderId
              });
              if (cleanup.ok) {
                requestReadyNumberQueueRefresh(service);
                requestNumberPoolRefresh(service);
                recentOrdersCache = null;
              } else {
                console.warn(`[Partner order verify] ${externalOrderId} not found, but local order ${existingOrder.orderId} was retained (${cleanup.code}).`);
              }
              clearTimeout(allocationTimer);
              logNoNumberResponse(service, "the client reports that the linked order does not exist");
              sendText(response, 200, "NO_NUMBERS");
              return;
            }
            clearTimeout(allocationTimer);
            sendJson(response, 503, {
              error: "The client order could not be verified yet. Retry shortly; its number remains reserved.",
              code: "ORDER_VERIFY_UNAVAILABLE"
            }, { "Retry-After": "1" });
            return;
          }
          clearTimeout(allocationTimer);
          logNoNumberResponse(service, "the linked order is expired or no longer reusable");
          sendText(response, 200, "NO_NUMBERS");
          return;
        }
      } catch (error) {
        clearTimeout(allocationTimer);
        console.error("Could not look up an existing client order:", error.message);
        sendJson(response, 503, {
          error: "Could not safely check for an existing client order. Retry shortly.",
          code: "ORDER_LOOKUP_UNAVAILABLE"
        }, { "Retry-After": "1" });
        return;
      }
    }
    requestedNumberPoolServices.add(service);
    // Refresh stale saved mappings before demand exhausts the prepared pool.
    // This runs in the background and coalesces per service; allocation still
    // verifies a candidate online immediately before it is reserved.
    requestNumberPoolRefresh(service);
    let reservation;
    let allocationWork;
    try {
      allocationWork = findAvailableActiveNumber(service, allocationController.signal, null, allocationDeadline, {
        cachedOnly: true,
        initialStatus: externalOrderId ? "pending_verification" : "active"
      });
      reservation = await waitForAbortable(allocationWork, allocationController.signal);
      throwIfAborted(allocationController.signal);
    } catch (error) {
      // The abortable wrapper may stop waiting while a SQLite claim is still
      // in flight. Observe its settlement before replying so a timed-out
      // caller can never lose an order that committed in the background.
      if (allocationWork && allocationController.signal.aborted) {
        try { await allocationWork; } catch { /* timed out work must settle before its response */ }
      }
      if (error.code === "ALLOCATION_TIMEOUT" || Date.now() >= allocationDeadline) {
        logNoNumberResponse(service, `allocation exceeded ${numberRequestTimeoutMs} ms`);
        sendText(response, 200, "NO_NUMBERS");
        return;
      }
      const temporarilyUnavailable = isTemporaryUpstreamError(error);
      if (error.code !== "ALLOCATION_CONTENTION" && !temporarilyUnavailable) {
        console.error("Could not select an active client number:", error.message);
      }
      const headers = error.retryAfterMs > 0
        ? { "Retry-After": String(Math.ceil(error.retryAfterMs / 1000)) }
        : {};
      sendJson(response, temporarilyUnavailable ? 503 : 502, {
        error: error.code === "RESPONSE_TOO_LARGE"
          ? "Firebase response exceeded the 4 MB safety limit."
          : temporarilyUnavailable
            ? "The configured databases are temporarily unavailable. Retry shortly."
            : "Could not select an active-client number from the configured databases.",
        code: error.code === "RESPONSE_TOO_LARGE"
          ? "UPSTREAM_RESPONSE_TOO_LARGE"
          : error.code === "ALLOCATION_CONTENTION"
            ? "ALLOCATION_CONTENTION"
            : "UPSTREAM_UNAVAILABLE"
      }, headers);
      return;
    } finally { clearTimeout(allocationTimer); }
    if (!reservation) {
      const poolFailure = numberPoolFailures.get(service);
      if (poolFailure && poolFailure.expiresAt > Date.now()) {
        const error = poolFailure.error;
        const retryAfterMs = Math.max(1000, error.retryAfterMs || 1000);
        sendJson(response, 503, {
          error: "The configured databases are temporarily unavailable. Retry shortly.",
          code: "UPSTREAM_UNAVAILABLE"
        }, { "Retry-After": String(Math.ceil(retryAfterMs / 1000)) });
        return;
      }
      logNoNumberResponse(service, "no eligible saved number was found before the request deadline");
      sendText(response, 200, "NO_NUMBERS");
      return;
    }
    if (externalOrderId) {
      try {
        const mapping = await (await getRuntimeStore()).call("setExternalOrderId", {
          orderId: reservation.orderId, externalOrderId
        });
        if (!mapping.ok) {
          console.error(`Could not map provider order ID to local order ${reservation.orderId}: ${mapping.code}`);
          await (await getRuntimeStore()).call("unlockUnreceivedOrder", {
            orderId: reservation.orderId, partnerStatus: "not_found"
          });
          sendJson(response, 503, {
            error: "Could not safely link this order to the client order ID. Retry the request.",
            code: "ORDER_LINK_FAILED"
          }, { "Retry-After": "1" });
          return;
        }
      } catch (error) {
        console.error(`Could not map provider order ID to local order ${reservation.orderId}:`, error.message);
        try {
          await (await getRuntimeStore()).call("unlockUnreceivedOrder", {
            orderId: reservation.orderId, partnerStatus: "not_found"
          });
        } catch (cleanupError) {
          console.error(`Could not release unlinked order ${reservation.orderId}:`, cleanupError.message);
        }
        sendJson(response, 503, {
          error: "Could not safely link this order to the client order ID. Retry the request.",
          code: "ORDER_LINK_FAILED"
        }, { "Retry-After": "1" });
        return;
      }
      const verification = await verifyPartnerOrder(externalOrderId);
      if (verification.missing) {
        try {
          const cleanup = await (await getRuntimeStore()).call("discardUnverifiedOrder", {
            orderId: reservation.orderId
          });
          console.warn(`[Partner order verify] ${externalOrderId} not found (${verification.reason}); local order ${reservation.orderId} ${cleanup.ok ? "removed and number returned to stock" : `retained (${cleanup.code})`}.`);
          if (cleanup.ok) {
            requestReadyNumberQueueRefresh(service);
            requestNumberPoolRefresh(service);
            recentOrdersCache = null;
          }
        } catch (error) {
          console.error(`[Partner order verify] Could not release missing local order ${reservation.orderId}:`, error.message);
        }
        logNoNumberResponse(service, "the client verification API did not find the new order; its number was released");
        sendText(response, 200, "NO_NUMBERS");
        return;
      }
      if (!verification.verified) {
        console.error(`[Partner order verify] Could not verify ${externalOrderId}; local order ${reservation.orderId} remains linked and reserved: ${verification.reason}.`);
        sendJson(response, 503, {
          error: "The client order could not be verified yet. Retry shortly; its number remains reserved.",
          code: "ORDER_VERIFY_UNAVAILABLE"
        }, { "Retry-After": "1" });
        return;
      }
      const activated = await (await getRuntimeStore()).call("markPartnerOrderVerified", {
        orderId: reservation.orderId, externalOrderId
      });
      if (!activated.ok) {
        const cleanup = await (await getRuntimeStore()).call("discardUnverifiedOrder", {
          orderId: reservation.orderId
        });
        if (cleanup.ok) {
          requestReadyNumberQueueRefresh(service);
          requestNumberPoolRefresh(service);
          recentOrdersCache = null;
        }
        logNoNumberResponse(service, "the local order could not be activated after client verification");
        sendText(response, 200, "NO_NUMBERS");
        return;
      }
    }
    sendText(response, 200, `ACCESS_NUMBER:${reservation.orderId}:${reservation.number}`);
    return;
  }

  if (!["getStatus", "setStatus"].includes(action)) {
    sendText(response, 400, "BAD_ACTION");
    return;
  }
  const orderIds = requestUrl.searchParams.getAll("id");
  if (orderIds.length !== 1 || !orderIds[0]) {
    sendText(response, 400, "NO_ACTIVATION");
    return;
  }
  if (action === "setStatus") {
    const statuses = requestUrl.searchParams.getAll("status");
    if (statuses.length !== 1 || !["3", "8"].includes(statuses[0])) {
      sendText(response, 400, "BAD_STATUS");
      return;
    }
    let result;
    try {
      // Cancel/retry decisions run inside one SQLite transaction.
      result = await (await getRuntimeStore()).call("setStatus", { id: orderIds[0], status: statuses[0] });
      recentOrdersCache = null;
    } catch (error) {
      console.error("Could not update a recent number order:", error.message);
      sendJson(response, 500, { error: "Could not update the number order." });
      return;
    }
    sendText(response, 200, result);
    return;
  }

  let reservation;
  try {
    // Indexed single-order read: expiry handled inside SQLite, no state reload.
    reservation = await (await getRuntimeStore()).call("getOrder", orderIds[0]);
  } catch (error) {
    console.error("Could not read a recent number order:", error.message);
    sendJson(response, 500, { error: "Could not read the number order." });
    return;
  }
  if (!reservation) {
    sendText(response, 200, "NO_ACTIVATION");
    return;
  }
  if (reservation.status !== "active" && reservation.status !== "completed") {
    sendText(response, 200, "STATUS_CANCEL");
    return;
  }
  // Keep polling while the order is unexpired even after the first OTP. Some
  // providers send multiple codes for one order; returning the saved code here
  // would prevent later messages from ever being discovered by getStatus.
  if (reservation.expiresAt <= Date.now()) {
    sendText(response, 200, reservation.receivedOtp !== null
      ? await getStatusOkText(reservation)
      : "STATUS_CANCEL");
    return;
  }
  if (action === "getStatus") {
    // Service matching and Firebase message retrieval are independent. Start
    // both together so a cold getStatus request pays the slower of the two,
    // rather than their sum.
    const configuredServicesPromise = readConfiguredServices();
    let messages;
    try {
      messages = await fetchSharedDatabaseJson(
        getMessagesEndpoint(reservation.databaseUrl, reservation.deviceId),
        5000,
        numberMessagesCacheTtlMs
      );
    } catch (error) {
      // The parallel service read may settle after the upstream failure path;
      // consume it here so a transient config read cannot become an
      // unhandled rejection.
      void configuredServicesPromise.catch(() => {});
      const temporarilyUnavailable = isTemporaryUpstreamError(error);
      const alreadyCooling = (slowDatabases.get(reservation.databaseUrl)?.expiresAt || 0) > Date.now();
      if (error.code !== "RESPONSE_TOO_LARGE") {
        recordSlowDatabase(reservation.databaseUrl, error);
        activeClientsSnapshotFreshUntil.delete(reservation.databaseUrl);
        requestNumberPoolRefresh(reservation.service);
      }
      if (!temporarilyUnavailable || (error.name === "TypeError" && !alreadyCooling)) {
        console.error("Could not read messages for a number order:", error.message);
      }
      if (reservation.receivedOtp !== null) {
        sendText(response, 200, await getStatusOkText(reservation));
        return;
      }
      // The SMS API's normal pending response is more useful to pollers than
      // forwarding transient Firebase/network/queue failures as HTTP 502/503.
      // Keep the failure visible in server logs and let the next getStatus poll
      // retry the upstream read. If an OTP was already saved, return it above.
      sendText(response, 200, "STATUS_WAIT_CODE");
      return;
    }
    let configuredServices;
    try {
      configuredServices = await configuredServicesPromise;
    } catch (error) {
      console.error("Could not read configured services for an order:", error.message);
      sendJson(response, 500, { error: "Could not read the configured service for this order." });
      return;
    }
    const orderService = configuredServices.services.find((service) =>
      service && typeof service.name === "string"
      && normalizeServiceName(service.name).toLowerCase()
        === normalizeServiceName(reservation.service).toLowerCase());
    if (!orderService) {
      sendText(response, 200, reservation.receivedOtp === null
        ? "STATUS_WAIT_CODE"
        : await getStatusOkText(reservation, configuredServices));
      return;
    }
    const matches = findMatchingMessages(
      messages,
      reservation.createdAt,
      orderService,
      Math.min(Date.now(), reservation.expiresAt)
    );
    if (!matches.length && reservation.receivedOtp !== null) {
      sendText(response, 200, await getStatusOkText(reservation, configuredServices));
      return;
    }
    if (!matches.length) {
      sendText(response, 200, "STATUS_WAIT_CODE");
      return;
    }
    let updatedOrder;
    try {
      updatedOrder = await (await getRuntimeStore()).call("updateOrderState", {
        id: orderIds[0], matches
      });
      if (updatedOrder) recentOrdersCache = null;
    } catch (error) {
      console.error("Could not save an OTP received for a number order:", error.message);
      sendJson(response, 500, { error: "Could not save the received OTP." });
      return;
    }
    if (updatedOrder && updatedOrder.receivedOtp !== null) {
      void deliverPendingOtpWebhooks().catch((error) => {
        console.error("Could not queue OTP webhook delivery:", error.message);
      });
      sendText(response, 200, await getStatusOkText(updatedOrder, configuredServices));
    } else {
      sendText(response, 200, "STATUS_CANCEL");
    }
    return;
  }
}

async function queueSms(request, response) {
  let input;
  try {
    input = await readJsonBody(request, 16384);
  } catch (error) {
    sendJson(response, error.statusCode || 400, { error: error.message });
    return;
  }

  if (!input || typeof input !== "object" || Array.isArray(input)) {
    sendJson(response, 400, { error: "Provide an SMS task as a JSON object." });
    return;
  }
  if (typeof input.database !== "string") {
    sendJson(response, 400, { error: "Provide one Firebase database URL." });
    return;
  }
  let requestedDatabase;
  try {
    requestedDatabase = normalizeDatabaseUrl(input.database);
  } catch (error) {
    sendJson(response, 400, { error: error.message });
    return;
  }

  const deviceId = input.deviceId;
  const destination = typeof input.destination === "string" ? input.destination.trim() : "";
  const message = input.message;
  const sim = input.sim;
  if (typeof deviceId !== "string" || !isValidDatabaseKey(deviceId)) {
    sendJson(response, 400, { error: "Choose one valid sender device ID." });
    return;
  }
  if (!isValidPhoneNumber(destination)) {
    sendJson(response, 400, { error: "Enter a phone number with 7 to 15 digits." });
    return;
  }
  if (typeof message !== "string" || !message.trim() || message.length > 1600) {
    sendJson(response, 400, { error: "Enter a message between 1 and 1600 characters." });
    return;
  }
  if (sim !== 1 && sim !== 2) {
    sendJson(response, 400, { error: "Choose SIM 1 or SIM 2." });
    return;
  }

  const signal = AbortSignal.timeout(15000);
  let device;
  try {
    device = await withDatabaseReadSlot(async () => {
      const upstream = await fetch(
        `${requestedDatabase}/devices/${encodeURIComponent(deviceId)}.json`,
        { signal }
      );
      if (!upstream.ok) {
        const error = new Error(`Could not verify the sender device (Firebase HTTP ${upstream.status}).`);
        error.status = upstream.status;
        throw error;
      }
      return readUpstreamJson(upstream, 1024 * 1024);
    });
  } catch (error) {
    console.error("Could not verify SMS sender:", error.message);
    sendJson(response, error.status === 429 ? 503 : 502, {
      error: error.status === 429
        ? "Firebase is temporarily rate limiting requests. Retry shortly."
        : "Could not verify the sender device in Firebase.",
      ...(error.status === 429 ? { code: "UPSTREAM_UNAVAILABLE" } : {})
    }, error.status === 429 ? { "Retry-After": "1" } : {});
    return;
  }
  if (!device || typeof device !== "object" || Array.isArray(device)) {
    sendJson(response, 404, { error: "That sender ID was not found in the Devices section." });
    return;
  }

  const timestamp = Date.now();
  const broadcastId = `Task-${timestamp}`;
  const id = `${broadcastId}_${randomBytes(4).toString("hex")}`;
  const digits = destination.replace(/\D/g, "");
  const simIndex = sim - 1;
  const task = {
    action: "send_sms",
    address: destination,
    body: message,
    broadcastId,
    cleanNumber: digits,
    cleanPhone: digits,
    command: "sendSMS",
    destination,
    from: sim,
    fromSlot: sim,
    id,
    isSended: false,
    message,
    messageText: message,
    mobNo: destination,
    mobile: destination,
    msg: message,
    number: destination,
    phone: destination,
    phoneNumber: destination,
    priority: "high",
    rawNumber: digits,
    sim,
    simIndex,
    simSlot: simIndex,
    sim_slot: simIndex,
    slot: simIndex,
    sms: message,
    status: "pending",
    text: message,
    timestamp,
    to: destination,
    type: "sms"
  };
  const taskUrl = `${requestedDatabase}/sendSms/${encodeURIComponent(deviceId)}/${encodeURIComponent(id)}.json`;

  try {
    const { existing, etag } = await withDatabaseReadSlot(async () => {
      const upstream = await fetch(taskUrl, {
        headers: { "X-Firebase-ETag": "true" },
        signal
      });
      if (!upstream.ok) {
        const error = new Error(`Could not check the new SMS task key (Firebase HTTP ${upstream.status}).`);
        error.status = upstream.status;
        throw error;
      }
      return {
        existing: await readUpstreamJson(upstream, 65536),
        etag: upstream.headers.get("etag")
      };
    });
    if (existing !== null) {
      sendJson(response, 409, { error: "The generated SMS task ID already exists; nothing was overwritten. Please submit again." });
      return;
    }
    if (!etag) {
      sendJson(response, 502, { error: "Firebase did not provide an ETag, so the task was not written." });
      return;
    }

    const writeResponse = await withDatabaseReadSlot(async () => {
      const upstream = await fetch(taskUrl, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "If-Match": etag
        },
        body: JSON.stringify(task),
        signal
      });
      const detail = await readUpstreamText(upstream, 65536);
      return { status: upstream.status, ok: upstream.ok, detail };
    });
    if (writeResponse.status === 412) {
      sendJson(response, 409, { error: "The SMS task key changed before writing; nothing was overwritten." });
      return;
    }
    if (!writeResponse.ok) {
      console.error(`Firebase SMS queue write failed (HTTP ${writeResponse.status}):`, writeResponse.detail.slice(0, 500));
      const throttled = writeResponse.status === 429;
      sendJson(response, throttled ? 503 : writeResponse.status, {
        error: throttled ? "Firebase is temporarily rate limiting requests. Retry shortly."
          : `Firebase rejected the SMS task (HTTP ${writeResponse.status}).`,
        ...(throttled ? { code: "UPSTREAM_UNAVAILABLE" } : {})
      }, throttled ? { "Retry-After": "1" } : {});
      return;
    }
    sendJson(response, 201, { id, deviceId, status: "pending" });
  } catch (error) {
    console.error("Could not queue SMS task:", error.message);
    const temporarilyUnavailable = error.status === 429 || error.status === 503;
    sendJson(response, temporarilyUnavailable ? 503 : 502, {
      error: temporarilyUnavailable
        ? "Firebase is temporarily busy. Retry shortly."
        : "Could not confirm the SMS task write. Check Send SMS records before retrying.",
      ...(temporarilyUnavailable ? { code: "UPSTREAM_UNAVAILABLE" } : {})
    }, temporarilyUnavailable ? { "Retry-After": String(Math.ceil((error.retryAfterMs || 1000) / 1000)) } : {});
  }
}

async function proxyOtpProvider(request, response) {
  let input;
  try {
    input = await readJsonBody(request, 8192);
  } catch (error) {
    sendJson(response, error.statusCode || 400, { error: error.message });
    return;
  }

  if (!input || typeof input !== "object" || Array.isArray(input)) {
    sendJson(response, 400, { error: "Provide an OTP provider request as a JSON object." });
    return;
  }
  if (typeof input.providerApiKey !== "string" || !input.providerApiKey.trim()) {
    sendJson(response, 400, { error: "Enter the OTP provider API key." });
    return;
  }
  const action = input.action;
  const supportedActions = new Set(["getCountries", "getServices"]);
  if (typeof action !== "string" || !supportedActions.has(action)) {
    sendJson(response, 400, { error: "Choose a supported OTP provider action." });
    return;
  }

  const parameters = new URLSearchParams({
    api_key: input.providerApiKey.trim(),
    action
  });
  const requiredByAction = {
    getNumber: ["service", "country"],
    getStatus: ["id"],
    setStatus: ["id", "status"],
    getCountries: [],
    getServices: []
  };
  for (const name of requiredByAction[action]) {
    if (typeof input[name] !== "string" || !input[name].trim()) {
      sendJson(response, 400, { error: `Provide a value for ${name}.` });
      return;
    }
    parameters.set(name, input[name].trim());
  }
  if (action === "getNumber") {
    for (const name of ["operator", "maxPrice"]) {
      if (input[name] !== undefined && input[name] !== "") {
        if (typeof input[name] !== "string" || !input[name].trim()) {
          sendJson(response, 400, { error: `Provide a valid value for ${name}.` });
          return;
        }
        parameters.set(name, input[name].trim());
      }
    }
    if (["6", "9"].includes(parameters.get("operator")) && !parameters.has("maxPrice")) {
      sendJson(response, 400, { error: "maxPrice is required when operator is 6 or 9." });
      return;
    }
  }
  if (action === "setStatus" && !["3", "8"].includes(parameters.get("status"))) {
    sendJson(response, 400, { error: "Use status 3 to retry or 8 to cancel." });
    return;
  }

  const endpoint = new URL("https://otpsell.com/stubs/handler_api.php");
  endpoint.search = parameters.toString();
  try {
    const result = await withProviderReadSlot(async () => {
      const upstream = await fetch(endpoint, {
        redirect: "error",
        signal: AbortSignal.timeout(15000)
      });
      return {
        status: upstream.status,
        contentType: upstream.headers.get("content-type") || "text/plain; charset=utf-8",
        body: await readUpstreamText(upstream, maximumProviderResponseBytes)
      };
    });
    response.writeHead(result.status, {
      "Content-Type": result.contentType,
      "Cache-Control": "no-store"
    });
    response.end(result.body);
  } catch (error) {
    console.error("OTP provider request failed.");
    sendJson(response, error.status === 503 ? 503 : 502, {
      error: error.status === 503 ? "The request queue is temporarily full. Retry shortly."
        : "Could not reach the OTP provider.",
      ...(error.status === 503 ? { code: "UPSTREAM_UNAVAILABLE" } : {})
    }, error.status === 503 ? { "Retry-After": "1" } : {});
  }
}

async function proxyFirebase(response, endpoint) {
  try {
    const result = await withDatabaseReadSlot(async () => {
      const upstream = await fetch(endpoint, { signal: AbortSignal.timeout(15000) });
      return { status: upstream.status, body: await readUpstreamText(upstream, maximumDatabaseJsonBytes) };
    });
    response.writeHead(result.status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    });
    response.end(result.body);
  } catch (error) {
    console.error("Firebase request failed:", error.message);
    const tooLarge = error.code === "RESPONSE_TOO_LARGE";
    const busy = error.status === 503;
    sendJson(response, busy ? 503 : 502, {
      error: tooLarge
        ? "Firebase response exceeded the 4 MB limit. Request a smaller data section."
        : busy ? "Firebase request capacity is temporarily full. Retry shortly."
          : "Could not reach the Firebase database.",
      ...(tooLarge ? { code: "UPSTREAM_RESPONSE_TOO_LARGE" }
        : busy ? { code: "UPSTREAM_UNAVAILABLE" } : {})
    }, busy ? { "Retry-After": "1" } : {});
  }
}

function refreshStockSummarySnapshot() {
  if (stockSummaryPending) return stockSummaryPending;
  stockSummaryPending = getRuntimeStore()
    .then((store) => store.call("stockSnapshot", { onlineTtl: activeClientsCacheTtlMs }))
    .then((value) => {
      const progress = value.inventoryProgress;
      const mappingPrefetch = { ...numberMappingPrefetchState };
      mappingPrefetch.total = value.databaseCount;
      mappingPrefetch.mappings = progress?.mappings || 0;
      // On another PM2 process the local prefetch state may be idle. Report
      // the shared progress row there, including failures that have not yet
      // produced durable database_checks records.
      if (mappingPrefetch.status === "idle") {
        if (progress?.prefetch) Object.assign(mappingPrefetch, progress.prefetch);
        else mappingPrefetch.completed = progress?.checkedDatabases || 0;
        mappingPrefetch.total = value.databaseCount;
        mappingPrefetch.discoveryTotal = value.databaseCount;
        mappingPrefetch.mappings = progress?.mappings || 0;
      }
      const { inventoryProgress, ...summary } = value;
      stockSummaryCache = { value: { ...summary, mappingPrefetch }, expiresAt: Date.now() + 3000 };
      return stockSummaryCache.value;
    })
    .finally(() => { stockSummaryPending = null; });
  return stockSummaryPending;
}

const databaseStockCacheTtlMs = 30000;

function refreshDatabaseStockSnapshot() {
  if (databaseStockSummaryPending) return databaseStockSummaryPending;
  databaseStockSummaryPending = getRuntimeStore()
    .then((store) => store.call("databaseStockSummary", { onlineTtl: activeClientsCacheTtlMs }))
    .then((databaseStock) => {
      databaseStockSummaryCache = {
        value: databaseStock,
        expiresAt: Date.now() + databaseStockCacheTtlMs
      };
      return databaseStock;
    })
    .finally(() => { databaseStockSummaryPending = null; });
  return databaseStockSummaryPending;
}

async function handleRequest(request, response) {
  const requestUrl = new URL(request.url, "http://localhost");
  if (requestUrl.pathname === "/api/auth/session") {
    if (request.method !== "GET") {
      response.writeHead(405, { Allow: "GET" });
      response.end("Method Not Allowed");
      return;
    }
    sendJson(response, 200, { authenticated: hasValidAdminSession(request) });
    return;
  }
  if (requestUrl.pathname === "/api/auth/login") {
    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "POST" });
      response.end("Method Not Allowed");
      return;
    }
    if (!isSameOriginRequest(request)) {
      sendJson(response, 403, { error: "Login requests must come from this dashboard." });
      return;
    }
    if (isLoginRateLimited(request)) {
      sendJson(response, 429, { error: "Too many login attempts. Try again later." });
      return;
    }
    let input;
    try {
      input = await readJsonBody(request, 4096);
    } catch (error) {
      sendJson(response, error.statusCode || 400, { error: error.message });
      return;
    }
    if (!input || typeof input.key !== "string" || !hasValidAdminKey(input.key)) {
      recordFailedLogin(request);
      sendJson(response, 401, { error: "The admin key is not valid." });
      return;
    }
    clearFailedLogins(request);
    const session = createAdminSession();
    sendJson(response, 200, { authenticated: true }, {
      "Set-Cookie": adminSessionCookie(
        request,
        session.token,
        session.expiresAt,
        adminSessionDurationSeconds
      )
    });
    return;
  }
  if (requestUrl.pathname === "/api/auth/logout") {
    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "POST" });
      response.end("Method Not Allowed");
      return;
    }
    if (!isSameOriginRequest(request)) {
      sendJson(response, 403, { error: "Logout requests must come from this dashboard." });
      return;
    }
    sendJson(response, 200, { authenticated: false }, {
      "Set-Cookie": adminSessionCookie(request, "", 0, 0)
    });
    return;
  }

  const isLocalOtpApi = requestUrl.pathname === "/stubs/handler_api.php";
  const isApiRequest = requestUrl.pathname.startsWith("/api/") || isLocalOtpApi;
  const requiresExplicitApiKey = isLocalOtpApi
    || requestUrl.pathname === "/api/otp-provider"
    || requestUrl.pathname === "/api/addDatabaseUrl"
    || requestUrl.pathname === "/api/rebuy"
    || requestUrl.pathname === "/api/health"
    || requestUrl.pathname === "/api/balance"
    || requestUrl.pathname === "/api/order-link"
    || requestUrl.pathname === "/api/webhook/status";
  const isOrderLinkApi = requestUrl.pathname === "/api/order-link";
  const isBulkDatabaseUrlApi = requestUrl.pathname === "/api/addDatabaseUrls";
  if (isApiRequest) {
    const authorized = isBulkDatabaseUrlApi
      ? hasValidApiKey(requestUrl) || (hasValidAdminSession(request) && isSameOriginRequest(request))
      : requiresExplicitApiKey
      ? hasValidApiKey(requestUrl)
      : hasValidAdminSession(request);
    if (!authorized) {
      sendJson(response, 401, {
        error: requiresExplicitApiKey ? "Provide one valid api_key query parameter." : "Admin login is required.",
        code: requiresExplicitApiKey ? "API_KEY_REQUIRED" : "AUTH_REQUIRED"
      });
      return;
    }
    if (!requiresExplicitApiKey
      && !["GET", "HEAD"].includes(request.method)
      && !isSameOriginRequest(request)) {
      sendJson(response, 403, { error: "Dashboard changes must come from this dashboard." });
      return;
    }
  }

  if (isOrderLinkApi) {
    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "POST" });
      response.end("Method Not Allowed");
      return;
    }
    let input;
    try { input = await readJsonBody(request, 4096); }
    catch (error) { sendJson(response, error.statusCode || 400, { error: error.message }); return; }
    if (!input || typeof input.local_order_id !== "string") {
      sendJson(response, 400, { error: "Provide local_order_id." });
      return;
    }
    try {
      const store = await getRuntimeStore();
      if (typeof input.external_order_id === "string") {
        const result = await store.call("setWebhookOrderId", {
          orderId: input.local_order_id.trim(), externalOrderId: input.external_order_id.trim()
        });
        if (!result.ok) {
          sendJson(response, result.code === "ORDER_NOT_FOUND" ? 404 : 409, { error: result.code, code: result.code });
          return;
        }
      } else if (input.retry === true) {
        const result = await store.call("requeueOrderWebhook", { orderId: input.local_order_id.trim() });
        if (!result.ok) {
          sendJson(response, result.code === "ORDER_NOT_FOUND" ? 404 : 409, { error: result.code, code: result.code });
          return;
        }
      } else {
        sendJson(response, 400, { error: "Provide external_order_id or retry: true." });
        return;
      }
      void deliverPendingOtpWebhooks().catch((error) => {
        console.error("Could not deliver linked OTP webhook:", error.message);
      });
      sendJson(response, 200, { linked: true, local_order_id: input.local_order_id.trim() });
    } catch (error) {
      console.error("Could not link provider order ID:", error.message);
      sendJson(response, 500, { error: "Could not link provider order ID." });
    }
    return;
  }
  if (requestUrl.pathname === "/api/webhook/status") {
    if (request.method !== "GET") { response.writeHead(405, { Allow: "GET" }); response.end("Method Not Allowed"); return; }
    try {
      const status = await (await getRuntimeStore()).call("otpWebhookStatus");
      sendJson(response, 200, { enabled: otpWebhookEnabled, configured: Boolean(otpWebhookUrl && otpWebhookSecret), worker: Boolean(otpWebhookTimer), ...status });
    } catch (error) { sendJson(response, 500, { error: "Could not read webhook status." }); }
    return;
  }

  const isLoginAsset = ["/login", "/login.html", "/login.js"].includes(requestUrl.pathname);
  if (isLoginAsset) {
    if (request.method !== "GET") {
      response.writeHead(405, { Allow: "GET" });
      response.end("Method Not Allowed");
      return;
    }
    if (hasValidAdminSession(request)) {
      response.writeHead(303, { Location: "/", "Cache-Control": "no-store" });
      response.end();
      return;
    }
  } else if (!isApiRequest && !hasValidAdminSession(request)) {
    response.writeHead(303, { Location: "/login", "Cache-Control": "no-store" });
    response.end();
    return;
  }

  if (["/api/health", "/api/balance"].includes(requestUrl.pathname)) {
    if (request.method !== "GET") {
      response.writeHead(405, { Allow: "GET" });
      response.end("Method Not Allowed");
      return;
    }
    sendJson(response, 200, requestUrl.pathname === "/api/health"
      ? { status: "ok" }
      : { balance: 1, mock: true });
    return;
  }
  if (isLocalOtpApi) {
    if (request.method !== "GET") {
      response.writeHead(405, { Allow: "GET" });
      response.end("Method Not Allowed");
      return;
    }
    await handleLocalOtpRequest(requestUrl, response);
    return;
  }
  if (requestUrl.pathname === "/api/stocks") {
    if (request.method !== "GET") {
      response.writeHead(405, { Allow: "GET" });
      response.end("Method Not Allowed");
      return;
    }
    try {
      if (stockSummaryCache?.value) {
        if (stockSummaryCache.expiresAt <= Date.now()) {
          void refreshStockSummarySnapshot().catch((error) => {
            console.warn("Stock snapshot refresh failed:", error.code || error.name || "storage error");
          });
        }
        sendJson(response, 200, { ...stockSummaryCache.value,
          stale: stockSummaryCache.expiresAt <= Date.now() });
      } else {
        sendJson(response, 200, { ...await refreshStockSummarySnapshot(), stale: false });
      }
    } catch (error) {
      console.warn("Initial stock snapshot failed:", error.code || error.name || "storage error");
      sendJson(response, 503, { error: "Stock totals are temporarily unavailable.", code: "STOCK_READ_FAILED" }, { "Retry-After": "3" });
    }
    return;
  }
  if (requestUrl.pathname === "/api/recent-orders") {
    if (request.method !== "GET") {
      response.writeHead(405, { Allow: "GET" });
      response.end("Method Not Allowed");
      return;
    }
    // Saved data only; no Firebase scans are triggered by this endpoint.
    try {
      const params = requestUrl.searchParams;
      const options = {
        limit: Math.min(2000, Math.max(1, Number(params.get("limit")) || 6)),
        search: (params.get("search") || "").trim().slice(0, 200), status: params.get("status") || "",
        from: params.has("from") ? Number(params.get("from")) : null,
        to: params.has("to") ? Number(params.get("to")) : null,
        before: params.has("before") ? JSON.parse(params.get("before")) : null
      };
      if ((options.from !== null && !Number.isFinite(options.from))
        || (options.to !== null && !Number.isFinite(options.to))
        || (options.before && (!Number.isFinite(options.before.createdAt) || typeof options.before.orderId !== "string"))) {
        sendJson(response, 400, { error: "Invalid order range or cursor." }); return;
      }
      const savedFeed = params.get("source") === "saved";
      const key = JSON.stringify([savedFeed, options]);
      if (recentOrdersCache?.key === key && recentOrdersCache.expiresAt > Date.now()) {
        sendJson(response, 200, recentOrdersCache.value); return;
      }
      const store = await getRuntimeStore();
      const value = savedFeed ? await store.call("latestMessages") : await store.call("getRecentOrders", options);
      recentOrdersCache = { key, value, expiresAt: Date.now() + recentOrdersCacheTtlMs };
      sendJson(response, 200, value);
    } catch (error) {
      console.error("Could not read recent orders:", error.message);
      sendJson(response, 500, { error: "Could not read recent orders." });
    }
    return;
  }
  if (requestUrl.pathname === "/api/stocks/databases") {
    if (request.method !== "GET") {
      response.writeHead(405, { Allow: "GET" });
      response.end("Method Not Allowed");
      return;
    }
    const current = databaseStockSummaryCache;
    if (current?.value) {
      if (current.expiresAt <= Date.now()) {
        void refreshDatabaseStockSnapshot().catch((error) => {
          console.warn("Database stock breakdown refresh failed:", error.code || error.name || "storage error");
        });
      }
      sendJson(response, 200, {
        databaseStock: current.value,
        stale: current.expiresAt <= Date.now(),
        refreshing: Boolean(databaseStockSummaryPending)
      });
      return;
    }
    void refreshDatabaseStockSnapshot().catch((error) => {
      console.warn("Initial database stock breakdown failed:", error.code || error.name || "storage error");
    });
    sendJson(response, 200, { databaseStock: null, stale: true, refreshing: true });
    return;
  }
  if (requestUrl.pathname === "/api/stocks/check") {
    if (request.method === "GET") {
      sendJson(response, 200, manualInventoryCheckState);
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "GET, POST" });
      response.end("Method Not Allowed");
      return;
    }
    if (!manualInventoryCheckPromise) void startManualInventoryCheck();
    sendJson(response, 202, manualInventoryCheckState);
    return;
  }
  if (requestUrl.pathname === "/api/stocks/remove-failed") {
    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "POST" });
      response.end("Method Not Allowed");
      return;
    }
    if (manualInventoryCheckState.status === "running") {
      sendJson(response, 409, { error: "Wait for the all-database fresh check to finish.", code: "CHECK_IN_PROGRESS" });
      return;
    }
    if (!["complete", "partial"].includes(manualInventoryCheckState.status)) {
      sendJson(response, 409, { error: "Run an all-database fresh check before removing failed databases.", code: "CHECK_REQUIRED" });
      return;
    }
    let input;
    try {
      input = await readJsonBody(request, maximumRotationRequestBytes);
    } catch (error) {
      sendJson(response, error.statusCode || 400, { error: error.message });
      return;
    }
    if (!input || (input.databaseUrls !== undefined
      && (!Array.isArray(input.databaseUrls) || input.databaseUrls.length > 1000))) {
      sendJson(response, 400, { error: "Provide a valid failed databaseUrls list, or omit it to remove all latest check failures." });
      return;
    }
    const failed = new Set(manualInventoryCheckState.failures.map((item) => item.database));
    const requested = new Set();
    const invalid = [];
    for (const value of input.databaseUrls ?? failed) {
      if (typeof value !== "string") {
        invalid.push(String(value));
        continue;
      }
      try {
        const normalized = normalizeDatabaseUrl(value.trim());
        if (failed.has(normalized)) requested.add(normalized);
        else invalid.push(normalized);
      } catch {
        invalid.push(value.trim());
      }
    }
    if (!requested.size) {
      sendJson(response, 400, { error: "None of the supplied URLs failed in the latest stale check.", invalid });
      return;
    }
    try {
      const result = await withRotationLock(async () => {
        const state = await readRotationMetadata();
        const current = new Set(state.databaseUrls);
        const removable = [...requested].filter((url) => current.has(url));
        if (state.databaseUrls.length - removable.length < 1) {
          const error = new Error("At least one database must remain in rotation.");
          error.statusCode = 409;
          throw error;
        }
        state.databaseUrls = state.databaseUrls.filter((url) => !requested.has(url));
        await saveRotationMetadata(state);
        return { removed: removable, remaining: state.databaseUrls };
      });
      manualInventoryCheckState = {
        ...manualInventoryCheckState, removalHandled: true, removed: result.removed
      };
      sendJson(response, 200, { ...result, skipped: invalid });
    } catch (error) {
      sendJson(response, error.statusCode || 500, { error: error.message || "Could not remove failed databases." });
    }
    return;
  }
  if (requestUrl.pathname === "/api/rotation/device-stats") {
    if (request.method === "GET") {
      sendJson(response, 200, deviceStatsJob || { status: "idle" });
      return;
    }
    if (request.method === "POST") {
      if (!deviceStatsJob || deviceStatsJob.status !== "running") {
        const jobId = randomBytes(12).toString("hex");
        const previousResult = deviceStatsJob?.result || deviceStatsJob?.previousResult || null;
        deviceStatsJob = { id: jobId, status: "running", startedAt: Date.now(), previousResult };
        setImmediate(() => { void runRotatingDeviceStatsJob(jobId); });
      }
      sendJson(response, 202, deviceStatsJob);
      return;
    }
    if (request.method !== "GET" && request.method !== "POST") {
      response.writeHead(405, { Allow: "GET, POST" });
      response.end("Method Not Allowed");
      return;
    }
    return;
  }
  if (requestUrl.pathname === "/api/addDatabaseUrl") {
    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "POST" });
      response.end("Method Not Allowed");
      return;
    }
    let input;
    try {
      input = await readJsonBody(request, 4096);
    } catch (error) {
      sendJson(response, error.statusCode || 400, { error: error.message });
      return;
    }
    if (!input || typeof input.databaseUrl !== "string") {
      sendJson(response, 400, { error: "Provide one Firebase databaseUrl." });
      return;
    }
    try {
      const database = input.databaseUrl.trim();
      if (!database || database.length > 2048) {
        throw new Error("The Firebase databaseUrl is empty or too long.");
      }
      const normalized = normalizeDatabaseUrl(database);
      const ping = await pingDatabaseUrl(normalized);
      if (!ping.ok) {
        sendJson(response, 502, { error: ping.reason, databaseUrl: normalized });
        return;
      }
      const result = await withRotationLock(async () => {
        const state = await readRotationMetadata();
        const alreadyExists = state.databaseUrls.includes(normalized);
        if (!alreadyExists) {
          state.databaseUrls.push(normalized);
          await saveRotationMetadata(state);
        }
        return {
          databaseUrl: normalized,
          added: !alreadyExists,
          databaseUrls: state.databaseUrls
        };
      });
      sendJson(response, 200, result);
    } catch (error) {
      sendJson(response, 400, { error: error.message });
    }
    return;
  }
  if (requestUrl.pathname === "/api/rebuy") {
    if (request.method !== "GET" && request.method !== "POST") {
      response.writeHead(405, { Allow: "GET, POST" });
      response.end("Method Not Allowed");
      return;
    }
    let input;
    if (request.method === "POST") {
      try {
        input = await readJsonBody(request, 8192);
      } catch (error) {
        sendJson(response, error.statusCode || 400, { error: error.message });
        return;
      }
    }
    const suppliedIds = request.method === "GET"
      ? requestUrl.searchParams.getAll("id")
      : typeof input?.id === "string" ? [input.id] : [];
    if (suppliedIds.length !== 1 || !/^[a-f0-9]{24}$/.test(suppliedIds[0].trim())) {
      sendJson(response, 400, { success: false, error: "Provide one valid id (the old order ID)." });
      return;
    }
    const result = await performRebuy(suppliedIds[0].trim());
    sendJson(response, 200, result);
    return;
  }
  if (requestUrl.pathname === "/api/addDatabaseUrls") {
    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "POST" });
      response.end("Method Not Allowed");
      return;
    }
    let input;
    try {
      input = await readJsonBody(request, maximumDatabaseBatchRequestBytes);
    } catch (error) {
      sendJson(response, error.statusCode || 400, { error: error.message });
      return;
    }
    if (!input || !Array.isArray(input.databaseUrls) || input.databaseUrls.length > 1000) {
      sendJson(response, 400, { error: "Provide up to 1,000 Firebase databaseUrls." });
      return;
    }
    const results = new Array(input.databaseUrls.length);
    const unique = new Map();
    for (let index = 0; index < input.databaseUrls.length; index += 1) {
      const value = input.databaseUrls[index];
      if (typeof value !== "string" || !value.trim() || value.trim().length > 2048) {
        results[index] = { url: typeof value === "string" ? value : "", status: "error", reason: "Invalid database URL." };
        continue;
      }
      try {
        const url = normalizeDatabaseUrl(value.trim());
        if (unique.has(url)) {
          results[index] = { url, status: "duplicate", reason: "Duplicate in request." };
        } else {
          unique.set(url, index);
        }
      } catch (error) {
        results[index] = { url: value.trim(), status: "error", reason: error.message };
      }
    }
    let existing;
    try {
      existing = await withRotationLock(async () => new Set((await readRotationMetadata()).databaseUrls));
    } catch (error) {
      sendJson(response, 500, { error: "Could not read database rotation settings." });
      return;
    }
    const candidates = [...unique.keys()].filter((url) => {
      const index = unique.get(url);
      if (existing.has(url)) {
        results[index] = { url, status: "duplicate", reason: "Already in rotation." };
        return false;
      }
      return true;
    });
    const checks = await Promise.all(candidates.map(async (url) => ({ url, ...(await pingDatabaseUrl(url)) })));
    const accepted = new Set();
    for (const check of checks) {
      const index = unique.get(check.url);
      if (check.ok) {
        accepted.add(check.url);
        results[index] = { url: check.url, status: "checked" };
      } else {
        results[index] = { url: check.url, status: "error", reason: check.reason };
      }
    }
    let added = 0;
    try {
      await withRotationLock(async () => {
        const state = await readRotationMetadata();
        const current = new Set(state.databaseUrls);
        for (const url of accepted) {
          const index = unique.get(url);
          if (current.has(url)) {
            results[index] = { url, status: "duplicate", reason: "Already in rotation." };
          } else {
            state.databaseUrls.push(url);
            current.add(url);
            results[index] = { url, status: "added" };
            added += 1;
          }
        }
        if (added) await saveRotationMetadata(state);
      });
    } catch (error) {
      sendJson(response, 500, { error: "Could not update database rotation settings." });
      return;
    }
    const counts = results.reduce((summary, result) => {
      summary[result?.status || "error"] = (summary[result?.status || "error"] || 0) + 1;
      return summary;
    }, {});
    sendJson(response, 200, { added, counts, results });
    return;
  }
  if (requestUrl.pathname === "/api/rotation") {
    if (request.method === "GET") {
      if (rotationSettingsCache && rotationSettingsCache.expiresAt > Date.now()) {
        sendJson(response, 200, rotationSettingsCache.value);
        return;
      }
      try {
        const state = await withRotationLock(readRotationMetadata);
        const value = {
          initialized: state.initialized,
          databaseUrls: state.databaseUrls
        };
        rotationSettingsCache = { value, expiresAt: Date.now() + recentOrdersCacheTtlMs };
        sendJson(response, 200, value);
      } catch (error) {
        console.error("Could not read database rotation settings:", error.message);
        sendJson(response, 500, { error: "Could not read database rotation settings." });
      }
      return;
    }
    if (request.method === "PUT") {
      let input;
      try {
        input = await readJsonBody(request, maximumRotationRequestBytes);
      } catch (error) {
        sendJson(response, error.statusCode || 400, { error: error.message });
        return;
      }
      let validated;
      try {
        const current = await readRotationMetadata();
        validated = await validateAndPingRotatingDatabases(input && input.databaseUrls, current.databaseUrls);
      } catch (error) {
        sendJson(response, 400, { error: error.message });
        return;
      }
      if (validated.databaseUrls.length === 0) {
        sendJson(response, 400, {
          error: "No valid Firebase database URLs were provided; the saved rotation was not changed.",
          removed: validated.removed
        });
        return;
      }
      try {
        await withRotationLock(async () => {
          const state = await readRotationMetadata();
          state.initialized = true;
          state.databaseUrls = validated.databaseUrls;
          await saveRotationMetadata(state);
        });
        sendJson(response, 200, {
          initialized: true,
          databaseUrls: validated.databaseUrls,
          removed: validated.removed,
          deferred: validated.deferred
        });
      } catch (error) {
        console.error("Could not save database rotation settings:", error.message);
        sendJson(response, 500, { error: "Could not save database rotation settings." });
      }
      return;
    }
    response.writeHead(405, { Allow: "GET, PUT" });
    response.end("Method Not Allowed");
    return;
  }
  if (requestUrl.pathname === "/api/services") {
    if (request.method === "GET") {
      try {
        sendJson(response, 200, await readConfiguredServices());
      } catch (error) {
        console.error("Could not read configured services:", error.message);
        sendJson(response, 500, { error: "Could not read configured services." });
      }
      return;
    }
    if (request.method === "PUT") {
      let input;
      try {
        input = await readJsonBody(request, maximumServicesRequestBytes);
      } catch (error) {
        sendJson(response, error.statusCode || 400, { error: error.message });
        return;
      }
      const services = input && typeof input === "object" && !Array.isArray(input)
        ? normalizeConfiguredServices(input.services)
        : null;
      const validationError = input && typeof input === "object" && !Array.isArray(input)
        ? validateServiceList(services)
        : "Provide a services object.";
      if (validationError) {
        sendJson(response, 400, { error: validationError });
        return;
      }
      try {
        await saveConfiguredServices(services);
        sendJson(response, 200, { initialized: true, services });
      } catch (error) {
        console.error("Could not save configured services:", error.message);
        sendJson(response, 500, { error: "Could not save configured services." });
      }
      return;
    }
    response.writeHead(405, { Allow: "GET, PUT" });
    response.end("Method Not Allowed");
    return;
  }
  if (requestUrl.pathname === "/api/services/import-sms-formats") {
    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "POST" });
      response.end("Method Not Allowed");
      return;
    }
    try {
      const configured = await readConfiguredServices();
      const source = JSON.parse(await readFile(smsFormatsDataPath, "utf8"));
      if (!Array.isArray(source)) throw new Error("The SMS formats file must contain an array.");
      const imported = mergeSmsFormats(configured.services, source);
      const validationError = validateServiceList(imported.services);
      if (validationError) throw new Error(`Imported services are invalid: ${validationError}`);
      if (imported.addedServices > 0 || imported.addedTemplates > 0) {
        await saveConfiguredServices(imported.services);
      }
      sendJson(response, 200, {
        initialized: true,
        sourceServices: source.length,
        sourceFormats: source.reduce((total, entry) =>
          total + (Array.isArray(entry?.formats) ? entry.formats.length : 0), 0),
        ...imported
      });
    } catch (error) {
      console.error("Could not import SMS formats:", error.message);
      sendJson(response, 500, { error: "Could not import SMS formats." });
    }
    return;
  }
  if (request.method === "POST" && requestUrl.pathname === "/api/send-sms") {
    await queueSms(request, response);
    return;
  }
  if (request.method === "POST" && requestUrl.pathname === "/api/otp-provider") {
    await proxyOtpProvider(request, response);
    return;
  }
  if (request.method !== "GET") {
    response.writeHead(405, { Allow: "GET" });
    response.end("Method Not Allowed");
    return;
  }

  const staticAssets = {
    "/login": { path: path.join(__dirname, "login.html"), contentType: "text/html; charset=utf-8" },
    "/login.html": { path: path.join(__dirname, "login.html"), contentType: "text/html; charset=utf-8" },
    "/login.js": { path: path.join(__dirname, "login.js"), contentType: "text/javascript; charset=utf-8" },
    "/": { path: dashboardPath, contentType: "text/html; charset=utf-8" },
    "/index.js": { path: clientScriptPath, contentType: "text/javascript; charset=utf-8" },
    "/active-devices": { path: activeDevicesPath, contentType: "text/html; charset=utf-8" },
    "/active-devices.html": { path: activeDevicesPath, contentType: "text/html; charset=utf-8" },
    "/active-devices.js": { path: activeDevicesScriptPath, contentType: "text/javascript; charset=utf-8" },
    "/services": { path: servicesPath, contentType: "text/html; charset=utf-8" },
    "/services.html": { path: servicesPath, contentType: "text/html; charset=utf-8" },
    "/services.js": { path: servicesScriptPath, contentType: "text/javascript; charset=utf-8" },
    "/rotation": { path: rotationPath, contentType: "text/html; charset=utf-8" },
    "/rotation.html": { path: rotationPath, contentType: "text/html; charset=utf-8" },
    "/rotation.js": { path: rotationScriptPath, contentType: "text/javascript; charset=utf-8" },
    "/stocks": { path: stocksPath, contentType: "text/html; charset=utf-8" },
    "/stocks.html": { path: stocksPath, contentType: "text/html; charset=utf-8" },
    "/stocks.js": { path: stocksScriptPath, contentType: "text/javascript; charset=utf-8" },
    "/service-messages": { path: serviceMessagesPath, contentType: "text/html; charset=utf-8" },
    "/service-messages.html": { path: serviceMessagesPath, contentType: "text/html; charset=utf-8" },
    "/service-messages.js": { path: serviceMessagesScriptPath, contentType: "text/javascript; charset=utf-8" },
    "/service-matching.js": { path: serviceMatchingScriptPath, contentType: "text/javascript; charset=utf-8" },
    "/recent-orders": { path: recentOrdersPath, contentType: "text/html; charset=utf-8" },
    "/recent-orders.html": { path: recentOrdersPath, contentType: "text/html; charset=utf-8" },
    "/recent-orders.js": { path: recentOrdersScriptPath, contentType: "text/javascript; charset=utf-8" },
    "/api-client.js": { path: apiClientScriptPath, contentType: "text/javascript; charset=utf-8" },
    "/api-docs": { path: apiDocsPath, contentType: "text/html; charset=utf-8" },
    "/api-docs.html": { path: apiDocsPath, contentType: "text/html; charset=utf-8" }
  };
  const asset = staticAssets[requestUrl.pathname];
  if (asset) {
    try {
      const content = await readFile(asset.path);
      const acceptsGzip = /(?:^|,|\s)gzip(?:\s|,|$)/i.test(request.headers["accept-encoding"] || "");
      if (!acceptsGzip) {
        response.writeHead(200, {
          "Content-Type": asset.contentType,
          "Cache-Control": "no-store"
        });
        response.end(content);
        return;
      }
      const compressed = getCompressedStaticAsset(asset.path, content);
      response.writeHead(200, {
        "Content-Type": asset.contentType,
        "Content-Encoding": "gzip",
        "Vary": "Accept-Encoding",
        "Cache-Control": "no-store"
      });
      response.end(compressed);
    } catch (error) {
      console.error("Could not read dashboard asset:", error.message);
      sendJson(response, 500, { error: "Could not load a dashboard asset." });
    }
    return;
  }

  if (requestUrl.pathname === "/api/config") {
    sendJson(response, 200, { databaseUrl });
    return;
  }

  if (requestUrl.pathname === "/api/sections") {
    const requestedDatabase = getRequestedDatabaseUrl(requestUrl, response);
    if (!requestedDatabase) return;
    await proxyFirebase(response, `${requestedDatabase}/.json?shallow=true`);
    return;
  }

  if (requestUrl.pathname === "/api/data") {
    const sections = requestUrl.searchParams.getAll("section");
    const section = sections[0];
    const shallowValues = requestUrl.searchParams.getAll("shallow");
    if (sections.length !== 1 || !isValidDatabaseKey(section)
      || shallowValues.length > 1 || (shallowValues.length === 1 && shallowValues[0] !== "true")) {
      sendJson(response, 400, { error: "Provide one valid top-level section name and, optionally, shallow=true." });
      return;
    }

    const requestedDatabase = getRequestedDatabaseUrl(requestUrl, response);
    if (!requestedDatabase) return;
    const shallowQuery = shallowValues.length === 1 ? "?shallow=true" : "";
    await proxyFirebase(response, `${requestedDatabase}/${encodeURIComponent(section)}.json${shallowQuery}`);
    return;
  }

  if (requestUrl.pathname === "/api/device-record") {
    const recordKeys = requestUrl.searchParams.getAll("recordKey");
    const recordKey = recordKeys[0];
    if (recordKeys.length !== 1 || !isValidDatabaseKey(recordKey)) {
      sendJson(response, 400, { error: "Provide one valid Firebase record key." });
      return;
    }

    const requestedDatabase = getRequestedDatabaseUrl(requestUrl, response);
    if (!requestedDatabase) return;
    await proxyFirebase(response, `${requestedDatabase}/devices/${encodeURIComponent(recordKey)}.json`);
    return;
  }

  if (requestUrl.pathname === "/api/device-messages") {
    const deviceIds = requestUrl.searchParams.getAll("deviceId");
    const deviceId = deviceIds[0];
    if (deviceIds.length !== 1 || !isValidDatabaseKey(deviceId)) {
      sendJson(response, 400, { error: "Provide one valid device ID." });
      return;
    }

    const requestedDatabase = getRequestedDatabaseUrl(requestUrl, response);
    if (!requestedDatabase) return;
    await proxyFirebase(response, `${requestedDatabase}/messages/${encodeURIComponent(deviceId)}.json`);
    return;
  }

  response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  response.end("Not Found");
}

const server = createServer((request, response) => {
  handleRequest(request, response).catch((error) => {
    console.error("Request failed:", error.message);
    if (!response.headersSent) {
      sendJson(response, 500, { error: "The dashboard server could not complete the request." });
    } else {
      response.destroy();
    }
  });
});

initializeOrderExpirationTimers().catch((error) => {
  console.error("Could not initialize automatic number cancellations:", error.message);
});

server.listen(port, host, () => {
  console.log(`Firebase Data Dashboard is listening on ${host}:${port}`);
});





