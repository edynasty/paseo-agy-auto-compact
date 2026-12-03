import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ComposerThresholdControl } from "./client/composer-threshold";
import { messages } from "./client/messages";
import { AutoCompactSettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  const removeSettings = client.addSettingsScreen({
    id: "context-limit",
    title: messages.message("nav.settingsTitle"),
    icon: "Gauge",
    Component: AutoCompactSettingsScreen,
  });

  const removeComposer = client.addComposerItem({
    id: "agy-context-threshold",
    Component: ComposerThresholdControl,
  });

  const removeCommand = client.addCommandCenterItem({
    id: "open-context-settings",
    title: messages.message("nav.commandTitle"),
    icon: "Gauge",
    keywords: ["agy", "antigravity", "compact", "context", "token", "272k", "上下文", "压缩", "阈值"],
    context: "global",
    onSelect({ openSettings }) {
      openSettings("context-limit");
    },
  });

  return () => {
    removeSettings();
    removeComposer();
    removeCommand();
  };
}
