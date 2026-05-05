const state = {
  bootstrap: null
};

const elements = {
  gatewayBind: document.getElementById("gatewayBind"),
  vaultStatus: document.getElementById("vaultStatus"),
  heroProfile: document.getElementById("heroProfile"),
  activeProfile: document.getElementById("activeProfile"),
  defaultTask: document.getElementById("defaultTask"),
  manualModel: document.getElementById("manualModel"),
  openaiBaseUrl: document.getElementById("openaiBaseUrl"),
  ollamaBaseUrl: document.getElementById("ollamaBaseUrl"),
  vaultPassphrase: document.getElementById("vaultPassphrase"),
  unlockVaultButton: document.getElementById("unlockVaultButton"),
  lockVaultButton: document.getElementById("lockVaultButton"),
  saveConfigButton: document.getElementById("saveConfigButton"),
  vaultProviderBlocks: document.getElementById("vaultProviderBlocks"),
  modelCatalog: document.getElementById("modelCatalog"),
  previewRouteButton: document.getElementById("previewRouteButton"),
  probePrompt: document.getElementById("probePrompt"),
  probeModel: document.getElementById("probeModel"),
  routePreview: document.getElementById("routePreview"),
  runProbeButton: document.getElementById("runProbeButton"),
  probeOutput: document.getElementById("probeOutput"),
  providerPulse: document.getElementById("providerPulse"),
  requestRows: document.getElementById("requestRows"),
  providerSecretTemplate: document.getElementById("providerSecretTemplate"),
  modelProviderTemplate: document.getElementById("modelProviderTemplate")
};

init().catch((error) => {
  elements.probeOutput.textContent = error.message;
});

async function init() {
  bindEvents();
  await refresh();
}

function bindEvents() {
  elements.unlockVaultButton.addEventListener("click", unlockVault);
  elements.lockVaultButton.addEventListener("click", lockVault);
  elements.saveConfigButton.addEventListener("click", saveConfig);
  elements.previewRouteButton.addEventListener("click", previewRoute);
  elements.runProbeButton.addEventListener("click", runProbe);
}

async function refresh() {
  const bootstrap = await api("/api/bootstrap");
  state.bootstrap = bootstrap;
  render();
}

function render() {
  const { app, locked, config, endpointHints, analytics } = state.bootstrap;

  elements.gatewayBind.textContent = app.bind;
  elements.vaultStatus.textContent = locked ? "Locked" : "Unlocked";
  elements.heroProfile.textContent = config.activeProfile;
  elements.activeProfile.value = config.activeProfile;
  elements.defaultTask.value = config.defaultTask;
  elements.manualModel.value = config.manualModel || "";
  elements.openaiBaseUrl.textContent = endpointHints.openaiBaseUrl;
  elements.ollamaBaseUrl.textContent = endpointHints.ollamaBaseUrl;

  renderProviderSecrets();
  renderModelCatalog();
  renderProviderPulse(analytics.byProvider || {});
  renderRequestRows(analytics.recentRequests || []);
}

function renderProviderSecrets() {
  const { locked, secretsSummary, config } = state.bootstrap;
  elements.vaultProviderBlocks.innerHTML = "";

  const sections = [
    {
      id: "openrouter",
      title: "OpenRouter key pool",
      meta: `Multiple keys, rotation, cooldown, and free-model preservation. Active at runtime: ${secretsSummary.openrouter.runtimeCount || 0}`,
      ready: Boolean(secretsSummary.openrouter.hasRuntime)
    },
    {
      id: "nvidia",
      title: "NVIDIA NIM",
      meta: `Single API key with high-reasoning route support${secretsSummary.nvidia.source ? ` · ${secretsSummary.nvidia.source}` : ""}.`,
      ready: Boolean(secretsSummary.nvidia.runtimeConfigured)
    },
    {
      id: "ollama",
      title: "Ollama / cloud-compatible",
      meta: `Base URL: ${config.providers.ollama.baseUrl}`,
      ready: Boolean(config.providers.ollama.baseUrl)
    },
    {
      id: "customOpenAI",
      title: "Custom OpenAI-compatible",
      meta: config.providers.customOpenAI.baseUrl || "Optional fallback provider",
      ready: Boolean(secretsSummary.customOpenAI.runtimeConfigured)
    }
  ];

  for (const section of sections) {
    const node = elements.providerSecretTemplate.content.firstElementChild.cloneNode(true);
    node.querySelector("h3").textContent = section.title;
    node.querySelector(".provider-meta").textContent = section.meta;
    const pill = node.querySelector(".status-pill");
    pill.textContent = section.ready ? "Ready" : locked ? "Locked" : "Needs setup";
    pill.classList.toggle("ready", section.ready);

    const body = node.querySelector(".provider-card-body");
    if (locked) {
      body.innerHTML = `<p class="provider-meta">${section.ready ? "Runtime secrets are already available from your local environment. Unlock the vault only if you want to manage or add secrets inside the dashboard." : "Unlock the local vault to add or update credentials."}</p>`;
    } else if (section.id === "openrouter") {
      body.appendChild(renderOpenRouterBody());
    } else {
      body.appendChild(renderProviderBody(section.id));
    }
    elements.vaultProviderBlocks.appendChild(node);
  }
}

function renderOpenRouterBody() {
  const wrap = document.createElement("div");
  const keys = state.bootstrap.secretsSummary.openrouter.keys || [];
  wrap.innerHTML = `
    <div class="secret-actions">
      <div class="inline-fields">
        <label class="field">
          <span>Label</span>
          <input id="or-label" placeholder="OPENROUTER_KEY_1" />
        </label>
        <label class="field">
          <span>Daily cap</span>
          <input id="or-cap" type="number" min="0" value="120" />
        </label>
        <label class="field">
          <span>Note</span>
          <input id="or-note" placeholder="Free-model pool" />
        </label>
        <label class="field">
          <span>API key</span>
          <input id="or-key" type="password" placeholder="sk-or-..." />
        </label>
      </div>
      <button id="or-save">Add key</button>
    </div>
    <div class="key-list"></div>
  `;

  const keyList = wrap.querySelector(".key-list");
  if (!keys.length) {
    keyList.innerHTML = `<p class="provider-meta">No OpenRouter keys saved yet.</p>`;
  } else {
    keys.forEach((item) => {
      const row = document.createElement("div");
      row.className = "key-row";
      row.innerHTML = `
        <div class="key-top">
          <strong>${escapeHtml(item.label)}</strong>
          <button class="ghost-button small-button" data-delete-openrouter="${item.id}">Remove</button>
        </div>
        <div class="provider-meta">${escapeHtml(item.maskedKey)} · cap ${item.maxDailyRequests || "unlimited"} · used today ${item.health.usedToday}</div>
      `;
      keyList.appendChild(row);
    });
  }

  wrap.querySelector("#or-save").addEventListener("click", async () => {
    await api("/api/secrets/openrouter", {
      method: "POST",
      body: {
        label: wrap.querySelector("#or-label").value,
        maxDailyRequests: Number(wrap.querySelector("#or-cap").value || 0),
        note: wrap.querySelector("#or-note").value,
        apiKey: wrap.querySelector("#or-key").value
      }
    });
    await refresh();
  });

  wrap.querySelectorAll("[data-delete-openrouter]").forEach((button) => {
    button.addEventListener("click", async () => {
      await api(`/api/secrets/openrouter?id=${encodeURIComponent(button.dataset.deleteOpenrouter)}`, {
        method: "DELETE"
      });
      await refresh();
    });
  });

  return wrap;
}

function renderProviderBody(providerId) {
  const wrap = document.createElement("div");
  const summary = state.bootstrap.secretsSummary[providerId];
  const providerConfig = state.bootstrap.config.providers[providerId];

  wrap.innerHTML = `
    <div class="secret-actions">
      <label class="field">
        <span>Base URL</span>
        <input data-provider-base placeholder="http://127.0.0.1:11434 or custom endpoint" value="${escapeAttribute(providerConfig.baseUrl || "")}" ${providerId === "nvidia" ? "disabled" : ""} />
      </label>
      <div class="inline-fields">
        <label class="field">
          <span>${providerId === "ollama" ? "API key (optional)" : "API key"}</span>
          <input data-provider-key type="password" placeholder="${summary.maskedKey || "Paste a fresh key to replace"}" />
        </label>
        <label class="field">
          <span>Daily cap</span>
          <input data-provider-cap type="number" min="0" value="${summary.maxDailyRequests || 0}" />
        </label>
        <label class="field">
          <span>Status</span>
          <div class="status-pill ${summary.configured ? "ready" : ""}">${summary.maskedKey || "No key shown"}</div>
        </label>
        <div class="field">
          <span>&nbsp;</span>
          <button data-save-provider="${providerId}">Save</button>
        </div>
      </div>
    </div>
  `;

  wrap.querySelector(`[data-save-provider="${providerId}"]`).addEventListener("click", async () => {
    const baseUrl = wrap.querySelector("[data-provider-base]").value.trim();
    if (providerId !== "nvidia") {
      const nextConfig = structuredClone(state.bootstrap.config);
      nextConfig.providers[providerId].baseUrl = baseUrl;
      state.bootstrap.config = nextConfig;
      await api("/api/config", { method: "POST", body: { config: nextConfig } });
    }

    await api("/api/secrets/provider", {
      method: "POST",
      body: {
        providerId,
        apiKey: wrap.querySelector("[data-provider-key]").value,
        maxDailyRequests: Number(wrap.querySelector("[data-provider-cap]").value || 0)
      }
    });
    await refresh();
  });

  return wrap;
}

function renderModelCatalog() {
  elements.modelCatalog.innerHTML = "";
  Object.entries(state.bootstrap.config.providers).forEach(([providerId, provider]) => {
    const node = elements.modelProviderTemplate.content.firstElementChild.cloneNode(true);
    node.querySelector("h3").textContent = providerId;
    node.querySelector("p").textContent = provider.baseUrl;
    const list = node.querySelector(".model-list");

    provider.models.forEach((model, index) => {
      list.appendChild(renderModelRow(providerId, model, index));
    });

    node.querySelector(".add-model-button").addEventListener("click", () => {
      const nextConfig = structuredClone(state.bootstrap.config);
      nextConfig.providers[providerId].models.push({
        id: "",
        enabled: true,
        quality: 75,
        speed: 75,
        priority: 0,
        tags: []
      });
      state.bootstrap.config = nextConfig;
      renderModelCatalog();
    });

    elements.modelCatalog.appendChild(node);
  });
}

function renderModelRow(providerId, model, index) {
  const row = document.createElement("div");
  row.className = "model-row";
  row.innerHTML = `
    <div class="model-top">
      <strong>${escapeHtml(model.id || "New model")}</strong>
      <button class="ghost-button small-button" data-remove-model>Remove</button>
    </div>
    <div class="model-meta">
      <label class="field">
        <span>Model id</span>
        <input data-model-id value="${escapeAttribute(model.id)}" />
      </label>
      <label class="field">
        <span>Quality</span>
        <input data-model-quality type="number" min="1" max="100" value="${model.quality}" />
      </label>
      <label class="field">
        <span>Speed</span>
        <input data-model-speed type="number" min="1" max="100" value="${model.speed}" />
      </label>
      <label class="field">
        <span>Priority</span>
        <input data-model-priority type="number" min="-50" max="50" value="${model.priority || 0}" />
      </label>
      <label class="field">
        <span>Tags</span>
        <input data-model-tags value="${escapeAttribute((model.tags || []).join(", "))}" />
      </label>
      <label class="checkbox-row">
        <input data-model-enabled type="checkbox" ${model.enabled ? "checked" : ""} />
        <span>enabled</span>
      </label>
    </div>
  `;

  row.querySelectorAll("input").forEach((input) => {
    input.addEventListener("input", () => updateModelFromRow(providerId, index, row));
    input.addEventListener("change", () => updateModelFromRow(providerId, index, row));
  });

  row.querySelector("[data-remove-model]").addEventListener("click", () => {
    const nextConfig = structuredClone(state.bootstrap.config);
    nextConfig.providers[providerId].models.splice(index, 1);
    state.bootstrap.config = nextConfig;
    renderModelCatalog();
  });

  return row;
}

function updateModelFromRow(providerId, index, row) {
  const nextConfig = structuredClone(state.bootstrap.config);
  nextConfig.providers[providerId].models[index] = {
    id: row.querySelector("[data-model-id]").value.trim(),
    quality: Number(row.querySelector("[data-model-quality]").value || 75),
    speed: Number(row.querySelector("[data-model-speed]").value || 75),
    priority: Number(row.querySelector("[data-model-priority]").value || 0),
    tags: row.querySelector("[data-model-tags]").value.split(",").map((item) => item.trim()).filter(Boolean),
    enabled: row.querySelector("[data-model-enabled]").checked
  };
  state.bootstrap.config = nextConfig;
}

function renderProviderPulse(byProvider) {
  elements.providerPulse.innerHTML = "";
  const providerIds = Object.keys(state.bootstrap.config.providers);
  providerIds.forEach((providerId) => {
    const info = byProvider[providerId] || { requests: 0, successRate: 0, avgLatencyMs: 0 };
    const item = document.createElement("div");
    item.className = "pulse-item";
    item.innerHTML = `
      <strong>${escapeHtml(providerId)}</strong>
      <div class="provider-meta">${info.requests} recent requests · ${info.avgLatencyMs || 0} ms avg · ${info.successRate || 0}% success</div>
      <div class="pulse-bar"><span style="width:${Math.max(8, info.successRate || 8)}%"></span></div>
    `;
    elements.providerPulse.appendChild(item);
  });
}

function renderRequestRows(rows) {
  elements.requestRows.innerHTML = "";
  if (!rows.length) {
    elements.requestRows.innerHTML = `<tr><td colspan="6">No requests yet. Run a probe or point a client at the gateway.</td></tr>`;
    return;
  }

  rows.forEach((row) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${formatTime(row.at)}</td>
      <td>${escapeHtml(row.providerId)}</td>
      <td>${escapeHtml(row.modelId)}</td>
      <td class="${row.status === "ok" ? "status-ok" : "status-error"}">${escapeHtml(row.status)}</td>
      <td>${row.latencyMs || 0} ms</td>
      <td>${escapeHtml(row.taskType || "")}</td>
    `;
    elements.requestRows.appendChild(tr);
  });
}

async function unlockVault() {
  await api("/api/vault/unlock", {
    method: "POST",
    body: { passphrase: elements.vaultPassphrase.value }
  });
  elements.vaultPassphrase.value = "";
  await refresh();
}

async function lockVault() {
  await api("/api/vault/lock", { method: "POST", body: {} });
  await refresh();
}

async function saveConfig() {
  const nextConfig = structuredClone(state.bootstrap.config);
  nextConfig.activeProfile = elements.activeProfile.value;
  nextConfig.defaultTask = elements.defaultTask.value;
  nextConfig.manualModel = elements.manualModel.value.trim();
  await api("/api/config", {
    method: "POST",
    body: { config: nextConfig }
  });
  await refresh();
}

async function previewRoute() {
  const payload = await api("/api/router/preview", {
    method: "POST",
    body: {
      prompt: elements.probePrompt.value,
      explicitModel: elements.probeModel.value.trim(),
      routeProfile: elements.activeProfile.value
    }
  });

  elements.routePreview.innerHTML = "";
  if (!payload.candidates.length) {
    elements.routePreview.innerHTML = `<div class="preview-card"><strong>No candidates</strong><span>Add credentials and enable at least one model.</span></div>`;
    return;
  }

  payload.candidates.slice(0, 4).forEach((item, index) => {
    const div = document.createElement("div");
    div.className = "preview-card";
    div.innerHTML = `
      <strong>${index === 0 ? "Chosen" : "Fallback"}: ${escapeHtml(item.modelId)}</strong>
      <div class="provider-meta">${escapeHtml(item.providerId)} · score ${item.score} · ${item.reasons.join(" · ")}</div>
    `;
    elements.routePreview.appendChild(div);
  });
}

async function runProbe() {
  elements.probeOutput.textContent = "Running probe...";
  const result = await api("/api/probe", {
    method: "POST",
    body: {
      prompt: elements.probePrompt.value,
      explicitModel: elements.probeModel.value.trim(),
      routeProfile: elements.activeProfile.value
    }
  });
  elements.probeOutput.textContent = `${result.output}\n\nRoute:\n${JSON.stringify(result.route, null, 2)}`;
  await refresh();
}

async function api(url, options = {}) {
  const response = await fetch(url, {
    method: options.method || "GET",
    headers: {
      "Content-Type": "application/json"
    },
    body: options.body ? JSON.stringify(options.body) : undefined
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error?.message || `Request failed: ${response.status}`);
  }
  return payload;
}

function formatTime(value) {
  if (!value) {
    return "";
  }
  return new Date(value).toLocaleTimeString();
}

function escapeHtml(value) {
  return String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeAttribute(value) {
  return escapeHtml(value).replaceAll('"', "&quot;");
}
