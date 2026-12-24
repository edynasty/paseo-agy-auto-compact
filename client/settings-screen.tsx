import {
  type PluginSurfaceProps,
  useRpc,
  useSettings,
  useTranslation,
} from "@getpaseo/plugin/client";
import {
  Icon,
  Loading,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  type SettingsInputHandle,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  AGY_CONTEXT_WINDOW_TOKENS,
  COOLDOWN_OPTIONS,
  DEFAULT_RESUME_PROMPT,
  DEFAULT_THRESHOLD_TOKENS,
  KNOWN_AGY_MODEL_PRESETS,
  MAX_THRESHOLD_TOKENS,
  MINIMAL_RESUME_PROMPT,
  MIN_THRESHOLD_TOKENS,
  THRESHOLD_PRESETS,
  type ThresholdParseErrorCode,
  autoCompactSettings,
  canonicalModelRuleKey,
  formatTokensCompact,
  getStatusRpc,
  installHookRpc,
  normalizeModelKey,
  parseThresholdInput,
} from "../shared/settings";
import { messages } from "./messages";

function formatTimestamp(ms: number | null, locale: string, fallback: string): string {
  if (!ms) return fallback;
  try {
    return new Date(ms).toLocaleString(locale);
  } catch {
    return String(ms);
  }
}

type PromptDraft = { text: string; savedValue: string };

export function AutoCompactSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(autoCompactSettings);
  const toast = useToast();
  const queryClient = useQueryClient();
  const { t, locale } = useTranslation(messages);

  const fetchStatus = useRpc(getStatusRpc);
  const runInstallHook = useRpc(installHookRpc);

  const statusQuery = useQuery({
    queryKey: ["paseo-agy-auto-compact", "status"],
    queryFn: () => fetchStatus({}),
  });

  const installHookMutation = useMutation({
    mutationFn: () => runInstallHook({}),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ["paseo-agy-auto-compact", "status"] });
      const msg =
        res.code === "installed"
          ? t("settings.status.toastHookInstalled")
          : res.code === "already_installed"
            ? t("settings.status.toastHookAlreadyInstalled")
            : res.code === "hooks_file_invalid"
              ? t("settings.status.toastHooksFileInvalid", { message: res.message })
              : t("settings.status.toastHookScriptMissing", { path: res.hookScriptPath });
      toast.show(msg, { variant: res.hookInstalled ? "success" : "warning" });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const thresholdInputRef = useRef<SettingsInputHandle>(null);

  const [thresholdDraft, setThresholdDraft] = useState("");
  const [thresholdErrorCode, setThresholdErrorCode] = useState<ThresholdParseErrorCode | null>(
    null,
  );
  const [resumeDraft, setResumeDraft] = useState<PromptDraft | null>(null);
  const [endDraft, setEndDraft] = useState<PromptDraft | null>(null);
  const [modelKeyDraft, setModelKeyDraft] = useState("");
  const [modelThresholdDraft, setModelThresholdDraft] = useState("384k");
  const [modelRuleError, setModelRuleError] = useState<string | null>(null);

  const savedThreshold = settings.status === "ready" ? settings.values.thresholdTokens : null;

  useEffect(() => {
    if (savedThreshold === null) return;
    const thresholdStr = String(savedThreshold);
    setThresholdDraft(thresholdStr);
    setThresholdErrorCode(null);
    thresholdInputRef.current?.replaceText(thresholdStr);
  }, [savedThreshold]);

  const cooldownOptions = useMemo(
    () =>
      COOLDOWN_OPTIONS.map((opt) => ({
        value: opt.value,
        label: t(`cooldown.${opt.id}`),
      })),
    [t],
  );

  const thresholdError = useMemo(() => {
    if (!thresholdErrorCode) return null;
    if (thresholdErrorCode === "empty") return t("settings.threshold.errorEmpty");
    if (thresholdErrorCode === "invalid_format") return t("settings.threshold.errorFormat");
    return t("settings.threshold.errorRange", {
      min: formatTokensCompact(MIN_THRESHOLD_TOKENS),
      minExact: MIN_THRESHOLD_TOKENS.toLocaleString("en-US"),
      max: formatTokensCompact(MAX_THRESHOLD_TOKENS),
      maxExact: MAX_THRESHOLD_TOKENS.toLocaleString("en-US"),
    });
  }, [thresholdErrorCode, t]);

  const styles = useMemo(
    () => ({
      root: {
        gap: layout.compact ? 16 : 20,
      },
      summaryCard: {
        padding: layout.compact ? 14 : 18,
        gap: 12,
      },
      summaryTop: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 12,
      },
      summaryLeft: {
        gap: 4,
        flexShrink: 1,
      },
      eyebrow: {
        fontSize: 12,
        fontWeight: "600" as const,
        color: theme.colors.foregroundMuted,
      },
      metricRow: {
        flexDirection: "row" as const,
        alignItems: "baseline" as const,
        gap: 8,
        flexWrap: "wrap" as const,
      },
      metricValue: {
        fontSize: layout.compact ? 26 : 30,
        fontWeight: "700" as const,
        color: theme.colors.foreground,
        fontVariant: ["tabular-nums"] as ("tabular-nums")[],
      },
      metricExact: {
        fontSize: 13,
        color: theme.colors.foregroundMuted,
        fontVariant: ["tabular-nums"] as ("tabular-nums")[],
      },
      statusBadge: (active: boolean) => ({
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 999,
        backgroundColor: theme.colors.surface2,
        borderWidth: 1,
        borderColor: active ? theme.colors.statusSuccess : theme.colors.border,
      }),
      statusDot: (color: string) => ({
        width: 7,
        height: 7,
        borderRadius: 999,
        backgroundColor: color,
      }),
      statusText: {
        fontSize: 12,
        fontWeight: "600" as const,
        color: theme.colors.foreground,
      },
      barTrack: {
        height: 8,
        borderRadius: 999,
        backgroundColor: theme.colors.surface2,
        overflow: "hidden" as const,
        position: "relative" as const,
      },
      barFill: (pct: number, active: boolean) => ({
        height: "100%" as const,
        width: `${Math.max(4, Math.min(100, pct))}%` as `${number}%`,
        borderRadius: 999,
        backgroundColor: active ? theme.colors.accent : theme.colors.foregroundMuted,
      }),
      barLegend: {
        flexDirection: "row" as const,
        justifyContent: "space-between" as const,
        alignItems: "center" as const,
      },
      legendText: {
        fontSize: 11,
        color: theme.colors.foregroundMuted,
        fontVariant: ["tabular-nums"] as ("tabular-nums")[],
      },
      chipsWrap: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 8,
        paddingTop: 6,
      },
      chip: (selected: boolean, disabled: boolean) => ({
        paddingHorizontal: 12,
        paddingVertical: 7,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: selected ? theme.colors.accent : theme.colors.border,
        backgroundColor: selected ? theme.colors.accent : theme.colors.surface2,
        opacity: disabled ? 0.5 : 1,
      }),
      chipText: (selected: boolean) => ({
        fontSize: 13,
        fontWeight: "600" as const,
        color: selected ? theme.colors.accentForeground : theme.colors.foreground,
        fontVariant: ["tabular-nums"] as ("tabular-nums")[],
      }),
      inlineButtonRow: {
        flexDirection: "row" as const,
        justifyContent: "flex-end" as const,
        gap: 8,
        paddingTop: 8,
      },
      primaryButton: (disabled: boolean) => ({
        paddingHorizontal: 14,
        paddingVertical: 7,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
        opacity: disabled ? 0.45 : 1,
      }),
      primaryButtonText: {
        fontSize: 13,
        fontWeight: "600" as const,
        color: theme.colors.accentForeground,
      },
      secondaryButton: (disabled: boolean) => ({
        paddingHorizontal: 12,
        paddingVertical: 7,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        opacity: disabled ? 0.45 : 1,
      }),
      secondaryButtonText: {
        fontSize: 13,
        fontWeight: "500" as const,
        color: theme.colors.foreground,
      },
      promptInput: (minHeight: number) => ({
        width: "100%" as const,
        minHeight,
        marginTop: 8,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        color: theme.colors.foreground,
        fontSize: 13,
        lineHeight: 19,
        textAlignVertical: "top" as const,
      }),
      errorBanner: {
        padding: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.statusDanger,
        backgroundColor: theme.colors.surface1,
        gap: 4,
      },
      errorText: {
        fontSize: 13,
        color: theme.colors.statusDanger,
      },
      mutedValue: {
        fontSize: 13,
        color: theme.colors.foregroundMuted,
        fontVariant: ["tabular-nums"] as ("tabular-nums")[],
      },
      hookStatusRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      principleCard: {
        padding: layout.compact ? 14 : 18,
        gap: 12,
      },
      principleStep: {
        gap: 4,
      },
      principleTitle: {
        fontSize: 13,
        fontWeight: "600" as const,
        color: theme.colors.foreground,
      },
      principleBody: {
        fontSize: 12,
        lineHeight: 18,
        color: theme.colors.foregroundMuted,
      },
      modelPresetChips: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 6,
        paddingTop: 4,
      },
      modelPresetChip: (highlighted: boolean, disabled: boolean) => ({
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: highlighted ? theme.colors.accent : theme.colors.border,
        backgroundColor: highlighted ? theme.colors.surface1 : theme.colors.surface2,
        opacity: disabled ? 0.5 : 1,
      }),
      modelPresetChipText: (highlighted: boolean) => ({
        fontSize: 12,
        fontWeight: highlighted ? ("600" as const) : ("500" as const),
        color: highlighted ? theme.colors.accent : theme.colors.foreground,
        fontVariant: ["tabular-nums"] as ("tabular-nums")[],
      }),
      modelInputRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 8,
        paddingTop: 8,
      },
      modelKeyInputWrap: {
        flex: 2,
        minWidth: 180,
      },
      modelThresholdInputWrap: {
        flex: 1,
        minWidth: 110,
      },
      modelTextInput: {
        width: "100%" as const,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        color: theme.colors.foreground,
        fontSize: 13,
      },
      quickValueChip: (disabled: boolean) => ({
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        opacity: disabled ? 0.5 : 1,
      }),
      quickValueChipText: {
        fontSize: 11,
        color: theme.colors.foregroundMuted,
        fontVariant: ["tabular-nums"] as ("tabular-nums")[],
      },
      modelRulesList: {
        gap: 6,
        paddingTop: 10,
      },
      modelRuleRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 10,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
      },
      modelRuleEditArea: {
        flex: 1,
        minWidth: 0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      modelRuleKeyText: {
        fontSize: 13,
        fontWeight: "600" as const,
        color: theme.colors.foreground,
        flexShrink: 1,
      },
      modelRuleValueText: {
        fontSize: 12,
        fontWeight: "600" as const,
        color: theme.colors.accent,
        fontVariant: ["tabular-nums"] as ("tabular-nums")[],
      },
      modelEmptyText: {
        fontSize: 12,
        color: theme.colors.foregroundMuted,
        paddingTop: 8,
      },
    }),
    [theme, layout.compact],
  );

  if (settings.status === "loading") {
    return <Loading />;
  }

  if (settings.status === "error") {
    return (
      <SettingsSection title={t("settings.errorSectionTitle")}>
        <SettingsCard>
          <SettingsAction
            label={t("settings.loadErrorLabel")}
            hint={settings.error}
            actionLabel={t("settings.retry")}
            onPress={() => void settings.reload()}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  if (settings.status === "invalid") {
    return (
      <SettingsSection title={t("settings.errorSectionTitle")}>
        <SettingsCard>
          <SettingsAction
            label={t("settings.invalidLabel")}
            hint={settings.error}
            actionLabel={t("settings.resetDefaultShort")}
            disabled={settings.saving}
            onPress={async () => {
              const ok = await settings.reset();
              if (ok) {
                toast.show(t("settings.toastResetSuccess"), { variant: "success" });
              }
            }}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  const values = settings.values;
  const revision = settings.revision;
  const pctOfWindow = (values.thresholdTokens / AGY_CONTEXT_WINDOW_TOKENS) * 100;

  async function savePatch(
    patch: Partial<typeof values>,
    successMessage?: string,
  ): Promise<boolean> {
    const ok = await settings.save({ ...values, ...patch }, revision);
    if (ok) {
      void queryClient.invalidateQueries({ queryKey: ["paseo-agy-auto-compact", "status"] });
      if (successMessage) {
        toast.show(successMessage, { variant: "success" });
      }
    }
    return ok;
  }

  async function handleApplyCustomThreshold() {
    const raw = thresholdInputRef.current?.getText() ?? thresholdDraft;
    const parsed = parseThresholdInput(raw);
    if ("errorCode" in parsed) {
      setThresholdErrorCode(parsed.errorCode);
      return;
    }
    setThresholdErrorCode(null);
    await savePatch(
      { thresholdTokens: parsed.tokens, enabled: true },
      t("settings.threshold.toastCustomApplied", {
        threshold: formatTokensCompact(parsed.tokens),
        exact: parsed.tokens.toLocaleString("en-US"),
      }),
    );
  }

  async function handleSaveModelRule() {
    const key = normalizeModelKey(modelKeyDraft);
    if (!key) {
      setModelRuleError(t("settings.modelThresholds.errorEmptyModel"));
      return;
    }
    const parsed = parseThresholdInput(modelThresholdDraft);
    if ("errorCode" in parsed) {
      if (parsed.errorCode === "empty") setModelRuleError(t("settings.threshold.errorEmpty"));
      else if (parsed.errorCode === "invalid_format") {
        setModelRuleError(t("settings.threshold.errorFormat"));
      } else {
        setModelRuleError(
          t("settings.threshold.errorRange", {
            min: formatTokensCompact(MIN_THRESHOLD_TOKENS),
            minExact: MIN_THRESHOLD_TOKENS.toLocaleString("en-US"),
            max: formatTokensCompact(MAX_THRESHOLD_TOKENS),
            maxExact: MAX_THRESHOLD_TOKENS.toLocaleString("en-US"),
          }),
        );
      }
      return;
    }
    setModelRuleError(null);
    const nextRules = {
      ...(values.modelThresholds ?? {}),
      [key]: parsed.tokens,
    };
    const ok = await savePatch(
      { modelThresholds: nextRules },
      t("settings.modelThresholds.toastSaved", {
        model: key,
        threshold: formatTokensCompact(parsed.tokens),
      }),
    );
    if (ok) {
      setModelKeyDraft("");
    }
  }

  async function handleRemoveModelRule(key: string) {
    const nextRules = { ...(values.modelThresholds ?? {}) };
    delete nextRules[key];
    await savePatch(
      { modelThresholds: nextRules },
      t("settings.modelThresholds.toastRemoved", { model: key }),
    );
  }

  const resumePromptDraft = resumeDraft?.text ?? values.resumePrompt;
  const endPromptDraft = endDraft?.text ?? values.endOfTurnPrompt;
  const nextResume = resumePromptDraft.trim() || DEFAULT_RESUME_PROMPT;
  const nextEnd = endPromptDraft.trim();
  const resumeDirty = nextResume !== values.resumePrompt;
  const endDirty = nextEnd !== values.endOfTurnPrompt;
  const resumeConflict =
    resumeDirty && resumeDraft !== null && resumeDraft.savedValue !== values.resumePrompt;
  const endConflict =
    endDirty && endDraft !== null && endDraft.savedValue !== values.endOfTurnPrompt;
  const hasPromptConflict = resumeConflict || endConflict;
  const promptSaveDisabled = settings.saving || hasPromptConflict || (!resumeDirty && !endDirty);

  async function handleSavePrompts() {
    if (promptSaveDisabled) return;
    const ok = await savePatch(
      { resumePrompt: nextResume, endOfTurnPrompt: nextEnd },
      t("settings.prompts.toastSaved"),
    );
    if (ok) {
      setResumeDraft(null);
      setEndDraft(null);
    }
  }

  const statusData = statusQuery.data;

  return (
    <View style={styles.root}>
      {settings.saveError ? (
        <View style={styles.errorBanner}>
          <Text style={styles.errorText}>
            {t("settings.saveFailed", { error: settings.saveError })}
          </Text>
        </View>
      ) : null}

      <SettingsSection title={t("settings.summary.sectionTitle")}>
        <SettingsCard>
          <View style={styles.summaryCard}>
            <View style={styles.summaryTop}>
              <View style={styles.summaryLeft}>
                <Text style={styles.eyebrow}>{t("settings.summary.eyebrow")}</Text>
                <View style={styles.metricRow}>
                  <Text style={styles.metricValue}>
                    {values.enabled
                      ? formatTokensCompact(values.thresholdTokens)
                      : t("settings.summary.paused")}
                  </Text>
                  <Text style={styles.metricExact}>
                    {t("settings.summary.exactMetric", {
                      used: values.thresholdTokens.toLocaleString("en-US"),
                      pct: pctOfWindow.toFixed(1),
                    })}
                  </Text>
                </View>
              </View>
              <View style={styles.statusBadge(values.enabled)}>
                <View
                  style={styles.statusDot(
                    values.enabled ? theme.colors.statusSuccess : theme.colors.foregroundMuted,
                  )}
                />
                <Text style={styles.statusText}>
                  {values.enabled
                    ? t("settings.summary.statusActive")
                    : t("settings.summary.statusOff")}
                </Text>
              </View>
            </View>

            <View style={styles.barTrack}>
              <View style={styles.barFill(pctOfWindow, values.enabled)} />
            </View>
            <View style={styles.barLegend}>
              <Text style={styles.legendText}>{t("settings.summary.legendMin")}</Text>
              <Text style={styles.legendText}>{t("settings.summary.legendRecommended")}</Text>
              <Text style={styles.legendText}>{t("settings.summary.legendMax")}</Text>
            </View>
          </View>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.threshold.sectionTitle")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("settings.threshold.enableLabel")}
            hint={t("settings.threshold.enableHint")}
            value={values.enabled}
            disabled={settings.saving}
            onValueChange={(next) => {
              void savePatch(
                { enabled: next },
                next
                  ? t("settings.threshold.toastEnabled", {
                      threshold: formatTokensCompact(values.thresholdTokens),
                    })
                  : t("settings.threshold.toastDisabled"),
              );
            }}
          />

          <SettingsRow
            label={t("settings.threshold.presetsLabel")}
            hint={t("settings.threshold.presetsHint")}
          >
            <View style={styles.chipsWrap}>
              {THRESHOLD_PRESETS.map((preset) => {
                const selected = values.thresholdTokens === preset.tokens;
                const presetLabel = t(`presets.${preset.id}.label`);
                return (
                  <Pressable
                    key={preset.tokens}
                    accessibilityRole="button"
                    accessibilityLabel={t("settings.threshold.presetAccessibility", {
                      label: presetLabel,
                    })}
                    disabled={settings.saving}
                    onPress={() => {
                      void savePatch(
                        { thresholdTokens: preset.tokens, enabled: true },
                        t("settings.threshold.toastPresetChanged", {
                          threshold: preset.shortLabel,
                        }),
                      );
                    }}
                    style={styles.chip(selected, settings.saving)}
                  >
                    <Text style={styles.chipText(selected)}>{presetLabel}</Text>
                  </Pressable>
                );
              })}
            </View>
          </SettingsRow>

          <SettingsInput
            ref={thresholdInputRef}
            label={t("settings.threshold.customLabel")}
            hint={t("settings.threshold.customHint")}
            placeholder={t("settings.threshold.customPlaceholder")}
            initialValue={String(values.thresholdTokens)}
            error={thresholdError}
            disabled={settings.saving}
            onChangeText={(text) => {
              setThresholdDraft(text);
              if (thresholdErrorCode) setThresholdErrorCode(null);
            }}
          >
            <View style={styles.inlineButtonRow}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("settings.threshold.applyAccessibility")}
                disabled={settings.saving}
                onPress={() => void handleApplyCustomThreshold()}
                style={styles.primaryButton(settings.saving)}
              >
                <Text style={styles.primaryButtonText}>{t("settings.threshold.applyButton")}</Text>
              </Pressable>
            </View>
          </SettingsInput>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.modelThresholds.sectionTitle")}>
        <SettingsCard>
          <SettingsRow
            label={t("settings.modelThresholds.sectionTitle")}
            hint={t("settings.modelThresholds.hint")}
            error={modelRuleError}
          >
            <View style={styles.modelPresetChips}>
              {KNOWN_AGY_MODEL_PRESETS.map((preset) => {
                const ruleKey = canonicalModelRuleKey(preset.key);
                const configured = values.modelThresholds?.[ruleKey];
                const active = normalizeModelKey(modelKeyDraft) === ruleKey;
                const highlighted = active || configured !== undefined;
                return (
                  <Pressable
                    key={preset.key}
                    accessibilityRole="button"
                    disabled={settings.saving}
                    onPress={() => {
                      setModelKeyDraft(ruleKey);
                      setModelThresholdDraft(
                        configured
                          ? formatTokensCompact(configured).toLowerCase()
                          : String(values.thresholdTokens),
                      );
                      if (modelRuleError) setModelRuleError(null);
                    }}
                    style={styles.modelPresetChip(highlighted, settings.saving)}
                  >
                    <Text style={styles.modelPresetChipText(highlighted)}>
                      {configured
                        ? `${preset.label} · ${formatTokensCompact(configured)}`
                        : preset.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <View style={styles.modelInputRow}>
              <View style={styles.modelKeyInputWrap}>
                <TextInput
                  accessibilityLabel={t("settings.modelThresholds.modelPlaceholder")}
                  value={modelKeyDraft}
                  editable={!settings.saving}
                  onChangeText={(text) => {
                    setModelKeyDraft(text);
                    if (modelRuleError) setModelRuleError(null);
                  }}
                  placeholder={t("settings.modelThresholds.modelPlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={styles.modelTextInput}
                />
              </View>
              <View style={styles.modelThresholdInputWrap}>
                <TextInput
                  accessibilityLabel={t("settings.modelThresholds.thresholdPlaceholder")}
                  value={modelThresholdDraft}
                  editable={!settings.saving}
                  onChangeText={(text) => {
                    setModelThresholdDraft(text);
                    if (modelRuleError) setModelRuleError(null);
                  }}
                  onSubmitEditing={() => void handleSaveModelRule()}
                  placeholder={t("settings.modelThresholds.thresholdPlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={styles.modelTextInput}
                />
              </View>
              <Pressable
                accessibilityRole="button"
                disabled={settings.saving}
                onPress={() => void handleSaveModelRule()}
                style={styles.primaryButton(settings.saving)}
              >
                <Text style={styles.primaryButtonText}>
                  {t("settings.modelThresholds.saveButton")}
                </Text>
              </Pressable>
            </View>

            <View style={styles.modelPresetChips}>
              {[200_000, 272_000, 384_000, 512_000, 640_000].map((tokens) => (
                <Pressable
                  key={tokens}
                  accessibilityRole="button"
                  disabled={settings.saving}
                  onPress={() => {
                    setModelThresholdDraft(String(tokens));
                    if (modelRuleError) setModelRuleError(null);
                  }}
                  style={styles.quickValueChip(settings.saving)}
                >
                  <Text style={styles.quickValueChipText}>{formatTokensCompact(tokens)}</Text>
                </Pressable>
              ))}
            </View>

            {Object.keys(values.modelThresholds ?? {}).length > 0 ? (
              <View style={styles.modelRulesList}>
                {Object.entries(values.modelThresholds ?? {}).map(([key, tokens]) => (
                  <View key={key} style={styles.modelRuleRow}>
                    <Pressable
                      accessibilityRole="button"
                      disabled={settings.saving}
                      onPress={() => {
                        setModelKeyDraft(key);
                        setModelThresholdDraft(formatTokensCompact(tokens).toLowerCase());
                        if (modelRuleError) setModelRuleError(null);
                      }}
                      style={styles.modelRuleEditArea}
                    >
                      <Text numberOfLines={1} style={styles.modelRuleKeyText}>
                        {key}
                      </Text>
                      <Text style={styles.modelRuleValueText}>{formatTokensCompact(tokens)}</Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      disabled={settings.saving}
                      onPress={() => void handleRemoveModelRule(key)}
                      style={styles.secondaryButton(settings.saving)}
                    >
                      <Text style={styles.secondaryButtonText}>
                        {t("settings.modelThresholds.removeButton")}
                      </Text>
                    </Pressable>
                  </View>
                ))}
              </View>
            ) : (
              <Text style={styles.modelEmptyText}>
                {t("settings.modelThresholds.empty", {
                  threshold: formatTokensCompact(values.thresholdTokens),
                })}
              </Text>
            )}
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.strategy.sectionTitle")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("settings.strategy.nativeLabel")}
            hint={t("settings.strategy.nativeHint")}
            value={values.nativeAutoCompact}
            disabled={settings.saving || !values.enabled}
            onValueChange={(next) => {
              void savePatch(
                { nativeAutoCompact: next },
                next
                  ? t("settings.strategy.toastNativeOn")
                  : t("settings.strategy.toastNativeOff"),
              );
            }}
          />

          <SettingsSwitch
            label={t("settings.strategy.midTurnLabel")}
            hint={t("settings.strategy.midTurnHint")}
            value={values.midTurnBrake}
            disabled={settings.saving || !values.enabled}
            onValueChange={(next) => {
              void savePatch(
                { midTurnBrake: next },
                next
                  ? t("settings.strategy.toastMidTurnOn")
                  : t("settings.strategy.toastMidTurnOff"),
              );
            }}
          />

          <SettingsSwitch
            label={t("settings.strategy.endOfTurnLabel")}
            hint={t("settings.strategy.endOfTurnHint")}
            value={values.endOfTurnCompact}
            disabled={settings.saving || !values.enabled}
            onValueChange={(next) => {
              void savePatch(
                { endOfTurnCompact: next },
                next
                  ? t("settings.strategy.toastEndOfTurnOn")
                  : t("settings.strategy.toastEndOfTurnOff"),
              );
            }}
          />

          <SettingsSelect
            label={t("settings.strategy.cooldownLabel")}
            hint={t("settings.strategy.cooldownHint")}
            value={String(values.cooldownMs)}
            options={cooldownOptions}
            disabled={settings.saving}
            onValueChange={(val) => {
              const nextMs = Number(val);
              if (Number.isFinite(nextMs)) {
                void savePatch({ cooldownMs: nextMs }, t("settings.strategy.toastCooldownUpdated"));
              }
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.prompts.sectionTitle")}>
        <SettingsCard>
          <SettingsRow
            label={t("settings.prompts.resumeLabel")}
            hint={t("settings.prompts.resumeHint")}
            error={resumeConflict ? t("settings.prompts.conflictError") : null}
          >
            <TextInput
              accessibilityLabel={t("settings.prompts.resumeAccessibility")}
              multiline
              numberOfLines={5}
              editable={!settings.saving}
              value={resumePromptDraft}
              onChangeText={(text) =>
                setResumeDraft((draft) => ({
                  text,
                  savedValue: draft?.savedValue ?? values.resumePrompt,
                }))
              }
              placeholder={DEFAULT_RESUME_PROMPT}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={styles.promptInput(120)}
            />
          </SettingsRow>

          <SettingsRow
            label={t("settings.prompts.endLabel")}
            hint={t("settings.prompts.endHint")}
            error={endConflict ? t("settings.prompts.conflictError") : null}
          >
            <TextInput
              accessibilityLabel={t("settings.prompts.endAccessibility")}
              multiline
              numberOfLines={3}
              editable={!settings.saving}
              value={endPromptDraft}
              onChangeText={(text) =>
                setEndDraft((draft) => ({
                  text,
                  savedValue: draft?.savedValue ?? values.endOfTurnPrompt,
                }))
              }
              placeholder={t("settings.prompts.endPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={styles.promptInput(72)}
            />
            <View style={styles.inlineButtonRow}>
              <Pressable
                accessibilityRole="button"
                disabled={
                  settings.saving ||
                  hasPromptConflict ||
                  resumePromptDraft === MINIMAL_RESUME_PROMPT
                }
                onPress={() =>
                  setResumeDraft({
                    text: MINIMAL_RESUME_PROMPT,
                    savedValue: values.resumePrompt,
                  })
                }
                style={styles.secondaryButton(
                  settings.saving ||
                    hasPromptConflict ||
                    resumePromptDraft === MINIMAL_RESUME_PROMPT,
                )}
              >
                <Text style={styles.secondaryButtonText}>
                  {t("settings.prompts.fillMinimalButton")}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={
                  settings.saving ||
                  hasPromptConflict ||
                  resumePromptDraft === DEFAULT_RESUME_PROMPT
                }
                onPress={() =>
                  setResumeDraft({
                    text: DEFAULT_RESUME_PROMPT,
                    savedValue: values.resumePrompt,
                  })
                }
                style={styles.secondaryButton(
                  settings.saving ||
                    hasPromptConflict ||
                    resumePromptDraft === DEFAULT_RESUME_PROMPT,
                )}
              >
                <Text style={styles.secondaryButtonText}>
                  {t("settings.prompts.fillDefaultButton")}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("settings.prompts.saveAccessibility")}
                disabled={promptSaveDisabled}
                onPress={() => void handleSavePrompts()}
                style={styles.primaryButton(promptSaveDisabled)}
              >
                <Text style={styles.primaryButtonText}>{t("settings.prompts.saveButton")}</Text>
              </Pressable>
            </View>
          </SettingsRow>

          {hasPromptConflict ? (
            <SettingsAction
              label={t("settings.prompts.loadSavedLabel")}
              hint={t("settings.prompts.loadSavedHint")}
              actionLabel={t("settings.prompts.loadSavedAction")}
              disabled={settings.saving}
              onPress={() => {
                if (resumeConflict) setResumeDraft(null);
                if (endConflict) setEndDraft(null);
              }}
            />
          ) : null}

          <SettingsAction
            label={t("settings.prompts.resetAllLabel")}
            hint={t("settings.prompts.resetAllHint")}
            actionLabel={t("settings.prompts.resetAllAction")}
            disabled={settings.saving}
            onPress={async () => {
              const ok = await settings.reset();
              if (ok) {
                setResumeDraft(null);
                setEndDraft(null);
                setModelKeyDraft("");
                setModelThresholdDraft("384k");
                setModelRuleError(null);
                const defaultThreshold = String(DEFAULT_THRESHOLD_TOKENS);
                setThresholdDraft(defaultThreshold);
                setThresholdErrorCode(null);
                thresholdInputRef.current?.replaceText(defaultThreshold);
                void queryClient.invalidateQueries({
                  queryKey: ["paseo-agy-auto-compact", "status"],
                });
                toast.show(t("settings.toastResetSuccess"), { variant: "success" });
              }
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.howItWorks.sectionTitle")}>
        <SettingsCard>
          <View style={styles.principleCard}>
            <View style={styles.principleStep}>
              <Text style={styles.principleTitle}>{t("settings.howItWorks.step1Title")}</Text>
              <Text style={styles.principleBody}>{t("settings.howItWorks.step1Body")}</Text>
            </View>
            <View style={styles.principleStep}>
              <Text style={styles.principleTitle}>{t("settings.howItWorks.step2Title")}</Text>
              <Text style={styles.principleBody}>{t("settings.howItWorks.step2Body")}</Text>
            </View>
            <View style={styles.principleStep}>
              <Text style={styles.principleTitle}>{t("settings.howItWorks.step3Title")}</Text>
              <Text style={styles.principleBody}>{t("settings.howItWorks.step3Body")}</Text>
            </View>
          </View>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.status.sectionTitle")}>
        <SettingsCard>
          <SettingsRow
            label={t("settings.status.nativeLabel")}
            hint={t("settings.status.nativeHint")}
          >
            <View style={styles.hookStatusRow}>
              <Icon
                name={
                  values.enabled && values.nativeAutoCompact && statusData?.nativeOverrideSupported
                    ? "CheckCircle2"
                    : "Gauge"
                }
                size={15}
                color={
                  values.enabled && values.nativeAutoCompact && statusData?.nativeOverrideSupported
                    ? theme.colors.statusSuccess
                    : theme.colors.foregroundMuted
                }
              />
              <Text style={styles.mutedValue}>
                {statusQuery.isLoading
                  ? t("settings.status.loading")
                  : !values.enabled || !values.nativeAutoCompact
                    ? t("settings.status.nativeDisabled")
                    : statusData?.nativeOverrideSupported && statusData.agyVersion
                      ? t("settings.status.nativeActive", { version: statusData.agyVersion })
                      : statusData?.agyVersion
                        ? t("settings.status.nativeUnsupported", { version: statusData.agyVersion })
                        : t("settings.status.nativeUnknown")}
              </Text>
            </View>
          </SettingsRow>

          {statusData && !statusData.hookInstalled ? (
            <SettingsAction
              label={t("settings.status.hookLabel")}
              hint={t("settings.status.hookNotInstalledHint", {
                path: statusData.hooksFilePath,
              })}
              actionLabel={
                installHookMutation.isPending
                  ? t("settings.status.hookInstalling")
                  : t("settings.status.hookInstallAction")
              }
              disabled={installHookMutation.isPending}
              onPress={() => installHookMutation.mutate()}
            />
          ) : (
            <SettingsRow
              label={t("settings.status.hookLabel")}
              hint={statusData?.hooksFilePath ?? "~/.gemini/config/hooks.json"}
            >
              <View style={styles.hookStatusRow}>
                <Icon
                  name={statusData?.hookInstalled ? "CheckCircle2" : "RefreshCw"}
                  size={15}
                  color={
                    statusData?.hookInstalled
                      ? theme.colors.statusSuccess
                      : theme.colors.foregroundMuted
                  }
                />
                <Text style={styles.mutedValue}>
                  {statusQuery.isLoading
                    ? t("settings.status.hookChecking")
                    : statusData?.hookInstalled
                      ? t("settings.status.hookInstalled")
                      : t("settings.status.hookUnknown")}
                </Text>
              </View>
            </SettingsRow>
          )}

          <SettingsRow label={t("settings.status.lastCompactLabel")}>
            <Text style={styles.mutedValue}>
              {statusQuery.isLoading
                ? t("settings.status.loading")
                : formatTimestamp(
                    statusData?.lastCompactAt ?? null,
                    locale,
                    t("settings.status.neverTriggered"),
                  )}
            </Text>
          </SettingsRow>

          <SettingsRow
            label={t("settings.status.syncedConfigLabel")}
            hint={
              statusData?.configFilePath ??
              "~/.paseo/plugin-data/paseo-agy-auto-compact/config.json"
            }
          >
            <Text style={styles.mutedValue}>
              {statusData
                ? formatTokensCompact(statusData.activeThresholdTokens)
                : formatTokensCompact(values.thresholdTokens)}
            </Text>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
