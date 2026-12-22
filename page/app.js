(() => {
  const DICTS = globalThis.UR_I18N || {};
  const PERIODS = [
    ["today", "Today"],
    ["7d", "7 days"],
    ["30d", "30 days"],
    ["all", "All"],
  ];

  let lang = "en";
  let table = null;
  let locale = "en";
  let period = "7d";
  let statusData = null;
  let configData = null;
  let statusSeq = 0;
  let timer = 0;
  let visible = true;
  let saving = false;
  let configUnreadable = false;
  let ui = null;
  let formUi = null;
  let numberFmt = null;
  let dateFmt = null;

  function normalizeLang(raw) {
    const value = String(raw || "").trim();
    if (!value) return "";
    if (DICTS[value]) return value;
    const lower = value.toLowerCase();
    if (
      lower.startsWith("zh-tw") ||
      lower.startsWith("zh-hk") ||
      lower.startsWith("zh-mo") ||
      lower.includes("hant")
    ) {
      return "zh-TW";
    }
    if (lower.startsWith("zh")) return "zh";
    const base = lower.split("-")[0];
    return DICTS[base] ? base : "";
  }

  function setLanguage(raw, fallbackLocale) {
    const picked = normalizeLang(raw) || normalizeLang(fallbackLocale) || "en";
    lang = picked;
    table = picked === "en" ? null : DICTS[picked] || null;
    locale = picked === "en" ? "en" : picked;
    numberFmt = null;
    dateFmt = null;
    document.documentElement.lang = picked;
  }

  function t(key, vars) {
    let text = (table && table[key]) || key;
    if (vars) {
      for (const [name, value] of Object.entries(vars)) {
        text = text.replaceAll(`{${name}}`, String(value));
      }
    }
    return text;
  }

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function clear(node) {
    node.replaceChildren();
  }

  function code(value) {
    if (value === undefined || value === null || value === "") return "—";
    return el("code", "ur-code", String(value));
  }

  function fmtN(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return "0";
    if (!numberFmt) {
      try {
        numberFmt = new Intl.NumberFormat(locale);
      } catch {
        numberFmt = new Intl.NumberFormat("en");
      }
    }
    return numberFmt.format(n);
  }

  function fmtBytes(value) {
    let n = Math.max(0, Number(value) || 0);
    if (n < 1024) return `${fmtN(Math.round(n))} B`;
    const units = ["KiB", "MiB", "GiB"];
    let unit = 0;
    n /= 1024;
    while (n >= 1024 && unit < units.length - 1) {
      n /= 1024;
      unit++;
    }
    let text;
    try {
      text = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(n);
    } catch {
      text = n.toFixed(1);
    }
    return `${text} ${units[unit]}`;
  }

  function validDate(value) {
    if (!value) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  function dateFormatter() {
    if (dateFmt) return dateFmt;
    try {
      dateFmt = new Intl.DateTimeFormat(locale, {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
    } catch {
      dateFmt = new Intl.DateTimeFormat("en");
    }
    return dateFmt;
  }

  function stamp(value) {
    const date = validDate(value);
    if (!date) return "—";
    return dateFormatter().format(date);
  }

  function ago(value) {
    const date = validDate(value);
    if (!date) return "";
    const seconds = Math.round((date.getTime() - Date.now()) / 1000);
    const abs = Math.abs(seconds);
    let unit = "second";
    let amount = seconds;
    if (abs >= 86400) {
      unit = "day";
      amount = Math.round(seconds / 86400);
    } else if (abs >= 3600) {
      unit = "hour";
      amount = Math.round(seconds / 3600);
    } else if (abs >= 60) {
      unit = "minute";
      amount = Math.round(seconds / 60);
    }
    try {
      return new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(amount, unit);
    } catch {
      return "";
    }
  }

  function when(value) {
    if (!validDate(value)) return "—";
    const relative = ago(value);
    return relative ? `${stamp(value)} · ${relative}` : stamp(value);
  }

  function percent(value) {
    return `${(Number(value) * 100).toFixed(1)}%`;
  }

  function pill(text, kind) {
    return el("span", `ur-pill ${kind || "off"}`, text);
  }

  function badge(value) {
    const text = value === undefined || value === null || value === "" ? "unknown" : String(value);
    const kind =
      text === "completed" || text === "complete"
        ? "good"
        : text === "failed"
          ? "bad"
          : ["cancelled", "partial", "interrupted"].includes(text)
            ? "warn"
            : text === "running"
              ? "info"
              : "off";
    return el("span", `ur-badge ${kind}`, text);
  }

  function alert(text, kind) {
    return el("div", `ur-alert ${kind || "warn"}`, text);
  }

  function card(title) {
    const section = el("section", "ur-card");
    const head = el("div", "ur-card-head");
    head.append(el("h3", "", title));
    const body = el("div", "ur-card-body");
    section.append(head, body);
    return { el: section, head, body };
  }

  function kv(label, value) {
    const row = el("div", "ur-kv");
    row.append(el("span", "k", label));
    const box = el("span", "v");
    if (value instanceof Node) box.append(value);
    else box.textContent = value === undefined || value === null || value === "" ? "—" : String(value);
    row.append(box);
    return row;
  }

  function kpi(label, value, hint) {
    const box = el("div", "ur-kpi");
    box.append(el("div", "k", label), el("div", "v", value));
    if (hint) box.append(el("div", "h", hint));
    return box;
  }

  function buildShell() {
    const app = document.getElementById("app");
    clear(app);
    const page = el("div", "ur-page");
    const head = el("div", "ur-head");
    const lead = el("div", "ur-lead");
    const title = el("h1", "ur-title");
    const sub = el("p", "ur-sub");
    lead.append(title, sub);
    const tools = el("div", "ur-tools");
    const periodBox = el("div", "ur-periods");
    const periodButtons = new Map();
    for (const [id, labelKey] of PERIODS) {
      const button = el("button", "ur-period-btn");
      button.type = "button";
      button.addEventListener("click", () => {
        if (period === id) return;
        period = id;
        syncPeriodButtons();
        loadStatus();
      });
      periodButtons.set(id, { button, labelKey });
      periodBox.append(button);
    }
    const reload = el("button", "ur-reload");
    reload.type = "button";
    reload.append(el("span", "ur-reload-icon", "↻"));
    reload.addEventListener("click", () => loadAll());
    tools.append(periodBox, reload);

    const notes = el("div", "ur-notes");
    const noteConfig = el("p", "ur-note ur-readonly");
    const notePrivacy = el("p", "ur-note");
    const noteTurns = el("p", "ur-note");
    notes.append(noteConfig, notePrivacy, noteTurns);

    const configPanel = el("div", "ur-config-panel");
    const statusBody = el("div", "ur-body");
    statusBody.setAttribute("aria-live", "polite");
    page.append(head, notes, configPanel, statusBody);
    app.append(page);
    ui = {
      title,
      sub,
      periodButtons,
      reload,
      noteConfig,
      notePrivacy,
      noteTurns,
      configPanel,
      statusBody,
    };
    applyShellText();
    syncPeriodButtons();
  }

  function syncPeriodButtons() {
    if (!ui) return;
    for (const [id, item] of ui.periodButtons) {
      const active = id === period;
      item.button.classList.toggle("active", active);
      item.button.setAttribute("aria-pressed", active ? "true" : "false");
    }
  }

  function applyShellText() {
    if (!ui) return;
    document.title = t("Usage reporting");
    document.documentElement.lang = lang;
    ui.title.textContent = t("Usage reporting");
    ui.sub.textContent = t(
      "Model-request usage recorded for the selected providers in this computer's local reporting store and outbox.",
    );
    ui.noteConfig.textContent = t(
      "Changes to collector settings are saved locally. This page never uploads a batch, recovers records, or contacts the collector.",
    );
    ui.notePrivacy.textContent = t(
      "Only model-request metadata and token counts are stored. Request and response bodies, cookies, authorization headers, provider keys and raw error text are never stored.",
    );
    ui.noteTurns.textContent = t(
      "Reported conversations and turns are derived from observed HTTP requests. A turn is finished when the next user turn is observed; a turn still running at shutdown is recovered as interrupted.",
    );
    const reloadLabel = t("Reload reporting figures");
    ui.reload.title = reloadLabel;
    ui.reload.setAttribute("aria-label", reloadLabel);
    for (const item of ui.periodButtons.values()) {
      item.button.textContent = t(item.labelKey);
      item.button.title = t(item.labelKey);
    }
  }

  function readFormValues() {
    if (!formUi) return null;
    const inputs = formUi.inputs;
    return {
      enabled: inputs.enabled.checked,
      endpoint: inputs.endpoint.value,
      batchPath: inputs.batchPath.value,
      runtimeId: inputs.runtimeId.value,
      ownerBinding: inputs.ownerBinding.value,
      sourceId: inputs.sourceId.value,
      agentId: inputs.agentId.value,
      connectionId: inputs.connectionId.value,
      providers: inputs.providers.value,
      runtimeCredential: inputs.runtimeCredential.value,
    };
  }

  function valuesFromConfig(cfg) {
    return {
      enabled: Boolean(cfg.enabled),
      endpoint: cfg.endpoint || "",
      batchPath: cfg.batchPath || "",
      runtimeId: cfg.runtimeId || "",
      ownerBinding: cfg.ownerBinding || "",
      sourceId: cfg.sourceId || "",
      agentId: cfg.agentId || "",
      connectionId: cfg.connectionId || "",
      providers: Array.isArray(cfg.providers) ? cfg.providers.join(", ") : "",
      runtimeCredential: "",
    };
  }

  function unreadableConfig() {
    const cfg = statusData?.config || {};
    return {
      enabled: cfg.enabled === true,
      valid: false,
      invalidReason: cfg.invalidReason || "configuration is not readable",
      providers: Array.isArray(cfg.providers) ? cfg.providers : [],
      endpoint: cfg.endpoint || "",
      batchPath: cfg.batchPath || "/api/runtime/usage/batches",
      runtimeId: cfg.runtimeId || "",
      ownerBinding: cfg.ownerBinding || "",
      destinationFingerprint: cfg.destinationFingerprint || "",
      sourceId: cfg.configuredSourceId || cfg.sourceId || "",
      configuredSourceId: cfg.configuredSourceId || "",
      agentId: cfg.agentId || "wellcode",
      connectionId: cfg.connectionId || "builtin",
      credentialSet: Boolean(cfg.credentialSet),
    };
  }

  function formInput(name, type, value) {
    const input = document.createElement("input");
    input.id = `ur-cfg-${name}`;
    input.name = name;
    input.type = type || "text";
    input.value = value || "";
    input.autocomplete = "off";
    input.spellcheck = false;
    return input;
  }

  function field(labelKey, input, hintKey, className) {
    const label = el("label", `ur-field${className ? ` ${className}` : ""}`);
    label.htmlFor = input.id;
    const inputLabel = el("span", "ur-field-label", t(labelKey));
    label.append(inputLabel, input);
    if (hintKey) label.append(el("span", "ur-field-hint", t(hintKey)));
    return { label, inputLabel, hint: hintKey ? label.lastElementChild : null };
  }

  function updateConfigSummary() {
    if (!formUi) return;
    const cfg = configData || {};
    const statusCfg = statusData?.config || {};
    formUi.credentialValue.textContent = cfg.credentialSet
      ? t("Credential is set")
      : t("No credential is set");
    formUi.fingerprint.replaceChildren(code(cfg.destinationFingerprint));
    formUi.source.replaceChildren(code(statusCfg.sourceId));
  }

  function renderConfigLoading() {
    if (!ui) return;
    clear(ui.configPanel);
    const box = card(t("Reporting configuration"));
    box.body.append(el("p", "ur-none", t("Loading configuration…")));
    ui.configPanel.append(box.el);
  }

  function renderConfigError() {
    renderConfigForm(unreadableConfig(), null, true);
  }

  function renderConfigForm(cfg, preserved, unreadable) {
    if (!ui) return;
    clear(ui.configPanel);
    const values = preserved || valuesFromConfig(cfg);
    const box = card(t("Reporting configuration"));

    const summary = el("div", "ur-form-summary");
    const credentialValue = el("span", "v");
    const fingerprint = el("span", "v");
    const source = el("span", "v");
    const summaryRows = [
      ["Credential", credentialValue],
      ["Destination fingerprint", fingerprint],
      ["Local reporting source", source],
    ];
    for (const [labelKey, valueNode] of summaryRows) {
      const row = el("div", "ur-kv");
      row.append(el("span", "k", t(labelKey)), valueNode);
      summary.append(row);
    }
    box.body.append(summary);

    if (unreadable) {
      box.body.append(alert(t("The configuration couldn't be read."), "bad"));
    } else if (!cfg.valid) {
      const warn = alert(t("The saved reporting settings can't be used yet."), "warn");
      if (cfg.invalidReason) {
        warn.append(document.createElement("br"), code(cfg.invalidReason));
      }
      box.body.append(warn);
    }
    if (!cfg.enabled) {
      box.body.append(
        el(
          "p",
          "ur-caption",
          t("Reporting is off, so new requests aren't recorded and nothing is uploaded."),
        ),
      );
    }

    const form = el("form", "ur-form");
    form.noValidate = true;
    const grid = el("div", "ur-form-grid");

    const enabledInput = document.createElement("input");
    enabledInput.id = "ur-cfg-enabled";
    enabledInput.name = "enabled";
    enabledInput.type = "checkbox";
    enabledInput.checked = Boolean(values.enabled);
    const toggle = el("label", "ur-toggle ur-span-2");
    toggle.htmlFor = enabledInput.id;
    toggle.append(enabledInput, el("span", "", t("Enable reporting")));
    grid.append(toggle);

    const inputs = { enabled: enabledInput };
    const add = (name, type, labelKey, hintKey, className) => {
      const input = formInput(name, type, values[name]);
      const built = field(labelKey, input, hintKey, className);
      inputs[name] = input;
      grid.append(built.label);
    };
    add("endpoint", "text", "Collector endpoint", "Absolute HTTP(S) origin of the runtime usage service.", "ur-span-2");
    add("batchPath", "text", "Batch path", "Path appended to the collector endpoint.");
    add("runtimeId", "text", "Runtime ID", "Value sent as x-code-runtime-id.");
    add("ownerBinding", "text", "Owner binding", "Stable local identity partition for this runtime.");
    add(
      "sourceId",
      "text",
      "Usage source ID",
      "Stable usage source ID from the WellCode client; leave empty to create one locally.",
    );
    add("agentId", "text", "Agent ID", "Agent ID written to turn and model-request records.");
    add(
      "connectionId",
      "text",
      "Connection ID",
      "Connection ID written to model-request records.",
    );
    add(
      "providers",
      "text",
      "Selected providers",
      "Comma-separated stable provider IDs.",
      "ur-span-2",
    );

    const credential = formInput("runtimeCredential", "password", values.runtimeCredential);
    credential.autocomplete = "new-password";
    credential.placeholder = cfg.credentialSet
      ? t("Leave empty to keep the saved credential")
      : t("No credential is set");
    const credentialField = field(
      "Runtime credential",
      credential,
      "The credential is never shown again after it is saved.",
      "ur-span-2",
    );
    inputs.runtimeCredential = credential;
    grid.append(credentialField.label);

    const actions = el("div", "ur-form-actions");
    const saveButton = el("button", "ur-save", t("Save configuration"));
    saveButton.type = "submit";
    const message = el("span", "ur-save-msg");
    message.setAttribute("aria-live", "polite");
    actions.append(saveButton, message);

    form.append(grid, actions);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      submitConfig();
    });
    box.body.append(form);
    ui.configPanel.append(box.el);
    formUi = {
      form,
      inputs,
      saveButton,
      message,
      credentialValue,
      fingerprint,
      source,
    };
    updateConfigSummary();
  }

  async function submitConfig() {
    if (saving || !formUi) return;
    saving = true;
    formUi.message.textContent = "";
    formUi.message.className = "ur-save-msg";
    formUi.saveButton.disabled = true;
    formUi.saveButton.textContent = t("Saving…");
    const payload = readFormValues();
    payload.providers = String(payload.providers || "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    payload.runtimeCredential = String(payload.runtimeCredential || "").trim();
    let res;
    let body = null;
    try {
      res = await fetch("api/config", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      try {
        body = await res.json();
      } catch {}
    } catch {
      res = null;
    }
    saving = false;
    if (!res) {
      if (formUi) {
        formUi.saveButton.disabled = false;
        formUi.saveButton.textContent = t("Save configuration");
        showConfigMessage(t("The configuration couldn't be saved."), "bad");
      }
      return;
    }
    if (!res.ok) {
      if (formUi) {
        formUi.saveButton.disabled = false;
        formUi.saveButton.textContent = t("Save configuration");
        const key =
          body?.error === "invalid_config"
            ? "The configuration is invalid."
            : "The configuration couldn't be saved.";
        showConfigMessage(t(key), "bad");
      }
      return;
    }
    configData = body?.config || (await loadConfigOnly());
    renderConfigForm(configData);
    if (formUi) showConfigMessage(t("Configuration saved."), "good");
    await loadStatus();
  }

  function showConfigMessage(text, kind) {
    if (!formUi) return;
    formUi.message.textContent = text;
    formUi.message.className = `ur-save-msg ${kind || ""}`;
  }

  async function fetchConfig() {
    const res = await fetch("api/config", { cache: "no-store" });
    if (!res.ok) throw new Error(`config ${res.status}`);
    return res.json();
  }

  async function loadConfigOnly() {
    try {
      return await fetchConfig();
    } catch {
      return null;
    }
  }

  async function loadConfig() {
    if (!configData) renderConfigLoading();
    try {
      const next = await fetchConfig();
      configUnreadable = false;
      configData = next;
      renderConfigForm(next);
    } catch {
      if (!configData) {
        configUnreadable = true;
        renderConfigError();
      }
    }
  }

  async function loadStatus(quiet) {
    const seq = ++statusSeq;
    if (!statusData && !quiet) {
      clear(ui.statusBody);
      ui.statusBody.append(el("div", "ur-loading", t("Reading the local reporting figures…")));
    }
    ui.reload.classList.add("busy");
    try {
      const res = await fetch(`api/status?period=${encodeURIComponent(period)}`, {
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`status ${res.status}`);
      const next = await res.json();
      if (seq !== statusSeq) return;
      statusData = next;
      const unreadableReason = next.config?.invalidReason === "configuration is not readable";
      if (configUnreadable && !unreadableReason) loadConfig();
      renderStatus(next);
      updateConfigSummary();
    } catch {
      if (seq !== statusSeq) return;
      if (statusData) {
        renderStatus(statusData, "read");
      } else {
        clear(ui.statusBody);
        const warn = alert(t("The local reporting figures couldn't be read."), "bad");
        warn.append(el("div", "ur-alert-sub", t("Nothing was changed. The reporting store stays as it was.")));
        ui.statusBody.append(warn);
      }
    } finally {
      if (seq === statusSeq) ui.reload.classList.remove("busy");
    }
  }

  async function loadAll() {
    statusData = null;
    await Promise.all([loadConfig(), loadStatus()]);
  }

  function senderLabel(sender) {
    if (sender.suspended) {
      return { text: t("Sender is paused after an authorization error"), kind: "bad" };
    }
    if (sender.inFlight) return { text: t("A batch is being sent now"), kind: "info" };
    if (!sender.running) return { text: t("Sender is stopped"), kind: "off" };
    if (Number(sender.failures) > 0) {
      return { text: t("Sender is waiting before the next attempt"), kind: "warn" };
    }
    return { text: t("Sender is ready"), kind: "good" };
  }

  function renderStatus(data, extraError) {
    clear(ui.statusBody);
    if (!data || data.available !== true) {
      const box = card(t("The usage-reporting plugin is not active in this window."));
      box.body.append(
        el(
          "p",
          "ur-none",
          t("Turn the plugin on under Plugins to record model-request usage for the selected providers."),
        ),
      );
      if (data?.reason) box.body.append(code(data.reason));
      ui.statusBody.append(box.el);
      return;
    }

    const cfg = data.config || {};
    const sender = data.uploader || {};
    const queue = data.queue || {};
    const ack = data.ack || {};
    const usage = data.usage || {};

    const pills = el("div", "ur-pills");
    const senderState = senderLabel(sender);
    pills.append(
      pill(cfg.enabled ? t("Reporting is on") : t("Reporting is off"), cfg.enabled ? "good" : "off"),
      pill(
        cfg.valid ? t("Configuration is ready") : t("Configuration needs attention"),
        cfg.valid ? "good" : "warn",
      ),
      pill(senderState.text, senderState.kind),
    );
    ui.statusBody.append(pills);

    if (extraError) {
      ui.statusBody.append(alert(t("The local reporting figures couldn't be read."), "bad"));
    }
    if (data.readError) {
      ui.statusBody.append(
        alert(
          t(
            "The local reporting database reported a read error. The figures below are empty and no rows were changed.",
          ),
          "warn",
        ),
      );
    }

    ui.statusBody.append(renderKpis(usage));
    if (!(Number(usage.requests) > 0)) {
      ui.statusBody.append(
        el("p", "ur-empty-line", t("No model-request usage has been recorded for this period.")),
      );
    }

    const top = el("div", "ur-grid");
    top.append(renderSenderCard(sender), renderQueueCard(queue, ack));
    ui.statusBody.append(top);

    const ranks = el("div", "ur-grid");
    ranks.append(
      renderRankCard(t("Reported turns by conversation"), data.byConversation),
      renderRankCard(t("Reported usage by provider"), data.byProvider),
      renderRankCard(t("Reported usage by model"), data.byModel),
      renderRankCard(t("Reported usage by protocol"), data.byProtocol),
      renderRankCard(t("Reported requests by status"), data.byStatus),
      renderRankCard(t("Reported requests by usage status"), data.byUsageStatus),
    );
    ui.statusBody.append(ranks, renderRecentCard(data.recent));

    const foot = el("div", "ur-foot");
    foot.append(
      el("span", "", t("Figures read {time}", { time: when(data.generatedAt) })),
      el("span", "", t("This page reads again every 15 seconds while it stays open.")),
    );
    ui.statusBody.append(foot);
  }

  function renderKpis(usage) {
    const requests = Number(usage.requests) || 0;
    const total = Number(usage.totalTokens) || 0;
    const cacheRead = Number(usage.cacheReadTokens) || 0;
    const running = Number(usage.running) || 0;
    const runningTurns = Number(usage.runningTurns) || 0;
    const grid = el("div", "ur-kpis");
    grid.append(
      kpi(
        t("Reported requests"),
        fmtN(requests),
        running > 0 ? t("{n} still running", { n: fmtN(running) }) : "",
      ),
      kpi(t("Reported conversations"), fmtN(usage.conversations)),
      kpi(t("Reported messages"), fmtN(usage.messages)),
      kpi(t("Reported user messages"), fmtN(usage.userMessages)),
      kpi(t("Reported assistant replies"), fmtN(usage.assistantReplies)),
      kpi(
        t("Reported turns"),
        fmtN(usage.turns),
        runningTurns > 0 ? t("{n} still running", { n: fmtN(runningTurns) }) : "",
      ),
      kpi(t("Reported input tokens"), fmtN(usage.inputTokens)),
      kpi(t("Reported output tokens"), fmtN(usage.outputTokens)),
      kpi(t("Reported total tokens"), fmtN(total)),
      kpi(t("Cache-read tokens"), fmtN(cacheRead)),
      kpi(t("Reasoning tokens"), fmtN(usage.reasoningTokens)),
      kpi(
        t("Average tokens per reported request"),
        requests ? fmtN(Math.round(total / requests)) : "—",
      ),
      kpi(
        t("Cache-read share of reported tokens"),
        total ? percent(cacheRead / total) : "—",
      ),
    );
    return grid;
  }

  function renderSenderCard(sender) {
    const box = card(t("Sender state"));
    const state = senderLabel(sender);
    box.body.append(
      kv(t("Sender state"), pill(state.text, state.kind)),
      kv(t("Failed attempts"), fmtN(sender.failures || 0)),
      kv(t("Last attempt"), when(sender.lastAttemptAt)),
      kv(t("Last successful upload"), when(sender.lastSuccessAt)),
      kv(t("Last upload error"), when(sender.lastErrorAt)),
      kv(t("Last error code"), code(sender.lastErrorCode)),
    );
    if (sender.suspended) {
      box.body.append(
        alert(
          t(
            "The collector answered 401 or 403, so the sender stopped. Recording continues. Uploads resume after the collector destination or owner binding changes.",
          ),
          "bad",
        ),
      );
    } else if (Number(sender.failures) > 0) {
      box.body.append(
        alert(
          t("The sender is backing off after failed attempts. Recording continues while it waits."),
          "warn",
        ),
      );
    } else if (!sender.lastAttemptAt) {
      box.body.append(el("p", "ur-caption", t("The sender hasn't attempted an upload yet.")));
    }
    return box.el;
  }

  function renderQueueCard(queue, ack) {
    const box = card(t("Reporting queue"));
    const mini = el("div", "ur-mini");
    for (const [label, value] of [
      [t("Pending records"), fmtN(queue.pending || 0)],
      [t("Quarantined records"), fmtN(queue.quarantined || 0)],
      [t("Pending bytes"), fmtBytes(queue.pendingBytes || 0)],
      [t("Quarantined bytes"), fmtBytes(queue.quarantinedBytes || 0)],
      [t("Stored records"), fmtN(queue.totalRecords || 0)],
      [t("Stored bytes"), fmtBytes(queue.totalBytes || 0)],
    ]) {
      const cell = el("div", "ur-mini-box");
      cell.append(el("span", "k", label), el("span", "v", value));
      mini.append(cell);
    }
    box.body.append(mini);
    box.body.append(
      capacity(
        t("Record capacity"),
        Number(queue.totalRecords) || 0,
        Number(queue.capacityRecords) || 0,
        fmtN,
      ),
      capacity(
        t("Byte capacity"),
        Number(queue.totalBytes) || 0,
        Number(queue.capacityBytes) || 0,
        fmtBytes,
      ),
      kv(t("Dropped by retention"), fmtN(queue.dropped || 0)),
      kv(t("Oldest pending record"), when(queue.oldestPendingAt)),
      kv(t("Last collector acknowledgement"), when(queue.lastAckAt)),
      kv(t("Records for another destination"), fmtN(queue.otherDestinationRecords || 0)),
    );
    box.body.append(
      el("h3", "ur-subhead", t("Collector acknowledgements")),
      kv(t("Accepted"), fmtN(ack.accepted || 0)),
      kv(t("Duplicate"), fmtN(ack.duplicate || 0)),
      kv(t("Obsolete"), fmtN(ack.obsolete || 0)),
      kv(t("Rejected"), fmtN(ack.rejected || 0)),
    );
    if (Number(queue.otherDestinationRecords) > 0) {
      box.body.append(
        alert(
          t(
            "Records for another destination stay stored. The current collector receives only records saved for its destination.",
          ),
          "warn",
        ),
      );
    }
    return box.el;
  }

  function capacity(label, used, limit, format) {
    const box = el("div", "ur-cap");
    const ratio = limit > 0 ? Math.min(1, used / limit) : 0;
    const head = el("div", "ur-cap-head");
    head.append(
      el("span", "k", label),
      el("span", "v", `${format(used)} / ${format(limit)} · ${(ratio * 100).toFixed(1)}%`),
    );
    const progress = document.createElement("progress");
    progress.className = "ur-progress";
    progress.max = limit > 0 ? limit : 1;
    progress.value = limit > 0 ? Math.min(used, limit) : 0;
    progress.setAttribute("aria-label", label);
    if (ratio >= 0.8) progress.classList.add("hot");
    box.append(head, progress);
    return box;
  }

  function renderRankCard(title, rows) {
    const box = card(title);
    const list = Array.isArray(rows) ? rows : [];
    if (!list.length) {
      box.body.append(el("p", "ur-none", t("No rows in this period.")));
      return box.el;
    }
    let max = 1;
    for (const row of list) max = Math.max(max, Number(row.count) || 0);
    const rank = el("div", "ur-rank");
    for (const row of list) {
      const key = String(row.key ?? "unknown");
      const count = Number(row.count) || 0;
      const tokens = Number(row.totalTokens) || 0;
      const line = el("div", "ur-rank-row");
      const name = el("span", "ur-rank-key", key);
      name.title = key;
      const progress = document.createElement("progress");
      progress.className = "ur-progress ur-rank-progress";
      progress.max = max;
      progress.value = count;
      progress.setAttribute("aria-label", key);
      const num = el("span", "ur-rank-num");
      num.append(
        el("b", "", fmtN(count)),
        document.createTextNode(` · ${fmtN(tokens)} ${t("Tokens")}`),
      );
      const latest = Number(row.latestTurn) || 0;
      if (latest > 0) {
        num.append(document.createTextNode(` · ${t("Latest turn")} #${fmtN(latest)}`));
      }
      line.append(name, progress, num);
      rank.append(line);
    }
    box.body.append(rank);
    return box.el;
  }

  function renderRecentCard(rows) {
    const box = card(t("Latest reported requests"));
    const list = Array.isArray(rows) ? rows : [];
    if (!list.length) {
      box.body.append(el("p", "ur-none", t("No recent model-request records.")));
      return box.el;
    }
    const wrap = el("div", "ur-table-wrap");
    const table = el("table", "ur-table");
    const head = el("thead");
    const headRow = el("tr");
    for (const name of [
      t("Reported at"),
      t("Conversation ID"),
      t("Turn"),
      t("Reported provider"),
      t("Reported model"),
      t("Reported protocol"),
      t("Reported outcome"),
      t("Token completeness"),
      t("Reported tokens"),
      t("Record revision"),
    ]) {
      headRow.append(el("th", "", name));
    }
    head.append(headRow);
    const body = el("tbody");
    for (const row of list) {
      const tr = el("tr");
      tr.append(
        el("td", "ur-nowrap", when(row.at)),
        el("td", "ur-nowrap", conversation(row.conversationId)),
        el("td", "ur-num", turn(row.turnOrdinal)),
        el("td", "", code(row.provider)),
        el("td", "", code(row.model)),
        el("td", "", code(row.protocol)),
        el("td", "", badge(row.status)),
        el("td", "", badge(row.usageStatus)),
        el("td", "ur-nowrap", tokens(row)),
        el("td", "ur-num", String(row.revision ?? "")),
      );
      body.append(tr);
    }
    table.append(head, body);
    wrap.append(table);
    box.body.append(wrap);
    return box.el;
  }

  function conversation(value) {
    const id = String(value || "");
    if (!id) return "—";
    const short = id.length > 18 ? `${id.slice(0, 8)}…${id.slice(-6)}` : id;
    const node = el("code", "ur-code", short);
    node.title = id;
    return node;
  }

  function turn(value) {
    const ordinal = Number(value) || 0;
    if (ordinal <= 0) {
      const node = el("span", "ur-muted", "—");
      node.title = t("Unknown turn");
      return node;
    }
    return el("span", "", `#${fmtN(ordinal)}`);
  }

  function tokens(row) {
    const one = (value) =>
      value === undefined || value === null ? "—" : fmtN(value);
    return `${one(row.inputTokens)} / ${one(row.outputTokens)} / ${one(row.totalTokens)}`;
  }

  function applyLiveTheme(theme) {
    if (!theme || typeof theme !== "object") return;
    if (typeof theme.dark === "boolean") {
      document.documentElement.dataset.theme = theme.dark ? "dark" : "light";
    }
    const next = normalizeLang(theme.lang);
    if (next && next !== lang) {
      const draft = readFormValues();
      setLanguage(next, theme.lang);
      applyShellText();
      if (configData) renderConfigForm(configData, draft);
      if (statusData) renderStatus(statusData);
    }
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    const message = event.data;
    if (!message || message.magpie !== 1) return;
    if (message.event === "theme") {
      applyLiveTheme(message.data);
      return;
    }
    if (message.event === "visibility") {
      visible = message.data?.visible !== false;
      if (visible) loadStatus(true);
    }
  });

  async function init() {
    const params = new URLSearchParams(location.search);
    setLanguage(params.get("lang"), navigator.language);
    const initialTheme = params.get("theme");
    if (initialTheme === "dark" || initialTheme === "light") {
      document.documentElement.dataset.theme = initialTheme;
    }
    buildShell();
    await loadAll();
    timer = setInterval(() => {
      if (visible) loadStatus(true);
    }, 15000);
  }

  window.addEventListener("pagehide", () => clearInterval(timer));
  init();
})();
