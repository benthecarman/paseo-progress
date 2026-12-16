// Dispatches Paseo push notifications when a run finishes, gets flagged stuck,
// or asks a question (configured via host notification settings).
import type { PluginNotifications } from "@getpaseo/plugin/server";
import type { ProgressEvent } from "../shared/events.ts";
import { onProgressFileChanged } from "./progress-file.ts";

export interface NotificationPrefs {
  onFinish: boolean;
  onStuck: boolean;
  onBigQuestion: boolean;
  onAnyQuestion: boolean;
}

export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  onFinish: true,
  onStuck: true,
  onBigQuestion: true,
  onAnyQuestion: false,
};

export function startProgressNotifications(
  notifications: PluginNotifications,
  getPrefs: () => NotificationPrefs,
): () => void {
  return onProgressFileChanged((_dir, event) => {
    if (!event) return;
    void maybeNotify(notifications, getPrefs(), event).catch(() => {});
  });
}

async function maybeNotify(
  notifications: PluginNotifications,
  prefs: NotificationPrefs,
  event: ProgressEvent,
): Promise<void> {
  const open = event.by
    ? ({ type: "agent", agentId: event.by } as const)
    : event.ws
      ? ({ type: "workspace", workspaceId: event.ws } as const)
      : undefined;

  if (event.type === "run.finish" && prefs.onFinish) {
    await notifications.send({
      title: "Run finished",
      body: event.outcome,
      key: `finish:${event.ws ?? "folder"}:${event.ts}`,
      ...(open ? { open } : {}),
    });
    return;
  }

  if (event.type === "stuck.set" && prefs.onStuck) {
    await notifications.send({
      title: "Progress stuck",
      body: event.reason,
      key: `stuck:${event.ws ?? "folder"}:${event.id}`,
      ...(open ? { open } : {}),
    });
    return;
  }

  if (event.type === "question.ask" && (prefs.onAnyQuestion || (prefs.onBigQuestion && Boolean(event.big)))) {
    await notifications.send({
      title: `Question: ${event.title}`,
      body: event.question,
      key: `question:${event.ws ?? "folder"}:${event.id}`,
      ...(open ? { open } : {}),
    });
  }
}
