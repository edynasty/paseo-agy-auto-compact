import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_RESUME_PROMPT,
  DEFAULT_THRESHOLD_TOKENS,
  MAX_THRESHOLD_TOKENS,
  MIN_THRESHOLD_TOKENS,
  type AutoCompactSettingsValues,
} from "../shared/settings";

export interface TestOverrideConfig {
  conversationId: string;
  thresholdTokens: number;
  allowBackground?: boolean;
}

export interface AutoCompactConfig {
  enabled: boolean;
  thresholdTokens: number;
  modelThresholds: Record<string, number>;
  nativeAutoCompact: boolean;
  midTurnBrake: boolean;
  endOfTurnCompact: boolean;
  cooldownMs: number;
  resumePrompt: string;
  endOfTurnPrompt: string;
  debug?: boolean;
  testOverride?: TestOverrideConfig | null;
}

export interface BrakeMarker {
  conversationId: string;
  turnId?: string | null;
  usedTokens: number;
  thresholdTokens: number;
  stepIndex: number;
  invocationNum: number;
  timestamp: number;
}

export interface CooldownState {
  lastBrakeAt?: number;
  lastBrakeStepIndex?: number;
  lastCompactSentAt?: number;
  lastCompactTurnId?: string | null;
}

export const DEFAULT_CONFIG: AutoCompactConfig = {
  enabled: true,
  thresholdTokens: DEFAULT_THRESHOLD_TOKENS,
  modelThresholds: {},
  nativeAutoCompact: true,
  midTurnBrake: true,
  endOfTurnCompact: true,
  cooldownMs: 90_000,
  resumePrompt: DEFAULT_RESUME_PROMPT,
  endOfTurnPrompt: "",
  debug: false,
  testOverride: null,
};

export interface AgentState {
  background: boolean;
  sessionId?: string | null;
  model?: string | null;
  nativeThresholdTokens?: number | null;
  updatedAt: number;
}

function sanitizeModelThresholds(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, number> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    const trimmed = key.trim();
    if (!trimmed || trimmed.length > 120) continue;
    const num = Number(val);
    if (!Number.isFinite(num)) continue;
    const rounded = Math.round(num);
    if (rounded < MIN_THRESHOLD_TOKENS || rounded > MAX_THRESHOLD_TOKENS) continue;
    result[trimmed] = rounded;
  }
  return result;
}

export function getDataDir(): string {
  const paseoHome = process.env.PASEO_HOME || path.join(os.homedir(), ".paseo");
  return path.join(paseoHome, "plugin-data", "paseo-agy-auto-compact");
}

export function getConfigPath(): string {
  return path.join(getDataDir(), "config.json");
}

export function setBrakeHookActive(active: boolean): void {
  const markerPath = path.join(getDataDir(), "brake-hook-active");
  if (active) {
    fs.writeFileSync(markerPath, "");
  } else {
    fs.rmSync(markerPath, { force: true });
  }
}

export function getBrakesDir(): string {
  return path.join(getDataDir(), "brakes");
}

export function getCooldownDir(): string {
  return path.join(getDataDir(), "cooldown");
}

export function getAgentsDir(): string {
  return path.join(getDataDir(), "agents");
}

export function ensureDataDirs(): void {
  fs.mkdirSync(getBrakesDir(), { recursive: true });
  fs.mkdirSync(getCooldownDir(), { recursive: true });
  fs.mkdirSync(getAgentsDir(), { recursive: true });
  const cfgPath = getConfigPath();
  if (!fs.existsSync(cfgPath)) {
    fs.writeFileSync(cfgPath, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`, "utf8");
  }
}

export function readConfig(): AutoCompactConfig {
  try {
    const raw = fs.readFileSync(getConfigPath(), "utf8");
    const parsed = JSON.parse(raw) as Partial<AutoCompactConfig>;
    return {
      ...DEFAULT_CONFIG,
      ...parsed,
      modelThresholds: sanitizeModelThresholds(parsed.modelThresholds),
    };
  } catch {
    return { ...DEFAULT_CONFIG, modelThresholds: {} };
  }
}

function safeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, "_");
}

export function readBrakeMarker(conversationId: string, maxAgeMs = 120_000): BrakeMarker | null {
  const markerPath = path.join(getBrakesDir(), `${safeId(conversationId)}.json`);
  try {
    const marker = JSON.parse(fs.readFileSync(markerPath, "utf8")) as BrakeMarker;
    if (!marker || typeof marker.timestamp !== "number") return null;
    if (Date.now() - marker.timestamp <= maxAgeMs) {
      return marker;
    }
    if (Number.isFinite(maxAgeMs)) {
      fs.rmSync(markerPath, { force: true });
    }
    return null;
  } catch {
    return null;
  }
}

export function claimBrakeMarker(conversationId: string, marker: BrakeMarker, turnId: string | null): boolean {
  const current = readBrakeMarker(conversationId);
  if (current?.timestamp !== marker.timestamp || current.stepIndex !== marker.stepIndex) return false;
  if (current.turnId) return current.turnId === turnId;
  if (turnId) {
    const markerPath = path.join(getBrakesDir(), `${safeId(conversationId)}.json`);
    const tmpPath = `${markerPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify({ ...current, turnId }), "utf8");
    fs.renameSync(tmpPath, markerPath);
  }
  return true;
}

export function clearBrakeMarker(conversationId: string, marker: BrakeMarker): void {
  const current = readBrakeMarker(conversationId, Infinity);
  if (current?.timestamp === marker.timestamp && current.stepIndex === marker.stepIndex) {
    fs.rmSync(path.join(getBrakesDir(), `${safeId(conversationId)}.json`), { force: true });
  }
}

export function clearBrakeMarkerByConversation(conversationId: string): void {
  fs.rmSync(path.join(getBrakesDir(), `${safeId(conversationId)}.json`), { force: true });
}

export function readCooldown(conversationId: string): CooldownState {
  const filePath = path.join(getCooldownDir(), `${safeId(conversationId)}.json`);
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw) as CooldownState;
  } catch {
    return {};
  }
}

export function writeCooldown(conversationId: string, patch: Partial<CooldownState>): void {
  ensureDataDirs();
  const filePath = path.join(getCooldownDir(), `${safeId(conversationId)}.json`);
  const next: CooldownState = { ...readCooldown(conversationId), ...patch };
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, filePath);
}

export function readAgentState(agentId: string): AgentState | null {
  try {
    const filePath = path.join(getAgentsDir(), `${safeId(agentId)}.json`);
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as AgentState;
  } catch {
    return null;
  }
}

export function writeAgentState(agentId: string, state: AgentState): void {
  ensureDataDirs();
  const filePath = path.join(getAgentsDir(), `${safeId(agentId)}.json`);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, filePath);
}

export function mergeAgentState(
  agentId: string,
  patch: Partial<AgentState>,
): AgentState {
  const prev = readAgentState(agentId);
  const next: AgentState = {
    background: patch.background ?? prev?.background ?? false,
    sessionId: patch.sessionId !== undefined ? patch.sessionId : (prev?.sessionId ?? null),
    model: patch.model !== undefined ? patch.model : (prev?.model ?? null),
    nativeThresholdTokens:
      patch.nativeThresholdTokens !== undefined
        ? patch.nativeThresholdTokens
        : (prev?.nativeThresholdTokens ?? null),
    updatedAt: patch.updatedAt ?? Date.now(),
  };
  writeAgentState(agentId, next);
  return next;
}

export function pruneStaleDataFiles(options?: {
  stateMaxAgeMs?: number;
  brakeMaxAgeMs?: number;
  tmpMaxAgeMs?: number;
}): void {
  const now = Date.now();
  const stateMaxAgeMs = options?.stateMaxAgeMs ?? 14 * 24 * 60 * 60 * 1000;
  const brakeMaxAgeMs = options?.brakeMaxAgeMs ?? 10 * 60 * 1000;
  const tmpMaxAgeMs = options?.tmpMaxAgeMs ?? 10 * 60 * 1000;

  const pruneDir = (dir: string, maxAgeMs: number, filter: (name: string) => boolean) => {
    try {
      for (const file of fs.readdirSync(dir)) {
        if (!filter(file)) continue;
        const full = path.join(dir, file);
        try {
          const stat = fs.statSync(full);
          if (stat.isFile() && now - stat.mtimeMs > maxAgeMs) {
            fs.rmSync(full, { force: true });
          }
        } catch {
          // ignore per-file race
        }
      }
    } catch {
      // ignore missing dir
    }
  };

  pruneDir(getAgentsDir(), stateMaxAgeMs, (name) => name.endsWith(".json"));
  pruneDir(getCooldownDir(), stateMaxAgeMs, (name) => name.endsWith(".json"));
  pruneDir(getBrakesDir(), brakeMaxAgeMs, (name) => name.endsWith(".json"));
  for (const dir of [getDataDir(), getAgentsDir(), getCooldownDir(), getBrakesDir()]) {
    pruneDir(dir, tmpMaxAgeMs, (name) => name.endsWith(".tmp"));
  }
}

export function syncSettingsToConfig(values: AutoCompactSettingsValues): AutoCompactConfig {
  ensureDataDirs();
  const existing = readConfig();
  const next: AutoCompactConfig = {
    enabled: values.enabled,
    thresholdTokens: values.thresholdTokens,
    modelThresholds: sanitizeModelThresholds(values.modelThresholds),
    nativeAutoCompact: values.nativeAutoCompact,
    midTurnBrake: values.midTurnBrake,
    endOfTurnCompact: values.endOfTurnCompact,
    cooldownMs: values.cooldownMs,
    resumePrompt: values.resumePrompt,
    endOfTurnPrompt: values.endOfTurnPrompt,
    debug: existing.debug ?? false,
    testOverride: existing.testOverride ?? null,
  };
  const cfgPath = getConfigPath();
  const tmpPath = `${cfgPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, cfgPath);
  return next;
}

export function getLatestCompactTimestamp(): number | null {
  try {
    const dir = getCooldownDir();
    const files = fs.readdirSync(dir);
    let latest: number | null = null;
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      try {
        const raw = fs.readFileSync(path.join(dir, file), "utf8");
        const parsed = JSON.parse(raw) as CooldownState;
        if (typeof parsed.lastCompactSentAt === "number") {
          if (latest === null || parsed.lastCompactSentAt > latest) {
            latest = parsed.lastCompactSentAt;
          }
        }
      } catch {
        // ignore malformed cooldown file
      }
    }
    return latest;
  } catch {
    return null;
  }
}
