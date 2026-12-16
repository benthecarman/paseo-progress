import { existsSync } from "node:fs";
import { access } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { parseWorkspaceId, type WorkspaceId } from "../shared/workspace.ts";

// Whether a path from relative(root, target) leaves the root. "..notes" is a
// name inside it, not a step out.
export function outside(inside: string): boolean {
  return inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside);
}

// Whether a path from relative(root, target) is in a .git folder, a nested
// checkout's included. Windows writes either separator, and Windows and macOS
// match names in any case.
export function inGitFolder(inside: string): boolean {
  return inside.split(/[\\/]/).some((name) => name.toLowerCase() === ".git");
}

// A `.git` entry: a folder in a checkout, a file in a linked worktree.
export function hasGitEntry(directory: string): boolean {
  return existsSync(join(directory, ".git"));
}

async function hasGitEntryAsync(directory: string): Promise<boolean> {
  try {
    await access(join(directory, ".git"));
    return true;
  } catch {
    return false;
  }
}

const ROOT_CACHE_TTL_MS = 30_000;
const ROOT_CACHE_MAX = 500;
const rootCache = new Map<string, { root: string; expiresAt: number }>();

function readCachedRoot(resolved: string): string | null {
  const hit = rootCache.get(resolved);
  if (!hit) return null;
  if (Date.now() < hit.expiresAt) return hit.root;
  rootCache.delete(resolved);
  return null;
}

function writeCachedRoot(resolved: string, root: string): string {
  if (rootCache.size >= ROOT_CACHE_MAX) {
    const first = rootCache.keys().next().value;
    if (first !== undefined) rootCache.delete(first);
  }
  rootCache.set(resolved, { root, expiresAt: Date.now() + ROOT_CACHE_TTL_MS });
  return root;
}

export function clearRootCache(): void {
  rootCache.clear();
}

// The worktree root is the nearest directory with a `.git` entry. Outside git,
// use the directory. The command and the panel both start from here, so a
// Paseo project set at a subfolder of the repo still reads the file the agent
// writes.
export function findRoot(cwd: string): string {
  const start = resolve(cwd);
  let directory = start;
  while (true) {
    if (hasGitEntry(directory)) return directory;
    const parent = dirname(directory);
    if (parent === directory) return start;
    directory = parent;
  }
}

// Non-blocking, TTL-cached variant for high-frequency daemon RPCs and subscriptions.
export async function findRootAsync(cwd: string): Promise<string> {
  const start = resolve(cwd);
  const cached = readCachedRoot(start);
  if (cached !== null) return cached;
  let directory = start;
  while (true) {
    if (await hasGitEntryAsync(directory)) return writeCachedRoot(start, directory);
    const parent = dirname(directory);
    if (parent === directory) return writeCachedRoot(start, start);
    directory = parent;
  }
}

// The worktree a command records progress for. Claude Code gives an isolated
// subagent its own checkout at .claude/worktrees/<name>, in the repo's main
// checkout unless a WorktreeCreate hook moves it. The user watches the
// dashboard of the Paseo agent's workspace, which Paseo names in
// PASEO_AGENT_CWD, so progress from a subagent's checkout goes there.
export function progressRoot(cwd: string, agentCwd: string | undefined): string {
  const root = findRoot(cwd);
  const folder = dirname(root);
  const subagentCheckout = basename(folder) === "worktrees" && basename(dirname(folder)) === ".claude";
  return agentCwd && subagentCheckout ? findRoot(agentCwd) : root;
}

export interface DashboardAt {
  root: string;
  workspace: WorkspaceId | null;
}

export function panelDashboardAt(input: { workspaceId: string; workspaceDirectory: string }): DashboardAt {
  return { root: findRoot(input.workspaceDirectory), workspace: parseWorkspaceId(input.workspaceId) };
}

export async function panelDashboardAtAsync(input: { workspaceId: string; workspaceDirectory: string }): Promise<DashboardAt> {
  return { root: await findRootAsync(input.workspaceDirectory), workspace: parseWorkspaceId(input.workspaceId) };
}
