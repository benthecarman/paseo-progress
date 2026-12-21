import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Platform } from "react-native";
import {
  ALL_RUNS_SCREEN_ID,
  AllRunsScreen,
  AllRunsSidebarFooterIcon,
  AllRunsSidebarItem,
} from "./client/all-runs-screen";
import { ProgressChatFooter } from "./client/chat-footer";
import { ProgressComposerPill } from "./client/composer-pill";
import { ProgressPanel } from "./client/panel";
import { contributePills, progressPanel } from "./client/pills";
import { QuestionSettings } from "./client/settings";
import { ProgressLanguageProvider } from "./client/language";
import { PdfPanel } from "./client/pdf";
import { ProgressWorkspaceBadge } from "./client/workspace-badge";
import { showsPdfs } from "./shared/attachments";
import { CHAT_ROW_KIND, CHAT_ROW_VERSION, chatRowSchema, transformChatRow } from "./client/chat-row";
import { ChatRowView } from "./client/chat-row-view";

const SETTINGS_ID = "settings";

export default function contribute(client: PluginClientContext) {
  const hasComposerPillItem = typeof client.addComposerPillItem === "function";
  const stopPills = contributePills(client, { registerPills: !hasComposerPillItem });
  const stopComposerPill = hasComposerPillItem
    ? client.addComposerPillItem({
        id: "progress-pill",
        title: "Progress",
        // Render to the right of Paseo's built-in diff stat pill on Paseo versions that support
        // composer pill ordering (ignored by older hosts, where web falls back to CSS order).
        order: 10,
        Component: (props) => (
          <ProgressLanguageProvider>
            <ProgressComposerPill {...props} />
          </ProgressLanguageProvider>
        ),
      } as Parameters<typeof client.addComposerPillItem>[0])
    : () => {};
  const panel = progressPanel();
  const stopPanel = client.addWorkspacePanel({
    id: panel.id,
    title: "Progress",
    icon: "ListChecks",
    locations: [panel.location],
    Component: (props) => (
      <ProgressLanguageProvider>
        <ProgressPanel {...props} openSettings={() => client.openSettings(SETTINGS_ID)} />
      </ProgressLanguageProvider>
    ),
  });
  const stopCommand = client.addCommandCenterItem({
    id: "open-progress",
    title: "Open Progress",
    icon: "ListChecks",
    keywords: ["dashboard", "tickets", "status", "questions"],
    context: "workspace",
    onSelect({ workspaceLayout, openPanel }) {
      if (workspaceLayout) {
        workspaceLayout.open({ panelId: panel.id }, { placement: { type: "explorer" } });
      } else {
        openPanel(panel.id, { location: panel.location });
      }
    },
  });

  const stopRunsScreen = client.addScreen({
    id: ALL_RUNS_SCREEN_ID,
    title: "Progress Runs",
    Component: (props) => (
      <ProgressLanguageProvider>
        <AllRunsScreen {...props} />
      </ProgressLanguageProvider>
    ),
  });

  const stopSidebarItem =
    typeof client.addSidebarFooterIcon === "function"
      ? client.addSidebarFooterIcon({
          id: "progress-runs",
          title: "Progress Runs",
          Component: (props) => (
            <ProgressLanguageProvider>
              <AllRunsSidebarFooterIcon {...props} />
            </ProgressLanguageProvider>
          ),
        })
      : client.addSidebarHeaderItem({
          id: "progress-runs",
          title: "Progress Runs",
          Component: (props) => (
            <ProgressLanguageProvider>
              <AllRunsSidebarItem {...props} />
            </ProgressLanguageProvider>
          ),
        });

  const stopRunsCommand = client.addCommandCenterItem({
    id: "open-all-progress-runs",
    title: "All Progress Runs",
    icon: "ListChecks",
    keywords: ["progress", "runs", "dashboard", "active", "eta"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: ALL_RUNS_SCREEN_ID });
    },
  });

  const stopChatFooter =
    typeof client.addChatFooterItem === "function"
      ? client.addChatFooterItem({
          id: "progress-chat-footer",
          Component: (props) => (
            <ProgressLanguageProvider>
              <ProgressChatFooter {...props} />
            </ProgressLanguageProvider>
          ),
        })
      : () => {};

  const stopWorkspaceBadge =
    typeof client.addWorkspaceRowBadgeItem === "function"
      ? client.addWorkspaceRowBadgeItem({
          id: "progress-workspace-badge",
          title: "Progress",
          icon: "ListChecks",
          Component: (props) => (
            <ProgressLanguageProvider>
              <ProgressWorkspaceBadge {...props} />
            </ProgressLanguageProvider>
          ),
        })
      : () => {};

  const stopPdf = showsPdfs(Platform.OS)
    ? client.addFilePanel({
        id: "pdf",
        title: "PDF",
        icon: "BookOpenText",
        files: { extensions: ["pdf"] },
        Component: (props) => (
          <ProgressLanguageProvider>
            <PdfPanel {...props} />
          </ProgressLanguageProvider>
        ),
      })
    : () => {};
  const stopSettings = client.addSettingsScreen({
    id: SETTINGS_ID,
    title: "Settings",
    icon: "Settings",
    Component: (props) => (
      <ProgressLanguageProvider>
        <QuestionSettings {...props} />
      </ProgressLanguageProvider>
    ),
  });
  const stopTransformer = client.addTimelineTransformer({ id: "tool-calls", query: { itemType: "tool_call" }, transform: transformChatRow });
  const stopRenderer = client.addTimelineRenderer({
    kind: CHAT_ROW_KIND,
    version: CHAT_ROW_VERSION,
    schema: chatRowSchema,
    Component: (props) => (
      <ProgressLanguageProvider>
        <ChatRowView {...props} />
      </ProgressLanguageProvider>
    ),
  });

  return () => {
    void stopTransformer();
    void stopRenderer();
    void stopPdf();
    void stopSettings();
    void stopWorkspaceBadge();
    void stopChatFooter();
    void stopRunsCommand();
    void stopSidebarItem();
    void stopRunsScreen();
    void stopPanel();
    void stopCommand();
    void stopComposerPill();
    stopPills();
  };
}
