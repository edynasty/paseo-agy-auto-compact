import type { PluginServerContext } from "@getpaseo/plugin/server";
import { autoCompactSettings, getStatusRpc, installHookRpc } from "./shared/settings";
import {
  handleAgentCreateBefore,
  handleAgentOpenBefore,
  handleTurnAfter,
  handleTurnBefore,
} from "./server/auto-compact";
import {
  ensureDataDirs,
  getConfigPath,
  pruneStaleDataFiles,
  readConfig,
  setBrakeHookActive,
  syncSettingsToConfig,
} from "./server/config";
import {
  getAutoCompactStatus,
  installAutoCompactHook,
  syncInstalledHookScript,
} from "./server/status";

export default function contribute(server: PluginServerContext) {
  ensureDataDirs();
  pruneStaleDataFiles();
  syncInstalledHookScript();
  const settings = server.registerSettings(autoCompactSettings);

  // Sync persisted Paseo settings into config.json so the external AGY PreInvocation hook reads the same values.
  void settings.read().then((state) => {
    if (state.status === "ready") {
      syncSettingsToConfig(state.values);
    }
  });

  const removeSettingsSub = settings.subscribe((next) => {
    if (next.status === "ready") {
      syncSettingsToConfig(next.values);
      console.log(
        `[agy-auto-compact] Settings updated (enabled=${next.values.enabled}, thresholdTokens=${next.values.thresholdTokens}, nativeAutoCompact=${next.values.nativeAutoCompact}, midTurnBrake=${next.values.midTurnBrake}, endOfTurnCompact=${next.values.endOfTurnCompact})`,
      );
    }
  });

  server.handle(getStatusRpc, getAutoCompactStatus);
  server.handle(installHookRpc, installAutoCompactHook);

  const cfg = readConfig();
  console.log(
    `[agy-auto-compact] Loaded (enabled=${cfg.enabled}, thresholdTokens=${cfg.thresholdTokens}, nativeAutoCompact=${cfg.nativeAutoCompact}, midTurnBrake=${cfg.midTurnBrake}, config=${getConfigPath()})`,
  );

  const removeCreateBefore = server.addHook("agent.create.before", handleAgentCreateBefore);
  const removeOpenBefore = server.addHook("agent.open.before", handleAgentOpenBefore);
  const removeTurnBefore = server.addHook("agent.turn.before", handleTurnBefore);
  const removeTurnAfter = server.addHook("agent.turn.after", handleTurnAfter);
  setBrakeHookActive(true);
  return () => {
    setBrakeHookActive(false);
    removeSettingsSub();
    removeCreateBefore();
    removeOpenBefore();
    removeTurnBefore();
    removeTurnAfter();
  };
}
