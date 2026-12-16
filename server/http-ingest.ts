// Lightweight HTTP push endpoint so remote scripts (Modal sandboxes, DGX Sparks,
// SSH jobs) can POST JSON progress updates directly over localhost or Tailscale.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import type { HttpIngestStatus } from "../shared/rpc.ts";
import type { WorkspaceId } from "../shared/workspace.ts";
import { ingestProgressPayload, type ScriptProgressPayload } from "./ingest.ts";
import type { DashboardAt } from "./paths.ts";
import { stateRoot } from "./store.ts";

const MAX_BODY_BYTES = 64 * 1024;

export interface HttpIngestConfig {
  enabled: boolean;
  bind: string;
  port: number;
  publicBaseUrl: string;
}

interface StoredTokenEntry {
  token: string;
  root: string;
  workspace: WorkspaceId | null;
}

export class HttpIngestServer {
  private server: Server | null = null;
  private config: HttpIngestConfig = { enabled: true, bind: "127.0.0.1", port: 6789, publicBaseUrl: "" };
  private actualPort: number | null = null;
  private lastError: string | undefined;
  private tokensByKey = new Map<string, StoredTokenEntry>();
  private tokensBySecret = new Map<string, StoredTokenEntry>();
  private loaded = false;
  private readonly tokensPath: string;

  constructor(home = homedir()) {
    this.tokensPath = join(stateRoot(home), "http-tokens.json");
  }

  private async ensureTokensLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = JSON.parse(await readFile(this.tokensPath, "utf8")) as Record<string, StoredTokenEntry>;
      for (const [key, entry] of Object.entries(raw)) {
        if (entry?.token && entry?.root) {
          this.tokensByKey.set(key, entry);
          this.tokensBySecret.set(entry.token, entry);
        }
      }
    } catch {
      // First run or unreadable file; start fresh.
    }
  }

  private async saveTokens(): Promise<void> {
    const obj: Record<string, StoredTokenEntry> = {};
    for (const [k, v] of this.tokensByKey) obj[k] = v;
    await mkdir(dirname(this.tokensPath), { recursive: true });
    await writeFile(this.tokensPath, JSON.stringify(obj, null, 2), { mode: 0o600 });
    await chmod(this.tokensPath, 0o600).catch(() => {});
  }

  async configure(next: HttpIngestConfig): Promise<void> {
    const needsRestart =
      !this.server ||
      this.config.enabled !== next.enabled ||
      this.config.bind !== next.bind ||
      this.config.port !== next.port;
    this.config = { ...next };
    if (!next.enabled) {
      await this.stop();
      return;
    }
    if (!needsRestart) return;
    await this.stop();
    await this.start();
  }

  async start(): Promise<void> {
    await this.ensureTokensLoaded();
    if (!this.config.enabled || this.server) return;
    this.lastError = undefined;
    const srv = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve) => {
      srv.once("error", (err: NodeJS.ErrnoException) => {
        this.lastError = err.message;
        this.actualPort = null;
        this.server = null;
        resolve();
      });
      srv.listen(this.config.port, this.config.bind, () => {
        const addr = srv.address();
        this.actualPort = typeof addr === "object" && addr ? addr.port : this.config.port;
        this.server = srv;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.actualPort = null;
    if (!srv) return;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  baseUrl(): string | null {
    if (!this.server || this.actualPort === null) return null;
    const custom = this.config.publicBaseUrl.trim().replace(/\/+$/, "");
    if (custom) return custom;
    const host = this.config.bind === "0.0.0.0" || this.config.bind === "::" ? hostname() : this.config.bind;
    return `http://${host}:${this.actualPort}`;
  }

  status(): HttpIngestStatus {
    return {
      enabled: this.config.enabled,
      running: Boolean(this.server && this.actualPort !== null),
      bind: this.config.bind,
      port: this.actualPort,
      baseUrl: this.baseUrl(),
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  async credentialsFor(at: DashboardAt): Promise<{ url: string; token: string } | null> {
    const base = this.baseUrl();
    if (!base) return null;
    await this.ensureTokensLoaded();
    const key = `${at.root}::${at.workspace ?? ""}`;
    let entry = this.tokensByKey.get(key);
    if (!entry) {
      entry = { token: randomBytes(24).toString("hex"), root: at.root, workspace: at.workspace };
      this.tokensByKey.set(key, entry);
      this.tokensBySecret.set(entry.token, entry);
      await this.saveTokens().catch(() => {});
    }
    return { url: `${base}/progress`, token: entry.token };
  }

  private findTokenEntry(candidate: string): StoredTokenEntry | null {
    const a = Buffer.from(candidate);
    for (const [secret, entry] of this.tokensBySecret) {
      const b = Buffer.from(secret);
      if (a.length === b.length && timingSafeEqual(a, b)) return entry;
    }
    return null;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && path === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method !== "POST" || (path !== "/progress" && path !== "/")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    const auth = req.headers.authorization ?? "";
    const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
    const headerToken = typeof req.headers["x-progress-token"] === "string" ? req.headers["x-progress-token"].trim() : "";
    const token = bearer || headerToken;
    const entry = token ? this.findTokenEntry(token) : null;
    if (!entry) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    let body = "";
    try {
      body = await readBody(req, MAX_BODY_BYTES);
    } catch {
      res.writeHead(413, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Payload too large" }));
      return;
    }

    let parsed: Record<string, unknown>;
    try {
      const json = JSON.parse(body);
      if (!json || typeof json !== "object" || Array.isArray(json)) throw new Error("Expected JSON object");
      parsed = json as Record<string, unknown>;
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid JSON body" }));
      return;
    }

    try {
      const payload: ScriptProgressPayload = {
        ...(parsed as ScriptProgressPayload),
        ...(parsed.progress === undefined && (typeof parsed.percent === "number" || typeof parsed.percent === "string")
          ? { progress: parsed.percent }
          : {}),
      };
      const result = await ingestProgressPayload({ root: entry.root, workspace: entry.workspace }, payload);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...result }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  }
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy();
        reject(new Error("Payload too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
