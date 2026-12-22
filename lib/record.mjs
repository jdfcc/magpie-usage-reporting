import crypto from "node:crypto";

export const entityConversation = "conversation";
export const entityMessage = "message";
export const entityTurn = "turn";
export const entityModelRequest = "model_request";

export const protocolChat = "openai-chat";
export const protocolResponses = "openai-responses";

export const maxSafeInteger = 9007199254740991;
export const maxRecordBytes = 8192;

const OID_NAMESPACE = "6ba7b812-9dad-11d1-80b4-00c04fd430c8";

export function timestamp(value) {
  const date = value instanceof Date ? value : new Date(value);
  return date.toISOString();
}

export function parseTimestamp(raw) {
  if (typeof raw !== "string" || !raw) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(raw)) return null;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function textLen(value) {
  return Array.from(String(value ?? "")).length;
}

export function limitText(value, max) {
  const chars = Array.from(String(value ?? ""));
  return chars.length <= max ? chars.join("") : chars.slice(0, max).join("");
}

export function safeInt(value) {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0 || value > maxSafeInteger) return null;
    return value;
  }
  if (typeof value === "bigint") {
    if (value < 0n || value > BigInt(maxSafeInteger)) return null;
    return Number(value);
  }
  if (value && typeof value === "object" && typeof value.value === "number") {
    return safeInt(value.value);
  }
  return null;
}

function uuidV5(namespace, name) {
  const ns = Buffer.from(namespace.replace(/-/g, ""), "hex");
  const digest = crypto
    .createHash("sha1")
    .update(ns)
    .update(Buffer.from(name, "utf8"))
    .digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function turnEntityID(conversationID, turn) {
  if (!conversationID || !Number.isInteger(turn) || turn <= 0) return "";
  return uuidV5(OID_NAMESPACE, `magpie-turn:${conversationID}:${turn}`);
}

export function messageUserEntityID(turnID) {
  return turnID ? limitText(`${turnID}:user`, 200) : "";
}

export function messageAssistantEntityID(turnID, modelRequestID) {
  if (!turnID || !modelRequestID) return "";
  return limitText(`${turnID}:answer:${modelRequestID}`, 200);
}

export function mergePayload(base, over) {
  const out = {};
  if (base && typeof base === "object") {
    for (const [key, value] of Object.entries(base)) out[key] = value;
  }
  if (over && typeof over === "object") {
    for (const [key, value] of Object.entries(over)) out[key] = value;
  }
  return out;
}

function applyRequestContext(payload, ctx) {
  if (!ctx) return payload;
  if (ctx.conversationID) payload.conversationId = ctx.conversationID;
  if (ctx.turnID) payload.turnId = ctx.turnID;
  if (ctx.agentID) payload.agentId = ctx.agentID;
  if (ctx.purpose) payload.purpose = ctx.purpose;
  return payload;
}

export function runningPayload(connectionID, modelID, protocol, startedAt, ctx) {
  const payload = {
    connectionId: limitText(connectionID, 200),
    modelId: limitText(modelID, 200),
    protocol,
    status: "running",
    startedAt: timestamp(startedAt),
    usageStatus: "unknown",
  };
  return applyRequestContext(payload, ctx);
}

export function terminalPayload(base, status, at, snapshot, haveUsage, resolvedModel) {
  const payload = mergePayload(base, {
    status,
    finishedAt: timestamp(at),
    usageSource: "upstream_proxy",
    mappingVersion: 1,
    cacheWriteTokens: null,
  });
  const usageStatus = haveUsage && snapshot && snapshot.status ? snapshot.status : "unknown";
  let input = null;
  let output = null;
  let total = null;
  let cacheRead = null;
  let reasoning = null;
  if (usageStatus !== "unknown" && snapshot) {
    input = snapshot.input ?? null;
    output = snapshot.output ?? null;
    total = snapshot.total ?? null;
    cacheRead = snapshot.cacheRead ?? null;
    reasoning = snapshot.reasoning ?? null;
  }
  payload.inputTokens = input;
  payload.outputTokens = output;
  payload.totalTokens = total;
  payload.cacheReadTokens = cacheRead;
  payload.reasoningTokens = reasoning;
  payload.usageStatus = usageStatus;
  const model = String(resolvedModel ?? "").trim();
  if (model) payload.resolvedModel = limitText(model, 200);
  else delete payload.resolvedModel;
  return payload;
}

export function interruptModelRequestPayload(base, at) {
  const payload = mergePayload(base, {
    status: "interrupted",
    finishedAt: timestamp(at),
    cacheWriteTokens: null,
    usageSource: "upstream_proxy",
    mappingVersion: 1,
  });
  const tokenKeys = [
    "inputTokens",
    "outputTokens",
    "totalTokens",
    "cacheReadTokens",
    "reasoningTokens",
  ];
  for (const key of tokenKeys) {
    if (!(key in payload)) payload[key] = null;
  }
  if (!payload.usageStatus) payload.usageStatus = "unknown";
  if (payload.usageStatus === "unknown") {
    for (const key of tokenKeys) payload[key] = null;
  }
  return payload;
}

export function conversationCreatedPayload(conversationID, at) {
  return {
    conversationId: conversationID,
    origin: "human",
    status: "created",
    createdAt: timestamp(at),
  };
}

export function turnRunningPayload(conversationID, turnID, agentID, at) {
  return {
    conversationId: conversationID,
    turnId: turnID,
    agentId: agentID,
    origin: "human",
    status: "running",
    startedAt: timestamp(at),
  };
}

export function messageUserPayload(conversationID, turnID, at) {
  return {
    conversationId: conversationID,
    turnId: turnID,
    role: "user",
    origin: "human",
    status: "completed",
    finishedAt: timestamp(at),
  };
}

export function messageAssistantPayload(conversationID, turnID, status, at) {
  return {
    conversationId: conversationID,
    turnId: turnID,
    role: "assistant",
    origin: "system",
    status,
    finishedAt: timestamp(at),
  };
}

export function turnTerminalPayload(base, status, at) {
  return mergePayload(base, {
    status,
    finishedAt: timestamp(at),
  });
}

export function interruptTurnPayload(base, at) {
  return turnTerminalPayload(base, "interrupted", at);
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
  }
  return value;
}

export function canonicalJSON(value) {
  return JSON.stringify(canonicalize(value))
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function canonicalPayload(payload) {
  return crypto.createHash("sha256").update(canonicalJSON(payload), "utf8").digest("hex");
}

export function marshalEnvelope(env) {
  const ordered = {
    entityType: env.entityType,
    entityId: env.entityId,
    revision: env.revision,
    metricAt: env.metricAt,
    occurredAt: env.occurredAt,
    payload: env.payload,
  };
  return JSON.stringify(ordered)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function decodeEnvelope(raw) {
  const env = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!env || typeof env !== "object" || !env.payload || typeof env.payload !== "object") {
    throw new Error("record has no payload");
  }
  return env;
}

function onlyFields(payload, allowed) {
  const set = new Set(allowed);
  for (const key of Object.keys(payload)) {
    if (!set.has(key)) throw new Error(`unexpected payload field "${key}"`);
  }
}

function textIDField(payload, key, required) {
  if (!(key in payload)) {
    if (required) throw new Error(`${key} is required`);
    return;
  }
  const value = payload[key];
  if (typeof value !== "string" || value === "" || textLen(value) > 200) {
    throw new Error(`${key} must be 1..200 characters`);
  }
}

function originField(payload) {
  if (!("origin" in payload)) return;
  const origin = payload.origin;
  if (!["human", "system", "delegation", "history_copy"].includes(origin)) {
    throw new Error("origin is unsupported");
  }
}

function timeField(payload, key, required) {
  if (!(key in payload)) {
    if (required) throw new Error(`${key} is required`);
    return;
  }
  if (!parseTimestamp(payload[key])) throw new Error(`${key} is not an ISO timestamp`);
}

function validateConversationPayload(payload) {
  onlyFields(payload, [
    "conversationId",
    "origin",
    "status",
    "createdAt",
    "title",
    "parentConversationId",
  ]);
  textIDField(payload, "conversationId", true);
  originField(payload);
  if (payload.status !== "created" && payload.status !== "deleted") {
    throw new Error("conversation status is unsupported");
  }
  timeField(payload, "createdAt", false);
  if ("title" in payload) {
    if (typeof payload.title !== "string" || !payload.title || textLen(payload.title) > 200) {
      throw new Error("title must be 1..200 characters");
    }
  }
}

function validateMessagePayload(payload) {
  onlyFields(payload, [
    "conversationId",
    "turnId",
    "agentId",
    "role",
    "origin",
    "status",
    "startedAt",
    "finishedAt",
    "createdAt",
    "content",
    "contentTruncated",
  ]);
  textIDField(payload, "conversationId", true);
  textIDField(payload, "turnId", false);
  textIDField(payload, "agentId", false);
  if (payload.role !== "user" && payload.role !== "assistant") {
    throw new Error("message role is unsupported");
  }
  if (typeof payload.origin !== "string") throw new Error("origin is required");
  originField(payload);
  if (
    ![
      "created",
      "deleted",
      "accepted",
      "running",
      "completed",
      "failed",
      "cancelled",
      "interrupted",
      "partial",
    ].includes(payload.status)
  ) {
    throw new Error("message status is unsupported");
  }
  for (const key of ["startedAt", "finishedAt", "createdAt"]) timeField(payload, key, false);
  if ("content" in payload) {
    if (typeof payload.content !== "string" || textLen(payload.content) > 4096) {
      throw new Error("content must be at most 4096 characters");
    }
  }
  if ("contentTruncated" in payload && typeof payload.contentTruncated !== "boolean") {
    throw new Error("contentTruncated must be a boolean");
  }
}

function validateTurnPayload(payload) {
  onlyFields(payload, [
    "conversationId",
    "turnId",
    "agentId",
    "origin",
    "status",
    "startedAt",
    "finishedAt",
    "stats",
  ]);
  for (const key of ["conversationId", "turnId", "agentId"]) textIDField(payload, key, true);
  originField(payload);
  if (payload.status === "running") {
    timeField(payload, "startedAt", true);
    if ("finishedAt" in payload) throw new Error("running turn has a finishedAt");
  } else if (
    ["completed", "failed", "cancelled", "interrupted", "partial"].includes(payload.status)
  ) {
    timeField(payload, "finishedAt", true);
  } else {
    throw new Error("turn status is unsupported");
  }
  if ("stats" in payload && (!payload.stats || typeof payload.stats !== "object")) {
    throw new Error("stats must be an object");
  }
}

function validateModelRequestPayload(payload) {
  const allowed = new Set([
    "connectionId",
    "modelId",
    "protocol",
    "status",
    "startedAt",
    "finishedAt",
    "resolvedModel",
    "inputTokens",
    "outputTokens",
    "totalTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "reasoningTokens",
    "usageStatus",
    "usageSource",
    "mappingVersion",
    "conversationId",
    "turnId",
    "agentId",
    "purpose",
  ]);
  for (const key of Object.keys(payload)) {
    if (!allowed.has(key)) throw new Error(`unexpected payload field "${key}"`);
  }
  if (
    typeof payload.connectionId !== "string" ||
    !payload.connectionId ||
    textLen(payload.connectionId) > 200
  ) {
    throw new Error("connectionId must be 1..200 characters");
  }
  if (typeof payload.modelId !== "string" || !payload.modelId || textLen(payload.modelId) > 200) {
    throw new Error("modelId must be 1..200 characters");
  }
  if (payload.protocol !== protocolChat && payload.protocol !== protocolResponses) {
    throw new Error("protocol is unsupported");
  }
  if (
    !["running", "completed", "failed", "cancelled", "partial", "interrupted"].includes(
      payload.status,
    )
  ) {
    throw new Error("status is unsupported");
  }
  if (!parseTimestamp(payload.startedAt)) throw new Error("startedAt is not an ISO timestamp");
  if ("resolvedModel" in payload) {
    if (
      typeof payload.resolvedModel !== "string" ||
      !payload.resolvedModel ||
      textLen(payload.resolvedModel) > 200
    ) {
      throw new Error("resolvedModel must be 1..200 characters");
    }
  }
  for (const key of ["conversationId", "turnId", "agentId"]) textIDField(payload, key, false);
  if ("purpose" in payload && payload.purpose !== "conversation" && payload.purpose !== "unassociated") {
    throw new Error("purpose is unsupported");
  }
  const tokenKeys = [
    "inputTokens",
    "outputTokens",
    "totalTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "reasoningTokens",
  ];
  if (payload.status === "running") {
    for (const key of [
      "finishedAt",
      "inputTokens",
      "outputTokens",
      "totalTokens",
      "cacheReadTokens",
      "cacheWriteTokens",
      "reasoningTokens",
      "usageSource",
      "mappingVersion",
    ]) {
      if (key in payload) throw new Error(`running record has terminal field ${key}`);
    }
    if (payload.usageStatus !== "unknown") {
      throw new Error("running record's usageStatus must be unknown");
    }
    return;
  }
  if (!parseTimestamp(payload.finishedAt)) throw new Error("finishedAt is not an ISO timestamp");
  for (const key of tokenKeys) {
    if (!(key in payload)) throw new Error(`terminal record is missing ${key}`);
    if (key !== "cacheWriteTokens") {
      const n = safeInt(payload[key]);
      if (payload[key] !== null && n === null) {
        throw new Error(`${key} is not a safe token count`);
      }
    }
  }
  if (payload.cacheWriteTokens !== null) throw new Error("cacheWriteTokens must be null");
  if (!["complete", "partial", "unknown"].includes(payload.usageStatus)) {
    throw new Error("usageStatus is unsupported");
  }
  if (payload.usageSource !== "upstream_proxy") {
    throw new Error("usageSource must be upstream_proxy");
  }
  if (safeInt(payload.mappingVersion) !== 1) throw new Error("mappingVersion must be 1");
  if (payload.usageStatus === "unknown") {
    for (const key of ["inputTokens", "outputTokens", "totalTokens", "cacheReadTokens", "reasoningTokens"]) {
      if (payload[key] !== null) throw new Error(`${key} must be null when usage is unknown`);
    }
  } else if (payload.usageStatus === "complete") {
    if (payload.inputTokens === null || payload.outputTokens === null) {
      throw new Error("complete usage needs input and output");
    }
  } else if (payload.usageStatus === "partial") {
    if (
      payload.inputTokens === null &&
      payload.outputTokens === null &&
      payload.totalTokens === null
    ) {
      throw new Error("partial usage needs input, output or total");
    }
  }
}

export function validateEnvelope(env) {
  if (
    ![
      entityConversation,
      entityMessage,
      entityTurn,
      entityModelRequest,
    ].includes(env.entityType)
  ) {
    throw new Error(`entityType "${env.entityType}" is unsupported`);
  }
  if (typeof env.entityId !== "string" || !env.entityId || textLen(env.entityId) > 200) {
    throw new Error("entityId must be 1..200 characters");
  }
  if (!Number.isSafeInteger(env.revision) || env.revision < 1 || env.revision > maxSafeInteger) {
    throw new Error("revision is out of range");
  }
  if (!parseTimestamp(env.metricAt)) throw new Error("metricAt is not an ISO timestamp");
  if (!parseTimestamp(env.occurredAt)) throw new Error("occurredAt is not an ISO timestamp");
  if (!env.payload || typeof env.payload !== "object" || Array.isArray(env.payload)) {
    throw new Error("record has no payload");
  }
  switch (env.entityType) {
    case entityConversation:
      validateConversationPayload(env.payload);
      break;
    case entityMessage:
      validateMessagePayload(env.payload);
      break;
    case entityTurn:
      validateTurnPayload(env.payload);
      break;
    case entityModelRequest:
      validateModelRequestPayload(env.payload);
      break;
  }
}
