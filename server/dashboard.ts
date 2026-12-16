import type { PluginHandlerContext, PluginSubscriptionContext } from "@getpaseo/plugin/server";
import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { basename } from "node:path";
import { hasTicketsAndAllSettled, type Dashboard, workingAgentIds } from "../shared/dashboard.ts";
import type { AttentionProgress, AttentionResult, DashboardResult, RunState, RunSummary } from "../shared/rpc.ts";
import { type GivenAnswers, withAnswers } from "./answers.ts";
import { appendProgress, outsideDirectoryAsync, readProgress } from "./progress-file.ts";
import { findRootAsync, panelDashboardAtAsync } from "./paths.ts";
import { historyFolder, inGitRepo, listFolders, saveRunCopy, setHistoryFolder, stateRoot } from "./store.ts";
import type { ProgressWatcher } from "./watcher.ts";

const versions = new WeakMap<Dashboard, { key: string; version: string }>();

async function buildDashboardResult(
  input: { workspaceId: string; workspaceDirectory: string },
  answers?: GivenAnswers,
): Promise<DashboardResult> {
  const at = await panelDashboardAtAsync(input);
  const { file, ...result } = await readProgress(at);
  const savedTo = await historyFolder(at.root);
  const inRepo = await inGitRepo(at.root);
  const answered = withAnswers(result.dashboard, at, answers);
  const key = JSON.stringify([file, savedTo, inRepo, answered.key]);
  let cached = versions.get(result.dashboard);
  if (!cached || cached.key !== key) {
    cached = {
      key,
      version: createHash("sha1")
        .update(JSON.stringify(result) + key)
        .digest("base64url"),
    };
    versions.set(result.dashboard, cached);
  }
  const { version } = cached;
  return { ...result, dashboard: answered.dashboard, file, savedTo, inRepo, root: at.root, version };
}

// The panel can still poll with `since` for compatibility; subscriptions push directly.
export async function handleGetDashboard(
  input: { workspaceId: string; workspaceDirectory: string; since?: string },
  _context: PluginHandlerContext,
  answers?: GivenAnswers,
): Promise<DashboardResult | { unchanged: true; version: string }> {
  const full = await buildDashboardResult(input, answers);
  return input.since === full.version ? { unchanged: true, version: full.version } : full;
}

function summarizeProgress(dashboard: Dashboard): AttentionProgress | undefined {
  if (!dashboard.run && dashboard.tickets.length === 0 && !dashboard.ticker) return undefined;
  const counted = dashboard.tickets.filter((ticket) => ticket.status !== "skipped");
  const doneCount = counted.filter((ticket) => ticket.status === "done").length;
  const active =
    dashboard.tickets.find((ticket) => ticket.status === "working" && ticket.progress) ??
    dashboard.tickets.find((ticket) => ticket.status === "working") ??
    dashboard.tickets.find((ticket) => ticket.progress);
  const percent = active?.progress?.percent ?? (counted.length > 0 ? dashboard.progress.percent : undefined);
  return {
    ...(percent !== undefined ? { percent } : {}),
    ...(active?.progress?.eta ? { eta: active.progress.eta } : {}),
    ...(active?.progress?.detail ? { detail: active.progress.detail } : {}),
    ...(active ? { ticketId: active.id, ticketTitle: active.title } : {}),
    ...(dashboard.ticker ? { ticker: dashboard.ticker.text } : {}),
    ...(active?.metrics ? { metrics: active.metrics } : {}),
    doneCount,
    totalCount: counted.length,
  };
}

export function attentionFromDashboard(configured: boolean, dashboard: Dashboard): AttentionResult {
  const progress = summarizeProgress(dashboard);
  return {
    configured,
    questions: dashboard.questions.open.length,
    stuck: dashboard.stuck.length,
    run: runState(dashboard),
    agents: workingAgentIds(dashboard.tickets),
    ...(dashboard.run?.title ? { title: dashboard.run.title } : {}),
    ...(dashboard.updatedAt ? { updatedAt: dashboard.updatedAt } : {}),
    ...(progress ? { progress } : {}),
  };
}

// Just what a message-box pill / chat footer / badge needs.
export async function handleGetAttention(input: { workspaceId: string; workspaceDirectory: string }, _context: PluginHandlerContext): Promise<AttentionResult> {
  const { configured, dashboard } = await readProgress(await panelDashboardAtAsync(input));
  return attentionFromDashboard(configured, dashboard);
}

// Push-based dashboard subscription: emits immediately, on file/store changes, and every
// 30s as a safety net for time-based stale/overdue transitions.
const STALE_CHECK_MS = 30_000;

export async function handleSubscribeDashboard(
  input: { workspaceId: string; workspaceDirectory: string },
  context: PluginSubscriptionContext<DashboardResult>,
  watcher: ProgressWatcher,
  answers?: GivenAnswers,
) {
  const at = await panelDashboardAtAsync(input);
  const storeDir = await outsideDirectoryAsync(at.root);
  watcher.watchDirectory(storeDir);
  let lastVersion: string | null = null;
  let running = false;
  let dirty = false;

  const emit = async () => {
    if (context.signal.aborted) return;
    if (running) {
      dirty = true;
      return;
    }
    running = true;
    try {
      do {
        dirty = false;
        const result = await buildDashboardResult(input, answers);
        if (context.signal.aborted) return;
        if (result.version !== lastVersion) {
          lastVersion = result.version;
          await context.push(result);
        }
      } while (dirty && !context.signal.aborted);
    } catch {
      // Transient read error; next change or timer retries.
    } finally {
      running = false;
    }
  };

  const unsub = watcher.subscribe((changedDir) => {
    if (changedDir === null || changedDir === storeDir) void emit();
  });
  const timer = setInterval(() => void emit(), STALE_CHECK_MS);
  await emit();

  return () => {
    unsub();
    clearInterval(timer);
  };
}

// Single batched push subscription for all watched workspaces on a host, replacing
// dozens of parallel `progress.attention` RPC polls.
export async function handleSubscribeAttention(
  input: { workspaces: Array<{ workspaceId: string; workspaceDirectory: string }> },
  context: PluginSubscriptionContext<{ updates: Record<string, AttentionResult> }>,
  watcher: ProgressWatcher,
  onConfigured?: (workspaceId: string, root: string) => void,
) {
  const existingAtStart = await existingStateFolders();
  const entries = await Promise.all(
    input.workspaces.map(async (ws) => {
      const at = await panelDashboardAtAsync(ws);
      const storeDir = await outsideDirectoryAsync(at.root);
      if (!existingAtStart || existingAtStart.has(basename(storeDir))) {
        watcher.watchDirectory(storeDir);
      }
      return { workspaceId: ws.workspaceId, at, storeDir };
    }),
  );

  const byDir = new Map<string, typeof entries>();
  for (const entry of entries) {
    const list = byDir.get(entry.storeDir) ?? [];
    list.push(entry);
    byDir.set(entry.storeDir, list);
  }

  const lastSerialized = new Map<string, string>();
  const pendingDirs = new Set<string | null>();
  let flushing = false;

  const flush = async () => {
    if (flushing || context.signal.aborted) return;
    flushing = true;
    try {
      while (pendingDirs.size > 0 && !context.signal.aborted) {
        const batch = [...pendingDirs];
        pendingDirs.clear();
        const targets = batch.includes(null) ? entries : batch.flatMap((dir) => (dir ? (byDir.get(dir) ?? []) : []));
        const updates: Record<string, AttentionResult> = {};
        const existingDirs = await existingStateFolders();
        await Promise.all(
          targets.map(async (target) => {
            if (context.signal.aborted) return;
            try {
              const result =
                existingDirs && !existingDirs.has(basename(target.storeDir))
                  ? { configured: false, questions: 0, stuck: 0, run: "closed" as const, agents: [] }
                  : await readProgress(target.at).then(({ configured, dashboard }) => {
                      if (configured) {
                        watcher.watchDirectory(target.storeDir);
                        onConfigured?.(target.workspaceId, target.at.root);
                      }
                      return attentionFromDashboard(configured, dashboard);
                    });
              const serialized = JSON.stringify(result);
              if (lastSerialized.get(target.workspaceId) !== serialized) {
                lastSerialized.set(target.workspaceId, serialized);
                updates[target.workspaceId] = result;
              }
            } catch {
              // Skip unreadable workspace; next refresh retries.
            }
          }),
        );
        if (Object.keys(updates).length > 0 && !context.signal.aborted) {
          await context.push({ updates });
        }
      }
    } finally {
      flushing = false;
    }
  };

  const enqueue = (dir: string | null) => {
    if (context.signal.aborted) return;
    if (dir !== null && !byDir.has(dir)) return;
    pendingDirs.add(dir);
    void flush();
  };

  const unsub = watcher.subscribe((dir) => enqueue(dir));
  const timer = setInterval(() => enqueue(null), STALE_CHECK_MS);
  pendingDirs.add(null);
  await flush();

  return () => {
    unsub();
    clearInterval(timer);
  };
}

async function existingStateFolders(): Promise<Set<string> | null> {
  try {
    return new Set(await readdir(stateRoot()));
  } catch {
    return null;
  }
}

type ListedWorkspace = {
  id: string;
  name?: string | null;
  title?: string | null;
  workspaceDirectory?: string;
  projectRootPath?: string;
  projectDisplayName?: string;
  projectCustomName?: string | null;
  archivingAt?: string | null;
};

type WorkspacePage = {
  entries: ListedWorkspace[];
  pageInfo?: { hasMore?: boolean; nextCursor?: string | null };
};

async function listActiveWorkspaces(paseo: PluginHandlerContext["paseo"]): Promise<ListedWorkspace[]> {
  const first = (await paseo.workspaces.list({ page: { limit: 200 } })) as unknown as WorkspacePage | ListedWorkspace[];
  if (Array.isArray(first)) return first.filter((ws) => !ws.archivingAt);
  const entries = [...(first?.entries ?? [])];
  let page: WorkspacePage = first;
  let guard = 0;
  while (page?.pageInfo?.hasMore && page.pageInfo.nextCursor && guard++ < 50) {
    page = (await paseo.workspaces.list({ page: { cursor: page.pageInfo.nextCursor, limit: 200 } })) as unknown as WorkspacePage;
    if (page?.entries?.length) entries.push(...page.entries);
    else break;
  }
  return entries.filter((ws) => !ws.archivingAt);
}

const inFlightAllRuns = new Map<boolean, Promise<RunSummary[]>>();

function collectAllRunsCoalesced(paseo: PluginHandlerContext["paseo"], includeFinished: boolean): Promise<RunSummary[]> {
  const existing = inFlightAllRuns.get(includeFinished);
  if (existing) return existing;
  const promise = collectAllRuns(paseo, includeFinished).finally(() => {
    if (inFlightAllRuns.get(includeFinished) === promise) inFlightAllRuns.delete(includeFinished);
  });
  inFlightAllRuns.set(includeFinished, promise);
  return promise;
}

async function collectAllRuns(paseo: PluginHandlerContext["paseo"], includeFinished: boolean): Promise<RunSummary[]> {
  const [listed, existingDirs] = await Promise.all([listActiveWorkspaces(paseo), existingStateFolders()]);
  const maybeRuns = await Promise.all(
    listed.map(async (ws): Promise<RunSummary | null> => {
      const directory = ws.workspaceDirectory ?? ws.projectRootPath;
      if (!directory) return null;
      try {
        const at = await panelDashboardAtAsync({ workspaceId: ws.id, workspaceDirectory: directory });
        if (existingDirs) {
          const storeDir = await outsideDirectoryAsync(at.root);
          if (!existingDirs.has(basename(storeDir))) return null;
        }
        const { configured, dashboard } = await readProgress(at);
        if (!configured || (!dashboard.run && dashboard.tickets.length === 0)) return null;
        const state = runState(dashboard);
        if (!includeFinished && state === "closed" && dashboard.questions.open.length === 0 && dashboard.stuck.length === 0) return null;
        const summary = summarizeProgress(dashboard);
        return {
          workspaceId: ws.id,
          workspaceName: ws.title || ws.name || directory.split(/[\\/]/).pop() || ws.id,
          workspaceDirectory: directory,
          projectName: ws.projectCustomName || ws.projectDisplayName || undefined,
          title: dashboard.run?.title ?? "Progress",
          subtitle: dashboard.run?.subtitle,
          run: state,
          startedAt: dashboard.run?.startedAt,
          updatedAt: dashboard.updatedAt,
          finishedOutcome: dashboard.run?.finished?.outcome,
          questions: dashboard.questions.open.length,
          stuck: dashboard.stuck.length,
          percent: summary?.percent ?? dashboard.progress.percent,
          doneCount: summary?.doneCount ?? 0,
          totalCount: summary?.totalCount ?? 0,
          eta: summary?.eta,
          detail: summary?.detail,
          ticker: dashboard.ticker?.text,
          metrics: summary?.metrics,
          agents: workingAgentIds(dashboard.tickets),
        };
      } catch {
        return null;
      }
    }),
  );
  const runs = maybeRuns.filter((run): run is RunSummary => run !== null);
  runs.sort((a, b) => {
    const aActive = a.run !== "closed" || a.questions > 0 || a.stuck > 0 ? 1 : 0;
    const bActive = b.run !== "closed" || b.questions > 0 || b.stuck > 0 ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    if ((a.stuck > 0) !== (b.stuck > 0)) return b.stuck - a.stuck;
    if ((a.questions > 0) !== (b.questions > 0)) return b.questions - a.questions;
    return Date.parse(b.updatedAt ?? b.startedAt ?? "0") - Date.parse(a.updatedAt ?? a.startedAt ?? "0");
  });
  return runs;
}

export async function handleGetAllRuns(input: { includeFinished?: boolean }, context: PluginHandlerContext): Promise<{ runs: RunSummary[] }> {
  return { runs: await collectAllRunsCoalesced(context.paseo, Boolean(input.includeFinished)) };
}

export async function handleSubscribeAllRuns(
  input: { includeFinished?: boolean },
  context: PluginSubscriptionContext<{ runs: RunSummary[] }>,
  watcher: ProgressWatcher,
) {
  let lastSerialized = "";
  let running = false;
  let dirty = false;

  const emit = async () => {
    if (context.signal.aborted) return;
    if (running) {
      dirty = true;
      return;
    }
    running = true;
    try {
      do {
        dirty = false;
        const runs = await collectAllRunsCoalesced(context.paseo, Boolean(input.includeFinished));
        if (context.signal.aborted) return;
        const serialized = JSON.stringify(runs);
        if (serialized !== lastSerialized) {
          lastSerialized = serialized;
          await context.push({ runs });
        }
      } while (dirty && !context.signal.aborted);
    } catch {
      // Retry on next change or timer.
    } finally {
      running = false;
    }
  };

  const unsub = watcher.subscribe(() => void emit());
  const timer = setInterval(() => void emit(), STALE_CHECK_MS);
  await emit();

  return () => {
    unsub();
    clearInterval(timer);
  };
}

// Direct UI mutations (finish run, clear stuck flag, mark ticket done/skipped/etc.)
export async function handleMutateDashboard(
  input:
    | { action: "finish"; workspaceId: string; workspaceDirectory: string; outcome: string }
    | { action: "clear_stuck"; workspaceId: string; workspaceDirectory: string; stuckId: string }
    | { action: "set_ticket_status"; workspaceId: string; workspaceDirectory: string; ticketId: string; status: "not_started" | "working" | "blocked" | "done" | "skipped" },
  _context: PluginHandlerContext,
): Promise<{ ok: boolean }> {
  const at = await panelDashboardAtAsync(input);
  await appendProgress(
    at,
    () => new Date(),
    () => {
      if (input.action === "finish") {
        return { event: { type: "run.finish", outcome: input.outcome }, result: undefined };
      }
      if (input.action === "clear_stuck") {
        return { event: { type: "stuck.clear", id: input.stuckId }, result: undefined };
      }
      return { event: { type: "ticket.update", id: input.ticketId, status: input.status }, result: undefined };
    },
    (run) => saveRunCopy(at.root, run),
  );
  return { ok: true };
}

function runState(dashboard: Dashboard): RunState {
  if (!dashboard.run || dashboard.run.finished) return "closed";
  return hasTicketsAndAllSettled(dashboard.tickets) ? "ticketsSettled" : "ticketsLeft";
}

export async function handleListFolders(input: { workspaceId: string; workspaceDirectory: string; folder: string }, _context: PluginHandlerContext) {
  return listFolders(await findRootAsync(input.workspaceDirectory), input.folder);
}

// Runs only when the user picks a folder, or stops saving, in the panel.
export async function handleSetHistoryFolder(
  input: { workspaceId: string; workspaceDirectory: string; folder: string | null },
  _context: PluginHandlerContext,
) {
  return { savedTo: await setHistoryFolder(await findRootAsync(input.workspaceDirectory), input.folder) };
}
