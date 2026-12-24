import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import type {
  PluginHookContext,
  PluginHookEvents,
  PluginHookPayload,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import contribute from "../index.server";
import {
  handleAgentCreateBefore,
  handleAgentOpenBefore,
  handleTurnAfter,
  handleTurnBefore,
} from "../server/auto-compact";
import {
  getAgentsDir,
  getBrakesDir,
  getCooldownDir,
  pruneStaleDataFiles,
  readAgentState,
  readBrakeMarker,
  readConfig,
  readCooldown,
  syncSettingsToConfig,
  writeCooldown,
} from "../server/config";
import {
  getAutoCompactStatus,
  getInstalledHookScriptPath,
  hasAutoCompactHook,
  installAutoCompactHook,
  isNativeOverrideSupported,
} from "../server/status";
import {
  buildCompactCommand,
  DEFAULT_RESUME_PROMPT,
  DEFAULT_THRESHOLD_TOKENS,
  MINIMAL_RESUME_PROMPT,
  parseThresholdInput,
} from "../shared/settings";

const sessionId = "compact-test-session";
const event = {
  agent: { id: "test-agent", provider: "antigravity", background: false },
  outcome: { kind: "completed" },
  turnId: "test-turn",
} as PluginHookEvents["agent.turn.after"];

let tmp: string;
let previousPaseoHome: string | undefined;
let stopPlugin: () => void;

function startPlugin() {
  const remove = () => {};
  return contribute({
    registerSettings: () => ({
      read: async () => ({ status: "ready", revision: "test", values: readConfig() }),
      subscribe: () => remove,
    }),
    handle: () => {},
    addHook: () => remove,
  } as PluginServerContext);
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-compact-test-"));
  previousPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = tmp;
  stopPlugin = startPlugin();
});
afterEach(() => {
  stopPlugin();
  if (previousPaseoHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousPaseoHome;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const markerPath = () => path.join(getBrakesDir(), `${sessionId}.json`);

function runHook(
  step: number,
  options?: {
    conversationId?: string;
    firstLine?: Record<string, unknown>;
    inputTokens?: number;
  },
) {
  const transcriptPath = path.join(tmp, `transcript-${options?.conversationId ?? sessionId}-${step}.jsonl`);
  const rows: Record<string, unknown>[] = [];
  if (options?.firstLine) rows.push(options.firstLine);
  rows.push({
    type: "PLANNER_RESPONSE",
    step_index: step,
    input_tokens: options?.inputTokens ?? 400_000,
  });
  fs.writeFileSync(transcriptPath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
  const result = spawnSync(process.execPath, [
    fileURLToPath(new URL("../scripts/agy-pre-invocation-brake.mjs", import.meta.url)),
  ], {
    encoding: "utf8",
    env: { ...process.env, PASEO_AGENT_ID: event.agent.id },
    input: JSON.stringify({
      hookEventName: "PreInvocation",
      invocationNum: 1,
      conversationId: options?.conversationId ?? sessionId,
      transcriptPath,
    }),
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function contextFor(
  send: (text: string, options?: { messageId?: string; activeTurnBehavior?: string }) => Promise<void>,
  overrides?: {
    status?: string;
    activeTurn?: unknown;
    pendingPermissions?: unknown;
    backgroundWork?: { count?: number } | null;
    model?: string | null;
    contextWindowUsedTokens?: number;
  },
) {
  return {
    paseo: { agents: { ref: () => ({
      refresh: async () => ({ agent: {
        provider: "antigravity",
        status: overrides?.status ?? "idle",
        activeTurn: overrides?.activeTurn,
        pendingPermissions: overrides?.pendingPermissions,
        backgroundWork: overrides?.backgroundWork,
        model: overrides?.model,
        runtimeInfo: { sessionId, ...(overrides?.model ? { model: overrides.model } : {}) },
        lastUsage: { contextWindowUsedTokens: overrides?.contextWindowUsedTokens ?? 400_000 },
      } }),
      timeline: { refetch: async () => ({ entries: [{ turnId: event.turnId, item: { type: "user_message", text: "Continue" } }] }) },
      send,
    }) } },
  } as unknown as PluginHookContext;
}

test("stopping the Paseo plugin disarms the installed AGY hook until it starts again", () => {
  stopPlugin();
  assert.equal(readConfig().enabled, true);
  assert.deepEqual(runHook(23), {});
  assert.equal(readBrakeMarker(sessionId), null);

  stopPlugin = startPlugin();
  assert.equal(runHook(23).terminationBehavior, "terminate");
});

test("a just-sent end-of-turn compact prevents the next mid-turn brake", async () => {
  const messages: string[] = [];
  await handleTurnAfter(event, contextFor(async (text) => { messages.push(text); }));
  assert.deepEqual(messages, ["/compact"]);
  assert.deepEqual(runHook(24), {});
  assert.equal(readBrakeMarker(sessionId), null);
});

test("a pending brake resumes even during cooldown and concurrent notifications send once", async () => {
  assert.equal(runHook(25).terminationBehavior, "terminate");
  writeCooldown(sessionId, { lastCompactSentAt: Date.now(), lastCompactTurnId: "earlier-turn" });
  const messages: string[] = [];
  const context = contextFor(async (text) => {
    assert.ok(fs.existsSync(markerPath()), "keep the marker until the daemon accepts send");
    messages.push(text);
  });
  await Promise.all([handleTurnAfter(event, context), handleTurnAfter(event, context)]);
  assert.deepEqual(messages, [DEFAULT_RESUME_PROMPT]);
  assert.equal(readBrakeMarker(sessionId), null);
  assert.equal(readCooldown(sessionId).lastCompactTurnId, event.turnId);
});

test("a transient send failure retries the same message ID and clears the marker on success", async () => {
  assert.equal(runHook(26).terminationBehavior, "terminate");
  const attempts: Array<string | undefined> = [];
  await handleTurnAfter(event, contextFor(async (_, options) => {
    attempts.push(options?.messageId);
    assert.equal(options?.activeTurnBehavior, "queue");
    assert.ok(readBrakeMarker(sessionId));
    if (attempts.length === 1) throw new Error("transient send failure");
  }));
  assert.ok(attempts[0]);
  assert.deepEqual(attempts, [attempts[0], attempts[0]]);
  assert.equal(readBrakeMarker(sessionId), null);
});

test("a persistent send failure retains the marker without starting a compact cooldown", async () => {
  assert.equal(runHook(27).terminationBehavior, "terminate");
  const context = contextFor(async () => { throw new Error("send failed"); });
  await assert.rejects(handleTurnAfter(event, context), /send failed/);
  assert.equal(readBrakeMarker(sessionId)?.turnId, event.turnId);
  assert.equal(readCooldown(sessionId).lastCompactSentAt, undefined);
});

test("repeated command prefixes collapse without eating prompt text", () => {
  assert.equal(buildCompactCommand(" /compact\n/COMPACT 保留要点\n继续"), "/compact 保留要点\n继续");
  assert.equal(buildCompactCommand("/compact /compact"), "/compact");
  assert.equal(buildCompactCommand("/compact-guide"), "/compact /compact-guide");
  assert.equal(buildCompactCommand("", DEFAULT_RESUME_PROMPT), DEFAULT_RESUME_PROMPT);
});

test("parseThresholdInput returns structured error codes and parses shorthand values", () => {
  assert.deepEqual(parseThresholdInput(""), { errorCode: "empty" });
  assert.deepEqual(parseThresholdInput("abc"), { errorCode: "invalid_format" });
  assert.deepEqual(parseThresholdInput("10k"), { errorCode: "out_of_range" });
  assert.deepEqual(parseThresholdInput("2m"), { errorCode: "out_of_range" });
  assert.deepEqual(parseThresholdInput("272K"), { tokens: 272_000 });
  assert.deepEqual(parseThresholdInput("384K"), { tokens: 384_000 });
  assert.deepEqual(parseThresholdInput("250,000"), { tokens: 250_000 });
  assert.deepEqual(parseThresholdInput("1m"), { tokens: 1_000_000 });
  assert.equal(DEFAULT_THRESHOLD_TOKENS, 384_000);
});

test("AGY hooks.json detection and installation use the named-group PreInvocation schema", async () => {
  const prevGeminiDir = process.env.ANTIGRAVITY_GEMINI_DIR;
  const geminiDir = path.join(tmp, ".gemini");
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  try {
    assert.equal(hasAutoCompactHook({
      "paseo-agy-auto-compact": {
        PreInvocation: [{ type: "command", command: "node /any/agy-pre-invocation-brake.mjs", timeout: 5 }],
      },
    }), true);

    const before = await getAutoCompactStatus();
    assert.equal(before.hookInstalled, false);

    const installed = await installAutoCompactHook();
    assert.equal(installed.hookInstalled, true);
    assert.equal(installed.code, "installed");
    assert.equal(fs.existsSync(getInstalledHookScriptPath()), true);

    const hooksJson = JSON.parse(
      fs.readFileSync(path.join(geminiDir, "config", "hooks.json"), "utf8"),
    ) as Record<string, { PreInvocation?: Array<{ type: string; command: string; timeout: number }> }>;
    const entry = hooksJson["paseo-agy-auto-compact"]?.PreInvocation?.[0];
    assert.equal(entry?.type, "command");
    assert.equal(entry?.timeout, 5);
    assert.ok(entry?.command.includes(getInstalledHookScriptPath()));

    const after = await getAutoCompactStatus();
    assert.equal(after.hookInstalled, true);

    const second = await installAutoCompactHook();
    assert.equal(second.hookInstalled, true);
    assert.equal(second.code, "already_installed");
  } finally {
    if (prevGeminiDir === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = prevGeminiDir;
  }
});

test("skips braking AGY-internal subagents inheriting PASEO_AGENT_ID via sessionId ownership", async () => {
  await handleTurnBefore(
    { agent: event.agent, turnId: "turn-before-1" } as PluginHookEvents["agent.turn.before"],
    contextFor(async () => {}),
  );
  assert.equal(readAgentState(event.agent.id)?.sessionId, sessionId);

  const subagentConvId = "agy-internal-subagent-conv";
  assert.deepEqual(runHook(30, { conversationId: subagentConvId }), {});
  assert.equal(readBrakeMarker(subagentConvId), null);

  assert.equal(runHook(31, { conversationId: sessionId }).terminationBehavior, "terminate");
});

test("skips braking AGY-internal subagents by SYSTEM_SDK transcript header even before sessionId is stored", () => {
  const subagentConvId = "agy-internal-subagent-first-turn";
  assert.equal(readAgentState(event.agent.id), null);

  const out = runHook(32, {
    conversationId: subagentConvId,
    firstLine: { step_index: 0, source: "SYSTEM_SDK", type: "SYSTEM_MESSAGE" },
  });
  assert.deepEqual(out, {});
  assert.equal(readBrakeMarker(subagentConvId), null);
});

test("isNativeOverrideSupported checks AGY >= 1.5.32 semver threshold", () => {
  assert.equal(isNativeOverrideSupported("1.5.31"), false);
  assert.equal(isNativeOverrideSupported("1.5.32"), true);
  assert.equal(isNativeOverrideSupported("1.5.40-beta.1"), true);
  assert.equal(isNativeOverrideSupported("1.6.0"), true);
  assert.equal(isNativeOverrideSupported("2.0.0"), true);
  assert.equal(isNativeOverrideSupported(null), false);
  assert.equal(MINIMAL_RESUME_PROMPT, "/compact Continue the current task.");
});

test("agent.open.before injects AGY_CLI_AUTO_COMPACT_OVERRIDE on AGY >= 1.5.32 and brake defers with +32K headroom unless lowered", async () => {
  const prevOverride = process.env.PASEO_AGY_VERSION_OVERRIDE;
  process.env.PASEO_AGY_VERSION_OVERRIDE = "1.5.32";
  try {
    const openInput = {
      request: {
        agentId: event.agent.id,
        workspaceId: "ws-1",
        provider: "antigravity",
        cwd: tmp,
        reason: "create",
        purpose: "interactive",
        title: null,
        background: false,
        labels: {},
        metadata: {},
        tools: [],
        env: { EXISTING_FLAG: "1" },
        mcpServers: {},
      },
    } as PluginHookPayload<"agent.open.before">;

    const res = await handleAgentOpenBefore(openInput);
    assert.ok(res);
    assert.equal(res.env.EXISTING_FLAG, "1");
    assert.equal(res.env.AGY_CLI_AUTO_COMPACT_OVERRIDE, "384000");
    assert.equal(readAgentState(event.agent.id)?.nativeThresholdTokens, 384_000);

    // handleTurnBefore must preserve nativeThresholdTokens when recording sessionId
    await handleTurnBefore(
      { agent: event.agent, turnId: "turn-native-1" } as PluginHookEvents["agent.turn.before"],
      contextFor(async () => {}),
    );
    assert.equal(readAgentState(event.agent.id)?.nativeThresholdTokens, 384_000);
    assert.equal(readAgentState(event.agent.id)?.sessionId, sessionId);

    // At 400K (< 384K + 32K = 416K), brake hook defers to native seamless compaction
    assert.deepEqual(runHook(40, { inputTokens: 400_000 }), {});
    assert.equal(readBrakeMarker(sessionId), null);

    // At 420K (>= 416K), brake hook engages as a safety net
    assert.equal(runHook(41, { inputTokens: 420_000 }).terminationBehavior, "terminate");

    // If user lowers threshold mid-session below nativeThresholdTokens (200K < 384K), brake engages immediately
    writeCooldown(sessionId, { lastBrakeAt: Date.now() - 20_000, lastBrakeStepIndex: 41 });
    syncSettingsToConfig({ ...readConfig(), thresholdTokens: 200_000 });
    assert.equal(runHook(42, { inputTokens: 210_000 }).terminationBehavior, "terminate");
  } finally {
    if (prevOverride === undefined) delete process.env.PASEO_AGY_VERSION_OVERRIDE;
    else process.env.PASEO_AGY_VERSION_OVERRIDE = prevOverride;
  }
});

test("agent.open.before falls back to immediate braking on AGY < 1.5.32 and skips non-interactive or disabled opens", async () => {
  const prevOverride = process.env.PASEO_AGY_VERSION_OVERRIDE;
  process.env.PASEO_AGY_VERSION_OVERRIDE = "1.5.31";
  try {
    const baseRequest = {
      agentId: event.agent.id,
      workspaceId: "ws-1",
      provider: "antigravity",
      cwd: tmp,
      reason: "resume" as const,
      purpose: "interactive" as const,
      title: null,
      background: false,
      labels: {},
      metadata: {},
      tools: [],
      env: {},
      mcpServers: {},
    };

    const olderRes = await handleAgentOpenBefore({ request: baseRequest });
    assert.equal(olderRes?.env.AGY_CLI_AUTO_COMPACT_OVERRIDE, "384000");
    assert.equal(readAgentState(event.agent.id)?.nativeThresholdTokens, null);
    assert.equal(runHook(50, { inputTokens: 400_000 }).terminationBehavior, "terminate");

    const historyRes = await handleAgentOpenBefore({
      request: { ...baseRequest, purpose: "history" },
    });
    assert.equal(historyRes, undefined);

    const otherProviderRes = await handleAgentOpenBefore({
      request: { ...baseRequest, provider: "claude" },
    });
    assert.equal(otherProviderRes, undefined);

    syncSettingsToConfig({ ...readConfig(), nativeAutoCompact: false });
    const disabledRes = await handleAgentOpenBefore({ request: baseRequest });
    assert.equal(disabledRes, undefined);
  } finally {
    if (prevOverride === undefined) delete process.env.PASEO_AGY_VERSION_OVERRIDE;
    else process.env.PASEO_AGY_VERSION_OVERRIDE = prevOverride;
  }
});

test("unconsumed brake uses short 15s cooldown while completed compact keeps full 90s cooldown", () => {
  // 5s after unconsumed brake: still blocked
  writeCooldown(sessionId, { lastBrakeAt: Date.now() - 5_000, lastBrakeStepIndex: 60 });
  assert.deepEqual(runHook(61, { inputTokens: 400_000 }), {});

  // 20s after unconsumed brake (no lastCompactSentAt): allowed on a newer step
  writeCooldown(sessionId, { lastBrakeAt: Date.now() - 20_000, lastBrakeStepIndex: 60 });
  assert.equal(runHook(62, { inputTokens: 400_000 }).terminationBehavior, "terminate");

  // 20s after an actual /compact send: blocked by full 90s cooldownMs
  writeCooldown(sessionId, {
    lastBrakeAt: Date.now() - 25_000,
    lastCompactSentAt: Date.now() - 20_000,
    lastBrakeStepIndex: 62,
  });
  assert.deepEqual(runHook(63, { inputTokens: 400_000 }), {});
});

test("canceled turn clears pending brake marker and expired markers are deleted on read", async () => {
  await handleTurnBefore(
    { agent: event.agent, turnId: "turn-cancel-1" } as PluginHookEvents["agent.turn.before"],
    contextFor(async () => {}),
  );
  assert.equal(runHook(70).terminationBehavior, "terminate");
  assert.ok(fs.existsSync(markerPath()));

  await handleTurnAfter(
    {
      ...event,
      outcome: { kind: "canceled", reason: "user_stopped" },
    } as PluginHookEvents["agent.turn.after"],
    contextFor(async () => {
      throw new Error("should not send on canceled turn");
    }),
  );
  assert.equal(fs.existsSync(markerPath()), false);

  // Expired marker file is deleted when readBrakeMarker evaluates it
  fs.writeFileSync(
    markerPath(),
    JSON.stringify({
      conversationId: sessionId,
      usedTokens: 400_000,
      thresholdTokens: 384_000,
      stepIndex: 71,
      invocationNum: 1,
      timestamp: Date.now() - 300_000,
    }),
  );
  assert.equal(readBrakeMarker(sessionId), null);
  assert.equal(fs.existsSync(markerPath()), false);
});

test("pruneStaleDataFiles cleans expired state and temp files while keeping fresh files", () => {
  const oldAgent = path.join(getAgentsDir(), "old-agent.json");
  const freshAgent = path.join(getAgentsDir(), "fresh-agent.json");
  const oldCooldown = path.join(getCooldownDir(), "old-conv.json");
  const oldBrake = path.join(getBrakesDir(), "old-brake.json");
  const oldTmp = path.join(getAgentsDir(), "orphan.123.tmp");
  for (const p of [oldAgent, freshAgent, oldCooldown, oldBrake, oldTmp]) {
    fs.writeFileSync(p, "{}\n");
  }
  const twentyDaysAgo = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
  for (const p of [oldAgent, oldCooldown, oldBrake, oldTmp]) {
    fs.utimesSync(p, twentyDaysAgo, twentyDaysAgo);
  }

  pruneStaleDataFiles();

  assert.equal(fs.existsSync(oldAgent), false);
  assert.equal(fs.existsSync(oldCooldown), false);
  assert.equal(fs.existsSync(oldBrake), false);
  assert.equal(fs.existsSync(oldTmp), false);
  assert.equal(fs.existsSync(freshAgent), true);
});

test("installAutoCompactHook preserves symlinked hooks.json when updating", async () => {
  const prevGeminiDir = process.env.ANTIGRAVITY_GEMINI_DIR;
  const geminiDir = path.join(tmp, ".gemini-symlink");
  const sharedDir = path.join(tmp, "shared-config");
  fs.mkdirSync(path.join(geminiDir, "config"), { recursive: true });
  fs.mkdirSync(sharedDir, { recursive: true });
  const realHooks = path.join(sharedDir, "hooks.json");
  const linkHooks = path.join(geminiDir, "config", "hooks.json");
  fs.writeFileSync(realHooks, "{}\n", "utf8");
  fs.symlinkSync(realHooks, linkHooks);
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  try {
    const installed = await installAutoCompactHook();
    assert.equal(installed.hookInstalled, true);
    assert.equal(installed.code, "installed");
    assert.equal(fs.lstatSync(linkHooks).isSymbolicLink(), true);
    const parsed = JSON.parse(fs.readFileSync(realHooks, "utf8")) as Record<string, unknown>;
    assert.equal(hasAutoCompactHook(parsed), true);
  } finally {
    if (prevGeminiDir === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = prevGeminiDir;
  }
});

test("per-model thresholds apply on create/open and mid-session model switch triggers immediate brake", async () => {
  const prevOverride = process.env.PASEO_AGY_VERSION_OVERRIDE;
  process.env.PASEO_AGY_VERSION_OVERRIDE = "1.5.32";
  try {
    syncSettingsToConfig({
      ...readConfig(),
      modelThresholds: {
        "claude-opus-5-5": 256_000,
        "gemini-4-neon": 512_000,
      },
    });

    const created = await handleAgentCreateBefore({
      request: {
        workspaceId: "ws-1",
        config: {
          provider: "antigravity",
          model: "claude-opus-5-5-high",
        },
        metadata: { existing: "1" },
      },
    } as unknown as PluginHookPayload<"agent.create.before">);
    assert.equal(created?.metadata?.["agy-auto-compact.createdModel"], "claude-opus-5-5-high");

    const openBase = {
      agentId: event.agent.id,
      workspaceId: "ws-1",
      provider: "antigravity",
      cwd: tmp,
      reason: "create" as const,
      purpose: "interactive" as const,
      title: null,
      background: false,
      labels: {},
      metadata: created?.metadata ?? {},
      tools: [],
      env: {},
      mcpServers: {},
    };

    const claudeRes = await handleAgentOpenBefore({ request: openBase });
    assert.equal(claudeRes?.env.AGY_CLI_AUTO_COMPACT_OVERRIDE, "256000");
    assert.equal(readAgentState(event.agent.id)?.model, "claude-opus-5-5-high");
    assert.equal(readAgentState(event.agent.id)?.nativeThresholdTokens, 256_000);

    const neonRes = await handleAgentOpenBefore(
      { request: { ...openBase, metadata: {} } },
      contextFor(async () => {}, { model: "gemini-4-neon" }),
    );
    assert.equal(neonRes?.env.AGY_CLI_AUTO_COMPACT_OVERRIDE, "512000");
    assert.equal(readAgentState(event.agent.id)?.model, "gemini-4-neon");
    assert.equal(readAgentState(event.agent.id)?.nativeThresholdTokens, 512_000);

    // Switch mid-session to claude-opus-5-5 (256K < native 512K) -> brake engages at 270K
    await handleTurnBefore(
      { agent: event.agent, turnId: "turn-switch-claude" } as PluginHookEvents["agent.turn.before"],
      contextFor(async () => {}, { model: "claude-opus-5-5" }),
    );
    assert.equal(readAgentState(event.agent.id)?.model, "claude-opus-5-5");
    assert.equal(readAgentState(event.agent.id)?.nativeThresholdTokens, 512_000);
    assert.equal(runHook(80, { inputTokens: 270_000 }).terminationBehavior, "terminate");
  } finally {
    if (prevOverride === undefined) delete process.env.PASEO_AGY_VERSION_OVERRIDE;
    else process.env.PASEO_AGY_VERSION_OVERRIDE = prevOverride;
  }
});

test("end-of-turn compact skips when agent has activeTurn, pendingPermissions, or backgroundWork", async () => {
  const sent: string[] = [];
  const send = async (text: string) => {
    sent.push(text);
  };

  await handleTurnAfter(event, contextFor(send, { activeTurn: { id: "t-active" } }));
  await handleTurnAfter(event, contextFor(send, { pendingPermissions: [{ id: "perm-1" }] }));
  await handleTurnAfter(event, contextFor(send, { backgroundWork: { count: 1 } }));
  assert.deepEqual(sent, []);
});

test("installAutoCompactHook refuses corrupted hooks.json and creates .bak backup for valid files", async () => {
  const prevGeminiDir = process.env.ANTIGRAVITY_GEMINI_DIR;
  const geminiDir = path.join(tmp, ".gemini-safe");
  const configDir = path.join(geminiDir, "config");
  const hooksPath = path.join(configDir, "hooks.json");
  fs.mkdirSync(configDir, { recursive: true });
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  try {
    const broken = "{broken";
    fs.writeFileSync(hooksPath, broken, "utf8");
    const invalidRes = await installAutoCompactHook();
    assert.equal(invalidRes.hookInstalled, false);
    assert.equal(invalidRes.code, "hooks_file_invalid");
    assert.equal(fs.readFileSync(hooksPath, "utf8"), broken);

    const original = JSON.stringify({ other: {} }, null, 2);
    fs.writeFileSync(hooksPath, original, "utf8");
    const installedRes = await installAutoCompactHook();
    assert.equal(installedRes.hookInstalled, true);
    assert.equal(installedRes.code, "installed");
    assert.equal(fs.readFileSync(`${hooksPath}.bak`, "utf8"), original);
    const parsed = JSON.parse(fs.readFileSync(hooksPath, "utf8")) as Record<string, unknown>;
    assert.ok("other" in parsed);
    assert.ok(hasAutoCompactHook(parsed));
  } finally {
    if (prevGeminiDir === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = prevGeminiDir;
  }
});
