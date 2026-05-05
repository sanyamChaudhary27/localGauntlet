const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { URL } = require("url");

const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, "public");
const DATA_DIR = path.join(ROOT_DIR, ".workbench");
const STATE_FILE = path.join(DATA_DIR, "state.json");
const VAULT_FILE = path.join(DATA_DIR, "vault.json");

const env = readEnvFile(path.join(ROOT_DIR, ".env"));
const PORT = Number(env.WORKBENCH_PORT || process.env.WORKBENCH_PORT || 8787);
const HOST = env.WORKBENCH_BIND || process.env.WORKBENCH_BIND || "127.0.0.1";
const APP_TITLE = env.WORKBENCH_TITLE || "LocalGauntlet Workbench";
const OPENROUTER_REFERER = env.OPENROUTER_REFERER || `http://${HOST}:${PORT}`;
const UPSTREAM_TIMEOUT_MS = Number(env.WORKBENCH_UPSTREAM_TIMEOUT_MS || process.env.WORKBENCH_UPSTREAM_TIMEOUT_MS || 45000);
const MOCK_UPSTREAM = (env.WORKBENCH_MOCK_UPSTREAM || process.env.WORKBENCH_MOCK_UPSTREAM || "") === "1";
const MOCK_RESPONSE = env.WORKBENCH_MOCK_RESPONSE || process.env.WORKBENCH_MOCK_RESPONSE || "gateway-ok";
const ENV_SECRETS = loadEnvSecrets(env);

ensureDir(DATA_DIR);
ensureDir(PUBLIC_DIR);

let state = loadState();
let vaultSession = null;
let vaultCache = defaultVaultData();

const server = http.createServer(async (req, res) => {
  setCorsHeaders(res);

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  try {
    const url = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`);
    const route = url.pathname;

    if (req.method === "GET" && route === "/healthz") {
      return sendJson(res, 200, { ok: true, locked: !isVaultUnlocked(), now: new Date().toISOString() });
    }

    if (req.method === "GET" && route === "/api/bootstrap") {
      return sendJson(res, 200, bootstrapPayload());
    }

    if (req.method === "POST" && route === "/api/vault/unlock") {
      const body = await readJson(req);
      return handleVaultUnlock(res, body);
    }

    if (req.method === "POST" && route === "/api/vault/lock") {
      vaultSession = null;
      vaultCache = defaultVaultData();
      return sendJson(res, 200, bootstrapPayload());
    }

    if (req.method === "POST" && route === "/api/config") {
      const body = await readJson(req);
      state.config = sanitizeConfig(body.config || {});
      saveState();
      return sendJson(res, 200, bootstrapPayload());
    }

    if (req.method === "POST" && route === "/api/secrets/openrouter") {
      requireUnlocked();
      const body = await readJson(req);
      upsertOpenRouterKey(body);
      persistVault();
      return sendJson(res, 200, bootstrapPayload());
    }

    if (req.method === "DELETE" && route === "/api/secrets/openrouter") {
      requireUnlocked();
      const id = url.searchParams.get("id");
      vaultCache.openrouter.keys = vaultCache.openrouter.keys.filter((item) => item.id !== id);
      persistVault();
      return sendJson(res, 200, bootstrapPayload());
    }

    if (req.method === "POST" && route === "/api/secrets/provider") {
      requireUnlocked();
      const body = await readJson(req);
      upsertProviderSecret(body);
      persistVault();
      return sendJson(res, 200, bootstrapPayload());
    }

    if (req.method === "POST" && route === "/api/router/preview") {
      const body = await readJson(req);
      const preview = buildRoutePreview(body);
      return sendJson(res, 200, preview);
    }

    if (req.method === "POST" && route === "/api/probe") {
      const body = await readJson(req);
      const result = await handleProbe(body);
      return sendJson(res, 200, result);
    }

    if (req.method === "POST" && route === "/v1/messages") {
      const body = await readJson(req);
      return await handleAnthropicMessages(req, res, body);
    }

    if (req.method === "POST" && route === "/v1/messages/count_tokens") {
      const body = await readJson(req);
      return sendJson(res, 200, {
        input_tokens: estimateAnthropicInputTokens(body)
      });
    }

    if (req.method === "GET" && route === "/v1/models") {
      return sendJson(res, 200, {
        object: "list",
        data: listGatewayModels().map((item) => ({
          id: item.id,
          object: "model",
          created: 0,
          owned_by: item.ownedBy
        }))
      });
    }

    if (req.method === "POST" && route === "/v1/chat/completions") {
      const body = await readJson(req);
      return await handleOpenAIChat(req, res, body);
    }

    if (req.method === "GET" && route === "/api/tags") {
      return sendJson(res, 200, {
        models: listGatewayModels().map((item) => ({
          name: item.id,
          model: item.id,
          size: 0,
          digest: crypto.createHash("sha1").update(item.id).digest("hex"),
          modified_at: new Date().toISOString()
        }))
      });
    }

    if (req.method === "POST" && route === "/api/chat") {
      const body = await readJson(req);
      return await handleOllamaChat(req, res, body);
    }

    if (req.method === "GET" && (route === "/" || route.startsWith("/assets/") || route.endsWith(".css") || route.endsWith(".js"))) {
      return serveStatic(res, route === "/" ? "/index.html" : route);
    }

    sendJson(res, 404, { error: { message: "Route not found." } });
  } catch (error) {
    const status = error.statusCode || 500;
    sendJson(res, status, {
      error: {
        message: error.expose ? error.message : "Unexpected server error.",
        details: error.expose ? error.details || null : null
      }
    });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`${APP_TITLE} running at http://${HOST}:${PORT}`);
});

function readEnvFile(filePath) {
  if (!fs.existsSync(filePath)) {
    return {};
  }

  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  const result = {};

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) {
      continue;
    }
    const eq = line.indexOf("=");
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }

  return result;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function loadState() {
  const base = defaultState();
  if (!fs.existsSync(STATE_FILE)) {
    fs.writeFileSync(STATE_FILE, JSON.stringify(base, null, 2));
    return base;
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    return normalizeState(parsed);
  } catch {
    return base;
  }
}

function saveState() {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function defaultState() {
  return {
    config: sanitizeConfig({}),
    analytics: {
      requests: []
    },
    keyStats: {}
  };
}

function normalizeState(value) {
  const base = defaultState();
  return {
    config: sanitizeConfig(value.config || base.config),
    analytics: {
      requests: Array.isArray(value.analytics?.requests) ? value.analytics.requests.slice(0, 120) : []
    },
    keyStats: typeof value.keyStats === "object" && value.keyStats ? value.keyStats : {}
  };
}

function defaultVaultData() {
  return {
    openrouter: {
      keys: []
    },
    nvidia: {
      apiKey: "",
      maxDailyRequests: 60,
      note: ""
    },
    ollama: {
      apiKey: "",
      maxDailyRequests: 0,
      note: ""
    },
    customOpenAI: {
      apiKey: "",
      maxDailyRequests: 0,
      note: ""
    }
  };
}

function loadEnvSecrets(source) {
  const openrouterKeys = [];

  for (let index = 1; index <= 12; index += 1) {
    const apiKey = source[`OPENROUTER_KEY_${index}`];
    if (typeof apiKey === "string" && apiKey.trim()) {
      openrouterKeys.push({
        id: `env-openrouter-${index}`,
        label: `Env OpenRouter ${index}`,
        apiKey: apiKey.trim(),
        maxDailyRequests: clampNumber(source[`OPENROUTER_KEY_${index}_DAILY_CAP`], 0, 100000, 0),
        enabled: source[`OPENROUTER_KEY_${index}_ENABLED`] !== "false",
        note: source[`OPENROUTER_KEY_${index}_NOTE`] || "Loaded from .env"
      });
    }
  }

  return {
    openrouter: {
      keys: openrouterKeys
    },
    nvidia: {
      apiKey: typeof source.NVIDIA_NIM_KEY === "string" ? source.NVIDIA_NIM_KEY.trim() : "",
      maxDailyRequests: clampNumber(source.NVIDIA_NIM_DAILY_CAP, 0, 100000, 0),
      note: source.NVIDIA_NIM_NOTE || "Loaded from .env"
    },
    ollama: {
      apiKey: typeof source.OLLAMA_API_KEY === "string" ? source.OLLAMA_API_KEY.trim() : "",
      maxDailyRequests: clampNumber(source.OLLAMA_DAILY_CAP, 0, 100000, 0),
      note: source.OLLAMA_NOTE || "Loaded from .env"
    },
    customOpenAI: {
      apiKey: typeof source.CUSTOM_OPENAI_API_KEY === "string" ? source.CUSTOM_OPENAI_API_KEY.trim() : "",
      maxDailyRequests: clampNumber(source.CUSTOM_OPENAI_DAILY_CAP, 0, 100000, 0),
      note: source.CUSTOM_OPENAI_NOTE || "Loaded from .env"
    }
  };
}

function sanitizeConfig(candidate) {
  const defaults = {
    activeProfile: "auto",
    manualModel: "",
    defaultTask: "coding",
    providers: {
      openrouter: {
        enabled: true,
        kind: "openai",
        baseUrl: "https://openrouter.ai/api/v1",
        models: [
          {
            id: "z-ai/glm-4.5-air:free",
            enabled: true,
            quality: 84,
            speed: 92,
            tags: ["coding", "reasoning", "free"]
          },
          {
            id: "minimax/minimax-m2.5:free",
            enabled: true,
            quality: 80,
            speed: 89,
            tags: ["chat", "analysis", "free"]
          }
        ]
      },
      nvidia: {
        enabled: true,
        kind: "openai",
        baseUrl: "https://integrate.api.nvidia.com/v1",
        models: [
          {
            id: "z-ai/glm-5.1",
            enabled: true,
            quality: 99,
            speed: 88,
            priority: 18,
            tags: ["chat", "coding", "reasoning", "analysis"]
          },
          {
            id: "moonshotai/kimi-k2-thinking",
            enabled: true,
            quality: 95,
            speed: 65,
            priority: 0,
            tags: ["reasoning", "analysis", "coding"]
          }
        ]
      },
      ollama: {
        enabled: true,
        kind: "ollama",
        baseUrl: "http://127.0.0.1:11434",
        models: [
          {
            id: "qwen2.5-coder:7b",
            enabled: false,
            quality: 72,
            speed: 85,
            tags: ["coding", "local"]
          }
        ]
      },
      customOpenAI: {
        enabled: false,
        kind: "openai",
        baseUrl: "",
        models: []
      }
    }
  };

  const config = {
    activeProfile: safeChoice(candidate.activeProfile, ["auto", "fastest", "quality", "saver", "manual"], defaults.activeProfile),
    manualModel: typeof candidate.manualModel === "string" ? candidate.manualModel.trim() : defaults.manualModel,
    defaultTask: safeChoice(candidate.defaultTask, ["chat", "coding", "reasoning", "analysis"], defaults.defaultTask),
    providers: {}
  };

  for (const providerId of Object.keys(defaults.providers)) {
    const fallback = defaults.providers[providerId];
    const source = candidate.providers?.[providerId] || {};
    const sourceModels = Array.isArray(source.models) ? source.models : [];
    config.providers[providerId] = {
      enabled: source.enabled !== undefined ? Boolean(source.enabled) : fallback.enabled,
      kind: fallback.kind,
      baseUrl: typeof source.baseUrl === "string" && source.baseUrl.trim() ? source.baseUrl.trim() : fallback.baseUrl,
      models: normalizeModelList(mergeModelLists(fallback.models, sourceModels))
    };
  }

  return config;
}

function mergeModelLists(defaultModels, userModels) {
  const merged = [];
  const userById = new Map(userModels.map((item) => [item?.id, item]).filter(([id]) => typeof id === "string" && id.trim()));

  for (const defaultModel of defaultModels) {
    const userModel = userById.get(defaultModel.id);
    merged.push(userModel ? { ...defaultModel, ...userModel } : defaultModel);
    userById.delete(defaultModel.id);
  }

  for (const userModel of userById.values()) {
    merged.push(userModel);
  }

  return merged;
}

function normalizeModelList(input) {
  const seen = new Set();
  const result = [];

  for (const item of input) {
    if (!item || typeof item.id !== "string" || !item.id.trim()) {
      continue;
    }

    const id = item.id.trim();
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);

    result.push({
      id,
      enabled: item.enabled !== undefined ? Boolean(item.enabled) : true,
      quality: clampNumber(item.quality, 1, 100, 75),
      speed: clampNumber(item.speed, 1, 100, 75),
      priority: clampNumber(item.priority, -50, 50, 0),
      tags: normalizeTags(item.tags)
    });
  }

  return result;
}

function normalizeTags(tags) {
  if (Array.isArray(tags)) {
    return tags.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof tags === "string") {
    return tags.split(",").map((item) => item.trim()).filter(Boolean);
  }
  return [];
}

function safeChoice(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

function clampNumber(value, min, max, fallback) {
  const num = Number(value);
  if (Number.isFinite(num)) {
    return Math.max(min, Math.min(max, num));
  }
  return fallback;
}

function isVaultUnlocked() {
  return Boolean(vaultSession?.passphrase);
}

function handleVaultUnlock(res, body) {
  const passphrase = typeof body.passphrase === "string" ? body.passphrase : "";
  if (passphrase.length < 8) {
    return sendJson(res, 400, {
      error: { message: "Use a vault passphrase with at least 8 characters." }
    });
  }

  if (!fs.existsSync(VAULT_FILE)) {
    vaultCache = defaultVaultData();
    vaultSession = { passphrase, unlockedAt: Date.now() };
    persistVault();
    return sendJson(res, 200, bootstrapPayload());
  }

  const encrypted = JSON.parse(fs.readFileSync(VAULT_FILE, "utf8"));
  const payload = decryptVault(passphrase, encrypted);
  vaultCache = {
    ...defaultVaultData(),
    ...payload
  };
  vaultSession = { passphrase, unlockedAt: Date.now() };
  return sendJson(res, 200, bootstrapPayload());
}

function requireUnlocked() {
  if (!isVaultUnlocked()) {
    const error = new Error("Unlock the vault first.");
    error.statusCode = 401;
    error.expose = true;
    throw error;
  }
}

function encryptVault(passphrase, payload) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.pbkdf2Sync(passphrase, salt, 210000, 32, "sha256");
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    version: 1,
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    authTag: authTag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    updatedAt: new Date().toISOString()
  };
}

function decryptVault(passphrase, payload) {
  try {
    const key = crypto.pbkdf2Sync(passphrase, Buffer.from(payload.salt, "base64"), 210000, 32, "sha256");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(payload.iv, "base64"));
    decipher.setAuthTag(Buffer.from(payload.authTag, "base64"));
    const clear = Buffer.concat([
      decipher.update(Buffer.from(payload.ciphertext, "base64")),
      decipher.final()
    ]);
    return JSON.parse(clear.toString("utf8"));
  } catch {
    const error = new Error("Vault unlock failed. The passphrase did not match.");
    error.statusCode = 401;
    error.expose = true;
    throw error;
  }
}

function persistVault() {
  requireUnlocked();
  const passphrase = vaultSession.passphrase;
  if (!passphrase) {
    throw new Error("Missing session proof.");
  }
  const encrypted = encryptVault(passphrase, vaultCache);
  fs.writeFileSync(VAULT_FILE, JSON.stringify(encrypted, null, 2));
}

function bootstrapPayload() {
  return {
    app: {
      title: APP_TITLE,
      host: HOST,
      port: PORT,
      bind: `http://${HOST}:${PORT}`
    },
    locked: !isVaultUnlocked(),
    hasVault: fs.existsSync(VAULT_FILE),
    config: state.config,
    secretsSummary: buildSecretsSummary(),
    analytics: buildAnalyticsSnapshot(),
    endpointHints: {
      openaiBaseUrl: `http://${HOST}:${PORT}/v1`,
      ollamaBaseUrl: `http://${HOST}:${PORT}`,
      models: listGatewayModels().map((item) => item.id)
    }
  };
}

function buildSecretsSummary() {
  const runtimeOpenRouterKeys = getRuntimeOpenRouterKeys();
  const maskedOpenRouter = (isVaultUnlocked() ? vaultCache.openrouter.keys : []).map((item) => ({
    id: item.id,
    label: item.label,
    maskedKey: maskSecret(item.apiKey),
    maxDailyRequests: Number(item.maxDailyRequests || 0),
    enabled: item.enabled !== false,
    note: item.note || "",
    health: summarizeKeyHealth(item)
  }));
  const runtimeNvidia = getRuntimeProviderSecret("nvidia");
  const runtimeOllama = getRuntimeProviderSecret("ollama");
  const runtimeCustomOpenAI = getRuntimeProviderSecret("customOpenAI");

  return {
    openrouter: {
      count: isVaultUnlocked() ? vaultCache.openrouter.keys.length : null,
      runtimeCount: runtimeOpenRouterKeys.length,
      envCount: ENV_SECRETS.openrouter.keys.length,
      hasRuntime: runtimeOpenRouterKeys.length > 0,
      keys: maskedOpenRouter
    },
    nvidia: {
      configured: isVaultUnlocked() ? Boolean(vaultCache.nvidia.apiKey) : null,
      runtimeConfigured: Boolean(runtimeNvidia.apiKey),
      source: runtimeNvidia.source,
      maskedKey: isVaultUnlocked() && vaultCache.nvidia.apiKey ? maskSecret(vaultCache.nvidia.apiKey) : "",
      maxDailyRequests: isVaultUnlocked() ? Number(vaultCache.nvidia.maxDailyRequests || 0) : null
    },
    ollama: {
      configured: isVaultUnlocked() ? Boolean(state.config.providers.ollama.baseUrl) : null,
      runtimeConfigured: Boolean(state.config.providers.ollama.baseUrl),
      source: runtimeOllama.source,
      maskedKey: isVaultUnlocked() && vaultCache.ollama.apiKey ? maskSecret(vaultCache.ollama.apiKey) : "",
      maxDailyRequests: isVaultUnlocked() ? Number(vaultCache.ollama.maxDailyRequests || 0) : null
    },
    customOpenAI: {
      configured: isVaultUnlocked() ? Boolean(state.config.providers.customOpenAI.baseUrl) : null,
      runtimeConfigured: Boolean(runtimeCustomOpenAI.apiKey && state.config.providers.customOpenAI.baseUrl),
      source: runtimeCustomOpenAI.source,
      maskedKey: isVaultUnlocked() && vaultCache.customOpenAI.apiKey ? maskSecret(vaultCache.customOpenAI.apiKey) : "",
      maxDailyRequests: isVaultUnlocked() ? Number(vaultCache.customOpenAI.maxDailyRequests || 0) : null
    }
  };
}

function maskSecret(value) {
  if (!value) {
    return "";
  }
  if (value.length <= 10) {
    return `${value.slice(0, 2)}...${value.slice(-2)}`;
  }
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
}

function summarizeKeyHealth(keyRecord) {
  const stat = getKeyStat(keyRecord.id);
  return {
    usedToday: stat.usedToday,
    remainingRatio: roundNumber(computeRemainingRatio(stat.usedToday, keyRecord.maxDailyRequests)),
    cooldownUntil: stat.cooldownUntil || null,
    failures: stat.failures
  };
}

function upsertOpenRouterKey(body) {
  const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
  if (!apiKey) {
    const error = new Error("OpenRouter API key is required.");
    error.statusCode = 400;
    error.expose = true;
    throw error;
  }

  const label = typeof body.label === "string" && body.label.trim() ? body.label.trim() : `OR-${vaultCache.openrouter.keys.length + 1}`;
  const existing = vaultCache.openrouter.keys.find((item) => item.apiKey === apiKey || item.id === body.id);

  if (existing) {
    existing.label = label;
    existing.apiKey = apiKey;
    existing.maxDailyRequests = clampNumber(body.maxDailyRequests, 0, 100000, 0);
    existing.enabled = body.enabled !== false;
    existing.note = typeof body.note === "string" ? body.note.trim() : "";
    return;
  }

  vaultCache.openrouter.keys.push({
    id: crypto.randomUUID(),
    label,
    apiKey,
    maxDailyRequests: clampNumber(body.maxDailyRequests, 0, 100000, 0),
    enabled: body.enabled !== false,
    note: typeof body.note === "string" ? body.note.trim() : ""
  });
}

function upsertProviderSecret(body) {
  const providerId = safeChoice(body.providerId, ["nvidia", "ollama", "customOpenAI"], "");
  if (!providerId) {
    const error = new Error("Unknown provider secret target.");
    error.statusCode = 400;
    error.expose = true;
    throw error;
  }

  if (typeof body.apiKey === "string") {
    vaultCache[providerId].apiKey = body.apiKey.trim();
  }
  if (body.maxDailyRequests !== undefined) {
    vaultCache[providerId].maxDailyRequests = clampNumber(body.maxDailyRequests, 0, 100000, 0);
  }
  if (typeof body.note === "string") {
    vaultCache[providerId].note = body.note.trim();
  }
}

function buildAnalyticsSnapshot() {
  const logs = state.analytics.requests.slice(0, 40);
  const byProvider = {};

  for (const item of logs) {
    if (!byProvider[item.providerId]) {
      byProvider[item.providerId] = { requests: 0, ok: 0, avgLatencyMs: 0, latencies: [] };
    }
    const bucket = byProvider[item.providerId];
    bucket.requests += 1;
    if (item.status === "ok") {
      bucket.ok += 1;
    }
    bucket.latencies.push(item.latencyMs);
  }

  for (const providerId of Object.keys(byProvider)) {
    const bucket = byProvider[providerId];
    bucket.avgLatencyMs = Math.round(bucket.latencies.reduce((sum, value) => sum + value, 0) / Math.max(1, bucket.latencies.length));
    delete bucket.latencies;
    bucket.successRate = Math.round((bucket.ok / Math.max(1, bucket.requests)) * 100);
  }

  return {
    byProvider,
    recentRequests: logs,
    totalRequests: state.analytics.requests.length
  };
}

function buildRoutePreview(body) {
  const messages = normalizeMessages(body.messages, body.prompt);
  const profile = normalizeProfileOverride(body.routeProfile, body.explicitModel);
  const preview = scoreCandidates({
    messages,
    explicitModel: unwrapRouteAlias(body.explicitModel),
    profile,
    stream: false
  });

  return {
    profile,
    taskType: preview.taskType,
    chosen: preview.selected ? serializeCandidate(preview.selected) : null,
    candidates: preview.candidates.map((item) => serializeCandidate(item))
  };
}

function serializeCandidate(item) {
  return {
    providerId: item.providerId,
    modelId: item.modelId,
    score: roundNumber(item.score),
    quality: roundNumber(item.qualityScore),
    speed: roundNumber(item.speedScore),
    reliability: roundNumber(item.reliabilityScore),
    budget: roundNumber(item.budgetScore),
    freeBias: roundNumber(item.freeScore),
    priority: roundNumber(item.priorityScore),
    selectedKey: item.selectedKey ? {
      label: item.selectedKey.label,
      remainingRatio: roundNumber(computeRemainingRatio(getKeyStat(item.selectedKey.id).usedToday, item.selectedKey.maxDailyRequests))
    } : null,
    reasons: item.reasons
  };
}

async function handleProbe(body) {
  const messages = normalizeMessages(body.messages, body.prompt || "Hello. Give a one sentence status response.");
  const result = await executeGatewayChat({
    messages,
    explicitModel: body.explicitModel,
    routeProfile: body.routeProfile,
    stream: false,
    temperature: body.temperature,
    max_tokens: body.max_tokens
  });

  return {
    route: serializeCandidate(result.route),
    output: result.output,
    raw: result.raw
  };
}

function normalizeProfileOverride(profile, explicitModel) {
  if (typeof explicitModel === "string" && explicitModel.startsWith("route:")) {
    const alias = explicitModel.slice("route:".length);
    return safeChoice(alias, ["auto", "fastest", "quality", "saver", "manual"], state.config.activeProfile);
  }
  return safeChoice(profile, ["auto", "fastest", "quality", "saver", "manual"], state.config.activeProfile);
}

function normalizeMessages(messages, prompt) {
  if (Array.isArray(messages) && messages.length) {
    return messages
      .map((item) => ({
        role: item.role || "user",
        content: stringifyContent(item.content)
      }))
      .filter((item) => item.content);
  }

  return [
    {
      role: "user",
      content: typeof prompt === "string" && prompt.trim() ? prompt.trim() : "Hello."
    }
  ];
}

function stringifyContent(content) {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") {
          return part;
        }
        if (part?.type === "text") {
          return part.text || "";
        }
        return "";
      })
      .join("\n");
  }
  return "";
}

function scoreCandidates(options) {
  const taskType = classifyTask(options.messages, state.config.defaultTask);
  const profile = normalizeProfileOverride(options.profile, options.explicitModel);
  const weights = getWeights(profile);
  const candidates = [];
  const configProviders = state.config.providers;

  for (const [providerId, providerConfig] of Object.entries(configProviders)) {
    if (!providerConfig.enabled) {
      continue;
    }

    const providerSecret = getProviderSecret(providerId);
    if (!hasAvailableCredentials(providerId, providerSecret, providerConfig)) {
      continue;
    }

    for (const model of providerConfig.models) {
      if (!model.enabled) {
        continue;
      }

      if (options.explicitModel && !isModelRequested(model.id, options.explicitModel)) {
        continue;
      }

      const keyChoice = pickCredential(providerId, providerSecret);
      if (!keyChoice && providerId !== "ollama") {
        continue;
      }

      const qualityScore = getQualityScore(model, taskType);
      const reliabilityScore = getReliabilityScore(providerId, model.id);
      const speedScore = getSpeedScore(providerId, model);
      const budgetScore = getBudgetScore(providerId, keyChoice);
      const freeScore = getFreeScore(providerId, model.id);
      const priorityScore = Number(model.priority || 0);
      const reasons = [
        `quality ${Math.round(qualityScore)}`,
        `speed ${Math.round(speedScore)}`,
        `reliability ${Math.round(reliabilityScore)}`,
        `budget ${Math.round(budgetScore)}`
      ];
      if (priorityScore) {
        reasons.push(`priority ${Math.round(priorityScore)}`);
      }

      const score =
        qualityScore * weights.quality +
        speedScore * weights.speed +
        reliabilityScore * weights.reliability +
        budgetScore * weights.budget +
        freeScore * weights.freeBias +
        priorityScore;

      candidates.push({
        providerId,
        providerKind: providerConfig.kind,
        modelId: model.id,
        modelConfig: model,
        providerConfig,
        selectedKey: keyChoice,
        qualityScore,
        reliabilityScore,
        speedScore,
        budgetScore,
        freeScore,
        priorityScore,
        score,
        reasons
      });
    }
  }

  if (!options.explicitModel && profile === "manual" && state.config.manualModel) {
    const exact = candidates.find((item) => item.modelId === state.config.manualModel);
    if (exact) {
      return {
        taskType,
        profile,
        selected: exact,
        candidates: [exact, ...candidates.filter((item) => item !== exact)].sort((a, b) => b.score - a.score)
      };
    }
  }

  candidates.sort((a, b) => b.score - a.score);

  return {
    taskType,
    profile,
    selected: candidates[0] || null,
    candidates
  };
}

function classifyTask(messages, fallback) {
  const text = messages.map((item) => item.content.toLowerCase()).join("\n");
  if (text.includes("```") || /bug|fix|refactor|function|class|typescript|python|javascript|code/.test(text)) {
    return "coding";
  }
  if (/think|reason|tradeoff|analyze|architecture|algorithm|benchmark/.test(text) || text.length > 1800) {
    return "reasoning";
  }
  if (/summary|compare|report|dashboard|metrics|latency/.test(text)) {
    return "analysis";
  }
  return fallback || "chat";
}

function getWeights(profile) {
  const map = {
    auto: { quality: 0.30, speed: 0.20, reliability: 0.22, budget: 0.18, freeBias: 0.10 },
    fastest: { quality: 0.10, speed: 0.45, reliability: 0.20, budget: 0.15, freeBias: 0.10 },
    quality: { quality: 0.45, speed: 0.08, reliability: 0.25, budget: 0.10, freeBias: 0.12 },
    saver: { quality: 0.10, speed: 0.12, reliability: 0.18, budget: 0.35, freeBias: 0.25 },
    manual: { quality: 0.35, speed: 0.15, reliability: 0.20, budget: 0.15, freeBias: 0.15 }
  };
  return map[profile] || map.auto;
}

function getProviderSecret(providerId) {
  if (providerId === "openrouter") {
    return {
      keys: getRuntimeOpenRouterKeys()
    };
  }

  return getRuntimeProviderSecret(providerId);
}

function getRuntimeOpenRouterKeys() {
  const merged = [...ENV_SECRETS.openrouter.keys];

  if (isVaultUnlocked()) {
    for (const item of vaultCache.openrouter.keys) {
      if (!merged.some((existing) => existing.apiKey === item.apiKey || existing.id === item.id)) {
        merged.push(item);
      }
    }
  }

  return merged;
}

function getRuntimeProviderSecret(providerId) {
  const envSecret = ENV_SECRETS[providerId] || {};
  const vaultSecret = isVaultUnlocked() ? vaultCache[providerId] || {} : {};

  return {
    apiKey: vaultSecret.apiKey || envSecret.apiKey || "",
    maxDailyRequests: Number(vaultSecret.maxDailyRequests || envSecret.maxDailyRequests || 0),
    note: vaultSecret.note || envSecret.note || "",
    source: vaultSecret.apiKey ? "vault" : envSecret.apiKey ? "env" : ""
  };
}

function hasAvailableCredentials(providerId, providerSecret, providerConfig) {
  if (providerId === "openrouter") {
    return Boolean(providerSecret?.keys?.some((item) => item.enabled !== false));
  }
  if (providerId === "nvidia" || providerId === "customOpenAI") {
    return Boolean(providerSecret?.apiKey && providerConfig.baseUrl);
  }
  if (providerId === "ollama") {
    return Boolean(providerConfig.baseUrl);
  }
  return false;
}

function pickCredential(providerId, providerSecret) {
  if (providerId === "openrouter") {
    const choices = providerSecret.keys
      .filter((item) => item.enabled !== false)
      .map((item) => ({
        ...item,
        stat: getKeyStat(item.id)
      }))
      .filter((item) => !item.stat.cooldownUntil || Date.parse(item.stat.cooldownUntil) <= Date.now())
      .sort((left, right) => {
        const leftRatio = computeRemainingRatio(left.stat.usedToday, left.maxDailyRequests);
        const rightRatio = computeRemainingRatio(right.stat.usedToday, right.maxDailyRequests);
        if (rightRatio !== leftRatio) {
          return rightRatio - leftRatio;
        }
        return left.stat.usedToday - right.stat.usedToday;
      });
    return choices[0] || null;
  }

  if (!providerSecret) {
    return null;
  }

  const stat = getKeyStat(providerId);
  if (stat.cooldownUntil && Date.parse(stat.cooldownUntil) > Date.now()) {
    return null;
  }

  return {
    id: providerId,
    label: providerId,
    apiKey: providerSecret.apiKey,
    maxDailyRequests: providerSecret.maxDailyRequests || 0
  };
}

function getQualityScore(model, taskType) {
  const tags = model.tags || [];
  let bonus = 0;
  if (tags.includes(taskType)) {
    bonus += 8;
  }
  if (taskType === "coding" && tags.includes("reasoning")) {
    bonus += 4;
  }
  return Math.min(100, model.quality + bonus);
}

function getReliabilityScore(providerId, modelId) {
  const relevant = state.analytics.requests.filter((item) => item.providerId === providerId && item.modelId === modelId).slice(0, 12);
  if (!relevant.length) {
    return 76;
  }
  const ok = relevant.filter((item) => item.status === "ok").length;
  const successRate = ok / relevant.length;
  return 45 + successRate * 55;
}

function getSpeedScore(providerId, model) {
  const recent = state.analytics.requests.filter((item) => item.providerId === providerId && item.modelId === model.id).slice(0, 8);
  if (!recent.length) {
    return model.speed;
  }
  const avg = recent.reduce((sum, item) => sum + item.latencyMs, 0) / recent.length;
  const latencyScore = Math.max(25, 100 - avg / 120);
  return (latencyScore + model.speed) / 2;
}

function getBudgetScore(providerId, credential) {
  if (providerId === "ollama") {
    return 95;
  }
  if (!credential) {
    return 40;
  }
  const stat = getKeyStat(credential.id);
  if (stat.cooldownUntil && Date.parse(stat.cooldownUntil) > Date.now()) {
    return 0;
  }
  return computeRemainingRatio(stat.usedToday, credential.maxDailyRequests) * 100;
}

function getFreeScore(providerId, modelId) {
  if (providerId === "ollama") {
    return 98;
  }
  if (modelId.includes(":free")) {
    return 96;
  }
  return 35;
}

function computeRemainingRatio(usedToday, maxDailyRequests) {
  if (!maxDailyRequests || maxDailyRequests <= 0) {
    return 1;
  }
  return Math.max(0, 1 - usedToday / maxDailyRequests);
}

function isModelRequested(modelId, requestValue) {
  return modelId === requestValue;
}

function getKeyStat(keyId) {
  resetDailyUsageIfNeeded();
  if (!state.keyStats[keyId]) {
    state.keyStats[keyId] = {
      day: todayKey(),
      usedToday: 0,
      failures: 0,
      cooldownUntil: null,
      lastError: "",
      lastStatus: ""
    };
  }
  return state.keyStats[keyId];
}

function resetDailyUsageIfNeeded() {
  const today = todayKey();
  for (const stat of Object.values(state.keyStats)) {
    if (stat.day !== today) {
      stat.day = today;
      stat.usedToday = 0;
      stat.failures = 0;
      stat.cooldownUntil = null;
      stat.lastError = "";
      stat.lastStatus = "";
    }
  }
}

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function roundNumber(value) {
  return Math.round(Number(value || 0) * 10) / 10;
}

async function handleOpenAIChat(req, res, body) {
  const result = await executeGatewayChat({
    messages: normalizeMessages(body.messages, body.prompt),
    explicitModel: typeof body.model === "string" ? body.model : "",
    routeProfile: body.routeProfile,
    stream: Boolean(body.stream),
    temperature: body.temperature,
    max_tokens: body.max_tokens
  });

  if (result.streamHandler) {
    return result.streamHandler(res);
  }

  return sendJson(res, 200, formatAsOpenAIResponse(result));
}

async function handleOllamaChat(req, res, body) {
  const result = await executeGatewayChat({
    messages: normalizeMessages(body.messages, body.prompt),
    explicitModel: typeof body.model === "string" ? body.model : "",
    routeProfile: body.routeProfile,
    stream: Boolean(body.stream),
    temperature: body.options?.temperature ?? body.temperature,
    max_tokens: body.options?.num_predict ?? body.max_tokens,
    requestedFormat: "ollama"
  });

  if (result.streamHandler) {
    return result.streamHandler(res);
  }

  return sendJson(res, 200, formatAsOllamaResponse(result));
}

async function handleAnthropicMessages(req, res, body) {
  const messages = convertAnthropicMessages(body);
  const explicitModel = mapAnthropicModelToGateway(body.model);
  const routeProfile = explicitModel.startsWith("route:") ? explicitModel.slice("route:".length) : undefined;
  const result = await executeGatewayChat({
    messages,
    explicitModel,
    routeProfile,
    stream: false,
    temperature: body.temperature,
    max_tokens: body.max_tokens,
    tools: convertAnthropicTools(body.tools),
    requestedFormat: "anthropic"
  });

  const payload = formatAsAnthropicResponse(result, body.model || result.route.modelId);
  if (body.stream) {
    return sendAnthropicStream(res, payload);
  }

  return sendJson(res, 200, payload);
}

function convertAnthropicMessages(body) {
  const messages = [];
  const system = stringifyAnthropicContent(body.system);
  if (system) {
    messages.push({ role: "system", content: system });
  }

  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    const role = message.role === "assistant" ? "assistant" : "user";
    const content = stringifyAnthropicContent(message.content);
    if (content) {
      messages.push({ role, content });
    }
  }

  return messages.length ? messages : [{ role: "user", content: "Hello." }];
}

function stringifyAnthropicContent(content) {
  if (!content) {
    return "";
  }
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }

  return content
    .map((block) => {
      if (typeof block === "string") {
        return block;
      }
      if (block.type === "text") {
        return block.text || "";
      }
      if (block.type === "tool_result") {
        const text = stringifyAnthropicContent(block.content);
        return `Tool result ${block.tool_use_id || ""}:\n${text}`;
      }
      if (block.type === "tool_use") {
        return `Tool call ${block.name || ""}:\n${JSON.stringify(block.input || {})}`;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n\n");
}

function convertAnthropicTools(tools) {
  if (!Array.isArray(tools)) {
    return undefined;
  }

  return tools
    .filter((tool) => tool && typeof tool.name === "string")
    .map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description || "",
        parameters: tool.input_schema || { type: "object", properties: {} }
      }
    }));
}

function mapAnthropicModelToGateway(model) {
  if (!model || typeof model !== "string") {
    return "route:auto";
  }
  if (model.startsWith("route:") || listGatewayModels().some((item) => item.id === model)) {
    return model;
  }

  const lowered = model.toLowerCase();
  if (lowered.includes("opus")) {
    return "route:quality";
  }
  if (lowered.includes("haiku")) {
    return "route:fastest";
  }
  return "route:auto";
}

function formatAsAnthropicResponse(result, requestedModel) {
  return {
    id: `msg_${crypto.randomUUID().replace(/-/g, "")}`,
    type: "message",
    role: "assistant",
    model: requestedModel || result.route.modelId,
    content: [
      {
        type: "text",
        text: result.output || ""
      }
    ],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: result.raw?.usage?.prompt_tokens || estimateTextTokens(result.route?.promptPreview || ""),
      output_tokens: result.raw?.usage?.completion_tokens || estimateTextTokens(result.output || "")
    },
    localgauntlet_route: {
      provider: result.route.providerId,
      model: result.route.modelId,
      profile: result.profile,
      taskType: result.taskType
    }
  };
}

function sendAnthropicStream(res, message) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive"
  });

  const text = message.content?.[0]?.text || "";
  const contentBlock = { type: "text", text: "" };
  const delta = { type: "text_delta", text };

  writeSse(res, "message_start", { type: "message_start", message: { ...message, content: [] } });
  writeSse(res, "content_block_start", { type: "content_block_start", index: 0, content_block: contentBlock });
  writeSse(res, "content_block_delta", { type: "content_block_delta", index: 0, delta });
  writeSse(res, "content_block_stop", { type: "content_block_stop", index: 0 });
  writeSse(res, "message_delta", {
    type: "message_delta",
    delta: { stop_reason: message.stop_reason, stop_sequence: null },
    usage: { output_tokens: message.usage.output_tokens }
  });
  writeSse(res, "message_stop", { type: "message_stop" });
  res.end();
}

function writeSse(res, event, payload) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function estimateAnthropicInputTokens(body) {
  const text = [
    stringifyAnthropicContent(body.system),
    ...(Array.isArray(body.messages) ? body.messages.map((message) => stringifyAnthropicContent(message.content)) : [])
  ].join("\n");
  return estimateTextTokens(text);
}

function estimateTextTokens(text) {
  return Math.max(1, Math.ceil(String(text || "").length / 4));
}

async function executeGatewayChat(options) {
  const resolvedProfile = normalizeProfileOverride(options.routeProfile, options.explicitModel);
  const scored = scoreCandidates({
    messages: options.messages,
    explicitModel: unwrapRouteAlias(options.explicitModel),
    profile: resolvedProfile,
    stream: options.stream
  });

  if (!scored.selected) {
    const error = new Error("No reachable models are configured. Add runtime env keys, unlock the vault, or enable a local Ollama model first.");
    error.statusCode = 400;
    error.expose = true;
    throw error;
  }

  const ranked = scored.candidates.slice(0, 5);
  const errors = [];

  for (const route of ranked) {
    try {
      const response = await executeProviderRequest(route, options, scored.profile, scored.taskType);
      return response;
    } catch (error) {
      errors.push(error.message);
    }
  }

  const error = new Error(errors[0] || "All candidate routes failed.");
  error.statusCode = 502;
  error.expose = true;
  throw error;
}

function unwrapRouteAlias(explicitModel) {
  if (!explicitModel || !explicitModel.startsWith("route:")) {
    return explicitModel;
  }
  return "";
}

async function executeProviderRequest(route, options, profile, taskType) {
  const started = Date.now();

  if (MOCK_UPSTREAM) {
    markSuccess(route, Date.now() - started, options.messages, profile, taskType);
    return {
      route,
      profile,
      taskType,
      output: MOCK_RESPONSE,
      raw: {
        usage: {
          prompt_tokens: estimateTextTokens(options.messages.map((item) => item.content).join("\n")),
          completion_tokens: estimateTextTokens(MOCK_RESPONSE)
        }
      },
      createdAt: Date.now(),
      latencyMs: Date.now() - started
    };
  }

  let upstream;

  try {
    upstream = route.providerKind === "ollama"
      ? await callOllamaUpstream(route, options)
      : await callOpenAIStyleUpstream(route, options);
  } catch (error) {
    markFailure(route, 599, error.message);
    throw error;
  }

  if (!upstream.ok) {
    const details = await safeReadText(upstream);
    markFailure(route, upstream.status, details);
    const error = new Error(`${route.providerId}/${route.modelId} failed with ${upstream.status}`);
    error.statusCode = upstream.status >= 400 ? 502 : upstream.status;
    throw error;
  }

  if (options.stream) {
    return buildStreamingResponse(route, options, upstream, profile, taskType, started);
  }

  const raw = await upstream.json();
  const output = route.providerKind === "ollama" ? extractOllamaText(raw) : extractOpenAIText(raw);
  markSuccess(route, Date.now() - started, options.messages, profile, taskType);

  return {
    route,
    profile,
    taskType,
    output,
    raw,
    createdAt: Date.now(),
    latencyMs: Date.now() - started
  };
}

function markSuccess(route, latencyMs, messages, profile, taskType) {
  const now = new Date().toISOString();
  if (route.selectedKey) {
    const stat = getKeyStat(route.selectedKey.id);
    stat.usedToday += 1;
    stat.lastStatus = "ok";
    stat.cooldownUntil = null;
  }
  state.analytics.requests.unshift({
    at: now,
    providerId: route.providerId,
    modelId: route.modelId,
    status: "ok",
    latencyMs,
    profile,
    taskType,
    promptPreview: messages.map((item) => item.content).join(" ").slice(0, 180)
  });
  state.analytics.requests = state.analytics.requests.slice(0, 120);
  saveState();
}

function markFailure(route, status, details) {
  const now = new Date().toISOString();
  if (route.selectedKey) {
    const stat = getKeyStat(route.selectedKey.id);
    stat.failures += 1;
    stat.lastStatus = `error:${status}`;
    stat.lastError = String(details || "").slice(0, 180);
    if (shouldCooldownFailure(status, details)) {
      stat.cooldownUntil = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    }
  }
  state.analytics.requests.unshift({
    at: now,
    providerId: route.providerId,
    modelId: route.modelId,
    status: "error",
    latencyMs: 0,
    profile: state.config.activeProfile,
    taskType: "unknown",
    promptPreview: String(details || "").slice(0, 180)
  });
  state.analytics.requests = state.analytics.requests.slice(0, 120);
  saveState();
}

function shouldCooldownFailure(status, details) {
  const text = String(details || "").toLowerCase();
  return (
    status === 402 ||
    status === 403 ||
    status === 429 ||
    (status >= 500 && status !== 599) ||
    text.includes("rate limit") ||
    text.includes("quota") ||
    text.includes("exceeded") ||
    text.includes("insufficient credit")
  );
}

async function callOpenAIStyleUpstream(route, options) {
  const providerConfig = state.config.providers[route.providerId];
  const url = `${providerConfig.baseUrl.replace(/\/$/, "")}/chat/completions`;
  const headers = {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${route.selectedKey.apiKey}`
  };

  if (route.providerId === "openrouter") {
    headers["HTTP-Referer"] = OPENROUTER_REFERER;
    headers["X-Title"] = APP_TITLE;
  }

  const payload = {
    model: route.modelId,
    messages: options.messages,
    temperature: options.temperature ?? 0.2,
    max_tokens: options.max_tokens,
    stream: Boolean(options.stream)
  };

  if (Array.isArray(options.tools) && options.tools.length) {
    payload.tools = options.tools;
    payload.tool_choice = "auto";
  }

  return fetchWithTimeout(url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload)
  });
}

async function callOllamaUpstream(route, options) {
  const providerConfig = state.config.providers.ollama;
  const headers = {
    "Content-Type": "application/json"
  };

  if (vaultCache.ollama.apiKey) {
    headers["Authorization"] = `Bearer ${vaultCache.ollama.apiKey}`;
  }

  return fetchWithTimeout(`${providerConfig.baseUrl.replace(/\/$/, "")}/api/chat`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: route.modelId,
      messages: options.messages,
      stream: Boolean(options.stream),
      options: {
        temperature: options.temperature ?? 0.2,
        num_predict: options.max_tokens || undefined
      }
    })
  });
}

async function fetchWithTimeout(url, options) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal
    });
  } finally {
    clearTimeout(timeout);
  }
}

function buildStreamingResponse(route, options, upstream, profile, taskType, started) {
  if (options.requestedFormat === "ollama") {
    if (route.providerKind === "ollama") {
      return {
        route,
        streamHandler: (res) => pipeOllamaStreamDirect(route, upstream, res, options.messages, profile, taskType, started)
      };
    }

    return {
      route,
      streamHandler: (res) => transformOpenAIStreamToOllama(route, upstream, res, options.messages, profile, taskType, started)
    };
  }

  if (route.providerKind === "ollama") {
    return {
      route,
      streamHandler: (res) => transformOllamaStreamToOpenAI(route, upstream, res, options.messages, profile, taskType, started)
    };
  }

  return {
    route,
    streamHandler: (res) => pipeOpenAIStreamDirect(route, upstream, res, options.messages, profile, taskType, started)
  };
}

async function pipeOpenAIStreamDirect(route, upstream, res, messages, profile, taskType, started) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive"
  });

  for await (const chunk of upstream.body) {
    res.write(Buffer.from(chunk));
  }
  res.end();
  markSuccess(route, Date.now() - started, messages, profile, taskType);
}

async function transformOllamaStreamToOpenAI(route, upstream, res, messages, profile, taskType, started) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive"
  });

  const decoder = new TextDecoder();
  let buffer = "";

  for await (const chunk of upstream.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";

    for (const line of lines) {
      if (!line.trim()) {
        continue;
      }
      const payload = JSON.parse(line);
      const content = payload.message?.content || "";
      const done = Boolean(payload.done);
      if (content) {
        res.write(`data: ${JSON.stringify({
          id: crypto.randomUUID(),
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: route.modelId,
          choices: [{ index: 0, delta: { content }, finish_reason: null }]
        })}\n\n`);
      }
      if (done) {
        res.write(`data: ${JSON.stringify({
          id: crypto.randomUUID(),
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: route.modelId,
          choices: [{ index: 0, delta: {}, finish_reason: payload.done_reason || "stop" }]
        })}\n\n`);
        res.write("data: [DONE]\n\n");
      }
    }
  }

  res.end();
  markSuccess(route, Date.now() - started, messages, profile, taskType);
}

async function transformOpenAIStreamToOllama(route, upstream, res, messages, profile, taskType, started) {
  res.writeHead(200, {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive"
  });

  const decoder = new TextDecoder();
  let buffer = "";

  for await (const chunk of upstream.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let boundary = buffer.indexOf("\n\n");
    while (boundary >= 0) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      boundary = buffer.indexOf("\n\n");
      const dataLine = block.split("\n").find((line) => line.startsWith("data:"));
      if (!dataLine) {
        continue;
      }
      const payload = dataLine.slice(5).trim();
      if (payload === "[DONE]") {
        res.write(`${JSON.stringify({
          model: route.modelId,
          created_at: new Date().toISOString(),
          message: { role: "assistant", content: "" },
          done: true,
          done_reason: "stop"
        })}\n`);
        continue;
      }
      const parsed = JSON.parse(payload);
      const delta = parsed.choices?.[0]?.delta?.content || "";
      const finishReason = parsed.choices?.[0]?.finish_reason || null;
      if (delta) {
        res.write(`${JSON.stringify({
          model: route.modelId,
          created_at: new Date().toISOString(),
          message: { role: "assistant", content: delta },
          done: false
        })}\n`);
      }
      if (finishReason) {
        res.write(`${JSON.stringify({
          model: route.modelId,
          created_at: new Date().toISOString(),
          message: { role: "assistant", content: "" },
          done: true,
          done_reason: finishReason
        })}\n`);
      }
    }
  }

  res.end();
  markSuccess(route, Date.now() - started, messages, profile, taskType);
}

async function pipeOllamaStreamDirect(route, upstream, res, messages, profile, taskType, started) {
  res.writeHead(200, {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive"
  });

  for await (const chunk of upstream.body) {
    res.write(Buffer.from(chunk));
  }
  res.end();
  markSuccess(route, Date.now() - started, messages, profile, taskType);
}

function extractOpenAIText(payload) {
  const content = payload.choices?.[0]?.message?.content;
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content.map((item) => item.text || "").join("\n");
  }
  return "";
}

function extractOllamaText(payload) {
  return payload.message?.content || payload.response || "";
}

function formatAsOpenAIResponse(result) {
  return {
    id: crypto.randomUUID(),
    object: "chat.completion",
    created: Math.floor(result.createdAt / 1000),
    model: result.route.modelId,
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: {
          role: "assistant",
          content: result.output
        }
      }
    ],
    usage: result.raw?.usage || null,
    route: {
      providerId: result.route.providerId,
      profile: result.profile,
      taskType: result.taskType
    }
  };
}

function formatAsOllamaResponse(result) {
  return {
    model: result.route.modelId,
    created_at: new Date(result.createdAt).toISOString(),
    message: {
      role: "assistant",
      content: result.output
    },
    done: true,
    done_reason: "stop",
    prompt_eval_count: result.raw?.usage?.prompt_tokens || 0,
    eval_count: result.raw?.usage?.completion_tokens || 0,
    total_duration: result.latencyMs * 1_000_000
  };
}

function listGatewayModels() {
  const aliases = [
    { id: "route:auto", ownedBy: "localgauntlet" },
    { id: "route:fastest", ownedBy: "localgauntlet" },
    { id: "route:quality", ownedBy: "localgauntlet" },
    { id: "route:saver", ownedBy: "localgauntlet" },
    { id: "route:manual", ownedBy: "localgauntlet" }
  ];
  const live = [];
  for (const [providerId, provider] of Object.entries(state.config.providers)) {
    for (const model of provider.models) {
      if (model.enabled) {
        live.push({
          id: model.id,
          ownedBy: providerId
        });
      }
    }
  }
  return [...aliases, ...live];
}

async function safeReadText(response) {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

async function readJson(req) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
  }

  if (!body.trim()) {
    return {};
  }

  try {
    return JSON.parse(body);
  } catch {
    const error = new Error("Request body must be valid JSON.");
    error.statusCode = 400;
    error.expose = true;
    throw error;
  }
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8"
  });
  res.end(JSON.stringify(payload, null, 2));
}

function setCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
}

function serveStatic(res, requestPath) {
  const target = path.normalize(path.join(PUBLIC_DIR, requestPath.replace(/^\//, "")));
  if (!target.startsWith(PUBLIC_DIR)) {
    return sendJson(res, 403, { error: { message: "Blocked path." } });
  }
  if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    return sendJson(res, 404, { error: { message: "Asset not found." } });
  }
  const ext = path.extname(target).toLowerCase();
  const contentType = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml"
  }[ext] || "application/octet-stream";
  res.writeHead(200, { "Content-Type": contentType });
  fs.createReadStream(target).pipe(res);
}
