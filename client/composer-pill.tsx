// Live Progress pill rendered in Paseo's ComposerTrackBar (`addComposerPillItem`),
// right alongside the workspace diff stat pill (`+X -Y`). Matches Paseo's 32px pill chrome.
import {
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  useAgent,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import React, { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { Platform, Pressable, Text, View, type ViewStyle } from "react-native";
import { getAttentionReport, subscribeAttentionStore } from "./attention-store";
import { formatClientEta, formatClientPercent } from "./i18n";
import { ProgressLanguageProvider, useProgressLanguage } from "./language";
import { AttentionPopover } from "./pill-popover";
import { progressPanel } from "./pills";
import { Spinner } from "./spinner";

export function ProgressComposerPill({ workspaceId, agentId, theme, layout, openPopover }: PluginComposerPillItemProps) {
  const agentStatus = useAgent(agentId, (agent) => agent.status);
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const { locale } = useProgressLanguage();
  const [hovered, setHovered] = useState(false);

  const report = useSyncExternalStore(
    subscribeAttentionStore,
    () => getAttentionReport(workspaceId),
  );

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!report?.progress?.eta) return;
    const id = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(id);
  }, [Boolean(report?.progress?.eta)]);

  const panel = progressPanel();
  const openPanel = useCallback(() => {
    try {
      workspaceLayout.open({ panelId: panel.id }, { placement: { type: "explorer" } });
    } catch {}
  }, [workspaceLayout, panel.id]);

  const PopoverContent = useCallback(
    (popoverProps: PluginComposerPillPopoverProps) => (
      <ProgressLanguageProvider>
        <AttentionPopover {...popoverProps} context="agent" openPanel={openPanel} />
      </ProgressLanguageProvider>
    ),
    [openPanel],
  );

  if (!report?.configured) return null;
  const active = report.run !== "closed" || report.questions > 0 || report.stuck > 0;
  if (!active) return null;

  const colors = theme.colors;
  const p = report.progress;
  const percent = p?.percent;
  const hasPercent = percent !== undefined;
  const hasCount = !hasPercent && Boolean(p && p.totalCount > 0);
  const hasStat = hasPercent || hasCount;
  const eta = p?.eta ? formatClientEta(locale, p.eta, now) : null;
  const headline = p?.detail || p?.ticker || p?.ticketTitle || report.title;
  const needsAttention = report.questions > 0 || report.stuck > 0;

  const handlePress = () => {
    if (needsAttention) openPopover(PopoverContent);
    else openPanel();
  };

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={needsAttention ? "Progress needs attention" : "Open Progress panel"}
      onPress={handlePress}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) =>
        ({
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          minHeight: 32,
          paddingHorizontal: 12,
          paddingVertical: 4,
          borderRadius: 16,
          borderWidth: 1,
          borderColor: report.stuck > 0 ? colors.statusDanger : report.questions > 0 ? colors.statusWarning : colors.border,
          backgroundColor: pressed || hovered ? colors.surface2 : colors.surface1,
          // Fallback for Paseo hosts without composer pill `order` support (web/desktop only).
          ...(Platform.OS === "web" ? { order: 10 } : {}),
        }) as ViewStyle
      }
    >
      {report.stuck > 0 ? (
        <Icon name="OctagonAlert" size={14} color={colors.statusDanger} />
      ) : report.questions > 0 ? (
        <Icon name="MessageCircleQuestion" size={14} color={colors.statusWarning} />
      ) : agentStatus === "running" && report.run === "ticketsLeft" ? (
        <Spinner color={colors.accent} size={14} />
      ) : (
        <Icon name="ListChecks" size={14} color={colors.accent} />
      )}

      {hasPercent ? (
        <View style={{ width: 44, height: 5, borderRadius: 3, backgroundColor: colors.surface2, overflow: "hidden" }}>
          <View style={{ width: `${Math.min(100, Math.max(0, percent))}%`, height: "100%", backgroundColor: colors.accent }} />
        </View>
      ) : null}

      {hasPercent ? (
        <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
          {formatClientPercent(locale, percent)}
        </Text>
      ) : hasCount && p ? (
        <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
          {p.doneCount}/{p.totalCount}
        </Text>
      ) : null}

      {eta ? (
        <Text style={{ color: eta.past ? colors.statusWarning : colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"] }}>
          {hasStat ? `· ${eta.left}` : eta.left}
        </Text>
      ) : null}

      {headline ? (
        <Text
          numberOfLines={1}
          style={{
            maxWidth: layout.compact ? 140 : 280,
            color: colors.foregroundMuted,
            fontSize: 12,
          }}
        >
          {hasStat || eta ? `· ${headline}` : headline}
        </Text>
      ) : null}

      {report.questions > 0 ? (
        <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 8, backgroundColor: colors.surface2 }}>
          <Text style={{ color: colors.statusWarning, fontSize: 11, fontWeight: "600" }}>{report.questions}Q</Text>
        </View>
      ) : null}

      {report.stuck > 0 ? (
        <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 8, backgroundColor: colors.surface2 }}>
          <Text style={{ color: colors.statusDanger, fontSize: 11, fontWeight: "600" }}>{report.stuck} stuck</Text>
        </View>
      ) : null}
    </Pressable>
  );
}
