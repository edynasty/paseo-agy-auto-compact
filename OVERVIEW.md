Set a context limit for Antigravity (AGY) in Paseo. Choose a preset in the chat composer or set a custom threshold from 50K to 1M tokens in **Context limits**. The default is 384K, with optional per-model context thresholds.

## How it works

- **Native auto-compaction:** On AGY 1.5.32 and later, the plugin supplies `AGY_CLI_AUTO_COMPACT_OVERRIDE` when Paseo opens or reopens an AGY session. AGY can compact within the same turn without a separate `/compact` message or a global AGY hook.
- **Mid-turn brake:** With the optional AGY hook installed, Paseo can stop a foreground turn between steps and send `/compact` with a resume prompt. This works with older AGY versions and can apply a lower threshold before the session reopens. When native compaction already covers the active threshold, the brake waits for 32K additional tokens before intervening.
- **End-of-turn fallback:** Paseo can send `/compact` after a completed turn that remains above the threshold, only when the agent is quiet and idle without pending permissions or active background work and after checking recent transcript checkpoints. Leave the end-of-turn prompt blank to compact without asking AGY to continue the task.

## Setup

The plugin requires Paseo 0.18.2 or later and an Antigravity CLI provider on the daemon host. Native mode requires AGY 1.5.32 or later. For mid-turn braking, Node.js must be available and you must choose **Install hook** in **Settings > Plugins > AGY Auto Compact > Context limits**. That action validates the AGY `hooks.json` (refusing to overwrite invalid or concurrently modified JSON, preserving symlinks, and backing up existing files to `hooks.json.bak`), registers a `PreInvocation` command, and writes the embedded hook script to the plugin data directory. The plugin does not change `hooks.json` automatically.

## Settings, data access, and limits

- Each strategy can be turned off. Native settings are applied on the next AGY process launch; changing the threshold or pausing the plugin does not change a native override in an already-running process. Custom prompts and the retry cooldown apply to the `/compact` fallback strategies, not native compaction.
- The plugin checks the locally installed `agy` version. The optional brake hook reads recent token-usage records from the session transcript. The plugin stores settings, agent and cooldown state, brake markers, and hook logs in Paseo's local plugin data directory. Mid-turn braking skips standalone AGY sessions and background subagents by default.
- The plugin sends `/compact` and any configured prompt to the Antigravity session through Paseo. AGY handles the provider request. The plugin does not make external network requests or collect telemetry.
