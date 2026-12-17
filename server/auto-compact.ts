import { setTimeout as delay } from "node:timers/promises";
import type {
  PluginHookContext,
  PluginHookEvents,
  PluginHookPayload,
  PluginHookResult,
} from "@getpaseo/plugin/server";
import { DEFAULT_RESUME_PROMPT, buildCompactCommand } from "../shared/settings";
import {
  claimBrakeMarker,
  clearBrakeMarker,
  clearBrakeMarkerByConversation,
  mergeAgentState,
  readAgentState,
  readBrakeMarker,
  readConfig,
  readCooldown,
  writeCooldown,
} from "./config";
import { detectAgyVersion, isNativeOverrideSupported } from "./status";

const compactInFlight = new Set<string>();

function extractAgySessionId(agentSnapshot: unknown): string | null {
  if (!agentSnapshot || typeof agentSnapshot !== "object") return null;
  const snap = agentSnapshot as {
    runtimeInfo?: { sessionId?: unknown } | null;
    persistence?: {
      sessionId?: unknown;
      metadata?: {
        pluginProviderPersistence?: {
          data?: { sessionId?: unknown };
        };
      };
    } | null;
  };

  const direct = snap.persistence?.metadata?.pluginProviderPersistence?.data?.sessionId;
  if (typeof direct === "string" && direct.length > 0) {
    return direct;
  }

  const rawCandidates = [snap.runtimeInfo?.sessionId, snap.persistence?.sessionId];
  for (const raw of rawCandidates) {
    if (typeof raw !== "string" || raw.length === 0) continue;
    if (raw.startsWith("plugin:")) {
      try {
        const parsed = JSON.parse(raw.slice("plugin:".length)) as {
          data?: { sessionId?: unknown };
        };
        if (typeof parsed?.data?.sessionId === "string" && parsed.data.sessionId.length > 0) {
          return parsed.data.sessionId;
        }
      } catch {
        // fall through
      }
    } else {
      return raw;
    }
  }
  return null;
}

function turnStartedWithCompact(entries: ReadonlyArray<{ item?: unknown }>): boolean {
  for (const entry of entries) {
    const item = entry.item as { type?: unknown; text?: unknown; content?: unknown } | undefined;
    if (!item || item.type !== "user_message") continue;
    const text =
      typeof item.text === "string"
        ? item.text
        : typeof item.content === "string"
          ? item.content
          : "";
    if (/^\s*\/compact(?:\s|$)/i.test(text)) {
      return true;
    }
  }
  return false;
}

export async function handleAgentOpenBefore({
  request,
}: PluginHookPayload<"agent.open.before">): Promise<PluginHookResult<"agent.open.before">> {
  if (request.provider !== "antigravity") return;
  if (request.purpose === "history") return;

  const config = readConfig();
  if (!config.enabled || !config.nativeAutoCompact) {
    try {
      mergeAgentState(request.agentId, {
        background: request.background,
        nativeThresholdTokens: null,
      });
    } catch (err) {
      console.error("[agy-auto-compact] mergeAgentState failed:", err);
    }
    return;
  }

  const agyVersion = detectAgyVersion();
  const nativeSupported = isNativeOverrideSupported(agyVersion);
  const nativeThresholdTokens = nativeSupported ? config.thresholdTokens : null;

  try {
    mergeAgentState(request.agentId, {
      background: request.background,
      nativeThresholdTokens,
    });
  } catch (err) {
    console.error("[agy-auto-compact] mergeAgentState failed:", err);
  }

  const overrideValue = String(config.thresholdTokens);
  console.log(
    `[agy-auto-compact] Injecting AGY_CLI_AUTO_COMPACT_OVERRIDE=${overrideValue} for agent=${request.agentId} reason=${request.reason} (agy=${agyVersion ?? "unknown"}, supported=${nativeSupported})`,
  );

  return {
    ...request,
    env: {
      ...request.env,
      AGY_CLI_AUTO_COMPACT_OVERRIDE: overrideValue,
    },
  };
}

export async function handleTurnBefore(
  event: PluginHookEvents["agent.turn.before"],
  context: PluginHookContext,
): Promise<void> {
  if (event.agent.provider !== "antigravity") return;
  try {
    const prev = readAgentState(event.agent.id);
    mergeAgentState(event.agent.id, {
      background: event.agent.background,
    });
    const refreshed = await context.paseo.agents.ref(event.agent.id).refresh();
    const agySessionId = extractAgySessionId(refreshed?.agent);
    if (agySessionId && agySessionId !== prev?.sessionId) {
      mergeAgentState(event.agent.id, {
        background: event.agent.background,
        sessionId: agySessionId,
      });
    }
  } catch (err) {
    console.error("[agy-auto-compact] mergeAgentState failed:", err);
  }
}

export async function handleTurnAfter(
  event: PluginHookEvents["agent.turn.after"],
  context: PluginHookContext,
): Promise<void> {
  if (event.agent.provider !== "antigravity") return;
  if (event.outcome.kind === "canceled") {
    const prev = readAgentState(event.agent.id);
    if (prev?.sessionId) {
      try {
        clearBrakeMarkerByConversation(prev.sessionId);
      } catch {
        // ignore cleanup failure on canceled turn
      }
    }
    return;
  }

  const config = readConfig();
  if (!config.enabled) return;

  const agent = context.paseo.agents.ref(event.agent.id);
  const refreshed = await agent.refresh();
  const snap = refreshed?.agent;
  if (!snap) return;

  const agySessionId = extractAgySessionId(snap);
  if (agySessionId) {
    try {
      mergeAgentState(event.agent.id, {
        background: event.agent.background,
        sessionId: agySessionId,
      });
    } catch {
      // ignore non-fatal agent state refresh errors
    }
  }
  const override =
    config.testOverride &&
    agySessionId &&
    config.testOverride.conversationId === agySessionId
      ? config.testOverride
      : null;

  // Only send /compact when the agent is genuinely idle (no user/other turn already running).
  if (snap.status !== "idle") {
    return;
  }

  const effectiveThreshold = override ? override.thresholdTokens : config.thresholdTokens;
  const brake = agySessionId ? readBrakeMarker(agySessionId) : null;
  const cooldownKey = agySessionId ?? event.agent.id;
  const cooldown = readCooldown(cooldownKey);
  if (compactInFlight.has(cooldownKey)) return;
  if (event.turnId && cooldown.lastCompactTurnId === event.turnId) return;

  // Cooldown gates the brake, never the follow-up for a turn that already stopped.
  if (agySessionId && brake && (!brake.turnId || brake.turnId === event.turnId)) {
    const resumeText = buildCompactCommand(config.resumePrompt, DEFAULT_RESUME_PROMPT);
    compactInFlight.add(cooldownKey);
    try {
      if (!claimBrakeMarker(agySessionId, brake, event.turnId)) return;
      console.log(
        `[agy-auto-compact] Mid-turn brake caught: agent=${event.agent.id} session=${agySessionId} used=${brake.usedTokens} threshold=${brake.thresholdTokens} outcome=${event.outcome.kind} -> sending /compact resume`,
      );
      const sendOptions = {
        messageId: `agy-auto-compact:${agySessionId}:${brake.timestamp}:${brake.stepIndex}`,
        activeTurnBehavior: "queue" as const,
      };
      try {
        await agent.send(resumeText, sendOptions);
      } catch (error) {
        // Retry once with the same message ID in case the daemon accepted the first send.
        await delay(300);
        const current = (await agent.refresh())?.agent;
        if (!current || current.status !== "idle" || extractAgySessionId(current) !== agySessionId) {
          throw error;
        }
        await agent.send(resumeText, sendOptions);
      }
      try {
        writeCooldown(cooldownKey, {
          lastCompactSentAt: Date.now(),
          lastCompactTurnId: event.turnId,
        });
      } finally {
        clearBrakeMarker(agySessionId, brake);
      }
    } finally {
      compactInFlight.delete(cooldownKey);
    }
    return;
  }

  // Fallback: end-of-turn auto-compact when completed turn crossed threshold without mid-turn brake.
  if (event.agent.background && !override?.allowBackground) {
    return;
  }
  if (!config.endOfTurnCompact || event.outcome.kind !== "completed") {
    return;
  }

  const usedTokens = snap.lastUsage?.contextWindowUsedTokens ?? 0;
  if (usedTokens < effectiveThreshold) {
    return;
  }

  if (cooldown.lastCompactSentAt && Date.now() - cooldown.lastCompactSentAt < config.cooldownMs) {
    return;
  }

  // Avoid compacting again right after a turn whose own user message was /compact.
  try {
    const page = await agent.timeline.refetch({
      direction: "tail",
      limit: 1,
      wholeTurns: true,
    });
    const turnEntries = event.turnId
      ? page.entries.filter((entry) => entry.turnId === event.turnId)
      : page.entries;
    if (turnStartedWithCompact(turnEntries)) {
      return;
    }
  } catch (err) {
    console.error("[agy-auto-compact] timeline check failed:", err);
  }

  const latestCooldown = readCooldown(cooldownKey);
  if (
    compactInFlight.has(cooldownKey) ||
    (event.turnId && latestCooldown.lastCompactTurnId === event.turnId) ||
    (latestCooldown.lastCompactSentAt && Date.now() - latestCooldown.lastCompactSentAt < config.cooldownMs)
  ) {
    return;
  }

  const compactText = buildCompactCommand(config.endOfTurnPrompt);
  compactInFlight.add(cooldownKey);
  try {
    console.log(
      `[agy-auto-compact] End-of-turn threshold crossed: agent=${event.agent.id} session=${agySessionId} used=${usedTokens} threshold=${effectiveThreshold} -> sending /compact`,
    );
    await agent.send(compactText, { activeTurnBehavior: "queue" });
    writeCooldown(cooldownKey, {
      lastCompactSentAt: Date.now(),
      lastCompactTurnId: event.turnId,
    });
  } finally {
    compactInFlight.delete(cooldownKey);
  }
}
