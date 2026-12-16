// Parses progress updates from arbitrary script stdout/stderr streams (JSON
// lines, tqdm bars, step/epoch counters, percentages, ETAs, key=value metrics,
// or a custom regex) with throttling so high-frequency logs stay lightweight.
import type { ScriptProgressPayload } from "./ingest.ts";

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

const PREFIX_JSON_RE = /^PASEO_PROGRESS[:\s]+(\{.*\})\s*$/;

// tqdm: "Train:  64%|██████    | 2600/4000 [04:12<02:20, 10.3it/s, loss=0.314]"
const TQDM_RE =
  /^(?:(?<prefix>[^|\n]{1,60}?):\s*)?(?<percent>\d{1,3}(?:\.\d+)?)%\|[^|]*\|\s*(?<current>\d+(?:\.\d+)?[kKmM]?)\s*\/\s*(?<total>\d+(?:\.\d+)?[kKmM]?)(?:\s*\[(?<elapsed>[^<\]]+)<(?<eta>[^,\]]+)(?:,\s*(?<rate>[^\]]+))?\])?/;

// Step / epoch / iter / batch / sample counters: "Step 1200/5000", "epoch 3/10", "[42/100]"
const STEP_RE =
  /\b(?<label>step|steps|epoch|epochs|iter|iteration|batch|eval|item|items|sample|samples|shard|layer|layers|prompt|prompts)\s*[:=#]?\s*(?<current>\d+)\s*(?:\/|of)\s*(?<total>\d+)\b/i;

const PERCENT_RE = /\b(?<percent>\d{1,3}(?:\.\d+)?)\s*%/;
const ETA_RE = /\beta\s*[:=]?\s*(?<eta>(?:\d{1,3}:\d{2}:\d{2})|(?:\d+\s*h(?:\s*\d+\s*m)?(?:\s*\d+\s*s)?)|(?:\d+\s*m(?:\s*\d+\s*s)?)|(?:\d+\s*s))\b/i;

// Common ML / eval metrics in log lines: "loss=0.314", "lr: 1.5e-4", "tok/s=1420", "acc=91.2%"
const METRIC_PAIR_RE =
  /\b(?<key>loss|train_loss|eval_loss|val_loss|lr|grad_norm|acc|accuracy|refusal|refusal_rate|cyber|kl|reward|score|ppl|perplexity|tok\/s|tokens\/s|it\/s|cost|vram|gpu_mem)\s*[:=]\s*(?<val>-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?%?|\$\d+(?:\.\d+)?)/gi;

function parseMetricValue(raw: string): number | string {
  if (raw.endsWith("%") || raw.startsWith("$")) return raw;
  const n = Number(raw);
  return Number.isFinite(n) ? n : raw;
}

function extractInlineMetrics(line: string): Record<string, string | number> | undefined {
  const metrics: Record<string, string | number> = {};
  METRIC_PAIR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = METRIC_PAIR_RE.exec(line)) !== null) {
    const key = match.groups?.key;
    const val = match.groups?.val;
    if (key && val) metrics[key.toLowerCase()] = parseMetricValue(val);
  }
  return Object.keys(metrics).length > 0 ? metrics : undefined;
}

function normalizeTqdmEta(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("?")) return undefined;
  // tqdm uses "MM:SS" or "HH:MM:SS" for remaining time.
  const hms = /^(\d+):(\d{2}):(\d{2})$/.exec(trimmed);
  if (hms) return `${Number(hms[1])}h ${Number(hms[2])}m ${Number(hms[3])}s`;
  const ms = /^(\d+):(\d{2})$/.exec(trimmed);
  if (ms) return `${Number(ms[1])}m ${Number(ms[2])}s`;
  return trimmed;
}

function parseJsonPayload(jsonText: string): ScriptProgressPayload | null {
  try {
    const obj = JSON.parse(jsonText);
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
    const rec = obj as Record<string, unknown>;
    const recognized = [
      "progress",
      "percent",
      "eta",
      "detail",
      "metrics",
      "ticker",
      "status",
      "stage",
      "note",
      "activity",
      "deliverable",
      "finish",
      "stuck",
    ];
    if (!recognized.some((k) => k in rec)) return null;
    const out: ScriptProgressPayload = {};
    if (typeof rec.ticket === "string") out.ticket = rec.ticket;
    if (typeof rec.title === "string") out.title = rec.title;
    if (typeof rec.status === "string") out.status = rec.status;
    if (typeof rec.stage === "string") out.stage = rec.stage;
    if (typeof rec.note === "string") out.note = rec.note;
    if (typeof rec.progress === "number" || typeof rec.progress === "string") out.progress = rec.progress;
    else if (typeof rec.percent === "number" || typeof rec.percent === "string") out.progress = rec.percent;
    if (typeof rec.eta === "string") out.eta = rec.eta;
    if (typeof rec.detail === "string") out.detail = rec.detail;
    if (typeof rec.ticker === "string") out.ticker = rec.ticker;
    if (typeof rec.activity === "string") out.activity = rec.activity;
    if (typeof rec.finish === "string") out.finish = rec.finish;
    if (typeof rec.stuck === "string") out.stuck = rec.stuck;
    if (rec.metrics && typeof rec.metrics === "object" && !Array.isArray(rec.metrics)) {
      out.metrics = rec.metrics as Record<string, string | number | null | undefined>;
    }
    if (rec.deliverable && typeof rec.deliverable === "object" && !Array.isArray(rec.deliverable)) {
      const d = rec.deliverable as Record<string, unknown>;
      if (typeof d.title === "string" && typeof d.target === "string") {
        out.deliverable = { title: d.title, target: d.target };
      }
    }
    return out;
  } catch {
    return null;
  }
}

export function parseStreamLine(rawLine: string, customRegex?: RegExp): ScriptProgressPayload | null {
  const line = stripAnsi(rawLine).trim();
  if (!line) return null;

  // 1. Explicit structured JSON protocol
  const prefixed = PREFIX_JSON_RE.exec(line);
  if (prefixed) return parseJsonPayload(prefixed[1]);
  if (line.startsWith("{") && line.endsWith("}")) {
    const parsed = parseJsonPayload(line);
    if (parsed) return parsed;
  }

  // 2. Custom regex with named capture groups
  if (customRegex) {
    const match = customRegex.exec(line);
    if (!match?.groups) return null;
    const { percent, current, total, eta, detail } = match.groups;
    const progress =
      percent !== undefined
        ? Number(percent)
        : current !== undefined && total !== undefined
          ? `${current}/${total}`
          : undefined;
    const metrics = extractInlineMetrics(line);
    if (progress === undefined && !eta && !detail && !metrics) return null;
    return {
      ...(progress !== undefined ? { progress } : {}),
      ...(eta ? { eta } : {}),
      ...(detail ? { detail } : { detail: line.slice(0, 140) }),
      ...(metrics ? { metrics } : {}),
    };
  }

  // 3. tqdm progress bars
  const tqdm = TQDM_RE.exec(line);
  if (tqdm?.groups) {
    const percent = Number(tqdm.groups.percent);
    const eta = normalizeTqdmEta(tqdm.groups.eta);
    const prefix = tqdm.groups.prefix?.trim();
    const rate = tqdm.groups.rate?.trim();
    const countPart = `${tqdm.groups.current}/${tqdm.groups.total}`;
    const detailParts = [prefix, countPart, rate ? rate.split(",")[0]?.trim() : undefined].filter(Boolean);
    const metrics = extractInlineMetrics(line);
    return {
      progress: percent,
      ...(eta ? { eta } : {}),
      detail: detailParts.join(" · "),
      ...(metrics ? { metrics } : {}),
    };
  }

  // 4. Generic step/epoch counters, percentages, ETAs, and ML metrics
  const step = STEP_RE.exec(line);
  const pct = PERCENT_RE.exec(line);
  const etaMatch = ETA_RE.exec(line);
  const metrics = extractInlineMetrics(line);

  let progress: number | string | undefined;
  let detail: string | undefined;
  if (step?.groups) {
    const cur = Number(step.groups.current);
    const tot = Number(step.groups.total);
    if (tot > 0 && cur <= tot) {
      progress = `${cur}/${tot}`;
      detail = `${step.groups.label} ${cur}/${tot}`;
    }
  } else if (pct?.groups) {
    const value = Number(pct.groups.percent);
    if (value >= 0 && value <= 100) {
      progress = value;
      detail = line.slice(0, 140);
    }
  }

  const eta = etaMatch?.groups?.eta ? normalizeTqdmEta(etaMatch.groups.eta) ?? etaMatch.groups.eta : undefined;
  if (progress === undefined && !eta && !metrics) return null;
  if (!detail && metrics) {
    detail = Object.entries(metrics)
      .slice(0, 4)
      .map(([k, v]) => `${k}=${v}`)
      .join(" · ");
  }

  return {
    ...(progress !== undefined ? { progress } : {}),
    ...(eta ? { eta } : {}),
    ...(detail ? { detail } : {}),
    ...(metrics ? { metrics } : {}),
  };
}

// Coalesces high-frequency parsed stream updates and flushes at most every `intervalMs`,
// while immediately delivering structural events (status, activity, deliverable, finish, stuck).
export class StreamAggregator {
  private buffer = "";
  private pending: ScriptProgressPayload | null = null;
  private lastFlush = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<void> = Promise.resolve();
  private readonly intervalMs: number;
  private readonly customRegex?: RegExp;
  private readonly onFlush: (payload: ScriptProgressPayload) => Promise<void>;

  constructor(options: { intervalMs?: number; customRegex?: RegExp; onFlush: (payload: ScriptProgressPayload) => Promise<void> }) {
    this.intervalMs = options.intervalMs ?? 2_000;
    this.customRegex = options.customRegex;
    this.onFlush = options.onFlush;
  }

  pushChunk(chunk: string): void {
    this.buffer += chunk;
    const parts = this.buffer.split(/\r\n|\n|\r/);
    this.buffer = parts.pop() ?? "";
    for (const part of parts) this.handleLine(part);
  }

  private handleLine(line: string): void {
    const parsed = parseStreamLine(line, this.customRegex);
    if (!parsed) return;
    const immediate = Boolean(parsed.status || parsed.activity || parsed.deliverable || parsed.finish || parsed.stuck);
    this.pending = mergePayloads(this.pending, parsed);
    if (immediate) {
      this.triggerFlush();
      return;
    }
    const elapsed = Date.now() - this.lastFlush;
    if (elapsed >= this.intervalMs) {
      this.triggerFlush();
    } else if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.triggerFlush();
      }, this.intervalMs - elapsed);
    }
  }

  private triggerFlush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const payload = this.pending;
    if (!payload) return;
    this.pending = null;
    this.lastFlush = Date.now();
    this.flushing = this.flushing.then(() => this.onFlush(payload)).catch(() => {});
  }

  async finish(): Promise<void> {
    if (this.buffer.trim()) {
      this.handleLine(this.buffer);
      this.buffer = "";
    }
    this.triggerFlush();
    await this.flushing;
  }
}

function mergePayloads(prev: ScriptProgressPayload | null, next: ScriptProgressPayload): ScriptProgressPayload {
  if (!prev) return next;
  return {
    ...prev,
    ...next,
    ...(prev.metrics || next.metrics ? { metrics: { ...(prev.metrics ?? {}), ...(next.metrics ?? {}) } } : {}),
  };
}
