import crypto from "node:crypto";

import {
  ConfigManager,
  selected,
  usable,
} from "./config.mjs";
import {
  conversationCreatedPayload,
  limitText,
  messageAssistantEntityID,
  messageAssistantPayload,
  messageUserEntityID,
  messageUserPayload,
  parseTimestamp,
  protocolChat,
  protocolResponses,
  runningPayload,
  safeInt,
  terminalPayload,
  timestamp,
  turnEntityID,
  turnRunningPayload,
  turnTerminalPayload,
} from "./record.mjs";
import { UsageStore, discoverWellCodeSourceID } from "./store.mjs";
import { Uploader } from "./uploader.mjs";
import { logf } from "./log.mjs";

function validProtocol(protocol) {
  return protocol === protocolChat || protocol === protocolResponses;
}

function outcomeOf(value) {
  return ["completed", "partial", "failed", "cancelled"].includes(value) ? value : "failed";
}

function usageStatusOf(value) {
  return ["complete", "partial", "unknown"].includes(value) ? value : "unknown";
}

export class Runtime {
  constructor() {
    this.directory = "";
    this.options = {};
    this.config = null;
    this.store = null;
    this.uploader = null;
    this.initialized = false;
    this.recovered = false;
    this.attempts = new Map();
    this.sourceLookedUp = new Set();
    this.sourceByRuntime = new Map();
  }

  configure(input, options) {
    const directory = input && typeof input.directory === "string" ? input.directory : process.cwd();
    if (this.initialized && this.directory === directory) {
      this.options = options && typeof options === "object" ? options : {};
      return this;
    }
    this.directory = directory;
    this.options = options && typeof options === "object" ? options : {};
    this.config = new ConfigManager(directory);
    this.store = new UsageStore(directory);
    this.uploader = new Uploader(this);
    this.initialized = true;
    this.recovered = false;
    this.attempts.clear();
    this.ensureRecovered();
    this.uploader.start();
    return this;
  }

  ready() {
    if (!this.initialized) throw new Error("usage-reporting is not initialised");
    return Boolean(this.config && this.store && this.uploader);
  }

  ensureRecovered() {
    if (this.recovered) return true;
    try {
      this.store.recoverRunningAll(new Date());
      this.recovered = true;
      return true;
    } catch (err) {
      logf(`recovering unfinished records: ${err?.message ?? "error"}`);
      return false;
    }
  }

  sourceIDFor(cfg) {
    if (cfg.sourceId) return cfg.sourceId;
    if (!this.sourceLookedUp.has(cfg.runtimeId)) {
      this.sourceLookedUp.add(cfg.runtimeId);
      this.sourceByRuntime.set(cfg.runtimeId, discoverWellCodeSourceID(cfg.runtimeId));
    }
    return this.sourceByRuntime.get(cfg.runtimeId) || "";
  }

  ensureSource(cfg) {
    if (!this.ensureRecovered()) throw new Error("recovery failed");
    return this.store.ensureSource(
      cfg.runtimeId,
      cfg.ownerBinding,
      this.sourceIDFor(cfg),
      cfg.fingerprint,
    );
  }

  async onAttemptStart(event) {
    if (!event || event.type !== "attemptStart") return;
    if (!this.initialized) return;
    const cfg = this.config.current();
    if (!usable(cfg) || !selected(cfg, event.providerId)) return;
    if (!validProtocol(event.protocol)) return;
    if (!this.ensureRecovered()) return;

    const modelID = limitText(String(event.model ?? "").trim() || "unknown", 200);
    const conversationID = typeof event.conversationId === "string" ? event.conversationId : "";
    const turn = Number.isSafeInteger(event.turn) && event.turn > 0 ? event.turn : 0;
    const turnID = turnEntityID(conversationID, turn);
    const startedAt = parseTimestamp(event.startedAt) || new Date();
    const purpose = event.purpose === "conversation" || event.purpose === "unassociated"
      ? event.purpose
      : conversationID
        ? "conversation"
        : "unassociated";

    const state = {
      id: event.id,
      providerID: event.providerId,
      cfg,
      entityID: crypto.randomUUID(),
      modelID,
      connectionID: cfg.connectionId,
      agentID: cfg.agentId,
      conversationID,
      turnID,
      turn,
      purpose,
      protocol: event.protocol,
      startedAt,
      sourceID: "",
      runningCaptured: false,
      runningDropped: false,
    };
    this.attempts.set(event.id, state);
    this.captureStart(state);
  }

  captureStart(state) {
    try {
      state.sourceID = this.ensureSource(state.cfg);
    } catch (err) {
      logf(`starting source for provider ${state.providerID}: ${err?.message ?? "error"}`);
      return;
    }
    const at = state.startedAt;
    const ctx = {
      conversationID: state.conversationID,
      turnID: state.turnID,
      agentID: state.agentID,
      purpose: state.purpose,
    };
    if (state.conversationID && state.turn > 0) {
      try {
        if (
          this.store.completeTurnsBefore(
            state.sourceID,
            state.cfg.fingerprint,
            state.conversationID,
            state.turnID,
            at,
          )
        ) {
          this.uploader.notify();
        }
      } catch (err) {
        logf(`completing earlier turns for provider ${state.providerID}: ${err?.message ?? "error"}`);
      }
    }
    if (state.conversationID) {
      try {
        const result = this.store.captureIfAbsent(state.sourceID, state.cfg.fingerprint, {
          entityType: "conversation",
          entityId: state.conversationID,
          revision: 1,
          metricAt: timestamp(at),
          occurredAt: timestamp(at),
          payload: conversationCreatedPayload(state.conversationID, at),
        });
        if (result.written) this.uploader.notify();
      } catch (err) {
        logf(`capturing conversation for provider ${state.providerID}: ${err?.message ?? "error"}`);
      }
    }
    if (state.turnID && state.conversationID && state.turn > 0) {
      try {
        const result = this.store.captureIfAbsent(state.sourceID, state.cfg.fingerprint, {
          entityType: "message",
          entityId: messageUserEntityID(state.turnID),
          revision: 1,
          metricAt: timestamp(at),
          occurredAt: timestamp(at),
          payload: messageUserPayload(state.conversationID, state.turnID, at),
        });
        if (result.written) this.uploader.notify();
      } catch (err) {
        logf(`capturing user message for provider ${state.providerID}: ${err?.message ?? "error"}`);
      }
    }
    if (state.turnID) {
      try {
        const result = this.store.captureIfAbsent(state.sourceID, state.cfg.fingerprint, {
          entityType: "turn",
          entityId: state.turnID,
          revision: 1,
          metricAt: timestamp(at),
          occurredAt: timestamp(at),
          payload: turnRunningPayload(
            state.conversationID,
            state.turnID,
            state.agentID,
            at,
          ),
          turnOrdinal: state.turn,
        });
        if (result.written) this.uploader.notify();
      } catch (err) {
        logf(`capturing turn for provider ${state.providerID}: ${err?.message ?? "error"}`);
      }
    }
    try {
      const result = this.store.capture(state.sourceID, state.cfg.fingerprint, {
        entityType: "model_request",
        entityId: state.entityID,
        revision: 1,
        metricAt: timestamp(at),
        occurredAt: timestamp(at),
        payload: runningPayload(
          state.connectionID,
          state.modelID,
          state.protocol,
          at,
          ctx,
        ),
      });
      if (result.dropped) {
        logf(`dropping running record for provider ${state.providerID}: queue capacity reached`);
        state.runningDropped = true;
        return;
      }
      if (result.written || result.duplicate) state.runningCaptured = true;
      if (result.written) this.uploader.notify();
    } catch (err) {
      logf(`capturing running record for provider ${state.providerID}: ${err?.message ?? "error"}`);
    }
  }

  async onAttemptFinish(event) {
    if (!event || event.type !== "attemptFinish") return;
    if (!this.initialized) return;
    const state = this.attempts.get(event.id);
    if (!state) return;
    try {
      this.finishAttempt(state, event);
    } finally {
      this.attempts.delete(event.id);
    }
  }

  finishAttempt(state, event) {
    if (state.runningDropped) return;
    const cfg = state.cfg;
    const at = parseTimestamp(event.finishedAt) || new Date();
    const protocol = validProtocol(event.protocol) ? event.protocol : state.protocol;
    const outcome = outcomeOf(event.outcome);
    const rawUsage = event.usage && typeof event.usage === "object" ? event.usage : {};
    const usageStatus = usageStatusOf(rawUsage.status);
    const haveUsage = usageStatus !== "unknown";
    const snapshot = {
      input: safeInt(rawUsage.input),
      output: safeInt(rawUsage.output),
      total: safeInt(rawUsage.total),
      cacheRead: safeInt(rawUsage.cacheRead),
      reasoning: safeInt(rawUsage.reasoning),
      status: usageStatus,
    };
    const resolvedModel = typeof event.resolvedModel === "string" ? event.resolvedModel : "";
    const ctx = {
      conversationID: state.conversationID,
      turnID: state.turnID,
      agentID: state.agentID,
      purpose: state.purpose,
    };
    if (!state.sourceID) {
      try {
        state.sourceID = this.ensureSource(cfg);
      } catch (err) {
        logf(`finishing source for provider ${state.providerID}: ${err?.message ?? "error"}`);
        return;
      }
    }
    if (!state.runningCaptured) {
      try {
        const result = this.store.capture(state.sourceID, cfg.fingerprint, {
          entityType: "model_request",
          entityId: state.entityID,
          revision: 1,
          metricAt: timestamp(state.startedAt),
          occurredAt: timestamp(state.startedAt),
          payload: runningPayload(
            state.connectionID,
            state.modelID,
            protocol,
            state.startedAt,
            ctx,
          ),
        });
        if (result.dropped) {
          logf(`dropping terminal record for provider ${state.providerID}: queue capacity reached`);
          return;
        }
        if (result.written) this.uploader.notify();
      } catch (err) {
        logf(`capturing running record for provider ${state.providerID}: ${err?.message ?? "error"}`);
        return;
      }
    }
    let terminal;
    try {
      terminal = this.store.capture(state.sourceID, cfg.fingerprint, {
        entityType: "model_request",
        entityId: state.entityID,
        revision: 2,
        metricAt: timestamp(at),
        occurredAt: timestamp(at),
        payload: terminalPayload(
          runningPayload(
            state.connectionID,
            state.modelID,
            protocol,
            state.startedAt,
            ctx,
          ),
          outcome,
          at,
          snapshot,
          haveUsage,
          resolvedModel,
        ),
      });
    } catch (err) {
      logf(`capturing terminal record for provider ${state.providerID}: ${err?.message ?? "error"}`);
      return;
    }
    if (terminal.dropped) {
      logf(`dropping terminal record for provider ${state.providerID}: queue capacity reached`);
      return;
    }
    if (terminal.written) this.uploader.notify();
    if (!state.turnID || !state.conversationID || state.turn <= 0) return;

    const turnStatus = outcome || "failed";
    try {
      const result = this.store.capture(state.sourceID, cfg.fingerprint, {
        entityType: "turn",
        entityId: state.turnID,
        revision: 2,
        metricAt: timestamp(at),
        occurredAt: timestamp(at),
        payload: turnTerminalPayload({}, turnStatus, at),
      });
      if (result.written) this.uploader.notify();
    } catch (err) {
      logf(`capturing terminal turn for provider ${state.providerID}: ${err?.message ?? "error"}`);
      return;
    }
    const assistantID = messageAssistantEntityID(state.turnID, state.entityID);
    if (!assistantID) return;
    const assistantStatus = outcome || "failed";
    try {
      const result = this.store.captureIfAbsent(state.sourceID, cfg.fingerprint, {
        entityType: "message",
        entityId: assistantID,
        revision: 1,
        metricAt: timestamp(at),
        occurredAt: timestamp(at),
        payload: messageAssistantPayload(
          state.conversationID,
          state.turnID,
          assistantStatus,
          at,
        ),
      });
      if (result.written) this.uploader.notify();
    } catch (err) {
      logf(`capturing assistant message for provider ${state.providerID}: ${err?.message ?? "error"}`);
    }
  }
}

export const runtime = new Runtime();
