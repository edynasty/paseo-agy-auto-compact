import { setTimeout as delay } from "node:timers/promises";
import type { PluginHookContext, PluginHookEvents } from "@getpaseo/plugin/server";
import { DEFAULT_RESUME_PROMPT, buildCompactCommand } from "../shared/settings";
import {
  claimBrakeMarker,
  clearBrakeMarker,
  readAgentState,
  readBrakeMarker,
  readConfig,
  readCooldown,
  writeAgentState,
  writeCooldown,
} from "./config";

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

export async function handleTurnBefore(
  event: PluginHookEvents["agent.turn.before"],
  context: PluginHookContext,
): Promise<void> {
  if (event.agent.provider !== "antigravity") return;
  try {
    const prev = readAgentState(event.agent.id);
    writeAgentState(event.agent.id, {
      background: event.agent.background,
      sessionId: prev?.sessionId ?? null,
      updatedAt: Date.now(),
    });
    const refreshed = await context.paseo.agents.ref(event.agent.id).refresh();
    const agySessionId = extractAgySessionId(refreshed?.agent);
    if (agySessionId && agySessionId !== prev?.sessionId) {
      writeAgentState(event.agent.id, {
        background: event.agent.background,
        sessionId: agySessionId,
        updatedAt: Date.now(),
      });
    }
  } catch (err) {
    console.error("[agy-auto-compact] writeAgentState failed:", err);
  }
}

export async function handleTurnAfter(
  event: PluginHookEvents["agent.turn.after"],
  context: PluginHookContext,
): Promise<void> {
  if (event.agent.provider !== "antigravity") return;
  if (event.outcome.kind === "canceled") return;

  const config = readConfig();
  if (!config.enabled) return;

  const agent = context.paseo.agents.ref(event.agent.id);
  const refreshed = await agent.refresh();
  const snap = refreshed?.agent;
  if (!snap) return;

  const agySessionId = extractAgySessionId(snap);
  if (agySessionId) {
    try {
      writeAgentState(event.agent.id, {
        background: event.agent.background,
        sessionId: agySessionId,
        updatedAt: Date.now(),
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
