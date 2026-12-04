import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { PluginHookContext, PluginHookEvents, PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import { handleTurnAfter, handleTurnBefore } from "../server/auto-compact";
import { getBrakesDir, readAgentState, readBrakeMarker, readConfig, readCooldown, writeCooldown } from "../server/config";
import {
  getAutoCompactStatus,
  getInstalledHookScriptPath,
  hasAutoCompactHook,
  installAutoCompactHook,
} from "../server/status";
import { buildCompactCommand, DEFAULT_RESUME_PROMPT, parseThresholdInput } from "../shared/settings";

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
  },
) {
  const transcriptPath = path.join(tmp, `transcript-${options?.conversationId ?? sessionId}-${step}.jsonl`);
  const rows: Record<string, unknown>[] = [];
  if (options?.firstLine) rows.push(options.firstLine);
  rows.push({
    type: "PLANNER_RESPONSE",
    step_index: step,
    input_tokens: 290_000,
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

function contextFor(send: (text: string, options?: { messageId?: string; activeTurnBehavior?: string }) => Promise<void>) {
  return {
    paseo: { agents: { ref: () => ({
      refresh: async () => ({ agent: {
        status: "idle",
        runtimeInfo: { sessionId },
        lastUsage: { contextWindowUsedTokens: 290_000 },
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
  assert.deepEqual(parseThresholdInput("250,000"), { tokens: 250_000 });
  assert.deepEqual(parseThresholdInput("1m"), { tokens: 1_000_000 });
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
