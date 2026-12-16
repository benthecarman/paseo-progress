// Watches external status JSON/JSONL files attached to tickets via `watchFile`.
// Whenever a script updates its status file, the server ingests the latest state
// into the ticket automatically with zero agent tool calls.
import { watch, type FSWatcher } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { isSettled } from "../shared/dashboard.ts";
import { ingestProgressPayload, type ScriptProgressPayload } from "./ingest.ts";
import type { DashboardAt } from "./paths.ts";
import { readProgress } from "./progress-file.ts";

const POLL_MS = 3_000;
const MAX_STATUS_FILE_BYTES = 128 * 1024;

interface WatchedTarget {
  key: string;
  at: DashboardAt;
  ticketId: string;
  filePath: string;
  lastMtimeMs: number;
  lastContent: string;
  watcher: FSWatcher | null;
}

export class TicketFileWatcher {
  private readonly targets = new Map<string, WatchedTarget>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  async syncWorkspace(at: DashboardAt): Promise<void> {
    if (this.stopped) return;
    const { dashboard } = await readProgress(at);
    const activeKeys = new Set<string>();
    const finished = Boolean(dashboard.run?.finished);

    if (!finished) {
      for (const ticket of dashboard.tickets) {
        if (!ticket.watchFile || isSettled(ticket)) continue;
        const filePath = isAbsolute(ticket.watchFile) ? ticket.watchFile : resolve(at.root, ticket.watchFile);
        const key = `${at.root}::${at.workspace ?? ""}::${ticket.id}::${filePath}`;
        activeKeys.add(key);
        if (!this.targets.has(key)) {
          const target: WatchedTarget = {
            key,
            at,
            ticketId: ticket.id,
            filePath,
            lastMtimeMs: 0,
            lastContent: "",
            watcher: null,
          };
          this.targets.set(key, target);
          this.attachWatcher(target);
          void this.checkTarget(target);
        }
      }
    }

    // Remove watchers for settled/removed tickets in this workspace.
    const prefix = `${at.root}::${at.workspace ?? ""}::`;
    for (const [key, target] of this.targets) {
      if (key.startsWith(prefix) && !activeKeys.has(key)) {
        target.watcher?.close();
        this.targets.delete(key);
      }
    }

    this.updatePoller();
  }

  private attachWatcher(target: WatchedTarget): void {
    if (this.stopped || target.watcher) return;
    try {
      target.watcher = watch(dirname(target.filePath), (_event, filename) => {
        if (this.stopped) return;
        if (!filename || target.filePath.endsWith(String(filename))) {
          void this.checkTarget(target);
        }
      });
      target.watcher.on("error", () => {
        target.watcher?.close();
        target.watcher = null;
      });
    } catch {
      // Directory may not exist yet; poll timer checks periodically.
    }
  }

  private updatePoller(): void {
    if (this.targets.size === 0 && this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    } else if (this.targets.size > 0 && !this.pollTimer && !this.stopped) {
      this.pollTimer = setInterval(() => {
        if (this.stopped) return;
        for (const target of this.targets.values()) void this.checkTarget(target);
      }, POLL_MS);
    }
  }

  async checkTarget(target: WatchedTarget): Promise<void> {
    if (this.stopped) return;
    const info = await stat(target.filePath).catch(() => null);
    if (!info || !info.isFile() || info.size === 0 || info.size > MAX_STATUS_FILE_BYTES) return;
    if (info.mtimeMs === target.lastMtimeMs) return;
    const raw = await readFile(target.filePath, "utf8").catch(() => null);
    if (raw === null) return;
    target.lastMtimeMs = info.mtimeMs;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === target.lastContent) return;
    target.lastContent = trimmed;

    // Support both single JSON object and JSONL (take the last non-empty line).
    let parsed: Record<string, unknown> | null = null;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) parsed = obj as Record<string, unknown>;
    } catch {
      const lines = trimmed.split("\n").reverse();
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            parsed = obj as Record<string, unknown>;
            break;
          }
        } catch {}
      }
    }
    if (!parsed) return;

    const payload: ScriptProgressPayload = {
      ...(parsed as ScriptProgressPayload),
      ticket: target.ticketId,
      ...(parsed.progress === undefined && (typeof parsed.percent === "number" || typeof parsed.percent === "string")
        ? { progress: parsed.percent }
        : {}),
    };
    await ingestProgressPayload(target.at, payload).catch(() => {});
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const target of this.targets.values()) target.watcher?.close();
    this.targets.clear();
  }
}
