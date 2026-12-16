import type { PluginServerContext } from "@getpaseo/plugin/server";
import { GivenAnswers, whenWorkingFrom } from "./server/answers";
import {
  handleGetAllRuns,
  handleGetAttention,
  handleGetDashboard,
  handleListFolders,
  handleMutateDashboard,
  handleSetHistoryFolder,
  handleSubscribeAllRuns,
  handleSubscribeAttention,
  handleSubscribeDashboard,
} from "./server/dashboard";
import { TicketFileWatcher } from "./server/file-watcher";
import { HttpIngestServer } from "./server/http-ingest";
import { InboxWatcher } from "./server/inbox";
import { handleInstallLauncher, handleLauncherStatus } from "./server/launcher";
import { DEFAULT_NOTIFICATION_PREFS, startProgressNotifications, type NotificationPrefs } from "./server/notifications";
import { handleCanOpenOnHost, handleOpenDeliverable, handlePreviewDeliverable, handleReadDeliverablePiece } from "./server/open";
import { findRootAsync } from "./server/paths";
import { onProgressFileChanged } from "./server/progress-file";
import { mirrorQuestionMode } from "./server/question-mode";
import { handleInstallSkill, handleReadSkill, handleSkillStatus, repairSkill } from "./server/skill";
import { attachProgressTools, handleToolsStatus } from "./server/tool";
import { ProgressWatcher } from "./server/watcher";
import { handleDismissWhatsNew, handleGetWhatsNew } from "./server/whats-new";
import {
  canOpenOnHost,
  dismissWhatsNew,
  getAllRuns,
  getAttention,
  getDashboard,
  getHttpIngestStatus,
  getLauncherStatus,
  getSkillStatus,
  getToolsStatus,
  getWhatsNew,
  installLauncher,
  installSkill,
  listFolders,
  mutateDashboard,
  openDeliverable,
  previewDeliverable,
  readDeliverablePiece,
  readSkill,
  sendAnswer,
  setHistoryFolder,
  subscribeAllRuns,
  subscribeAttention,
  subscribeDashboard,
} from "./shared/rpc";
import { answerSettings, displaySettings, httpIngestSettings, notificationSettings, questionSettings } from "./shared/settings";
import { parseWorkspaceId } from "./shared/workspace";

export default function contribute(server: PluginServerContext) {
  const answers = new GivenAnswers(whenWorkingFrom(server.registerSettings(answerSettings)));
  const watcher = new ProgressWatcher();
  const inbox = new InboxWatcher();
  const fileWatcher = new TicketFileWatcher();
  const httpIngest = new HttpIngestServer();

  // Notification preferences
  let notifPrefs: NotificationPrefs = { ...DEFAULT_NOTIFICATION_PREFS };
  const notifStore = server.registerSettings(notificationSettings);
  void notifStore
    .read()
    .then((state) => {
      if (state.status === "ready") notifPrefs = state.values;
    })
    .catch(() => {});
  const stopNotifSettings = notifStore.subscribe((state) => {
    if (state.status === "ready") notifPrefs = state.values;
  });
  const stopNotifications = startProgressNotifications(server.notifications, () => notifPrefs);

  // HTTP ingest server preferences
  const httpStore = server.registerSettings(httpIngestSettings);
  void httpStore
    .read()
    .then((state) => {
      if (state.status === "ready") return httpIngest.configure(state.values);
      return httpIngest.start();
    })
    .catch(() => {});
  const stopHttpSettings = httpStore.subscribe((state) => {
    if (state.status === "ready") void httpIngest.configure(state.values);
  });

  // Track active workspaces for ticket `watchFile` syncing whenever progress changes
  const knownWorkspaces = new Map<string, { root: string; workspaceId: string }>();
  const trackWorkspaceRoot = (workspaceId: string, root: string) => {
    const existing = knownWorkspaces.get(workspaceId);
    if (existing && existing.root === root) return;
    knownWorkspaces.set(workspaceId, { root, workspaceId });
    void fileWatcher.syncWorkspace({ root, workspace: parseWorkspaceId(workspaceId) }).catch(() => {});
  };
  const trackWorkspace = (workspaceId: string, workspaceDirectory: string) => {
    void findRootAsync(workspaceDirectory)
      .then((root) => trackWorkspaceRoot(workspaceId, root))
      .catch(() => {});
  };
  const stopFileWatchSync = onProgressFileChanged((_dir, event) => {
    if (event?.type === "ticket.add" || event?.type === "ticket.update" || event?.type === "run.finish" || event?.type === "run.start") {
      for (const entry of knownWorkspaces.values()) {
        if (!event.ws || event.ws === entry.workspaceId) {
          void fileWatcher.syncWorkspace({ root: entry.root, workspace: parseWorkspaceId(entry.workspaceId) }).catch(() => {});
        }
      }
    }
  });

  // RPCs
  server.handle(getDashboard, (input, context) => {
    trackWorkspace(input.workspaceId, input.workspaceDirectory);
    return handleGetDashboard(input, context, answers);
  });
  server.handle(subscribeDashboard, (input, context) => {
    trackWorkspace(input.workspaceId, input.workspaceDirectory);
    return handleSubscribeDashboard(input, context, watcher, answers);
  });
  server.handle(getAttention, handleGetAttention);
  server.handle(subscribeAttention, (input, context) =>
    handleSubscribeAttention(input, context, watcher, trackWorkspaceRoot),
  );
  server.handle(getAllRuns, handleGetAllRuns);
  server.handle(subscribeAllRuns, (input, context) => handleSubscribeAllRuns(input, context, watcher));
  server.handle(mutateDashboard, handleMutateDashboard);
  server.handle(getHttpIngestStatus, () => httpIngest.status());

  server.handle(sendAnswer, async ({ answer, ...target }, { paseo }) => ({ result: await answers.send(paseo, target, answer) }));
  const stopTurnAfter = server.addHook("agent.turn.after", ({ agent, outcome }) => answers.turnEnded(agent.id, outcome.kind));
  const stopArchiveAfter = server.addHook("agent.archive.after", ({ agent }) => answers.agentGone(agent.id));
  server.handle(getLauncherStatus, handleLauncherStatus);
  server.handle(installLauncher, handleInstallLauncher);
  server.handle(openDeliverable, handleOpenDeliverable);
  server.handle(canOpenOnHost, handleCanOpenOnHost);
  server.handle(previewDeliverable, handlePreviewDeliverable);
  server.handle(readDeliverablePiece, handleReadDeliverablePiece);
  server.handle(getSkillStatus, handleSkillStatus);
  server.handle(installSkill, handleInstallSkill);
  server.handle(readSkill, handleReadSkill);
  server.handle(listFolders, handleListFolders);
  server.handle(setHistoryFolder, handleSetHistoryFolder);
  server.handle(getToolsStatus, handleToolsStatus);
  server.handle(getWhatsNew, handleGetWhatsNew);
  server.handle(dismissWhatsNew, handleDismissWhatsNew);

  // Settles a new install before any panel opens. Opening one makes a
  // worktree folder, which would look like an earlier version's.
  void handleGetWhatsNew().catch(() => {});
  void repairSkill();
  const stopToolsAndEnv = attachProgressTools(server, { inbox, fileWatcher, httpIngest });
  server.registerSettings(displaySettings);
  const mirror = mirrorQuestionMode(server.registerSettings(questionSettings));

  return async () => {
    stopTurnAfter();
    stopArchiveAfter();
    stopToolsAndEnv();
    stopFileWatchSync();
    stopNotifications();
    stopNotifSettings();
    stopHttpSettings();
    mirror.stop();
    watcher.stop();
    inbox.stop();
    fileWatcher.stop();
    await httpIngest.stop();
  };
}
