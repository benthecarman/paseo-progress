// Watches the plugin state root and per-worktree state folders so external CLI
// writes (`paseo-progress`), inbox writes, and in-process mutations push to
// subscriptions immediately without per-workspace polling storms.
import { watch, type FSWatcher } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { onProgressFileChanged } from "./progress-file.ts";
import { stateRoot } from "./store.ts";

type Listener = (directory: string | null) => void;

const DEBOUNCE_MS = 60;

export class ProgressWatcher {
  private readonly listeners = new Set<Listener>();
  private readonly dirWatchers = new Map<string, FSWatcher>();
  private rootWatcher: FSWatcher | null = null;
  private stopInProcess: (() => void) | null = null;
  private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private stopped = false;
  private readonly baseRoot: string;

  constructor(home = homedir()) {
    this.baseRoot = stateRoot(home);
  }

  start(): void {
    if (this.stopInProcess) return;
    this.stopped = false;
    this.stopInProcess = onProgressFileChanged((directory) => {
      this.scheduleNotify(directory);
    });
    void this.ensureRootWatch();
  }

  private async ensureRootWatch(): Promise<void> {
    if (this.stopped || this.rootWatcher) return;
    try {
      await mkdir(this.baseRoot, { recursive: true });
      if (this.stopped) return;
      this.rootWatcher = watch(this.baseRoot, (_eventType, filename) => {
        if (this.stopped) return;
        const dir = filename ? join(this.baseRoot, String(filename)) : null;
        if (dir) this.watchDirectory(dir);
        this.scheduleNotify(dir);
      });
      this.rootWatcher.on("error", () => {
        this.rootWatcher?.close();
        this.rootWatcher = null;
      });
      const existing = await readdir(this.baseRoot, { withFileTypes: true }).catch(() => []);
      if (this.stopped) return;
      for (const entry of existing) {
        if (entry.isDirectory()) this.watchDirectory(join(this.baseRoot, entry.name));
      }
    } catch {
      // Root watch is best-effort; in-process notifications and periodic checks still run.
    }
  }

  watchDirectory(directory: string): void {
    if (this.stopped || this.dirWatchers.has(directory)) return;
    try {
      const watcher = watch(directory, () => {
        if (!this.stopped) this.scheduleNotify(directory);
      });
      watcher.on("error", () => {
        watcher.close();
        this.dirWatchers.delete(directory);
      });
      this.dirWatchers.set(directory, watcher);
    } catch {
      // Directory may not exist yet; root watcher will catch its creation.
    }
  }

  private scheduleNotify(directory: string | null): void {
    const key = directory ?? "*";
    const existing = this.debounceTimers.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.debounceTimers.delete(key);
      if (this.stopped) return;
      for (const listener of this.listeners) {
        try {
          listener(directory);
        } catch {}
      }
    }, DEBOUNCE_MS);
    this.debounceTimers.set(key, timer);
  }

  subscribe(listener: Listener): () => void {
    this.start();
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  stop(): void {
    this.stopped = true;
    this.stopInProcess?.();
    this.stopInProcess = null;
    this.rootWatcher?.close();
    this.rootWatcher = null;
    for (const watcher of this.dirWatchers.values()) watcher.close();
    this.dirWatchers.clear();
    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    this.debounceTimers.clear();
    this.listeners.clear();
  }
}
