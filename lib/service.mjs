import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  endpointOrigin,
  snapshotOf,
} from "./config.mjs";
import { logf } from "./log.mjs";
import { timestamp } from "./record.mjs";
import {
  emptyReportingStats,
  maxOutboxBytes,
  maxOutboxRows,
} from "./store.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const pageDir = path.resolve(here, "..", "page");

let activeServer = null;

export function servicePort(options) {
  const fromOptions = Number(options && options.port);
  if (Number.isInteger(fromOptions) && fromOptions >= 1 && fromOptions <= 65535) {
    return fromOptions;
  }
  const fromEnv = Number(process.env.MAGPIE_USAGE_REPORTING_PORT);
  if (Number.isInteger(fromEnv) && fromEnv >= 1 && fromEnv <= 65535) return fromEnv;
  return 3490;
}

export function reportingSince(period, now) {
  const year = now.getFullYear();
  const month = now.getMonth();
  const day = now.getDate();
  const today = new Date(year, month, day, 0, 0, 0, 0);
  switch (period) {
    case "today":
      return { since: today, period: "today" };
    case "30d":
      return { since: new Date(year, month, day - 29), period: "30d" };
    case "all":
      return { since: null, period: "all" };
    default:
      return { since: new Date(year, month, day - 6), period: "7d" };
  }
}

function sortedProviders(cfg) {
  return [...cfg.providers].sort();
}

function configView(cfg, options) {
  const fingerprint = cfg.fingerprint || "";
  return {
    enabled: cfg.enabled,
    valid: cfg.valid,
    invalidReason: cfg.invalidReason,
    providers: sortedProviders(cfg),
    endpoint: options?.fullEndpoint ? cfg.endpoint : endpointOrigin(cfg.endpoint),
    batchPath: cfg.batchPath,
    runtimeId: cfg.runtimeId,
    ownerBinding: cfg.ownerBinding,
    destinationFingerprint: options?.fullFingerprint ? fingerprint : fingerprint.slice(0, 12),
    sourceId: options?.configuredSource ? cfg.sourceId : options?.resolvedSource || "",
    configuredSourceId: cfg.sourceId,
    agentId: cfg.agentId,
    connectionId: cfg.connectionId,
    credentialSet: Boolean(cfg.runtimeCredential),
  };
}

export function buildStatus(runtime, period) {
  const now = new Date();
  const range = reportingSince(period, now);
  const cfg = runtime.config.current();
  let stats;
  let readError = false;
  try {
    stats = runtime.store.reportingStats(
      cfg.runtimeId,
      cfg.ownerBinding,
      cfg.fingerprint,
      range.since,
    );
  } catch {
    stats = emptyReportingStats();
    readError = true;
  }
  const out = {
    available: true,
    generatedAt: timestamp(now),
    period: range.period,
    since: range.since ? timestamp(range.since) : "",
    config: configView(cfg, {
      fullEndpoint: false,
      fullFingerprint: false,
      resolvedSource: stats.sourceId,
    }),
    uploader: runtime.uploader.snapshot(),
    queue: {
      pending: stats.pending,
      quarantined: stats.quarantined,
      pendingBytes: stats.pendingBytes,
      quarantinedBytes: stats.quarantinedBytes,
      dropped: stats.dropped,
      lastAckAt: stats.lastAck,
      oldestPendingAt: stats.oldestPendingAt,
      otherDestinationRecords: stats.otherDestinationRecords,
      totalRecords: stats.totalRecords,
      totalBytes: stats.totalBytes,
      capacityRecords: maxOutboxRows,
      capacityBytes: maxOutboxBytes,
    },
    ack: {
      accepted: stats.accepted,
      duplicate: stats.duplicate,
      obsolete: stats.obsolete,
      rejected: stats.rejected,
    },
    usage: stats.usage,
    byConversation: stats.byConversation,
    byProvider: stats.byProvider,
    byModel: stats.byModel,
    byProtocol: stats.byProtocol,
    byStatus: stats.byStatus,
    byUsageStatus: stats.byUsageStatus,
    recent: stats.recent,
  };
  if (readError) out.readError = "read_failed";
  return out;
}

export function buildConfig(runtime) {
  const cfg = runtime.config.current();
  if (!runtime.config.hasSnapshot) return null;
  const view = configView(cfg, {
    fullEndpoint: true,
    fullFingerprint: true,
    configuredSource: true,
  });
  return {
    ...view,
    // The credential is never sent back. The form only knows whether one
    // is saved and keeps the existing value when the field is left empty.
    credentialSet: Boolean(cfg.runtimeCredential),
  };
}

async function readBody(req, limit) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > limit) {
      const err = new Error("request body too large");
      err.kind = "too_large";
      throw err;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function setSecurityHeaders(res, port) {
  const sources = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
  res.setHeader(
    "Content-Security-Policy",
    `sandbox allow-scripts; default-src 'none'; ` +
      `script-src 'self' ${sources.join(" ")}; ` +
      `style-src 'self' ${sources.join(" ")}; ` +
      `connect-src 'self' ${sources.join(" ")}; ` +
      `frame-ancestors * wails:`,
  );
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
}

function allowedOrigin(origin, port) {
  if (origin === undefined || origin === "null") return true;
  return (
    origin === `http://127.0.0.1:${port}` ||
    origin === `http://localhost:${port}`
  );
}

function sendJSON(res, status, value) {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
  });
  res.end(body);
}

function sendText(res, status, text) {
  const body = Buffer.from(text, "utf8");
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": body.length,
  });
  res.end(body);
}

function sendFile(res, file, type) {
  let data;
  try {
    data = fs.readFileSync(file);
  } catch {
    sendText(res, 404, "not found");
    return;
  }
  res.writeHead(200, {
    "content-type": type,
    "content-length": data.length,
  });
  res.end(data);
}

function makeHandler(runtime) {
  return async (req, res) => {
    const port = Number(req.socket.localPort) || 0;
    setSecurityHeaders(res, port);
    const host = String(req.headers.host || "").toLowerCase();
    const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
    if (!allowedHosts.has(host)) {
      sendText(res, 403, "forbidden");
      return;
    }
    const origin = req.headers.origin;
    if (!allowedOrigin(origin, port)) {
      sendText(res, 403, "forbidden");
      return;
    }
    if (origin !== undefined) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
    }
    if (req.method === "OPTIONS") {
      const headers = {
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "content-type",
        "Access-Control-Max-Age": "3600",
      }
      if (origin !== undefined) {
        headers["Access-Control-Allow-Origin"] = origin;
        headers.Vary = "Origin";
      }
      res.writeHead(204, headers);
      res.end();
      return;
    }
    let url;
    try {
      url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
    } catch {
      sendText(res, 400, "bad request");
      return;
    }
    const pathname = url.pathname;
    if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      sendFile(res, path.join(pageDir, "service.html"), "text/html; charset=utf-8");
      return;
    }
    if (req.method === "GET" && pathname === "/app.js") {
      sendFile(res, path.join(pageDir, "app.js"), "text/javascript; charset=utf-8");
      return;
    }
    if (req.method === "GET" && pathname === "/i18n.js") {
      sendFile(res, path.join(pageDir, "i18n.js"), "text/javascript; charset=utf-8");
      return;
    }
    if (req.method === "GET" && pathname === "/style.css") {
      sendFile(res, path.join(pageDir, "style.css"), "text/css; charset=utf-8");
      return;
    }
    if (pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "GET" && pathname === "/api/status") {
      sendJSON(res, 200, buildStatus(runtime, url.searchParams.get("period") || "7d"));
      return;
    }
    if (req.method === "GET" && pathname === "/api/config") {
      const config = buildConfig(runtime);
      if (!config) {
        sendJSON(res, 503, { ok: false, error: "config_unreadable" });
        return;
      }
      sendJSON(res, 200, config);
      return;
    }
    if (req.method === "POST" && pathname === "/api/config") {
      let raw;
      try {
        raw = await readBody(req, 64 * 1024);
      } catch (err) {
        if (err?.kind === "too_large") sendJSON(res, 413, { ok: false, error: "too_large" });
        else sendJSON(res, 400, { ok: false, error: "bad_request" });
        return;
      }
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        sendJSON(res, 400, { ok: false, error: "invalid_json" });
        return;
      }
      try {
        const { snapshot } = runtime.config.update(body);
        runtime.uploader.clearSuspensionIfChanged(snapshot);
        if (snapshot.enabled) runtime.uploader.notify();
        sendJSON(res, 200, { ok: true, config: buildConfig(runtime) });
      } catch (err) {
        if (err && err.message === "invalid_config") {
          sendJSON(res, 400, { ok: false, error: "invalid_config" });
        } else {
          logf(`saving configuration: ${err?.message ?? "error"}`);
          sendJSON(res, 500, { ok: false, error: "save_failed" });
        }
      }
      return;
    }
    sendText(res, 404, "not found");
  };
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function startService(runtime, requestedPort) {
  if (!runtime.ready()) throw new Error("usage-reporting runtime is not configured");
  if (activeServer) return activeServer;
  const port =
    Number.isInteger(requestedPort) && requestedPort >= 1 && requestedPort <= 65535
      ? requestedPort
      : servicePort(runtime.options);
  for (let attempt = 0; ; attempt++) {
    const server = http.createServer(makeHandler(runtime));
    try {
      await listen(server, port);
      activeServer = server;
      return server;
    } catch (err) {
      if (err?.code === "EADDRINUSE" && attempt < 49) {
        await sleep(200);
        continue;
      }
      throw err;
    }
  }
}

export function stopService() {
  if (!activeServer) return Promise.resolve();
  const server = activeServer;
  activeServer = null;
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

export { snapshotOf };
