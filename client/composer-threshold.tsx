import { useComposer, useSettings, useTranslation } from "@getpaseo/plugin/client";
import { Select, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import {
  THRESHOLD_PRESETS,
  autoCompactSettings,
  formatTokensCompact,
} from "../shared/settings";
import { messages } from "./messages";

const OFF_VALUE = "off";

export function ComposerThresholdControl() {
  const composer = useComposer();
  const settings = useSettings(autoCompactSettings);
  const toast = useToast();
  const { t } = useTranslation(messages);

  // Only render on Antigravity (AGY) sessions; return null elsewhere so zero toolbar space is taken.
  const isAntigravity = composer.agent.provider === "antigravity";

  const currentThreshold =
    settings.status === "ready" ? settings.values.thresholdTokens : null;

  const options = useMemo(() => {
    const list: { value: string; label: string; description?: string }[] = THRESHOLD_PRESETS.map(
      (preset) => ({
        value: String(preset.tokens),
        label: t(`presets.${preset.id}.label`),
        description: t(`presets.${preset.id}.description`),
      }),
    );

    if (currentThreshold !== null) {
      const isPreset = THRESHOLD_PRESETS.some((p) => p.tokens === currentThreshold);
      if (!isPreset) {
        list.unshift({
          value: String(currentThreshold),
          label: t("composer.customLabel", {
            threshold: formatTokensCompact(currentThreshold),
          }),
          description: t("composer.customDescription", {
            exact: currentThreshold.toLocaleString("en-US"),
          }),
        });
      }
    }

    list.push({
      value: OFF_VALUE,
      label: t("composer.offLabel"),
      description: t("composer.offDescription"),
    });

    return list;
  }, [currentThreshold, t]);

  if (!isAntigravity || settings.status !== "ready") {
    return null;
  }

  const currentValue = settings.values.enabled
    ? String(settings.values.thresholdTokens)
    : OFF_VALUE;

  return (
    <Select
      title={t("composer.title")}
      icon="Gauge"
      value={currentValue}
      options={options}
      disabled={settings.saving}
      onValueChange={async ({ value }) => {
        if (value === OFF_VALUE) {
          const ok = await settings.save(
            { ...settings.values, enabled: false },
            settings.revision,
          );
          if (ok) {
            toast.show(t("composer.toastPaused"), { variant: "info" });
          }
          return;
        }

        const nextTokens = Number(value);
        if (!Number.isFinite(nextTokens)) return;
        const ok = await settings.save(
          { ...settings.values, enabled: true, thresholdTokens: nextTokens },
          settings.revision,
        );
        if (ok) {
          toast.show(
            t("composer.toastThresholdSet", {
              threshold: formatTokensCompact(nextTokens),
            }),
            { variant: "success" },
          );
        }
      }}
    />
  );
}
