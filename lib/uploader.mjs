import { CONFIG_REFRESH_MS, usable } from "./config.mjs";
import { timestamp } from "./record.mjs";
import { batchRows } from "./store.mjs";
import { logf } from "./log.mjs";

const uploadTimeoutMs = 10000;
const initialUploadMaxMs = 3000;
const urgentUploadDelayMs = 1000;
const regularUploadDelayMs = 30000;
const maxUploadBackoffMs = 5 * 60 * 1000;
const maxUploadFailures = 4;
const maxACKResponseBytes = 1 << 20;

function randomMillis(max) {
  if (!(max > 0)) return 0;
  return Math.floor(Math.random() * (max + 1));
}

function optionalTimestamp(value) {
  if (!value) return "";
  return timestamp(value);
}

function markedError(kind, message) {
  const err = new Error(message || kind);
  err.kind = kind;
  return err;
}

function httpStatusError(code) {
  const err = new Error(`usage upload returned HTTP ${code}`);
  err.httpStatus = code;
  return err;
}

export function statusCode(err) {
  if (!err) return "";
  if (
    typeof err.httpStatus === "number" &&
    err.httpStatus >= 100 &&
    err.httpStatus <= 999
  ) {
    return `http_${err.httpStatus}`;
  }
  if (err.kind === "malformed_ack") return "malformed_ack";
  if (err.kind === "timeout") return "timeout";
  if (err.kind === "transport") return "transport";
  return "unknown";
}

function failureDelay(failures) {
  let count = failures;
  if (count < 1) count = 1;
  if (count > maxUploadFailures) count = maxUploadFailures;
  return Math.min(maxUploadBackoffMs, 30000 * 2 ** count);
}

export function parseACK(raw) {
  let top;
  try {
    top = JSON.parse(raw.toString("utf8"));
  } catch {
    throw markedError("malformed_ack", "malformed usage ack");
  }
  if (!top || typeof top !== "object" || Array.isArray(top)) {
    throw markedError("malformed_ack", "malformed usage ack");
  }
  if (!Object.prototype.hasOwnProperty.call(top, "ack") || !Array.isArray(top.ack)) {
    throw markedError("malformed_ack", "malformed usage ack");
  }
  const out = [];
  for (const entry of top.ack) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const entityType = entry.entityType;
    const entityId = entry.entityId;
    const revision = entry.revision;
    const result = entry.result;
    if (typeof entityType !== "string" || typeof entityId !== "string") continue;
    if (!Number.isSafeInteger(revision)) continue;
    if (!["accepted", "duplicate", "obsolete", "rejected"].includes(result)) continue;
    out.push({
      entityType,
      entityId,
      revision,
      result,
      reason: typeof entry.reason === "string" ? entry.reason : "",
    });
  }
  return out;
}

async function readLimited(res, maxBytes) {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, total);
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        chunks.push(Buffer.from(value.buffer, value.byteOffset, remaining));
        total = maxBytes;
        break;
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      total += value.byteLength;
    }
    try {
      await reader.cancel();
    } catch {}
    return Buffer.concat(chunks, total);
  } catch (err) {
    try {
      await reader.cancel();
    } catch {}
    throw err;
  }
}

export class Uploader {
  constructor(runtime) {
    this.runtime = runtime;
    this.running = false;
    this.closed = false;
    this.urgent = false;
    this.suspended = false;
    this.suspendedFingerprint = "";
    this.suspendedOwnerBinding = "";
    this.failures = 0;
    this.inFlight = false;
    this.backfilled = new Set();
    this.lastAttemptAt = null;
    this.lastSuccessAt = null;
    this.lastErrorAt = null;
    this.lastErrorCode = "";
    this.stopCtl = null;
    this.abortController = null;
    this.donePromise = null;
    this.wakeResolve = null;
    this.wakeFlag = false;
  }

  snapshot() {
    return {
      running: this.running,
      inFlight: this.inFlight,
      suspended: this.suspended,
      failures: this.failures,
      lastAttemptAt: optionalTimestamp(this.lastAttemptAt),
      lastSuccessAt: optionalTimestamp(this.lastSuccessAt),
      lastErrorAt: optionalTimestamp(this.lastErrorAt),
      lastErrorCode: this.lastErrorCode,
    };
  }

  start() {
    if (this.running || this.closed) return;
    this.running = true;
    this.urgent = false;
    this.wakeFlag = false;
    this.stopCtl = new AbortController();
    this.donePromise = this.loop(this.stopCtl.signal);
  }

  async stop() {
    if (!this.running) {
      if (this.donePromise) {
        const done = this.donePromise;
        this.donePromise = null;
        await done.catch(() => {});
      }
      return;
    }
    this.running = false;
    this.urgent = false;
    this.stopCtl?.abort();
    this.abortController?.abort();
    this.wakeResolve?.();
    const done = this.donePromise;
    this.donePromise = null;
    if (done) await done.catch(() => {});
  }

  async shutdown() {
    this.closed = true;
    await this.stop();
  }

  notify() {
    if (!this.running) return;
    this.wakeFlag = true;
    const wake = this.wakeResolve;
    this.wakeResolve = null;
    if (wake) wake();
  }

  wait(ms, signal) {
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve("stop");
        return;
      }
      let settled = false;
      let timer = null;
      const finish = (why) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        if (this.wakeResolve === onWake) this.wakeResolve = null;
        resolve(why);
      };
      const onWake = () => {
        this.wakeFlag = false;
        finish("wake");
      };
      const onAbort = () => finish("stop");
      this.wakeResolve = onWake;
      signal.addEventListener("abort", onAbort, { once: true });
      if (this.wakeFlag) {
        this.wakeFlag = false;
        finish("wake");
        return;
      }
      timer = setTimeout(() => finish("timer"), Math.max(0, ms));
    });
  }

  async loop(signal) {
    let deadline = Date.now() + randomMillis(initialUploadMaxMs);
    while (this.running && !signal.aborted) {
      const remaining = Math.max(0, deadline - Date.now());
      const why = await this.wait(remaining, signal);
      if (why === "stop" || signal.aborted) return;
      if (why === "wake") {
        if (this.shouldScheduleUrgent()) {
          this.urgent = true;
          deadline = Date.now() + urgentUploadDelayMs;
        }
        continue;
      }
      this.urgent = false;
      const outcome = await this.sendOnce();
      const next = this.nextDelay(outcome);
      if (next <= 0) return;
      deadline = Date.now() + next;
    }
  }

  shouldScheduleUrgent() {
    if (!this.running || this.urgent || this.suspended || this.failures !== 0) return false;
    try {
      const cfg = this.runtime.config.current();
      if (!usable(cfg)) return false;
      this.clearSuspensionIfChanged(cfg);
      const { sourceId, found } = this.runtime.store.sourceID(cfg.runtimeId, cfg.ownerBinding);
      if (!found) return false;
      const { pending } = this.runtime.store.health(sourceId);
      return pending >= batchRows;
    } catch {
      return false;
    }
  }

  async sendOnce() {
    const cfg = this.runtime.config.current();
    if (!usable(cfg)) return { skipped: true, unusable: true };
    this.clearSuspensionIfChanged(cfg);
    if (this.suspended) {
      return {
        skipped: true,
        suspended: true,
        fingerprint: cfg.fingerprint,
        ownerBinding: cfg.ownerBinding,
      };
    }
    let sourceID;
    try {
      sourceID = this.runtime.ensureSource(cfg);
      this.runtime.store.prune(sourceID, new Date());
      this.backfillMessages(sourceID, cfg);
    } catch (err) {
      return this.failure([], err, this.failures, cfg);
    }
    let batch;
    try {
      batch = this.runtime.store.batch(sourceID, cfg.fingerprint, new Date());
    } catch (err) {
      return this.failure([], err, this.failures, cfg);
    }
    const ids = batch.rows.map((row) => row.id);
    const records = batch.rows.map((row) => row.recordJson).join(",");
    const body =
      `{"schemaVersion":1,"sourceId":${JSON.stringify(sourceID)},` +
      `"capabilities":{"skillLoads":["native-skill","file-read"],` +
      `"usage":["openai-chat","openai-responses"]},` +
      `"queue":{"pending":${batch.pending},"dropped":${batch.dropped}},` +
      `"records":[${records}]}`;
    if (!this.running) return { skipped: true };

    const ctl = new AbortController();
    this.abortController = ctl;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, uploadTimeoutMs);
    this.inFlight = true;
    this.lastAttemptAt = new Date();
    let res;
    try {
      res = await fetch(cfg.endpoint + cfg.batchPath, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-code-runtime-id": cfg.runtimeId,
          authorization: `Bearer ${cfg.runtimeCredential}`,
        },
        body,
        redirect: "manual",
        signal: ctl.signal,
      });
    } catch (err) {
      this.inFlight = false;
      clearTimeout(timer);
      if (this.abortController === ctl) this.abortController = null;
      if (timedOut) {
        return this.failure(ids, markedError("timeout", "upload timed out"), this.failures, cfg);
      }
      if (err && err.name === "TypeError") {
        return this.failure(ids, markedError("transport", "upload transport error"), this.failures, cfg);
      }
      return this.failure(ids, err, this.failures, cfg);
    }
    this.inFlight = false;
    try {
      if (res.status === 401 || res.status === 403) {
        await readLimited(res, 4 << 10).catch(() => {});
        this.noteError(`http_${res.status}`);
        return {
          auth: true,
          fingerprint: cfg.fingerprint,
          ownerBinding: cfg.ownerBinding,
        };
      }
      if (res.status < 200 || res.status >= 300) {
        await readLimited(res, 64 << 10).catch(() => {});
        return this.failure(ids, httpStatusError(res.status), this.failures, cfg);
      }
      const raw = await readLimited(res, maxACKResponseBytes);
      const ack = parseACK(raw);
      this.runtime.store.acknowledge(sourceID, cfg.fingerprint, batch.rows, ack);
      this.lastSuccessAt = new Date();
      try {
        this.runtime.store.prune(sourceID, new Date());
      } catch (err) {
        return this.failure([], err, this.failures, cfg);
      }
      this.notify();
      return { success: true, fingerprint: cfg.fingerprint };
    } catch (err) {
      if (timedOut) {
        return this.failure(ids, markedError("timeout", "upload timed out"), this.failures, cfg);
      }
      return this.failure(ids, err, this.failures, cfg);
    } finally {
      clearTimeout(timer);
      if (this.abortController === ctl) this.abortController = null;
    }
  }

  backfillMessages(sourceID, cfg) {
    if (this.backfilled.has(cfg.fingerprint)) return;
    try {
      const written = this.runtime.store.backfillMessages(
        sourceID,
        cfg.fingerprint,
        new Date(Date.now() - 7 * 24 * 60 * 60 * 1000),
      );
      this.backfilled.add(cfg.fingerprint);
      if (written > 0) {
        logf(`rebuilt ${written} message records from local turn and request state`);
        this.notify();
      }
    } catch (err) {
      logf(`rebuilding message records for provider scope: ${err?.message ?? "error"}`);
    }
  }

  failure(ids, err, failures, cfg) {
    const nextFailures = Math.min(failures + 1, maxUploadFailures);
    const delay = failureDelay(nextFailures);
    const code = statusCode(err) || "unknown";
    if (ids.length > 0) {
      try {
        this.runtime.store.deferRows(ids, new Date(Date.now() + delay), code);
      } catch (derr) {
        logf(`deferring usage rows: ${derr?.message ?? "error"}`);
      }
    }
    this.failures = nextFailures;
    this.lastErrorAt = new Date();
    this.lastErrorCode = code;
    return {
      delay,
      fingerprint: cfg.fingerprint,
      ownerBinding: cfg.ownerBinding,
    };
  }

  noteError(code) {
    this.lastErrorAt = new Date();
    this.lastErrorCode = code;
  }

  nextDelay(outcome) {
    if (!this.running) return 0;
    if (outcome.auth) {
      this.suspended = true;
      this.suspendedFingerprint = outcome.fingerprint;
      this.suspendedOwnerBinding = outcome.ownerBinding;
      this.failures = 0;
      return CONFIG_REFRESH_MS;
    }
    if (outcome.success) {
      this.failures = 0;
      this.suspended = false;
      this.suspendedFingerprint = "";
      this.suspendedOwnerBinding = "";
      return regularUploadDelayMs + randomMillis(1000);
    }
    if (outcome.unusable || outcome.suspended) {
      return CONFIG_REFRESH_MS;
    }
    if (outcome.delay > 0) {
      return outcome.delay + randomMillis(1000);
    }
    return regularUploadDelayMs + randomMillis(1000);
  }

  clearSuspensionIfChanged(cfg) {
    if (!this.suspended) return;
    if (
      cfg.fingerprint !== this.suspendedFingerprint ||
      cfg.ownerBinding !== this.suspendedOwnerBinding
    ) {
      this.suspended = false;
      this.suspendedFingerprint = "";
      this.suspendedOwnerBinding = "";
      this.failures = 0;
    }
  }
}
