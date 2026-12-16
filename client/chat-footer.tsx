// Compact per-agent chat footer strip (`addChatFooterItem`) showing live run
// progress, ETA, active ticket/ticker, and key metrics without opening Explorer.
import { type PluginChatFooterItemProps, useAgent, useSettings, useWorkspaceLayout } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import React, { useEffect, useState, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import { displaySettings } from "../shared/settings";
import { getAttentionReport, subscribeAttentionStore } from "./attention-store";
import { formatClientEta, formatClientPercent } from "./i18n";
import { useProgressLanguage } from "./language";
import { progressPanel } from "./pills";
import { Spinner } from "./spinner";

export function ProgressChatFooter(props: PluginChatFooterItemProps) {
  const workspaceId = useAgent(props.agentId, (agent) => agent.workspaceId);
  if (!workspaceId) return null;
  return <WorkspaceProgressChatFooter {...props} workspaceId={workspaceId} />;
}

function WorkspaceProgressChatFooter({ agentId, workspaceId, theme }: PluginChatFooterItemProps & { workspaceId: string }) {
  const settings = useSettings(displaySettings);
  const showFooter = settings.status === "ready" ? settings.values.showChatFooter : true;
  const agentStatus = useAgent(agentId, (agent) => agent.status);
  const layout = useWorkspaceLayout(workspaceId);
  const { locale } = useProgressLanguage();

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

  if (!showFooter || !report?.configured) return null;
  const active = report.run !== "closed" || report.questions > 0 || report.stuck > 0;
  if (!active) return null;

  const colors = theme.colors;
  const p = report.progress;
  const percent = p?.percent;
  const eta = p?.eta ? formatClientEta(locale, p.eta, now) : null;
  const metrics = p?.metrics ? Object.entries(p.metrics).slice(0, 3) : [];
  const headline = p?.detail || p?.ticker || p?.ticketTitle || report.title || "Progress";
  const panel = progressPanel();

  const openPanel = () => {
    try {
      layout.open({ panelId: panel.id }, { placement: { type: "explorer" } });
    } catch {}
  };

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Open Progress panel"
      onPress={openPanel}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingHorizontal: 10,
        paddingVertical: 6,
        marginHorizontal: 12,
        marginBottom: 6,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: report.stuck > 0 ? colors.statusDanger : colors.border,
        backgroundColor: pressed ? colors.surface2 : colors.surface1,
      })}
    >
      {report.stuck > 0 ? (
        <Icon name="OctagonAlert" size={13} color={colors.statusDanger} />
      ) : report.questions > 0 ? (
        <Icon name="MessageCircleQuestion" size={13} color={colors.statusWarning} />
      ) : agentStatus === "running" && report.run === "ticketsLeft" ? (
        <Spinner color={colors.accent} size={13} />
      ) : (
        <Icon name="ListChecks" size={13} color={colors.accent} />
      )}

      {percent !== undefined ? (
        <View style={{ width: 44, height: 5, borderRadius: 3, backgroundColor: colors.surface2, overflow: "hidden" }}>
          <View style={{ width: `${Math.min(100, Math.max(0, percent))}%`, height: "100%", backgroundColor: colors.accent }} />
        </View>
      ) : null}

      {percent !== undefined ? (
        <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
          {formatClientPercent(locale, percent)}
        </Text>
      ) : p && p.totalCount > 0 ? (
        <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
          {p.doneCount}/{p.totalCount}
        </Text>
      ) : null}

      {eta ? (
        <Text style={{ color: eta.past ? colors.statusWarning : colors.foregroundMuted, fontSize: 11, fontVariant: ["tabular-nums"] }}>
          {eta.left}
        </Text>
      ) : null}

      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: 12 }}>
        {headline}
      </Text>

      {metrics.map(([key, val]) => (
        <View
          key={key}
          style={{
            paddingHorizontal: 5,
            paddingVertical: 1,
            borderRadius: 4,
            backgroundColor: colors.surface2,
          }}
        >
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11, fontVariant: ["tabular-nums"] }}>
            {key}={String(val)}
          </Text>
        </View>
      ))}

      {report.questions > 0 ? (
        <View style={{ paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4, backgroundColor: colors.surface2 }}>
          <Text style={{ color: colors.statusWarning, fontSize: 11, fontWeight: "600" }}>{report.questions}Q</Text>
        </View>
      ) : null}

      {report.stuck > 0 ? (
        <View style={{ paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4, backgroundColor: colors.surface2 }}>
          <Text style={{ color: colors.statusDanger, fontSize: 11, fontWeight: "600" }}>{report.stuck} stuck</Text>
        </View>
      ) : null}
    </Pressable>
  );
}
