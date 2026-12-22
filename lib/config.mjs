import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const CONFIG_REFRESH_MS = 2000;
export const CONFIG_UNREADABLE_REASON = "configuration is not readable";

const DEFAULT_BATCH_PATH = "/api/runtime/usage/batches";
const DEFAULT_AGENT_ID = "wellcode";
const DEFAULT_CONNECTION_ID = "builtin";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeUUID(value) {
  const text = String(value ?? "").trim();
  return UUID_RE.test(text) ? text.toLowerCase() : "";
}

export function normalizeProviders(value) {
  const out = [];
  const seen = new Set();
  const add = (item) => {
    const id = String(item ?? "").trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push(id);
  };
  if (Array.isArray(value)) {
    for (const item of value) add(item);
  } else if (typeof value === "string") {
    for (const part of value.split(",")) add(part);
  }
  return out;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function rawFromValues(values) {
  const v = values && typeof values === "object" && !Array.isArray(values) ? values : {};
  let endpoint = typeof v.endpoint === "string" ? v.endpoint.trim() : "";
  endpoint = endpoint.replace(/\/+$/, "");
  let batchPath = typeof v.batchPath === "string" ? v.batchPath.trim() : "";
  if (!batchPath) batchPath = DEFAULT_BATCH_PATH;
  const runtimeId = typeof v.runtimeId === "string" ? v.runtimeId.trim() : "";
  const runtimeCredential = typeof v.runtimeCredential === "string" ? v.runtimeCredential.trim() : "";
  const ownerBinding = typeof v.ownerBinding === "string" ? v.ownerBinding.trim() : "";
  const rawSourceId = typeof v.sourceId === "string" ? v.sourceId.trim() : "";
  const sourceId = rawSourceId ? normalizeUUID(rawSourceId) || rawSourceId : "";
  let agentId = typeof v.agentId === "string" ? v.agentId.trim() : "";
  if (!agentId) agentId = DEFAULT_AGENT_ID;
  let connectionId = typeof v.connectionId === "string" ? v.connectionId.trim() : "";
  if (!connectionId) connectionId = DEFAULT_CONNECTION_ID;
  return {
    enabled: v.enabled === true,
    endpoint,
    batchPath,
    runtimeId,
    runtimeCredential,
    ownerBinding,
    sourceId,
    agentId,
    connectionId,
    providers: normalizeProviders(v.providers),
  };
}

export function defaultsRaw() {
  return rawFromValues({});
}

function validateDestination(raw) {
  if (!raw.endpoint) return "endpoint is empty";
  let url;
  try {
    url = new URL(raw.endpoint);
  } catch {
    return "endpoint is not a URL";
  }
  if (!url.protocol || (url.protocol !== "http:" && url.protocol !== "https:") || !url.host) {
    return "endpoint must be an absolute HTTP(S) URL";
  }
  if (url.username || url.password) {
    return "endpoint must not contain user information";
  }
  if (!raw.batchPath.startsWith("/") || raw.batchPath.startsWith("//")) {
    return "batchPath must start with /";
  }
  if (!raw.runtimeId) return "runtimeId is empty";
  if (!raw.runtimeCredential) return "runtimeCredential is empty";
  return "";
}

function validateSelection(raw) {
  if (!raw.ownerBinding) return "ownerBinding is empty";
  if (raw.sourceId && !normalizeUUID(raw.sourceId)) {
    return "sourceId is not a UUID";
  }
  if (!raw.providers.length) return "providers is empty";
  return "";
}

export function destinationFingerprint(endpoint, batchPath, runtimeId, credential) {
  return crypto
    .createHash("sha256")
    .update(String(endpoint) + String(batchPath) + String(runtimeId) + String(credential))
    .digest("hex");
}

export function snapshotOf(rawInput) {
  const raw = rawFromValues(rawInput);
  let invalidReason = validateDestination(raw);
  let fingerprint = "";
  if (!invalidReason) {
    fingerprint = destinationFingerprint(raw.endpoint, raw.batchPath, raw.runtimeId, raw.runtimeCredential);
  }
  if (!raw.enabled) {
    return {
      ...raw,
      selected: new Set(raw.providers),
      fingerprint,
      valid: true,
      invalidReason: "",
    };
  }
  if (!invalidReason) invalidReason = validateSelection(raw);
  return {
    ...raw,
    selected: new Set(raw.providers),
    fingerprint,
    valid: invalidReason === "",
    invalidReason,
  };
}

export function unreadableSnapshot() {
  return {
    ...snapshotOf(defaultsRaw()),
    valid: false,
    invalidReason: CONFIG_UNREADABLE_REASON,
  };
}

export function usable(snapshot) {
  return Boolean(
    snapshot &&
      snapshot.enabled &&
      snapshot.valid &&
      snapshot.fingerprint &&
      snapshot.providers.length > 0,
  );
}

export function selected(snapshot, providerId) {
  return Boolean(providerId && snapshot && snapshot.selected && snapshot.selected.has(providerId));
}

export function endpointOrigin(raw) {
  if (!raw) return "";
  try {
    const url = new URL(raw);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.host || url.username || url.password) {
      return "";
    }
    return url.protocol + "//" + url.host;
  } catch {
    return "";
  }
}

function stripYAMLComment(line) {
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) {
        if (quote === "'" && line[i + 1] === "'") {
          i++;
          continue;
        }
        quote = "";
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  if (quote) throw new Error("unterminated YAML string");
  return line.trimEnd();
}

function parseYAMLScalar(value) {
  const text = value.trim();
  if (text === "") return undefined;
  if (text.startsWith('"')) {
    if (!text.endsWith('"') || text.length < 2) throw new Error("bad YAML double quote");
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed !== "string") throw new Error("not a string");
      return parsed;
    } catch {
      throw new Error("bad YAML double quoted string");
    }
  }
  if (text.startsWith("'")) {
    if (!text.endsWith("'") || text.length < 2) throw new Error("bad YAML single quote");
    return text.slice(1, -1).replace(/''/g, "'");
  }
  const lower = text.toLowerCase();
  if (lower === "true") return true;
  if (lower === "false") return false;
  if (lower === "null" || text === "~") return null;
  return text;
}

function splitYAMLKeyValue(content) {
  let quote = "";
  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) {
        if (quote === "'" && content[i + 1] === "'") {
          i++;
          continue;
        }
        quote = "";
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ":") {
      const key = content.slice(0, i).trim();
      if (!key) throw new Error("empty YAML key");
      return { key, value: content.slice(i + 1) };
    }
  }
  return null;
}

// parseLegacyPluginsYAML reads the narrow subset plugins.yml uses for one
// row: top-level preset, top-level plugins sequence, row mappings and the
// flat config mapping. Anything outside that shape is an error rather than
// a guess, so a malformed file never replaces the last good configuration.
export function parseLegacyPluginsYAML(text) {
  const lines = [];
  for (const rawLine of String(text).split(/\r?\n/)) {
    if (rawLine.includes("\t")) throw new Error("tabs in YAML");
    const cleaned = stripYAMLComment(rawLine);
    if (!cleaned.trim()) continue;
    if (cleaned.trim() === "---" || cleaned.trim() === "...") continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    lines.push({ indent, content: cleaned.slice(indent) });
  }
  let preset = "";
  const plugins = [];
  let i = 0;

  const skipNested = (minIndent) => {
    while (i < lines.length && lines[i].indent > minIndent) i++;
  };

  while (i < lines.length) {
    const line = lines[i];
    if (line.indent !== 0) throw new Error("unexpected YAML indentation");
    const kv = splitYAMLKeyValue(line.content);
    if (!kv) throw new Error("unsupported YAML line");
    const key = String(parseYAMLScalar(kv.key) ?? kv.key);
    const firstValue = kv.value.trim();
    i++;
    if (key === "preset") {
      if (firstValue) {
        const value = parseYAMLScalar(firstValue);
        preset = value == null ? "" : String(value);
      } else {
        skipNested(0);
      }
      continue;
    }
    if (key !== "plugins") {
      if (!firstValue) skipNested(0);
      continue;
    }
    if (firstValue) throw new Error("plugins must be a sequence");
    if (i >= lines.length) return { preset, plugins };
    const seqIndent = lines[i].indent;
    if (!lines[i].content.startsWith("-")) throw new Error("plugins must be a sequence");
    while (
      i < lines.length &&
      lines[i].indent === seqIndent &&
      (lines[i].content === "-" || lines[i].content.startsWith("- "))
    ) {
      const row = {};
      let item = lines[i].content.slice(1).trim();
      let keyIndent = seqIndent + 2;
      i++;
      const readRowEntry = (content, indent) => {
        const entry = splitYAMLKeyValue(content);
        if (!entry) throw new Error("bad plugin row entry");
        const rowKey = String(parseYAMLScalar(entry.key) ?? entry.key);
        const rawValue = entry.value.trim();
        if (rawValue) {
          row[rowKey] = parseYAMLScalar(rawValue);
          return;
        }
        if (i < lines.length && lines[i].indent > indent) {
          if (rowKey !== "config") {
            skipNested(indent);
            row[rowKey] = null;
            return;
          }
          const config = {};
          const configIndent = lines[i].indent;
          while (i < lines.length && lines[i].indent >= configIndent) {
            if (lines[i].indent !== configIndent) throw new Error("nested config mapping");
            const cfg = splitYAMLKeyValue(lines[i].content);
            if (!cfg) throw new Error("bad config entry");
            const cfgKey = String(parseYAMLScalar(cfg.key) ?? cfg.key);
            const cfgValue = cfg.value.trim();
            if (!cfgValue) throw new Error("nested config entry");
            config[cfgKey] = parseYAMLScalar(cfgValue);
            i++;
          }
          row[rowKey] = config;
          return;
        }
        row[rowKey] = null;
      };
      if (item) {
        keyIndent = seqIndent + 2;
        readRowEntry(item, keyIndent);
      } else if (i < lines.length && lines[i].indent > seqIndent) {
        keyIndent = lines[i].indent;
      }
      while (i < lines.length && lines[i].indent > seqIndent) {
        if (lines[i].indent !== keyIndent) throw new Error("bad plugin row indentation");
        const content = lines[i].content;
        i++;
        readRowEntry(content, keyIndent);
      }
      if (typeof row.id === "string") plugins.push(row);
    }
  }
  return { preset, plugins };
}

function importLegacy(directory) {
  const legacyPath = path.join(directory, "plugins.yml");
  let text;
  try {
    text = fs.readFileSync(legacyPath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
  const parsed = parseLegacyPluginsYAML(text);
  const row = parsed.plugins.find((item) => item && item.id === "usage-reporting");
  if (!row) return null;
  let config = {};
  if (row.config !== undefined && row.config !== null) {
    if (typeof row.config !== "object" || Array.isArray(row.config)) {
      throw new Error("usage-reporting config is not a mapping");
    }
    config = row.config;
  }
  const rowOn =
    row.enabled === true ? true : row.enabled === false ? false : parsed.preset !== "essentials";
  const enabled = rowOn && config.enabled === true;
  return rawFromValues({ ...config, enabled });
}

function writeJSONAtomic(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(
    dir,
    `.usage-reporting.json-${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
  );
  const data = JSON.stringify(value, null, 2) + "\n";
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {}
    fs.renameSync(tmp, file);
    try {
      fs.chmodSync(file, 0o600);
    } catch {}
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw err;
  }
}

export class ConfigManager {
  constructor(directory) {
    this.directory = directory;
    this.configPath = path.join(directory, "usage-reporting.json");
    this.lastCheck = 0;
    this.hasSnapshot = false;
    this.readFailed = false;
    this.lastError = "";
    this.raw = defaultsRaw();
    this.snapshot = unreadableSnapshot();
  }

  load() {
    let values = null;
    try {
      const text = fs.readFileSync(this.configPath, "utf8");
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("usage-reporting.json is not an object");
      }
      values = parsed;
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }
    if (values === null) {
      const imported = importLegacy(this.directory);
      if (imported === null) {
        this.raw = defaultsRaw();
      } else {
        this.raw = imported;
        try {
          writeJSONAtomic(this.configPath, this.raw);
        } catch {}
      }
      this.snapshot = snapshotOf(this.raw);
      this.hasSnapshot = true;
      this.readFailed = false;
      this.lastError = "";
      return this.snapshot;
    }
    this.raw = rawFromValues(values);
    this.snapshot = snapshotOf(this.raw);
    this.hasSnapshot = true;
    this.readFailed = false;
    this.lastError = "";
    return this.snapshot;
  }

  current() {
    const now = Date.now();
    if (this.lastCheck === 0 || now - this.lastCheck >= CONFIG_REFRESH_MS) {
      this.lastCheck = now;
      try {
        this.load();
      } catch (err) {
        this.readFailed = true;
        this.lastError =
          err && typeof err.message === "string" && err.message
            ? err.message
            : "configuration read failed";
        if (!this.hasSnapshot) {
          this.raw = defaultsRaw();
          this.snapshot = unreadableSnapshot();
        }
      }
    }
    return this.snapshot;
  }

  rawCurrent() {
    this.current();
    return { ...this.raw, providers: [...this.raw.providers] };
  }

  backupUnreadableConfig() {
    if (!this.readFailed) return;
    try {
      fs.accessSync(this.configPath);
    } catch (err) {
      if (err && err.code === "ENOENT") return;
      throw err;
    }
    let backup = `${this.configPath}.bak`;
    for (let i = 1; ; i++) {
      try {
        fs.accessSync(backup);
      } catch (err) {
        if (err && err.code === "ENOENT") break;
        throw err;
      }
      backup = `${this.configPath}.bak.${i}`;
    }
    fs.copyFileSync(this.configPath, backup, fs.constants.COPYFILE_EXCL);
    try {
      fs.chmodSync(backup, 0o600);
    } catch {}
  }

  update(body) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new Error("invalid_config");
    }
    const base = this.rawCurrent();
    const next = { ...base, providers: [...base.providers] };
    if (hasOwn(body, "enabled")) {
      if (typeof body.enabled !== "boolean") throw new Error("invalid_config");
      next.enabled = body.enabled;
    }
    const stringFields = [
      "endpoint",
      "batchPath",
      "runtimeId",
      "ownerBinding",
      "sourceId",
      "agentId",
      "connectionId",
    ];
    for (const key of stringFields) {
      if (!hasOwn(body, key)) continue;
      if (typeof body[key] !== "string") throw new Error("invalid_config");
      next[key] = body[key];
    }
    if (hasOwn(body, "runtimeCredential")) {
      if (typeof body.runtimeCredential !== "string") throw new Error("invalid_config");
      const credential = body.runtimeCredential.trim();
      if (credential !== "") next.runtimeCredential = credential;
    }
    if (hasOwn(body, "providers")) {
      if (typeof body.providers !== "string" && !Array.isArray(body.providers)) {
        throw new Error("invalid_config");
      }
      next.providers = normalizeProviders(body.providers);
    }
    const raw = rawFromValues(next);
    this.backupUnreadableConfig();
    writeJSONAtomic(this.configPath, raw);
    this.raw = raw;
    this.snapshot = snapshotOf(raw);
    this.hasSnapshot = true;
    this.readFailed = false;
    this.lastError = "";
    this.lastCheck = Date.now();
    return { raw, snapshot: this.snapshot };
  }
}
