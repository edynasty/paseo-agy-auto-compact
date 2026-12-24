import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
  PluginHookContext,
  PluginHookEvents,
  PluginHookPayload,
  PluginHookResult,
} from "@getpaseo/plugin/server";
import {
  DEFAULT_RESUME_PROMPT,
  buildCompactCommand,
  resolveThresholdForModel,
} from "../shared/settings";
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
const CREATED_MODEL_META_KEY = "agy-auto-compact.createdModel";
const CONSOLE_CREATED_MODEL_META_KEY = "antigravity-accounts.createdModel";

export function isAntigravityProvider(provider: string | null | undefined): boolean {
  if (!provider) return false;
  const head = provider.trim().toLowerCase().split("/")[0] ?? "";
  return head === "antigravity" || head === "agy" || head.startsWith("antigravity-");
}

function modelFromProviderSpec(provider: string | null | undefined): string | null {
  if (!provider) return null;
  const slash = provider.indexOf("/");
  if (slash < 0) return null;
  const suffix = provider.slice(slash + 1).trim();
  return suffix.length > 0 ? suffix : null;
}

function modelFromMetadata(metadata: Readonly<Record<string, unknown>> | null | undefined): string | null {
  if (!metadata) return null;
  for (const key of [CREATED_MODEL_META_KEY, CONSOLE_CREATED_MODEL_META_KEY]) {
    const raw = metadata[key];
    if (typeof raw === "string" && raw.trim().length > 0) return raw.trim();
  }
  return null;
}

function hasPendingPermissions(pendingPermissions: unknown): boolean {
  if (!pendingPermissions) return false;
  if (Array.isArray(pendingPermissions)) return pendingPermissions.length > 0;
  if (typeof pendingPermissions === "object") {
    return Object.keys(pendingPermissions as Record<string, unknown>).length > 0;
  }
  return false;
}

async function isAgentQuietAndIdle(
  agentHandle: ReturnType<PluginHookContext["paseo"]["agents"]["ref"]>,
  snap: {
    status?: string;
    activeTurn?: unknown;
    pendingPermissions?: unknown;
    backgroundWork?: { count?: number } | null;
  },
): Promise<boolean> {
  if (snap.status !== "idle") return false;
  if (snap.activeTurn) return false;
  if (hasPendingPermissions(snap.pendingPermissions)) return false;
  if (typeof snap.backgroundWork?.count === "number" && snap.backgroundWork.count > 0) return false;
  const bgList = (
    agentHandle as { backgroundWork?: { list?: () => Promise<unknown[]> } }
  ).backgroundWork?.list;
  if (typeof bgList === "function") {
    try {
      const items = await bgList.call((agentHandle as { backgroundWork?: unknown }).backgroundWork);
      if (Array.isArray(items) && items.length > 0) return false;
    } catch {
      // Non-fatal if mocked or unsupported
    }
  }
  return true;
}

function findTranscriptPath(sessionId: string | null): string | null {
  if (!sessionId || !/^[\w.-]+$/.test(sessionId) || sessionId === "." || sessionId === "..") {
    return null;
  }
  const paseoHome = process.env.PASEO_HOME || path.join(os.homedir(), ".paseo");
  const gemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  const roots: string[] = [];
  if (process.env.ANTIGRAVITY_CLI_DATA_DIR) roots.push(process.env.ANTIGRAVITY_CLI_DATA_DIR);
  if (gemini) {
    roots.push(gemini, path.join(gemini, "antigravity-cli"));
  }
  roots.push(path.join(os.homedir(), ".gemini", "antigravity-cli"));
  const profilesDir = path.join(paseoHome, "plugin-data", "antigravity-accounts", "profiles");
  try {
    for (const entry of fs.readdirSync(profilesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        roots.push(path.join(profilesDir, entry.name, "home", ".gemini", "antigravity-cli"));
      }
    }
  } catch {
    // Profiles dir absent
  }
  for (const root of roots) {
    const candidate = path.join(root, "brain", sessionId, ".system_generated", "logs", "transcript.jsonl");
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function readTranscriptTailUsage(sessionId: string | null): {
  justCompacted: boolean;
  usedTokens: number;
  sawPostCheckpointPlanner: boolean;
} | null {
  const filePath = findTranscriptPath(sessionId);
  if (!filePath) return null;
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const size = fs.fstatSync(fd).size;
    if (size <= 0) return null;
    const tailBytes = Math.min(size, 256 * 1024);
    const start = size - tailBytes;
    const buf = Buffer.allocUnsafe(tailBytes);
    const bytesRead = fs.readSync(fd, buf, 0, tailBytes, start);
    const lines = buf.toString("utf8", 0, bytesRead).split("\n");
    if (start > 0 && lines.length > 0) lines.shift();

    let latestPlannerTokens: number | null = null;
    let sawCheckpoint = false;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]?.trim();
      if (!line) continue;
      let row: {
        type?: unknown;
        input_tokens?: unknown;
        cache_read_tokens?: unknown;
        output_tokens?: unknown;
      };
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (row.type === "PLANNER_RESPONSE" && latestPlannerTokens === null) {
        const used =
          Number(row.input_tokens || 0) +
          Number(row.cache_read_tokens || 0) +
          Number(row.output_tokens || 0);
        if (Number.isFinite(used)) latestPlannerTokens = used;
      } else if (row.type === "CHECKPOINT") {
        sawCheckpoint = true;
        break;
      }
    }
    if (sawCheckpoint && latestPlannerTokens === null) {
      return { justCompacted: true, usedTokens: 0, sawPostCheckpointPlanner: false };
    }
    if (latestPlannerTokens !== null) {
      return {
        justCompacted: false,
        usedTokens: latestPlannerTokens,
        sawPostCheckpointPlanner: sawCheckpoint,
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export async function handleAgentCreateBefore({
  request,
}: PluginHookPayload<"agent.create.before">): Promise<PluginHookResult<"agent.create.before">> {
  if (!isAntigravityProvider(request.config.provider)) return;
  const model = request.config.model?.trim();
  if (!model) return;
  return {
    ...request,
    metadata: {
      ...request.metadata,
      [CREATED_MODEL_META_KEY]: model,
    },
  };
}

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

export async function handleAgentOpenBefore(
  { request }: PluginHookPayload<"agent.open.before">,
  context?: PluginHookContext,
): Promise<PluginHookResult<"agent.open.before">> {
  if (!isAntigravityProvider(request.provider)) return;
  if (request.purpose === "history") return;

  const prevState = readAgentState(request.agentId);
  let refreshedModel: string | null = null;
  if (context?.paseo) {
    try {
      const snap = (await context.paseo.agents.ref(request.agentId).refresh())?.agent as
        | { provider?: string; model?: string | null; runtimeInfo?: { model?: string | null } | null }
        | undefined;
      if (snap && isAntigravityProvider(snap.provider)) {
        refreshedModel = snap.model ?? snap.runtimeInfo?.model ?? null;
      }
    } catch {
      // Ignore refresh failures during open hook
    }
  }
  const model =
    modelFromProviderSpec(request.provider) ??
    refreshedModel ??
    modelFromMetadata(request.metadata) ??
    prevState?.model ??
    null;

  const config = readConfig();
  if (!config.enabled || !config.nativeAutoCompact) {
    try {
      mergeAgentState(request.agentId, {
        background: request.background,
        model,
        nativeThresholdTokens: null,
      });
    } catch (err) {
      console.error("[agy-auto-compact] mergeAgentState failed:", err);
    }
    return;
  }

  const { tokens: effectiveThreshold } = resolveThresholdForModel(config, model);
  const agyVersion = detectAgyVersion();
  const nativeSupported = isNativeOverrideSupported(agyVersion);
  const nativeThresholdTokens = nativeSupported ? effectiveThreshold : null;

  try {
    mergeAgentState(request.agentId, {
      background: request.background,
      model,
      nativeThresholdTokens,
    });
  } catch (err) {
    console.error("[agy-auto-compact] mergeAgentState failed:", err);
  }

  const overrideValue = String(effectiveThreshold);
  console.log(
    `[agy-auto-compact] Injecting AGY_CLI_AUTO_COMPACT_OVERRIDE=${overrideValue} for agent=${request.agentId} reason=${request.reason} model=${model ?? "default"} (agy=${agyVersion ?? "unknown"}, supported=${nativeSupported})`,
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
  if (!isAntigravityProvider(event.agent.provider)) return;
  try {
    const prev = readAgentState(event.agent.id);
    mergeAgentState(event.agent.id, {
      background: event.agent.background,
    });
    const refreshed = await context.paseo.agents.ref(event.agent.id).refresh();
    const snap = refreshed?.agent as
      | { model?: string | null; runtimeInfo?: { model?: string | null } | null }
      | undefined;
    const agySessionId = extractAgySessionId(refreshed?.agent);
    const liveModel = snap?.model ?? snap?.runtimeInfo?.model ?? prev?.model ?? null;
    if ((agySessionId && agySessionId !== prev?.sessionId) || liveModel !== (prev?.model ?? null)) {
      mergeAgentState(event.agent.id, {
        background: event.agent.background,
        sessionId: agySessionId ?? prev?.sessionId ?? null,
        model: liveModel,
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
  if (!isAntigravityProvider(event.agent.provider)) return;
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
  const snap = refreshed?.agent as
    | ({
        status?: string;
        activeTurn?: unknown;
        pendingPermissions?: unknown;
        backgroundWork?: { count?: number } | null;
        model?: string | null;
        runtimeInfo?: { sessionId?: unknown; model?: string | null } | null;
        lastUsage?: { contextWindowUsedTokens?: number } | null;
      })
    | undefined;
  if (!snap) return;

  const prevState = readAgentState(event.agent.id);
  const liveModel = snap.model ?? snap.runtimeInfo?.model ?? prevState?.model ?? null;
  const agySessionId = extractAgySessionId(snap);
  if (agySessionId || liveModel !== (prevState?.model ?? null)) {
    try {
      mergeAgentState(event.agent.id, {
        background: event.agent.background,
        sessionId: agySessionId ?? prevState?.sessionId ?? null,
        model: liveModel,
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

  // Only send /compact when the agent is genuinely idle (no active turn or pending permission).
  if (snap.status !== "idle" || snap.activeTurn || hasPendingPermissions(snap.pendingPermissions)) {
    return;
  }

  const effectiveThreshold = override
    ? override.thresholdTokens
    : resolveThresholdForModel(config, liveModel).tokens;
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
  if (!(await isAgentQuietAndIdle(agent, snap))) {
    return;
  }

  const transcriptUsage = readTranscriptTailUsage(agySessionId);
  if (transcriptUsage?.justCompacted) {
    return;
  }
  const reportedUsed = snap.lastUsage?.contextWindowUsedTokens ?? 0;
  const usedTokens = transcriptUsage
    ? transcriptUsage.sawPostCheckpointPlanner
      ? transcriptUsage.usedTokens
      : Math.max(reportedUsed, transcriptUsage.usedTokens)
    : reportedUsed;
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
