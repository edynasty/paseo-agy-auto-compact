#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PASEO_HOME = process.env.PASEO_HOME || path.join(os.homedir(), ".paseo");
const DATA_DIR = path.join(PASEO_HOME, "plugin-data", "paseo-agy-auto-compact");
const CONFIG_PATH = path.join(DATA_DIR, "config.json");
const ACTIVE_MARKER_PATH = path.join(DATA_DIR, "brake-hook-active");
const BRAKES_DIR = path.join(DATA_DIR, "brakes");
const COOLDOWN_DIR = path.join(DATA_DIR, "cooldown");
const AGENTS_DIR = path.join(DATA_DIR, "agents");
const LOG_PATH = path.join(DATA_DIR, "hook.log");

const DEFAULT_CONFIG = {
  enabled: true,
  thresholdTokens: 384000,
  modelThresholds: {},
  nativeAutoCompact: true,
  midTurnBrake: true,
  cooldownMs: 90_000,
  debug: false,
  testOverride: null,
};

const MIN_THRESHOLD_TOKENS = 50_000;
const MAX_THRESHOLD_TOKENS = 1_000_000;

function normalizeModelKey(model) {
  return String(model ?? "").trim().toLowerCase().replace(/^antigravity\//, "");
}

function resolveThresholdForModel(config, modelId) {
  const norm = normalizeModelKey(modelId);
  const rules = config?.modelThresholds;
  if (norm && rules && typeof rules === "object") {
    let bestTokens = null;
    let bestLen = -1;
    for (const [rawKey, rawTokens] of Object.entries(rules)) {
      const k = normalizeModelKey(rawKey);
      if (!k) continue;
      const tokens = Number(rawTokens);
      if (!Number.isFinite(tokens) || tokens < MIN_THRESHOLD_TOKENS || tokens > MAX_THRESHOLD_TOKENS) continue;
      if (norm === k) return Math.round(tokens);
      if (norm.includes(k) && k.length > bestLen) {
        bestLen = k.length;
        bestTokens = Math.round(tokens);
      }
    }
    if (bestTokens !== null) return bestTokens;
  }
  return Number(config?.thresholdTokens ?? DEFAULT_CONFIG.thresholdTokens);
}

const MAX_STDIN_BYTES = 256 * 1024;
const MAX_LOG_BYTES = 512 * 1024;
const KEEP_LOG_LINES = 500;
const NATIVE_SAFETY_HEADROOM_TOKENS = 32_000;
const UNCONSUMED_BRAKE_COOLDOWN_MS = 15_000;

function logLine(msg) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    try {
      const stat = fs.statSync(LOG_PATH);
      if (stat.size > MAX_LOG_BYTES) {
        const lines = fs.readFileSync(LOG_PATH, "utf8").split("\n").filter(Boolean);
        const trimmed = lines.slice(-KEEP_LOG_LINES).join("\n");
        const tmp = `${LOG_PATH}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, trimmed ? `${trimmed}\n` : "", "utf8");
        fs.renameSync(tmp, LOG_PATH);
      }
    } catch {
      // ignore missing log or rotation failure
    }
    fs.appendFileSync(LOG_PATH, `${new Date().toISOString()} ${msg}\n`, "utf8");
  } catch {
    // ignore logging failure
  }
}

function readConfig() {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, "utf8");
    return { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function safeId(id) {
  return String(id).replace(/[^a-zA-Z0-9._-]/g, "_");
}

function readStdinJson(timeoutMs = 800) {
  return new Promise((resolve) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    const ignoreLateError = () => {};
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", finish);
      process.stdin.off("close", finish);
      process.stdin.off("error", finish);
      process.stdin.on("error", ignoreLateError);
      process.stdin.pause();
      if (typeof process.stdin.unref === "function") {
        process.stdin.unref();
      }
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) return resolve(null);
      try {
        resolve(JSON.parse(text));
      } catch {
        resolve(null);
      }
    };
    const onData = (buf) => {
      if (settled) return;
      const chunk = typeof buf === "string" ? Buffer.from(buf, "utf8") : buf;
      const remaining = MAX_STDIN_BYTES - totalBytes;
      if (remaining <= 0) {
        finish();
        return;
      }
      if (chunk.length > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        totalBytes += remaining;
        finish();
        return;
      }
      chunks.push(chunk);
      totalBytes += chunk.length;
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (text.startsWith("{") && text.endsWith("}")) {
        try {
          JSON.parse(text);
          finish();
        } catch {
          // incomplete JSON, keep reading
        }
      }
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    process.stdin.on("data", onData);
    process.stdin.on("end", finish);
    process.stdin.on("close", finish);
    process.stdin.on("error", finish);
  });
}

function readLatestTokenUsage(transcriptPath) {
  const fd = fs.openSync(transcriptPath, "r");
  try {
    const stat = fs.fstatSync(fd);
    if (stat.size === 0) return null;
    const tailBytes = Math.min(stat.size, 256 * 1024);
    const start = stat.size - tailBytes;
    const buf = Buffer.allocUnsafe(tailBytes);
    fs.readSync(fd, buf, 0, tailBytes, start);
    const lines = buf.toString("utf8").split("\n");
    // Drop possibly truncated first line if we didn't read from byte 0
    if (start > 0 && lines.length > 0) lines.shift();

    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (row.type === "CHECKPOINT") {
        // Just compacted; no post-compaction planner response yet.
        return { justCompacted: true, usedTokens: 0, stepIndex: row.step_index ?? -1 };
      }
      if (row.type === "PLANNER_RESPONSE") {
        const input = Number(row.input_tokens || 0);
        const cacheRead = Number(row.cache_read_tokens || 0);
        const output = Number(row.output_tokens || 0);
        return {
          justCompacted: false,
          usedTokens: input + cacheRead + output,
          stepIndex: Number(row.step_index ?? -1),
        };
      }
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function readCooldown(conversationId) {
  try {
    const p = path.join(COOLDOWN_DIR, `${safeId(conversationId)}.json`);
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return {};
  }
}

function readAgentState(agentId) {
  try {
    const p = path.join(AGENTS_DIR, `${safeId(agentId)}.json`);
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Top-level Paseo AGY conversations always start at step 0 with USER_EXPLICIT / USER_INPUT.
 * AGY-internal subagents (invoke_subagent / swarm workers) inherit PASEO_AGENT_ID from their parent
 * process, but their transcript starts with SYSTEM_SDK / SYSTEM_MESSAGE and Paseo's agent.turn.after
 * never fires for their conversationId. Skip braking them so they are never left paused.
 */
function isInternalSubagentTranscript(transcriptPath) {
  const fd = fs.openSync(transcriptPath, "r");
  try {
    const buf = Buffer.allocUnsafe(8192);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead <= 0) return false;
    const text = buf.toString("utf8", 0, bytesRead);
    const nl = text.indexOf("\n");
    const firstLine = (nl >= 0 ? text.slice(0, nl) : text).trim();
    if (!firstLine) return false;
    const row = JSON.parse(firstLine);
    return (
      row.step_index === 0 &&
      row.type === "SYSTEM_MESSAGE" &&
      (row.source === "SYSTEM_SDK" || row.source === "SYSTEM")
    );
  } catch {
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, filePath);
}

async function main() {
  const payload = await readStdinJson();
  if (!payload || payload.hookEventName !== "PreInvocation") {
    process.stdout.write("{}\n");
    return;
  }

  // The hook is installed globally, but only a running Paseo plugin can resume a braked turn.
  if (!fs.existsSync(ACTIVE_MARKER_PATH)) {
    process.stdout.write("{}\n");
    return;
  }

  const config = readConfig();
  if (!config.enabled || !config.midTurnBrake) {
    process.stdout.write("{}\n");
    return;
  }

  // Only brake inside Paseo-managed AGY sessions; never pause standalone terminal/Desktop agy sessions.
  const paseoAgentId = process.env.PASEO_AGENT_ID;
  if (!paseoAgentId) {
    process.stdout.write("{}\n");
    return;
  }

  const conversationId = payload.conversationId;
  const transcriptPath = payload.transcriptPath;
  const invocationNum = Number(payload.invocationNum ?? 0);

  // Only brake mid-turn (invocationNum >= 1), never on the first LLM call of a user prompt or /compact turn.
  if (!conversationId || !transcriptPath || invocationNum < 1) {
    process.stdout.write("{}\n");
    return;
  }

  const override =
    config.testOverride && config.testOverride.conversationId === conversationId
      ? config.testOverride
      : null;

  // Skip background Paseo subagents by default so they don't fire premature finish notifications.
  const agentState = readAgentState(paseoAgentId);
  if (agentState?.background === true && !override?.allowBackground) {
    process.stdout.write("{}\n");
    return;
  }

  // Never brake AGY-internal subagents (invoke_subagent / swarm workers) that inherit PASEO_AGENT_ID:
  // Paseo's agent.turn.after only observes the top-level Paseo agent's sessionId.
  if (!override) {
    if (agentState?.sessionId && agentState.sessionId !== conversationId) {
      if (config.debug) {
        logLine(`skip non-owner conv=${conversationId} owner=${agentState.sessionId}`);
      }
      process.stdout.write("{}\n");
      return;
    }
    if (isInternalSubagentTranscript(transcriptPath)) {
      if (config.debug) {
        logLine(`skip internal subagent conv=${conversationId}`);
      }
      process.stdout.write("{}\n");
      return;
    }
  }

  let usage = null;
  try {
    usage = readLatestTokenUsage(transcriptPath);
  } catch (err) {
    if (config.debug) logLine(`readLatestTokenUsage error: ${String(err)}`);
    process.stdout.write("{}\n");
    return;
  }

  if (!usage || usage.justCompacted) {
    process.stdout.write("{}\n");
    return;
  }

  const threshold = Number(override ? override.thresholdTokens : resolveThresholdForModel(config, agentState?.model));

  // When Paseo injected native AGY_CLI_AUTO_COMPACT_OVERRIDE for a supported AGY >= 1.5.32 session
  // at or below the active threshold, defer to seamless native compaction with a +32K safety net
  // instead of braking at the same threshold.
  const nativeThreshold =
    !override &&
    config.nativeAutoCompact !== false &&
    typeof agentState?.nativeThresholdTokens === "number" &&
    agentState.nativeThresholdTokens > 0
      ? agentState.nativeThresholdTokens
      : null;
  const effectiveThreshold =
    nativeThreshold !== null && nativeThreshold <= threshold
      ? nativeThreshold + NATIVE_SAFETY_HEADROOM_TOKENS
      : threshold;

  if (config.debug) {
    logLine(
      `check conv=${conversationId} inv=${invocationNum} step=${usage.stepIndex} used=${usage.usedTokens} threshold=${threshold} effective=${effectiveThreshold} native=${nativeThreshold ?? "off"}`,
    );
  }

  if (usage.usedTokens < effectiveThreshold) {
    process.stdout.write("{}\n");
    return;
  }

  const cooldown = readCooldown(conversationId);
  const now = Date.now();
  const unconsumedBrakeCooldownMs = Math.min(UNCONSUMED_BRAKE_COOLDOWN_MS, config.cooldownMs);
  if (
    (cooldown.lastBrakeAt && now - cooldown.lastBrakeAt < unconsumedBrakeCooldownMs) ||
    (cooldown.lastCompactSentAt && now - cooldown.lastCompactSentAt < config.cooldownMs) ||
    (typeof cooldown.lastBrakeStepIndex === "number" &&
      cooldown.lastBrakeStepIndex === usage.stepIndex)
  ) {
    if (config.debug) {
      logLine(`skip cooldown conv=${conversationId} step=${usage.stepIndex}`);
    }
    process.stdout.write("{}\n");
    return;
  }

  // Write brake marker for Paseo agent.turn.after to consume and send /compact <resumePrompt>
  writeJsonAtomic(path.join(BRAKES_DIR, `${safeId(conversationId)}.json`), {
    conversationId,
    usedTokens: usage.usedTokens,
    thresholdTokens: effectiveThreshold,
    stepIndex: usage.stepIndex,
    invocationNum,
    timestamp: now,
  });
  writeJsonAtomic(path.join(COOLDOWN_DIR, `${safeId(conversationId)}.json`), {
    ...cooldown,
    lastBrakeAt: now,
    lastBrakeStepIndex: usage.stepIndex,
  });

  logLine(
    `BRAKE conv=${conversationId} inv=${invocationNum} step=${usage.stepIndex} used=${usage.usedTokens} >= ${effectiveThreshold}`,
  );

  const out = {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: `[paseo-agy-auto-compact] Context reached ${usage.usedTokens.toLocaleString("en-US")} tokens (>= ${effectiveThreshold.toLocaleString("en-US")}); pausing safely between steps for automatic /compact and resume.`,
        },
      },
    ],
    terminationBehavior: "terminate",
  };
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    logLine(`fatal error (fail-open): ${String(err)}`);
    process.stdout.write("{}\n");
    process.exit(0);
  });
