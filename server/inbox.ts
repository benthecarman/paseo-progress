// Zero-dependency JSONL inbox watcher. Scripts can append simple JSON lines to
// `$PASEO_PROGRESS_INBOX` and the plugin server ingests them automatically.
import { watch, type FSWatcher } from "node:fs";
import { open, stat, truncate } from "node:fs/promises";
import { dirname } from "node:path";
import type { DashboardAt } from "./paths.ts";
import { ingestProgressPayload, type ScriptProgressPayload } from "./ingest.ts";
import { inboxPathFor } from "./progress-file.ts";
import { makeFolder } from "./system.ts";

const TRUNCATE_AFTER_BYTES = 1024 * 1024;
const FALLBACK_POLL_MS = 5_000;

interface TrackedInbox {
  file: string;
  at: DashboardAt;
  offset: number;
  partial: string;
  draining: boolean;
  dirty: boolean;
  drainPromise: Promise<void> | null;
  watcher: FSWatcher | null;
}

export class InboxWatcher {
  private readonly tracked = new Map<string, TrackedInbox>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  async register(at: DashboardAt, home?: string): Promise<string> {
    const file = await inboxPathFor(at.root, at.workspace, home);
    if (this.stopped) return file;
    if (this.tracked.has(file)) return file;
    await makeFolder(dirname(file));
    const existingSize = (await stat(file).catch(() => null))?.size ?? 0;
    const entry: TrackedInbox = {
      file,
      at,
      offset: existingSize,
      partial: "",
      draining: false,
      dirty: false,
      drainPromise: null,
      watcher: null,
    };
    this.tracked.set(file, entry);
    this.watchEntry(entry);
    this.ensurePoller();
    return file;
  }

  private watchEntry(entry: TrackedInbox): void {
    if (this.stopped || entry.watcher) return;
    try {
      const dir = dirname(entry.file);
      entry.watcher = watch(dir, (_event, filename) => {
        if (this.stopped) return;
        if (!filename || entry.file.endsWith(String(filename))) {
          void this.drain(entry);
        }
      });
      entry.watcher.on("error", () => {
        entry.watcher?.close();
        entry.watcher = null;
      });
    } catch {
      // Fallback poller still checks this inbox.
    }
  }

  private ensurePoller(): void {
    if (this.pollTimer || this.stopped) return;
    this.pollTimer = setInterval(() => {
      if (this.stopped) return;
      for (const entry of this.tracked.values()) void this.drain(entry);
    }, FALLBACK_POLL_MS);
  }

  async drainAll(): Promise<void> {
    await Promise.all([...this.tracked.values()].map((entry) => this.drain(entry)));
  }

  private async drain(entry: TrackedInbox): Promise<void> {
    if (this.stopped) return;
    if (entry.draining) {
      entry.dirty = true;
      await entry.drainPromise;
      return;
    }
    entry.draining = true;
    const run = (async () => {
      try {
        do {
          entry.dirty = false;
          const info = await stat(entry.file).catch(() => null);
          if (!info || !info.isFile()) break;
          if (info.size < entry.offset) {
            // File was truncated or recreated externally.
            entry.offset = 0;
            entry.partial = "";
          }
          if (info.size === entry.offset) break;
          const length = info.size - entry.offset;
          const handle = await open(entry.file, "r");
          let chunkText = "";
          try {
            const buf = Buffer.alloc(length);
            const { bytesRead } = await handle.read(buf, 0, length, entry.offset);
            entry.offset += bytesRead;
            chunkText = buf.subarray(0, bytesRead).toString("utf8");
          } finally {
            await handle.close();
          }
          const combined = entry.partial + chunkText;
          const lines = combined.split("\n");
          entry.partial = lines.pop() ?? "";
          for (const raw of lines) {
            const trimmed = raw.trim();
            if (!trimmed) continue;
            try {
              const payload = JSON.parse(trimmed) as ScriptProgressPayload;
              if (payload && typeof payload === "object" && !Array.isArray(payload)) {
                await ingestProgressPayload(entry.at, payload);
              }
            } catch {
              // Skip malformed line so one bad echo doesn't break the inbox.
            }
          }
          if (entry.offset >= TRUNCATE_AFTER_BYTES && entry.partial === "") {
            await truncate(entry.file, 0).catch(() => {});
            entry.offset = 0;
          }
        } while (entry.dirty && !this.stopped);
      } finally {
        entry.draining = false;
        entry.drainPromise = null;
      }
    })();
    entry.drainPromise = run;
    await run;
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const entry of this.tracked.values()) {
      entry.watcher?.close();
    }
    this.tracked.clear();
  }
}
