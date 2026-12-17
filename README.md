# AGY Auto Compact (`paseo-agy-auto-compact`)

A Paseo plugin for setting the Antigravity (AGY) auto-compaction threshold. AGY 1.5.32+ can compact within the same turn; optional fallback strategies support older versions and live threshold changes.

## Features

- **Composer quick control**: Inline threshold selector on Antigravity sessions (`128K`, `200K`, `250K`, `272K`, `400K`, `512K`, custom value, or pause).
- **Full settings screen**: Configure thresholds (`50K` to `1M`), trigger strategies, anti-loop cooldown, and separate multi-line prompts for mid-turn resume vs. end-of-turn compaction.
- **272K default threshold**: Change or pause it from the composer, or set a custom threshold in the plugin settings.
- **Bilingual UI (i18n)**: Built-in English (`en`) and Simplified Chinese (`zh-CN`) translations via Paseo's runtime translation API.
- **Zero runtime dependencies**: Uses only Paseo host modules and Node.js built-ins; no build step required.

## How It Works

The default native mode sets `AGY_CLI_AUTO_COMPACT_OVERRIDE` when Paseo opens or reopens an AGY session. With AGY 1.5.32 or later, this lets AGY compact without stopping the turn or adding a `/compact` message. Changes to the native threshold, including disabling the override, take effect the next time the AGY process starts.

With the optional `PreInvocation` hook installed, the fallback works at the active threshold on older AGY versions or when the user lowers the threshold below the launch value. When native mode already covers the threshold, the brake waits for 32K additional tokens. The fallback path is:

```text
[AGY Multi-Step Turn]
   │
   ├─► PreInvocation Hook (invocationNum >= 1, PASEO_AGENT_ID set)
   │     ├─ Checks brake-hook-active marker & config.json
   │     ├─ Reads latest PLANNER_RESPONSE token usage from transcript tail (<=256 KB)
   │     ├─ Below threshold or in cooldown ──► allow next model call ({})
   │     └─ Reaches threshold ───────────────► write brake marker + return terminationBehavior: "terminate"
   │
   ▼
[Turn Stops Cleanly Between Steps]
   │
   ├─► Paseo server hook: agent.turn.after (agent status === "idle")
   │     ├─ Pending brake marker?
   │     │    └─ Claim marker ─► agent.send("/compact <resumePrompt>", { messageId, activeTurnBehavior: "queue" })
   │     │       (retries once on transient error) ─► write cooldown ─► clear brake marker
   │     └─ Normal completed turn above threshold (and not already a /compact turn)?
   │          └─ Check cooldown ─► agent.send("/compact [endOfTurnPrompt]", { activeTurnBehavior: "queue" })
   │             ─► write cooldown
   ▼
[AGY Compacts Context & Resumes Task]
```

### Key Safeguards

- **Scoped to Paseo sessions**: The `PreInvocation` script checks `PASEO_AGENT_ID` and immediately passes through (`{}`) in standalone terminal or Desktop AGY sessions.
- **Lifecycle sync**: Starting the plugin creates `~/.paseo/plugin-data/paseo-agy-auto-compact/brake-hook-active`; stopping or disabling the plugin removes it so the global AGY hook never brakes when Paseo is not listening to resume.
- **Background subagent protection**: Skips background Paseo subagents by default so they do not emit premature completion signals.
- **Anti-loop cooldown & idempotency**: Tracks per-session `lastBrakeAt`, `lastBrakeStepIndex`, `lastCompactSentAt`, and `lastCompactTurnId`, skips turns initiated by `/compact`, and sends mid-turn resume commands with a deterministic `messageId`.
- **Update-safe hook path**: Clicking **Install hook** copies `scripts/agy-pre-invocation-brake.mjs` into `~/.paseo/plugin-data/paseo-agy-auto-compact/` so plugin updates do not break `~/.gemini/config/hooks.json`.

## Installation

Install from the Paseo plugin registry:

```bash
paseo plugin add edynasty/agy-auto-compact
```

Or install directly from GitHub:

```bash
paseo plugin add git:edynasty/paseo-agy-auto-compact
```

Use Paseo 0.18.2 or later. Native mode does not need an AGY hook. To enable mid-turn braking as a fallback, open **Settings > Plugins > AGY Auto Compact > Context limits** and click **Install hook**.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Master toggle for automatic compaction. |
| `thresholdTokens` | `272000` | Context threshold (`50,000` – `1,000,000`). |
| `nativeAutoCompact` | `true` | Set the AGY native threshold at session launch (AGY 1.5.32+). |
| `midTurnBrake` | `true` | Safely stop between tool steps when mid-turn usage crosses the threshold, then compact and resume. |
| `endOfTurnCompact` | `true` | Send `/compact` after a normal turn finishes above the threshold. |
| `cooldownMs` | `90000` | Per-session anti-loop cooldown (`10s` – `10m`, UI presets `30s` – `5m`). |
| `resumePrompt` | Built-in English prompt | Prompt sent after a mid-turn brake (normalized to a single `/compact` prefix). |
| `endOfTurnPrompt` | `""` | Optional text appended to end-of-turn `/compact`. |

## Development

```bash
npm install
npm run typecheck
npm test
```

## License

MIT
