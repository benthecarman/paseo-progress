// Compact sidebar workspace row badge (`addWorkspaceRowBadgeItem`) surfacing
// live progress %, open questions, or stuck state directly in the sidebar.
import { type PluginWorkspaceRowBadgeItemProps, useSettings } from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import React, { useSyncExternalStore } from "react";
import { displaySettings } from "../shared/settings";
import { getAttentionReport, subscribeAttentionStore } from "./attention-store";

export function ProgressWorkspaceBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
  const settings = useSettings(displaySettings);
  const showBadge = settings.status === "ready" ? settings.values.showWorkspaceBadge : true;
  const report = useSyncExternalStore(
    subscribeAttentionStore,
    () => getAttentionReport(workspaceId),
  );

  if (!showBadge || !report?.configured) return null;
  if (report.stuck > 0) {
    return <WorkspaceRowBadge label={`${report.stuck} stuck`} icon="OctagonAlert" tone="danger" />;
  }
  if (report.questions > 0) {
    return <WorkspaceRowBadge label={`${report.questions}Q`} icon="MessageCircleQuestion" tone="warning" />;
  }
  if (report.run === "closed") return null;
  const p = report.progress;
  if (p?.percent !== undefined) {
    return <WorkspaceRowBadge label={`${Math.round(p.percent)}%`} icon="ListChecks" tone="info" />;
  }
  if (p && p.totalCount > 0) {
    return <WorkspaceRowBadge label={`${p.doneCount}/${p.totalCount}`} icon="ListChecks" tone="muted" />;
  }
  return null;
}
