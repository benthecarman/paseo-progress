// Global "All Active Runs" screen (`addScreen`) + sidebar entry showing every
// workspace with a Progress run across this host in one dashboard.
import {
  type PluginScreenProps,
  type PluginSidebarItemProps,
  useRpc,
  useSubscription,
} from "@getpaseo/plugin/client";
import {
  Icon,
  ScrollView,
  SidebarFooterIcon,
  type SidebarFooterIconBadge,
  SidebarRow,
} from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { getAllRuns, type RunSummary, subscribeAllRuns } from "../shared/rpc";
import {
  getActiveRunsBadgeTone,
  getActiveRunsCount,
  subscribeAttentionStore,
} from "./attention-store";
import { formatClientAgo, formatClientEta, formatClientPercent } from "./i18n";
import { useProgressLanguage } from "./language";
import { raised } from "./surfaces";

export const ALL_RUNS_SCREEN_ID = "runs";

export function AllRunsSidebarFooterIcon({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const activeCount = useSyncExternalStore(subscribeAttentionStore, getActiveRunsCount);
  const tone = useSyncExternalStore(subscribeAttentionStore, getActiveRunsBadgeTone);
  const openRuns = useCallback(() => openScreen({ screenId: ALL_RUNS_SCREEN_ID }), [openScreen]);
  const badge = useMemo<SidebarFooterIconBadge | undefined>(
    () =>
      activeCount > 0
        ? {
            text: activeCount > 99 ? "99+" : String(activeCount),
            tone,
            accessibilityLabel: activeCount === 1 ? "1 active run" : `${activeCount} active runs`,
          }
        : undefined,
    [activeCount, tone],
  );
  return (
    <SidebarFooterIcon
      icon="ListChecks"
      label="Progress Runs"
      active={currentScreen?.screenId === ALL_RUNS_SCREEN_ID}
      badge={badge}
      onPress={openRuns}
    />
  );
}

/** Fallback sidebar header row for Paseo clients older than 0.22.2 without `addSidebarFooterIcon`. */
export function AllRunsSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const activeCount = useSyncExternalStore(subscribeAttentionStore, getActiveRunsCount);
  const openRuns = useCallback(() => openScreen({ screenId: ALL_RUNS_SCREEN_ID }), [openScreen]);
  return (
    <SidebarRow
      icon="ListChecks"
      label={activeCount > 0 ? `Progress (${activeCount})` : "Progress"}
      active={currentScreen?.screenId === ALL_RUNS_SCREEN_ID}
      onPress={openRuns}
    />
  );
}

export function AllRunsScreen({ theme, host, layout, navigation }: PluginScreenProps) {
  const colors = theme.colors;
  const { locale } = useProgressLanguage();
  const [includeFinished, setIncludeFinished] = useState(false);
  const fetchAll = useRpc(getAllRuns);
  const queryClient = useQueryClient();
  const queryKey = ["progress", "all-runs", host.id, includeFinished] as const;

  const query = useQuery({
    queryKey,
    queryFn: () => fetchAll({ includeFinished }),
    staleTime: 10_000,
    retry: 1,
  });

  useSubscription(subscribeAllRuns, { includeFinished }, (event) => {
    queryClient.setQueryData(queryKey, event);
  });

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(id);
  }, []);

  const runs = query.data?.runs ?? [];

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.surface0 }}
      contentContainerStyle={{ padding: layout.compact ? 12 : 20, gap: 12, maxWidth: 960, width: "100%", alignSelf: "center" }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={{ color: colors.foreground, fontSize: 16, fontWeight: "600" }}>Active Progress Runs</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, marginTop: 2 }}>
            Live runs across all workspaces on this host
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          onPress={() => setIncludeFinished((prev) => !prev)}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 6,
            ...raised(colors),
            backgroundColor: pressed ? colors.surface2 : includeFinished ? colors.surface2 : colors.surface1,
          })}
        >
          <Icon name={includeFinished ? "Eye" : "EyeOff"} size={14} color={colors.foregroundMuted} />
          <Text style={{ color: colors.foreground, fontSize: 12 }}>
            {includeFinished ? "Showing finished" : "Show finished"}
          </Text>
        </Pressable>
      </View>

      {query.isPending ? (
        <ActivityIndicator color={colors.foregroundMuted} style={{ padding: 24 }} />
      ) : query.error ? (
        <View style={{ padding: 16, borderRadius: 8, ...raised(colors), borderColor: colors.statusDanger, gap: 6 }}>
          <Text style={{ color: colors.statusDanger, fontSize: 13, fontWeight: "600" }}>Failed to load runs</Text>
          <Text selectable style={{ color: colors.foregroundMuted, fontSize: 12 }}>
            {query.error instanceof Error ? query.error.message : String(query.error)}
          </Text>
        </View>
      ) : runs.length === 0 ? (
        <View style={{ padding: 24, borderRadius: 8, ...raised(colors), alignItems: "center", gap: 6 }}>
          <Icon name="ListChecks" size={20} color={colors.foregroundMuted} />
          <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "500" }}>No active runs</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, textAlign: "center" }}>
            Start a run with progress_start, paseo-progress run, or by writing to $PASEO_PROGRESS_INBOX.
          </Text>
        </View>
      ) : (
        <View style={{ gap: 10 }}>
          {runs.map((run) => (
            <RunCard
              key={run.workspaceId}
              run={run}
              colors={colors}
              locale={locale}
              now={now}
              onOpen={() => navigation?.openWorkspace({ workspaceId: run.workspaceId })}
            />
          ))}
        </View>
      )}
    </ScrollView>
  );
}

function RunCard({
  run,
  colors,
  locale,
  now,
  onOpen,
}: {
  run: RunSummary;
  colors: PluginScreenProps["theme"]["colors"];
  locale: ReturnType<typeof useProgressLanguage>["locale"];
  now: number;
  onOpen(): void;
}) {
  const eta = run.eta ? formatClientEta(locale, run.eta, now) : null;
  const metrics = run.metrics ? Object.entries(run.metrics).slice(0, 5) : [];
  const finished = run.run === "closed";

  return (
    <Pressable
      accessibilityRole="button"
      onPress={onOpen}
      style={({ pressed }) => ({
        padding: 12,
        borderRadius: 8,
        gap: 8,
        ...raised(colors),
        borderColor: run.stuck > 0 ? colors.statusDanger : colors.border,
        backgroundColor: pressed ? colors.surface2 : colors.surface1,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon
          name={run.stuck > 0 ? "OctagonAlert" : run.questions > 0 ? "MessageCircleQuestion" : finished ? "CircleCheck" : "ListChecks"}
          size={15}
          color={run.stuck > 0 ? colors.statusDanger : run.questions > 0 ? colors.statusWarning : finished ? colors.statusSuccess : colors.accent}
        />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 14, fontWeight: "600" }}>
            {run.title}
          </Text>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 12 }}>
            {[run.projectName, run.workspaceName, run.updatedAt ? formatClientAgo(locale, run.updatedAt, now) : null]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        </View>
        {run.questions > 0 ? (
          <View style={{ paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4, backgroundColor: colors.surface2 }}>
            <Text style={{ color: colors.statusWarning, fontSize: 11, fontWeight: "600" }}>{run.questions}Q</Text>
          </View>
        ) : null}
        {run.stuck > 0 ? (
          <View style={{ paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4, backgroundColor: colors.surface2 }}>
            <Text style={{ color: colors.statusDanger, fontSize: 11, fontWeight: "600" }}>{run.stuck} stuck</Text>
          </View>
        ) : null}
        <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
          {formatClientPercent(locale, run.percent)}
        </Text>
      </View>

      <View style={{ height: 6, borderRadius: 3, backgroundColor: colors.surface2, overflow: "hidden" }}>
        <View
          style={{
            width: `${Math.min(100, Math.max(0, run.percent))}%`,
            height: "100%",
            backgroundColor: finished ? colors.statusSuccess : colors.accent,
          }}
        />
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        {run.totalCount > 0 ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"] }}>
            {run.doneCount}/{run.totalCount} done
          </Text>
        ) : null}
        {eta ? (
          <Text style={{ color: eta.past ? colors.statusWarning : colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"] }}>
            · {eta.left}
          </Text>
        ) : null}
        {run.detail || run.ticker || run.finishedOutcome ? (
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 120, color: colors.foregroundMuted, fontSize: 12 }}>
            · {run.finishedOutcome ?? run.detail ?? run.ticker}
          </Text>
        ) : null}
      </View>

      {metrics.length > 0 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {metrics.map(([key, val]) => (
            <View key={key} style={{ paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4, backgroundColor: colors.surface2 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontVariant: ["tabular-nums"] }}>
                {key}={String(val)}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
    </Pressable>
  );
}
