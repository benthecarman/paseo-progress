import type {
  PluginButtonContentProps,
  PluginButtonIconProps,
  PluginButtonRegistration,
  PluginClientContext,
  PluginSubscriptionHandle,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import React, { useEffect, useSyncExternalStore } from "react";
import { AppState, Platform } from "react-native";
import { type AttentionResult, getAttention, subscribeAttention } from "../shared/rpc";
import { applyAttentionUpdates, clearAttentionStore, setAttentionReport } from "./attention-store";
import { isIdle, type Pill, pillFor, runsElsewhere } from "./pill-state";
import { observeDirectory, type PaseoAgentUpdate, type PaseoWorkspaceUpdate } from "./directory";
import { isPanelShowing, onPanelVisibility } from "./panel-visibility";
import { IconSwap } from "./motion";
import { Spinner } from "./spinner";
import { messagesFor, resolveLocale } from "./i18n";
import { ProgressLanguageProvider, useProgressLanguage } from "./language";
import { AttentionPopover } from "./pill-popover";

export const PILL_POLL_MS = 5_000;
// A worktree with nothing going on (no file, or a closed run with nothing
// waiting) is checked on every 6th poll, 30 seconds. Its agents' updates
// still trigger a check, at most once a poll interval.
export const IDLE_POLL_EVERY = 6;

export function progressPanel(): { id: "progress"; location: "explorer" } {
  return { id: "progress", location: "explorer" };
}

type Workspace = { id: string; workspaceDirectory?: string; projectRootPath: string; status?: string };

function directoryOf(workspace: Workspace): string {
  return workspace.workspaceDirectory ?? workspace.projectRootPath;
}

type PageVisibility = {
  visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
};

// Calls back with whether the app is in front, now and on every change.
function watchForeground(onChange: (foreground: boolean) => void): () => void {
  if (Platform.OS === "web") {
    const doc = (globalThis as { document?: PageVisibility }).document;
    if (!doc) return () => {};
    const report = () => onChange(doc.visibilityState === "visible");
    doc.addEventListener("visibilitychange", report);
    report();
    return () => doc.removeEventListener("visibilitychange", report);
  }
  if (!AppState?.isAvailable) return () => {};
  const subscription = AppState.addEventListener("change", (state) => onChange(state === "active"));
  onChange(AppState.currentState === "active");
  return () => subscription.remove();
}

// A pill above the message box for every agent whose workspace has something
// to show; pill-state.ts decides what. Questions or something stuck open a
// popover with the questions, their Copy buttons and a way into the panel.
// The other pills open the panel. Paseo can't open a panel without switching
// to its workspace, so the pill is a way in rather than opening the panel on
// its own.
export function contributePills(client: PluginClientContext, options?: { registerPills?: boolean }) {
  const registerPills = options?.registerPills ?? true;
  const workspaces = new Map<string, string>();
  // The last report per workspace; pillFor turns it into what the pill shows.
  const reports = new Map<string, AttentionResult>();
  const running = new Set<string>();
  // Agents Paseo shows running, in any workspace.
  const runningAgents = new Set<string>();
  let locale = resolveLocale("system");
  // Only web can tell when a panel is out of sight (see panel-visibility.ts).
  const web = Platform.OS === "web";
  const pillOf = (workspaceId: string) =>
    pillFor(
      reports.get(workspaceId),
      { panelShowing: web && isPanelShowing(workspaceId), running: running.has(workspaceId) || runsElsewhere(reports.get(workspaceId), runningAgents) },
      messagesFor(locale),
    );
  const listeners = new Set<() => void>();
  const pills = new Map<string, { workspaceId: string; label: string; title: string; mode: Pill["mode"]; pill: PluginButtonRegistration }>();
  const pending = new Set<string>();
  // Polls left before an idle workspace is checked again, and when each was last checked.
  const idleWait = new Map<string, number>();
  const checkedAt = new Map<string, number>();
  let agents: Array<{ id: string; workspaceId?: string | null; status?: string }> = [];
  let stopped = false;
  let foreground = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let etaTickTimer: ReturnType<typeof setInterval> | undefined;
  let subHandle: PluginSubscriptionHandle | null = null;
  let subKey = "";
  let usePollingFallback = typeof client.subscribe !== "function";

  // The rule doesn't count <LocalizedPillIcon />, which closes over this scope, as a use of it.
  // oxlint-disable-next-line unicorn/consistent-function-scoping
  function PillIcon(props: PluginButtonIconProps) {
    return (
      <ProgressLanguageProvider>
        <LocalizedPillIcon {...props} />
      </ProgressLanguageProvider>
    );
  }

  function LocalizedPillIcon(props: PluginButtonIconProps) {
    const language = useProgressLanguage();
    useEffect(() => {
      if (stopped || locale === language.locale) return;
      locale = language.locale;
      publish();
    }, [language.locale]);
    const icon = useSyncExternalStore(
      (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      () => pillOf(props.workspaceId)?.icon ?? "checklist",
    );
    return (
      <IconSwap swapKey={icon} size={props.size}>
        {icon === "stuck" ? (
          <Icon name="OctagonAlert" size={props.size} color={props.theme.colors.statusDanger} />
        ) : icon === "questions" ? (
          <Icon name="MessageCircleQuestion" size={props.size} color={props.color} />
        ) : icon === "working" ? (
          <Spinner color={props.color} size={props.size} />
        ) : (
          <Icon name="ListChecks" size={props.size} color={props.color} />
        )}
      </IconSwap>
    );
  }

  const panel = progressPanel();
  const openPanel = (workspaceId: string) => {
    if (typeof client.workspaceLayout === "function") {
      try {
        client.workspaceLayout(workspaceId).open({ panelId: panel.id }, { placement: { type: "explorer" } });
        return;
      } catch {}
    }
    client.openPanel(panel.id, { workspaceId, location: panel.location });
  };

  const buttonFor = (workspaceId: string, mode: Pill["mode"], label: string) =>
    mode === "attention"
      ? { title: messagesFor(locale).needsYou, icon: PillIcon, label, behavior: { kind: "popover" as const, Content: PillContent } }
      : { title: messagesFor(locale).openProgress, icon: PillIcon, label, behavior: { kind: "action" as const, onPress: () => openPanel(workspaceId) } };

  function PillContent(props: PluginButtonContentProps) {
    return (
      <ProgressLanguageProvider>
        <AttentionPopover {...props} openPanel={() => openPanel(props.workspaceId)} />
      </ProgressLanguageProvider>
    );
  }

  const publish = () => {
    if (stopped || !registerPills) return;
    const seen = new Set<string>();
    for (const agent of agents) {
      const workspaceId = agent.workspaceId;
      if (!workspaceId) continue;
      const wanted = pillOf(workspaceId);
      if (!wanted) continue;
      const { mode, label } = wanted;
      const title = mode === "attention" ? messagesFor(locale).needsYou : messagesFor(locale).openProgress;
      seen.add(agent.id);
      const existing = pills.get(agent.id);
      if (existing && existing.workspaceId !== workspaceId) {
        existing.pill.remove();
        pills.delete(agent.id);
      }
      const entry = pills.get(agent.id);
      if (!entry) {
        const pill = client.addComposerPill({
          id: "progress-attention",
          workspaceId,
          agentId: agent.id,
          order: 10,
          button: buttonFor(workspaceId, mode, label),
        } as Parameters<typeof client.addComposerPill>[0]);
        pills.set(agent.id, { workspaceId, title, label, mode, pill });
      } else if (entry.mode !== mode) {
        entry.pill.update(buttonFor(workspaceId, mode, label));
        Object.assign(entry, { mode, label, title });
      } else if (entry.label !== label || entry.title !== title) {
        entry.pill.update({ label, title });
        Object.assign(entry, { label, title });
      }
    }
    for (const [agentId, entry] of pills) {
      if (!seen.has(agentId)) {
        entry.pill.remove();
        pills.delete(agentId);
      }
    }
  };

  const redrawIcons = () => {
    for (const listener of listeners) listener();
  };
  const setReport = (workspaceId: string, next: AttentionResult | undefined) => {
    if (next) reports.set(workspaceId, next);
    else reports.delete(workspaceId);
    setAttentionReport(workspaceId, next);
    redrawIcons();
  };
  const setRunning = (workspace: Workspace) => {
    const isRunning = workspace.status === "running";
    if (running.has(workspace.id) === isRunning) return;
    if (isRunning) running.add(workspace.id);
    else running.delete(workspace.id);
    redrawIcons();
  };

  const setRunningAgents = () => {
    const next = agents.flatMap((agent) => (agent.status === "running" ? [agent.id] : []));
    if (next.length === runningAgents.size && next.every((id) => runningAgents.has(id))) return;
    runningAgents.clear();
    for (const id of next) runningAgents.add(id);
    redrawIcons();
  };

  const watchedList = () => {
    const ids = new Set<string>();
    for (const agent of agents) {
      if (agent.workspaceId && workspaces.has(agent.workspaceId)) ids.add(agent.workspaceId);
    }
    for (const id of workspaces.keys()) ids.add(id);
    return [...ids]
      .sort()
      .map((workspaceId) => ({ workspaceId, workspaceDirectory: workspaces.get(workspaceId)! }))
      .filter((entry) => Boolean(entry.workspaceDirectory));
  };

  // Single push subscription for all workspaces; tears down while backgrounded.
  const syncSubscription = () => {
    if (stopped || usePollingFallback) return;
    if (!foreground) {
      subHandle?.();
      subHandle = null;
      subKey = "";
      return;
    }
    const list = watchedList();
    const key = list.map((w) => `${w.workspaceId}:${w.workspaceDirectory}`).join("|");
    if (key === subKey) return;
    subKey = key;
    subHandle?.();
    subHandle = null;
    if (list.length === 0) return;
    subHandle = client.subscribe(
      subscribeAttention,
      { workspaces: list },
      (event) => {
        if (stopped) return;
        for (const [workspaceId, result] of Object.entries(event.updates)) {
          reports.set(workspaceId, result);
        }
        applyAttentionUpdates(event.updates);
        redrawIcons();
        publish();
      },
      {
        onClosed: (closed) => {
          if (stopped) return;
          if (closed.error) {
            usePollingFallback = true;
            subHandle = null;
            subKey = "";
            if (!timer) timer = setTimeout(sync, PILL_POLL_MS);
          }
        },
      },
    );
  };

  // Only used when `client.subscribe` is absent (older hosts or unit test mocks).
  const refresh = async (workspaceId: string) => {
    const directory = workspaces.get(workspaceId);
    if (stopped || !foreground || !directory || pending.has(workspaceId)) return;
    pending.add(workspaceId);
    checkedAt.set(workspaceId, Date.now());
    try {
      const result = await client.rpc(getAttention, { workspaceId, workspaceDirectory: directory });
      if (stopped || workspaces.get(workspaceId) !== directory) return;
      setReport(workspaceId, result);
      if (isIdle(result)) idleWait.set(workspaceId, IDLE_POLL_EVERY - 1);
      else idleWait.delete(workspaceId);
      publish();
    } catch {
      /* Try again on the next poll. */
    } finally {
      pending.delete(workspaceId);
    }
  };
  const watched = () => new Set(agents.flatMap((agent) => (agent.workspaceId && workspaces.has(agent.workspaceId) ? [agent.workspaceId] : [])));
  const due = (workspaceId: string) => {
    const wait = idleWait.get(workspaceId);
    if (!wait) return true;
    idleWait.set(workspaceId, wait - 1);
    return false;
  };
  const nudge = (workspaceId: string) => {
    if (!usePollingFallback) return;
    if (Date.now() - (checkedAt.get(workspaceId) ?? 0) >= PILL_POLL_MS) void refresh(workspaceId);
  };
  const sync = () => {
    if (!usePollingFallback || stopped) return;
    for (const workspaceId of [...watched()].filter(due)) void refresh(workspaceId);
    if (!stopped) timer = setTimeout(sync, PILL_POLL_MS);
  };
  const forget = (workspaceId: string) => {
    workspaces.delete(workspaceId);
    idleWait.delete(workspaceId);
    checkedAt.delete(workspaceId);
    running.delete(workspaceId);
    setReport(workspaceId, undefined);
  };

  const stopWorkspaces = observeDirectory({
    list: (options) => client.paseo.workspaces.list(options),
    select: (message) => (message.type === "workspace_update" ? message.payload : undefined),
    snapshot: (entries) => {
      const next = new Map((entries as Workspace[]).map((workspace) => [workspace.id, directoryOf(workspace)]));
      for (const id of Array.from(workspaces.keys())) if (!next.has(id)) forget(id);
      for (const workspace of entries as Workspace[]) setRunning(workspace);
      const hasAgent = new Set(agents.map((agent) => agent.workspaceId));
      for (const [id, directory] of next) {
        if (workspaces.get(id) !== directory) {
          workspaces.set(id, directory);
          if (usePollingFallback && hasAgent.has(id)) void refresh(id);
        }
      }
      syncSubscription();
      publish();
    },
    update: (update: PaseoWorkspaceUpdate) => {
      if (update.kind === "remove") forget(update.id);
      else {
        setRunning(update.workspace as Workspace);
        const directory = directoryOf(update.workspace as Workspace);
        if (workspaces.get(update.workspace.id) !== directory) {
          workspaces.set(update.workspace.id, directory);
          if (usePollingFallback && agents.some((agent) => agent.workspaceId === update.workspace.id)) void refresh(update.workspace.id);
        }
      }
      syncSubscription();
      publish();
    },
  });
  const stopAgents = observeDirectory({
    list: (options) => client.paseo.agents.list({ ...options, filter: { includeArchived: false } }),
    select: (message) => (message.type === "agent_update" ? message.payload : undefined),
    snapshot: (entries) => {
      agents = entries.map(({ agent }) => agent);
      setRunningAgents();
      if (usePollingFallback) {
        for (const id of watched()) if (!reports.has(id)) void refresh(id);
      }
      syncSubscription();
      publish();
    },
    update: (update: PaseoAgentUpdate) => {
      const id = update.kind === "remove" ? update.agentId : update.agent.id;
      agents = agents.filter((agent) => agent.id !== id);
      if (update.kind !== "remove") {
        agents.push(update.agent);
        if (update.agent.workspaceId && workspaces.has(update.agent.workspaceId)) nudge(update.agent.workspaceId);
      }
      setRunningAgents();
      syncSubscription();
      publish();
    },
  });
  const stopVisibility = onPanelVisibility(() => {
    redrawIcons();
    publish();
  });
  const stopForeground = watchForeground((next) => {
    const returning = next && !foreground;
    foreground = next;
    syncSubscription();
    if (returning && usePollingFallback) for (const workspaceId of watched()) void refresh(workspaceId);
  });
  if (usePollingFallback) timer = setTimeout(sync, PILL_POLL_MS);
  etaTickTimer = setInterval(() => {
    if (!stopped && foreground) publish();
  }, 30_000);

  return () => {
    stopped = true;
    subHandle?.();
    subHandle = null;
    stopWorkspaces();
    stopAgents();
    stopVisibility();
    stopForeground();
    if (timer) clearTimeout(timer);
    if (etaTickTimer) clearInterval(etaTickTimer);
    for (const { pill } of pills.values()) pill.remove();
    pills.clear();
    listeners.clear();
    clearAttentionStore();
  };
}
