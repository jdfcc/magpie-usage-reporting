import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Database } from "bun:sqlite";

import {
  canonicalPayload,
  decodeEnvelope,
  entityConversation,
  entityMessage,
  entityModelRequest,
  entityTurn,
  interruptModelRequestPayload,
  interruptTurnPayload,
  marshalEnvelope,
  maxRecordBytes,
  maxSafeInteger,
  mergePayload,
  messageAssistantEntityID,
  messageAssistantPayload,
  messageUserEntityID,
  messageUserPayload,
  parseTimestamp,
  safeInt,
  textLen,
  limitText,
  terminalPayload,
  timestamp,
  turnEntityID,
  turnRunningPayload,
  turnTerminalPayload,
  validateEnvelope,
} from "./record.mjs";

export const maxOutboxBytes = 100 * 1024 * 1024;
export const maxOutboxRows = 100000;
export const batchRows = 100;
export const batchBytes = 240 * 1024;
const pruneBatch = 1000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS usage_source (
  source_id TEXT PRIMARY KEY,
  runtime_id TEXT NOT NULL,
  owner_binding TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_ack_at TEXT,
  dropped_count INTEGER NOT NULL DEFAULT 0,
  accepted_count INTEGER NOT NULL DEFAULT 0,
  duplicate_count INTEGER NOT NULL DEFAULT 0,
  obsolete_count INTEGER NOT NULL DEFAULT 0,
  rejected_count INTEGER NOT NULL DEFAULT 0,
  UNIQUE(runtime_id, owner_binding)
);
CREATE TABLE IF NOT EXISTS usage_entity_state (
  source_id TEXT NOT NULL,
  destination_fingerprint TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  payload_hash TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  is_terminal INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(source_id, destination_fingerprint, entity_type, entity_id)
);
CREATE TABLE IF NOT EXISTS usage_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL,
  destination_fingerprint TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  record_json TEXT NOT NULL,
  payload_bytes INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'quarantined')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(source_id, destination_fingerprint, entity_type, entity_id, revision)
);
CREATE INDEX IF NOT EXISTS usage_due
  ON usage_outbox(source_id, destination_fingerprint, state, next_attempt_at, id);
CREATE INDEX IF NOT EXISTS usage_retention
  ON usage_outbox(source_id, created_at, id);
CREATE INDEX IF NOT EXISTS usage_state_retention
  ON usage_entity_state(source_id, is_terminal, updated_at);
CREATE INDEX IF NOT EXISTS usage_state_reporting
  ON usage_entity_state(source_id, destination_fingerprint, entity_type, updated_at);
CREATE TABLE IF NOT EXISTS usage_turn_ordinal (
  source_id TEXT NOT NULL,
  destination_fingerprint TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  turn_ordinal INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(source_id, destination_fingerprint, turn_id)
);
CREATE INDEX IF NOT EXISTS usage_turn_ordinal_conversation
  ON usage_turn_ordinal(source_id, destination_fingerprint, conversation_id, turn_ordinal);
`;

export function emptyReportingStats() {
  return {
    sourceId: "",
    dropped: 0,
    lastAck: "",
    accepted: 0,
    duplicate: 0,
    obsolete: 0,
    rejected: 0,
    pending: 0,
    quarantined: 0,
    pendingBytes: 0,
    quarantinedBytes: 0,
    oldestPendingAt: "",
    otherDestinationRecords: 0,
    totalRecords: 0,
    totalBytes: 0,
    usage: {
      requests: 0,
      running: 0,
      conversations: 0,
      messages: 0,
      userMessages: 0,
      assistantReplies: 0,
      turns: 0,
      runningTurns: 0,
      statuses: {},
      usageStatuses: {},
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheReadTokens: 0,
      reasoningTokens: 0,
    },
    byConversation: [],
    byProvider: [],
    byModel: [],
    byProtocol: [],
    byStatus: [],
    byUsageStatus: [],
    recent: [],
  };
}

function isMissing(err) {
  return Boolean(err && (err.code === "ENOENT" || err.errno === 2));
}

function payloadText(payload, key) {
  const value = payload?.[key];
  return typeof value === "string" ? value : "";
}

function payloadToken(payload, key) {
  return safeInt(payload?.[key]);
}

function tokenOrZero(value) {
  return value == null ? 0 : value;
}

function addBreakdown(out, key, input, output, total) {
  let row = out[key];
  if (!row) row = { key, count: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  row.count += 1;
  row.inputTokens += tokenOrZero(input);
  row.outputTokens += tokenOrZero(output);
  row.totalTokens += tokenOrZero(total);
  out[key] = row;
}

function addTokenTotals(out, key, input, output, total) {
  let row = out[key];
  if (!row) row = { key, count: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  row.inputTokens += tokenOrZero(input);
  row.outputTokens += tokenOrZero(output);
  row.totalTokens += tokenOrZero(total);
  out[key] = row;
}

function sortedBreakdowns(input) {
  return [...input.values()].sort((a, b) => {
    if (a.totalTokens !== b.totalTokens) return b.totalTokens - a.totalTokens;
    if (a.count !== b.count) return b.count - a.count;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
}

function sortedTurnBreakdowns(input) {
  return [...input.values()]
    .filter((row) => row.count > 0)
    .sort((a, b) => {
      if (a.count !== b.count) return b.count - a.count;
      if (a.totalTokens !== b.totalTokens) return b.totalTokens - a.totalTokens;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });
}

function userConfigDir() {
  const platform = process.platform;
  if (platform === "win32") {
    return process.env.APPDATA || "";
  }
  if (platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support");
  }
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg && path.isAbsolute(xdg)) return xdg;
  return path.join(os.homedir(), ".config");
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function discoverWellCodeSourceID(runtimeID) {
  if (!runtimeID) return "";
  const base = userConfigDir();
  if (!base) return "";
  const file = path.join(
    base,
    "@coding-workspace",
    "desktop",
    "acp-data",
    "coding-workspace.sqlite",
  );
  if (!fs.existsSync(file)) return "";
  let db;
  try {
    db = new Database(file, { readonly: true });
    db.exec("PRAGMA busy_timeout = 5000");
    const row = db
      .query("SELECT source_id FROM usage_source WHERE runtime_id = ? LIMIT 1")
      .get(runtimeID);
    const sourceID = row && typeof row.source_id === "string" ? row.source_id : "";
    return UUID_RE.test(sourceID) ? sourceID.toLowerCase() : "";
  } catch {
    return "";
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function transaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw err;
  }
}

export class UsageStore {
  constructor(directory) {
    this.directory = directory;
    this.path = path.join(directory, "usage-reporting.sqlite");
    this.db = null;
  }

  open() {
    if (this.db) return this.db;
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const db = new Database(this.path);
    db.exec("PRAGMA busy_timeout = 10000");
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec(SCHEMA);
    this.ensureColumns(db);
    try {
      fs.chmodSync(this.path, 0o600);
    } catch {}
    this.db = db;
    return db;
  }

  ensureColumns(db) {
    const existing = new Set(
      db
        .query("PRAGMA table_info(usage_source)")
        .all()
        .map((row) => row.name),
    );
    const columns = [
      ["accepted_count", "accepted_count INTEGER NOT NULL DEFAULT 0"],
      ["duplicate_count", "duplicate_count INTEGER NOT NULL DEFAULT 0"],
      ["obsolete_count", "obsolete_count INTEGER NOT NULL DEFAULT 0"],
      ["rejected_count", "rejected_count INTEGER NOT NULL DEFAULT 0"],
    ];
    for (const [name, ddl] of columns) {
      if (existing.has(name)) continue;
      db.exec(`ALTER TABLE usage_source ADD COLUMN ${ddl}`);
    }
  }

  close() {
    if (!this.db) return;
    try {
      this.db.close();
    } catch {}
    this.db = null;
  }

  ensureSource(runtimeID, ownerBinding, configuredSourceID, fingerprint) {
    const db = this.open();
    const existing = db
      .query("SELECT source_id FROM usage_source WHERE runtime_id = ? AND owner_binding = ?")
      .get(runtimeID, ownerBinding);
    if (!existing) {
      const sourceID = configuredSourceID || crypto.randomUUID();
      db.query(
        "INSERT INTO usage_source(source_id, runtime_id, owner_binding, created_at) VALUES(?, ?, ?, ?)",
      ).run(sourceID, runtimeID, ownerBinding, timestamp(new Date()));
      return sourceID;
    }
    const sourceID = existing.source_id;
    if (!configuredSourceID || configuredSourceID === sourceID) return sourceID;
    transaction(db, () => this.migrateUsageSource(db, sourceID, configuredSourceID, fingerprint));
    return configuredSourceID;
  }

  migrateUsageSource(db, oldID, newID, fingerprint) {
    db.query("UPDATE usage_entity_state SET source_id = ? WHERE source_id = ?").run(newID, oldID);
    db.query("UPDATE usage_outbox SET source_id = ? WHERE source_id = ?").run(newID, oldID);
    db.query("UPDATE usage_turn_ordinal SET source_id = ? WHERE source_id = ?").run(newID, oldID);
    db.query("UPDATE usage_source SET source_id = ? WHERE source_id = ?").run(newID, oldID);
    if (fingerprint) {
      db.query(
        `INSERT OR IGNORE INTO usage_outbox(
          source_id, destination_fingerprint, entity_type, entity_id, revision,
          record_json, payload_bytes, state, attempts, next_attempt_at, created_at
        )
        SELECT source_id, destination_fingerprint, entity_type, entity_id, revision,
               snapshot_json, length(CAST(snapshot_json AS BLOB)), 'pending', 0, 0, updated_at
          FROM usage_entity_state
         WHERE source_id = ? AND destination_fingerprint = ? AND is_terminal = 1
         ORDER BY updated_at, entity_type, entity_id`,
      ).run(newID, fingerprint);
    }
  }

  sourceID(runtimeID, ownerBinding) {
    if (!fs.existsSync(this.path)) return { sourceId: "", found: false };
    const db = this.open();
    const row = db
      .query("SELECT source_id FROM usage_source WHERE runtime_id = ? AND owner_binding = ?")
      .get(runtimeID, ownerBinding);
    if (!row) return { sourceId: "", found: false };
    return { sourceId: row.source_id, found: true };
  }

  capture(sourceID, fingerprint, env) {
    const db = this.open();
    return transaction(db, () => {
      const previousRow = db
        .query(
          `SELECT revision, payload_hash, snapshot_json
             FROM usage_entity_state
            WHERE source_id = ? AND destination_fingerprint = ? AND entity_type = ? AND entity_id = ?`,
        )
        .get(sourceID, fingerprint, env.entityType, env.entityId);
      const havePrevious = Boolean(previousRow);
      let previous = null;
      let merged = env.payload;
      if (havePrevious) {
        previous = decodeEnvelope(previousRow.snapshot_json);
        merged = mergePayload(previous.payload, env.payload);
      }
      const digest = canonicalPayload(merged);
      if (havePrevious && previousRow.payload_hash === digest) {
        return { written: false, duplicate: true, dropped: false };
      }
      const next = {
        ...env,
        payload: merged,
        revision: (havePrevious ? previousRow.revision : 0) + 1,
      };
      if (!next.metricAt) next.metricAt = next.occurredAt;
      if (havePrevious) next.metricAt = previous.metricAt;
      validateEnvelope(next);
      const data = marshalEnvelope(next);
      const bytes = Buffer.byteLength(data, "utf8");
      const queued = db
        .query("SELECT COUNT(*) AS rows, COALESCE(SUM(payload_bytes), 0) AS bytes FROM usage_outbox")
        .get();
      if (
        bytes > maxRecordBytes ||
        queued.bytes + bytes > maxOutboxBytes ||
        queued.rows >= maxOutboxRows
      ) {
        db.query("UPDATE usage_source SET dropped_count = dropped_count + 1 WHERE source_id = ?").run(
          sourceID,
        );
        return { written: false, duplicate: false, dropped: true };
      }
      const terminal = next.payload.status !== "running" ? 1 : 0;
      db.query(
        `INSERT INTO usage_entity_state(
          source_id, destination_fingerprint, entity_type, entity_id, revision,
          payload_hash, snapshot_json, is_terminal, updated_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source_id, destination_fingerprint, entity_type, entity_id) DO UPDATE SET
          revision = excluded.revision,
          payload_hash = excluded.payload_hash,
          snapshot_json = excluded.snapshot_json,
          is_terminal = excluded.is_terminal,
          updated_at = excluded.updated_at`,
      ).run(
        sourceID,
        fingerprint,
        next.entityType,
        next.entityId,
        next.revision,
        digest,
        data,
        terminal,
        next.occurredAt,
      );
      db.query(
        `INSERT INTO usage_outbox(
          source_id, destination_fingerprint, entity_type, entity_id, revision,
          record_json, payload_bytes, state, created_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      ).run(
        sourceID,
        fingerprint,
        next.entityType,
        next.entityId,
        next.revision,
        data,
        bytes,
        next.occurredAt,
      );
      return { written: true, duplicate: false, dropped: false };
    });
  }

  captureIfAbsent(sourceID, fingerprint, inputEnv) {
    const db = this.open();
    const env = { ...inputEnv, revision: 1 };
    if (!env.metricAt) env.metricAt = env.occurredAt;
    validateEnvelope(env);
    const turnConversationID =
      env.entityType === entityTurn ? payloadText(env.payload, "conversationId") : "";
    return transaction(db, () => {
      const exists = db
        .query(
          `SELECT 1 AS found FROM usage_entity_state
            WHERE source_id = ? AND destination_fingerprint = ? AND entity_type = ? AND entity_id = ?`,
        )
        .get(sourceID, fingerprint, env.entityType, env.entityId);
      if (exists) {
        this.rememberTurnOrdinal(
          db,
          sourceID,
          fingerprint,
          turnConversationID,
          env.entityId,
          env.turnOrdinal,
          env.occurredAt,
        );
        return { written: false, duplicate: true, dropped: false };
      }
      const data = marshalEnvelope(env);
      const bytes = Buffer.byteLength(data, "utf8");
      const queued = db
        .query("SELECT COUNT(*) AS rows, COALESCE(SUM(payload_bytes), 0) AS bytes FROM usage_outbox")
        .get();
      if (
        bytes > maxRecordBytes ||
        queued.bytes + bytes > maxOutboxBytes ||
        queued.rows >= maxOutboxRows
      ) {
        db.query("UPDATE usage_source SET dropped_count = dropped_count + 1 WHERE source_id = ?").run(
          sourceID,
        );
        return { written: false, duplicate: false, dropped: true };
      }
      const terminal = env.payload.status !== "running" ? 1 : 0;
      const digest = canonicalPayload(env.payload);
      db.query(
        `INSERT INTO usage_entity_state(
          source_id, destination_fingerprint, entity_type, entity_id, revision,
          payload_hash, snapshot_json, is_terminal, updated_at
        ) VALUES(?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      ).run(
        sourceID,
        fingerprint,
        env.entityType,
        env.entityId,
        digest,
        data,
        terminal,
        env.occurredAt,
      );
      db.query(
        `INSERT INTO usage_outbox(
          source_id, destination_fingerprint, entity_type, entity_id, revision,
          record_json, payload_bytes, state, created_at
        ) VALUES(?, ?, ?, ?, 1, ?, ?, 'pending', ?)`,
      ).run(
        sourceID,
        fingerprint,
        env.entityType,
        env.entityId,
        data,
        bytes,
        env.occurredAt,
      );
      this.rememberTurnOrdinal(
        db,
        sourceID,
        fingerprint,
        turnConversationID,
        env.entityId,
        env.turnOrdinal,
        env.occurredAt,
      );
      return { written: true, duplicate: false, dropped: false };
    });
  }

  rememberTurnOrdinal(db, sourceID, fingerprint, conversationID, turnID, ordinal, at) {
    if (
      !Number.isSafeInteger(ordinal) ||
      ordinal <= 0 ||
      ordinal > maxSafeInteger ||
      !conversationID ||
      !turnID
    ) {
      return;
    }
    const when = at || timestamp(new Date());
    db.query(
      `INSERT INTO usage_turn_ordinal(
        source_id, destination_fingerprint, conversation_id, turn_id,
        turn_ordinal, created_at
      ) VALUES(?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_id, destination_fingerprint, turn_id) DO UPDATE SET
        conversation_id = excluded.conversation_id,
        turn_ordinal = excluded.turn_ordinal`,
    ).run(sourceID, fingerprint, conversationID, turnID, ordinal, when);
  }

  completeTurnsBefore(sourceID, fingerprint, conversationID, currentTurnID, now) {
    if (!conversationID) return false;
    const db = this.open();
    const rows = db
      .query(
        `SELECT entity_id, revision, snapshot_json
           FROM usage_entity_state
          WHERE source_id = ? AND destination_fingerprint = ?
            AND entity_type = ? AND is_terminal = 0
          ORDER BY rowid`,
      )
      .all(sourceID, fingerprint, entityTurn);
    let written = false;
    for (const row of rows) {
      if (row.entity_id === currentTurnID) continue;
      let env;
      try {
        env = decodeEnvelope(row.snapshot_json);
      } catch {
        continue;
      }
      if (payloadText(env.payload, "conversationId") !== conversationID) continue;
      if (env.payload.status !== "running") continue;
      const result = this.capture(sourceID, fingerprint, {
        entityType: entityTurn,
        entityId: env.entityId,
        revision: row.revision + 1,
        metricAt: env.metricAt,
        occurredAt: timestamp(now),
        payload: turnTerminalPayload(env.payload, "completed", now),
      });
      if (result.written) written = true;
    }
    return written;
  }

  recoverRunningAll(now) {
    const db = this.open();
    const rows = db
      .query(
        `SELECT source_id, destination_fingerprint, entity_type, snapshot_json
           FROM usage_entity_state
          WHERE entity_type IN (?, ?) AND is_terminal = 0
          ORDER BY rowid`,
      )
      .all(entityTurn, entityModelRequest);
    for (const row of rows) {
      let env;
      try {
        env = decodeEnvelope(row.snapshot_json);
      } catch {
        continue;
      }
      if (env.payload.status !== "running") continue;
      let payload;
      if (env.entityType === entityTurn) payload = interruptTurnPayload(env.payload, now);
      else if (env.entityType === entityModelRequest) {
        payload = interruptModelRequestPayload(env.payload, now);
      } else {
        continue;
      }
      try {
        this.capture(row.source_id, row.destination_fingerprint, {
          entityType: env.entityType,
          entityId: env.entityId,
          revision: env.revision + 1,
          metricAt: env.metricAt,
          occurredAt: timestamp(now),
          payload,
        });
      } catch (err) {
        if (!isMissing(err)) throw err;
      }
    }
  }

  prune(sourceID, now) {
    const db = this.open();
    transaction(db, () => {
      const outboxCutoff = timestamp(new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000));
      const deleted = db
        .query(
          `DELETE FROM usage_outbox
            WHERE id IN (
              SELECT id FROM usage_outbox
               WHERE source_id = ? AND created_at < ?
               ORDER BY id LIMIT ?
            )`,
        )
        .run(sourceID, outboxCutoff, pruneBatch).changes;
      if (deleted > 0) {
        db.query(
          "UPDATE usage_source SET dropped_count = dropped_count + ? WHERE source_id = ?",
        ).run(deleted, sourceID);
      }
      const stateCutoff = timestamp(new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000));
      db.query(
        `DELETE FROM usage_entity_state
          WHERE rowid IN (
            SELECT rowid FROM usage_entity_state
             WHERE source_id = ? AND is_terminal = 1 AND updated_at < ?
             ORDER BY rowid LIMIT ?
          )`,
      ).run(sourceID, stateCutoff, pruneBatch);
      db.query(
        `DELETE FROM usage_turn_ordinal
          WHERE rowid IN (
            SELECT rowid FROM usage_turn_ordinal
             WHERE source_id = ? AND created_at < ?
             ORDER BY rowid LIMIT ?
          )`,
      ).run(sourceID, stateCutoff, pruneBatch);
    });
  }

  backfillMessages(sourceID, fingerprint, since) {
    if (!sourceID || !fingerprint) return 0;
    const db = this.open();
    const existing = new Set(
      db
        .query(
          `SELECT entity_id FROM usage_entity_state
            WHERE source_id = ? AND destination_fingerprint = ? AND entity_type = ?`,
        )
        .all(sourceID, fingerprint, entityMessage)
        .map((row) => row.entity_id),
    );
    const sinceText = timestamp(since);
    const seeds = [];
    const turns = db
      .query(
        `SELECT snapshot_json, updated_at
           FROM usage_entity_state
          WHERE source_id = ? AND destination_fingerprint = ?
            AND entity_type = ? AND updated_at >= ?
          ORDER BY updated_at, entity_id`,
      )
      .all(sourceID, fingerprint, entityTurn, sinceText);
    for (const row of turns) {
      let env;
      try {
        env = decodeEnvelope(row.snapshot_json);
      } catch {
        continue;
      }
      const conversationID = payloadText(env.payload, "conversationId");
      const turnID = payloadText(env.payload, "turnId") || env.entityId;
      const entityID = messageUserEntityID(turnID);
      if (!conversationID || !entityID || existing.has(entityID)) continue;
      let at = parseTimestamp(payloadText(env.payload, "startedAt"));
      if (!at) at = parseTimestamp(row.updated_at);
      if (!at) at = new Date();
      seeds.push({
        entityID,
        payload: messageUserPayload(conversationID, turnID, at),
        at,
      });
    }
    const requests = db
      .query(
        `SELECT entity_id, snapshot_json, updated_at
           FROM usage_entity_state
          WHERE source_id = ? AND destination_fingerprint = ?
            AND entity_type = ? AND is_terminal = 1 AND updated_at >= ?
          ORDER BY updated_at, entity_id`,
      )
      .all(sourceID, fingerprint, entityModelRequest, sinceText);
    for (const row of requests) {
      let env;
      try {
        env = decodeEnvelope(row.snapshot_json);
      } catch {
        continue;
      }
      const conversationID = payloadText(env.payload, "conversationId");
      const turnID = payloadText(env.payload, "turnId");
      const status = payloadText(env.payload, "status");
      if (!conversationID || !turnID || !status || status === "running") continue;
      const entityID = messageAssistantEntityID(turnID, row.entity_id);
      if (!entityID || existing.has(entityID)) continue;
      let at = parseTimestamp(payloadText(env.payload, "finishedAt"));
      if (!at) at = parseTimestamp(row.updated_at);
      if (!at) at = new Date();
      seeds.push({
        entityID,
        payload: messageAssistantPayload(conversationID, turnID, status, at),
        at,
      });
    }
    let written = 0;
    for (const seed of seeds) {
      const occurredAt = timestamp(seed.at);
      const result = this.captureIfAbsent(sourceID, fingerprint, {
        entityType: entityMessage,
        entityId: seed.entityID,
        revision: 1,
        metricAt: occurredAt,
        occurredAt,
        payload: seed.payload,
      });
      if (result.written) written++;
    }
    return written;
  }

  batch(sourceID, fingerprint, now) {
    const db = this.open();
    const rows = db
      .query(
        `SELECT id, source_id, destination_fingerprint, entity_type, entity_id, revision,
                record_json, payload_bytes, created_at
           FROM usage_outbox
          WHERE source_id = ? AND destination_fingerprint = ? AND state = 'pending'
            AND next_attempt_at <= ?
          ORDER BY id LIMIT ?`,
      )
      .all(sourceID, fingerprint, now.getTime(), batchRows);
    const out = [];
    let bytesUsed = 0;
    for (const row of rows) {
      const rowBytes = Number(row.payload_bytes) || 0;
      if (bytesUsed + rowBytes > batchBytes) break;
      bytesUsed += rowBytes;
      out.push({
        id: row.id,
        sourceId: row.source_id,
        fingerprint: row.destination_fingerprint,
        entityType: row.entity_type,
        entityId: row.entity_id,
        revision: row.revision,
        recordJson: row.record_json,
        payloadBytes: rowBytes,
        createdAt: row.created_at,
      });
    }
    const { pending, dropped } = this.healthWithDB(db, sourceID);
    return { rows: out, pending, dropped };
  }

  acknowledge(sourceID, fingerprint, rows, ack) {
    const db = this.open();
    transaction(db, () => {
      const sent = new Map();
      for (const row of rows) {
        sent.set(`${row.entityType}\u0000${row.entityId}\u0000${row.revision}`, row.id);
      }
      const counts = { accepted: 0, duplicate: 0, obsolete: 0, rejected: 0 };
      for (const entry of ack) {
        const id = sent.get(
          `${entry.entityType}\u0000${entry.entityId}\u0000${entry.revision}`,
        );
        if (id === undefined) continue;
        if (!(entry.result in counts)) continue;
        counts[entry.result]++;
        if (
          entry.result === "accepted" ||
          entry.result === "duplicate" ||
          entry.result === "obsolete"
        ) {
          db.query(
            `DELETE FROM usage_outbox
              WHERE id = ? AND source_id = ? AND destination_fingerprint = ?`,
          ).run(id, sourceID, fingerprint);
        } else if (entry.result === "rejected") {
          let reason = limitText(entry.reason || "", 100);
          if (!reason) reason = "rejected";
          db.query(
            `UPDATE usage_outbox SET state = 'quarantined', last_error_code = ?
              WHERE id = ? AND source_id = ? AND destination_fingerprint = ?`,
          ).run(reason, id, sourceID, fingerprint);
        }
      }
      db.query(
        `UPDATE usage_source SET
           last_ack_at = ?,
           accepted_count = accepted_count + ?,
           duplicate_count = duplicate_count + ?,
           obsolete_count = obsolete_count + ?,
           rejected_count = rejected_count + ?
         WHERE source_id = ?`,
      ).run(
        timestamp(new Date()),
        counts.accepted,
        counts.duplicate,
        counts.obsolete,
        counts.rejected,
        sourceID,
      );
    });
  }

  deferRows(ids, at, code) {
    if (!ids.length) return;
    const db = this.open();
    let errorCode = limitText(code || "", 100);
    if (!errorCode) errorCode = "unknown";
    transaction(db, () => {
      for (const id of ids) {
        db.query(
          `UPDATE usage_outbox
              SET attempts = attempts + 1, next_attempt_at = ?, last_error_code = ?
            WHERE id = ? AND state = 'pending'`,
        ).run(at.getTime(), errorCode, id);
      }
    });
  }

  healthWithDB(db, sourceID) {
    const pendingRow = db
      .query("SELECT COUNT(*) AS pending FROM usage_outbox WHERE source_id = ? AND state = 'pending'")
      .get(sourceID);
    const sourceRow = db
      .query("SELECT dropped_count FROM usage_source WHERE source_id = ?")
      .get(sourceID);
    if (!sourceRow) throw new Error("usage source is missing");
    return {
      pending: Number(pendingRow?.pending) || 0,
      dropped: Number(sourceRow.dropped_count) || 0,
    };
  }

  health(sourceID) {
    const db = this.open();
    return this.healthWithDB(db, sourceID);
  }

  reportingStats(runtimeID, ownerBinding, fingerprint, since) {
    const out = emptyReportingStats();
    if (!fs.existsSync(this.path)) return out;
    let db;
    try {
      db = new Database(this.path, { readonly: true });
      db.exec("PRAGMA busy_timeout = 10000");
    } catch (err) {
      throw err;
    }
    try {
      const tables = db
        .query(
          `SELECT COUNT(*) AS count FROM sqlite_master
            WHERE type = 'table' AND name IN ('usage_source', 'usage_entity_state', 'usage_outbox')`,
        )
        .get();
      if (Number(tables?.count) !== 3) return out;
      const totals = db
        .query("SELECT COUNT(*) AS records, COALESCE(SUM(payload_bytes), 0) AS bytes FROM usage_outbox")
        .get();
      out.totalRecords = Number(totals?.records) || 0;
      out.totalBytes = Number(totals?.bytes) || 0;
      if (!runtimeID || !ownerBinding) return out;
      const source = db
        .query(
          `SELECT source_id, dropped_count, COALESCE(last_ack_at, '') AS last_ack_at,
                  COALESCE(accepted_count, 0) AS accepted_count,
                  COALESCE(duplicate_count, 0) AS duplicate_count,
                  COALESCE(obsolete_count, 0) AS obsolete_count,
                  COALESCE(rejected_count, 0) AS rejected_count
             FROM usage_source WHERE runtime_id = ? AND owner_binding = ?`,
        )
        .get(runtimeID, ownerBinding);
      if (!source) return out;
      out.sourceId = source.source_id;
      out.dropped = Number(source.dropped_count) || 0;
      out.lastAck = source.last_ack_at || "";
      out.accepted = Number(source.accepted_count) || 0;
      out.duplicate = Number(source.duplicate_count) || 0;
      out.obsolete = Number(source.obsolete_count) || 0;
      out.rejected = Number(source.rejected_count) || 0;
      if (!fingerprint) return out;
      const ordinals = this.loadTurnOrdinals(db, out.sourceId, fingerprint);
      const queue = db
        .query(
          `SELECT
             COALESCE(SUM(CASE WHEN destination_fingerprint = ? AND state = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
             COALESCE(SUM(CASE WHEN destination_fingerprint = ? AND state = 'quarantined' THEN 1 ELSE 0 END), 0) AS quarantined,
             COALESCE(SUM(CASE WHEN destination_fingerprint = ? AND state = 'pending' THEN payload_bytes ELSE 0 END), 0) AS pending_bytes,
             COALESCE(SUM(CASE WHEN destination_fingerprint = ? AND state = 'quarantined' THEN payload_bytes ELSE 0 END), 0) AS quarantined_bytes,
             COALESCE(SUM(CASE WHEN destination_fingerprint <> ? THEN 1 ELSE 0 END), 0) AS other
           FROM usage_outbox WHERE source_id = ?`,
        )
        .get(fingerprint, fingerprint, fingerprint, fingerprint, fingerprint, out.sourceId);
      out.pending = Number(queue?.pending) || 0;
      out.quarantined = Number(queue?.quarantined) || 0;
      out.pendingBytes = Number(queue?.pending_bytes) || 0;
      out.quarantinedBytes = Number(queue?.quarantined_bytes) || 0;
      out.otherDestinationRecords = Number(queue?.other) || 0;
      const oldest = db
        .query(
          `SELECT COALESCE(MIN(created_at), '') AS oldest
             FROM usage_outbox
            WHERE source_id = ? AND destination_fingerprint = ? AND state = 'pending'`,
        )
        .get(out.sourceId, fingerprint);
      out.oldestPendingAt = oldest?.oldest || "";

      const sinceText = since ? timestamp(since) : "";
      const entityArgs = [out.sourceId, fingerprint];
      let entityQuery = `SELECT
          COALESCE(SUM(CASE WHEN entity_type = 'conversation' THEN 1 ELSE 0 END), 0) AS conversations,
          COALESCE(SUM(CASE WHEN entity_type = 'turn' THEN 1 ELSE 0 END), 0) AS turns,
          COALESCE(SUM(CASE WHEN entity_type = 'turn' AND is_terminal = 0 THEN 1 ELSE 0 END), 0) AS running_turns
        FROM usage_entity_state
        WHERE source_id = ? AND destination_fingerprint = ?`;
      if (sinceText) {
        entityQuery += " AND updated_at >= ?";
        entityArgs.push(sinceText);
      }
      const entity = db.query(entityQuery).get(...entityArgs);
      out.usage.conversations = Number(entity?.conversations) || 0;
      out.usage.turns = Number(entity?.turns) || 0;
      out.usage.runningTurns = Number(entity?.running_turns) || 0;

      let messageQuery = `SELECT snapshot_json
        FROM usage_entity_state
        WHERE source_id = ? AND destination_fingerprint = ? AND entity_type = ?`;
      const messageArgs = [out.sourceId, fingerprint, entityMessage];
      if (sinceText) {
        messageQuery += " AND updated_at >= ?";
        messageArgs.push(sinceText);
      }
      for (const row of db.query(messageQuery).all(...messageArgs)) {
        const env = decodeEnvelope(row.snapshot_json);
        out.usage.messages++;
        switch (payloadText(env.payload, "role")) {
          case "user":
            out.usage.userMessages++;
            break;
          case "assistant":
            out.usage.assistantReplies++;
            break;
        }
      }

      let requestQuery = `SELECT snapshot_json, updated_at
        FROM usage_entity_state
        WHERE source_id = ? AND destination_fingerprint = ? AND entity_type = ?`;
      const requestArgs = [out.sourceId, fingerprint, entityModelRequest];
      if (sinceText) {
        requestQuery += " AND updated_at >= ?";
        requestArgs.push(sinceText);
      }
      requestQuery += " ORDER BY updated_at DESC, entity_id ASC";
      const providers = new Map();
      const models = new Map();
      const protocols = new Map();
      const statuses = new Map();
      const usageStatuses = new Map();
      const conversations = new Map();
      for (const row of db.query(requestQuery).all(...requestArgs)) {
        const env = decodeEnvelope(row.snapshot_json);
        const payload = env.payload;
        const provider = payloadText(payload, "connectionId") || "unknown";
        const model = payloadText(payload, "modelId") || "unknown";
        const protocol = payloadText(payload, "protocol") || "unknown";
        const status = payloadText(payload, "status") || "unknown";
        const usageStatus = payloadText(payload, "usageStatus") || "unknown";
        const input = payloadToken(payload, "inputTokens");
        const output = payloadToken(payload, "outputTokens");
        const total = payloadToken(payload, "totalTokens");
        const cacheRead = tokenOrZero(payloadToken(payload, "cacheReadTokens"));
        const reasoning = tokenOrZero(payloadToken(payload, "reasoningTokens"));
        const conversationID = payloadText(payload, "conversationId");
        const turnID = payloadText(payload, "turnId");
        if (conversationID) {
          addTokenTotals(conversations, conversationID, input, output, total);
        }
        out.usage.requests++;
        if (status === "running") out.usage.running++;
        out.usage.statuses[status] = (out.usage.statuses[status] || 0) + 1;
        out.usage.usageStatuses[usageStatus] = (out.usage.usageStatuses[usageStatus] || 0) + 1;
        out.usage.inputTokens += tokenOrZero(input);
        out.usage.outputTokens += tokenOrZero(output);
        out.usage.totalTokens += tokenOrZero(total);
        out.usage.cacheReadTokens += cacheRead;
        out.usage.reasoningTokens += reasoning;
        addBreakdown(providers, provider, input, output, total);
        addBreakdown(models, model, input, output, total);
        addBreakdown(protocols, protocol, input, output, total);
        addBreakdown(statuses, status, input, output, total);
        addBreakdown(usageStatuses, usageStatus, input, output, total);
        if (out.recent.length < 20) {
          const item = {
            at: row.updated_at,
            provider,
            model,
            protocol,
            status,
            usageStatus,
            inputTokens: input,
            outputTokens: output,
            totalTokens: total,
            revision: env.revision,
          };
          if (conversationID) item.conversationId = conversationID;
          if (turnID) {
            item.turnId = turnID;
            if (ordinals[turnID]) item.turnOrdinal = ordinals[turnID];
          }
          out.recent.push(item);
        }
      }

      let turnQuery = `SELECT snapshot_json
        FROM usage_entity_state
        WHERE source_id = ? AND destination_fingerprint = ? AND entity_type = ?`;
      const turnArgs = [out.sourceId, fingerprint, entityTurn];
      if (sinceText) {
        turnQuery += " AND updated_at >= ?";
        turnArgs.push(sinceText);
      }
      for (const row of db.query(turnQuery).all(...turnArgs)) {
        const env = decodeEnvelope(row.snapshot_json);
        const conversationID = payloadText(env.payload, "conversationId");
        if (!conversationID) continue;
        const turnID = payloadText(env.payload, "turnId") || env.entityId;
        let rowOut = conversations.get(conversationID);
        if (!rowOut) {
          rowOut = { key: conversationID, count: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
        }
        rowOut.count++;
        const ordinal = ordinals[turnID] || 0;
        if (ordinal > (rowOut.latestTurn || 0)) rowOut.latestTurn = ordinal;
        conversations.set(conversationID, rowOut);
      }
      out.byConversation = sortedTurnBreakdowns(conversations);
      out.byProvider = sortedBreakdowns(providers);
      out.byModel = sortedBreakdowns(models);
      out.byProtocol = sortedBreakdowns(protocols);
      out.byStatus = sortedBreakdowns(statuses);
      out.byUsageStatus = sortedBreakdowns(usageStatuses);
      return out;
    } finally {
      try {
        db?.close();
      } catch {}
    }
  }

  loadTurnOrdinals(db, sourceID, fingerprint) {
    const out = {};
    const exists = db
      .query("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'usage_turn_ordinal'")
      .get();
    if (Number(exists?.count) === 0) return out;
    const rows = db
      .query(
        `SELECT turn_id, turn_ordinal
           FROM usage_turn_ordinal
          WHERE source_id = ? AND destination_fingerprint = ?`,
      )
      .all(sourceID, fingerprint);
    for (const row of rows) {
      if (typeof row.turn_id === "string" && row.turn_id && Number(row.turn_ordinal) > 0) {
        out[row.turn_id] = Number(row.turn_ordinal);
      }
    }
    return out;
  }
}
