import { useComposer, useSettings, useTranslation } from "@getpaseo/plugin/client";
import { Select, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import {
  THRESHOLD_PRESETS,
  autoCompactSettings,
  formatTokensCompact,
  resolveThresholdForModel,
} from "../shared/settings";
import { messages } from "./messages";

const OFF_VALUE = "off";

export function ComposerThresholdControl() {
  const composer = useComposer();
  const settings = useSettings(autoCompactSettings);
  const toast = useToast();
  const { t } = useTranslation(messages);

  // Only render on Antigravity (AGY) sessions; return null elsewhere so zero toolbar space is taken.
  const provider = (composer.agent.provider ?? "").trim().toLowerCase();
  const isAntigravity =
    provider === "antigravity" ||
    provider === "agy" ||
    provider.startsWith("antigravity/");

  const resolved =
    settings.status === "ready"
      ? resolveThresholdForModel(settings.values, composer.agent.model)
      : null;
  const currentThreshold = resolved ? resolved.tokens : null;
  const activeModelKey = resolved?.matchedModelKey ?? null;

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

  const currentValue =
    settings.values.enabled && currentThreshold !== null
      ? String(currentThreshold)
      : OFF_VALUE;
  const title = activeModelKey
    ? `${t("composer.title")} · ${t("composer.modelOverrideBadge", { model: activeModelKey })}`
    : t("composer.title");

  return (
    <Select
      title={title}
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
        if (activeModelKey) {
          const ok = await settings.save(
            {
              ...settings.values,
              enabled: true,
              modelThresholds: {
                ...(settings.values.modelThresholds ?? {}),
                [activeModelKey]: nextTokens,
              },
            },
            settings.revision,
          );
          if (ok) {
            toast.show(
              t("composer.toastModelThresholdSet", {
                model: activeModelKey,
                threshold: formatTokensCompact(nextTokens),
              }),
              { variant: "success" },
            );
          }
          return;
        }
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
