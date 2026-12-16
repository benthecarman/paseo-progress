// Unified ingestion of progress updates from scripts (pipe/run, JSONL inbox,
// watched status files, and HTTP push). Reuses the same validation and
// compaction rules as the CLI and agent tools.
import {
  DELIVERABLE_KINDS,
  normalizeTicketStatus,
  type TicketMetrics,
  type TicketStatus,
} from "../shared/events.ts";
import { isSettled } from "../shared/dashboard.ts";
import type { DashboardAt } from "./paths.ts";
import { appendProgress } from "./progress-file.ts";
import { saveRunCopy } from "./store.ts";

export interface ScriptProgressPayload {
  ticket?: string;
  title?: string;
  status?: string;
  stage?: string;
  note?: string;
  progress?: number | string;
  eta?: string;
  detail?: string;
  metrics?: Record<string, string | number | null | undefined>;
  ticker?: string;
  activity?: string;
  deliverable?: {
    title: string;
    target: string;
    kind?: (typeof DELIVERABLE_KINDS)[number];
  };
  finish?: string;
  stuck?: string;
  agentId?: string;
}

const MAX_ETA_LENGTH = 40;
const MAX_ETA_MS = 365 * 24 * 3600 * 1000;
const MAX_DETAIL_LENGTH = 200;

export function parsePercentValue(value: number | string | undefined): number | "" | undefined {
  if (value === undefined) return undefined;
  const raw = String(value).trim();
  if (raw === "") return "";
  const count = /^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/.exec(raw);
  const percent = count
    ? Number(count[2]) > 0
      ? (Number(count[1]) / Number(count[2])) * 100
      : NaN
    : /^\d+(\.\d+)?\s*%?$/.test(raw)
      ? Number(raw.replace(/\s*%$/, ""))
      : NaN;
  if (!Number.isFinite(percent)) return undefined;
  const clamped = Math.max(0, Math.min(100, percent));
  return Math.round(clamped * 10) / 10;
}

export function parseEtaValue(value: string | undefined, now: Date): string | undefined {
  if (value === undefined) return undefined;
  const raw = value.trim();
  if (raw === "") return "";
  if (raw.length > MAX_ETA_LENGTH) return undefined;
  // Duration like "25m", "1h 20m", "90s", or "02:20" / "01:02:20" (mm:ss / hh:mm:ss from tqdm)
  const hms = /^(\d{1,3}):(\d{2}):(\d{2})$/.exec(raw);
  if (hms) {
    const seconds = Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3]);
    return new Date(now.getTime() + seconds * 1000).toISOString();
  }
  const left = /^(?:(\d+)\s*h(?:ours?|rs?)?)?\s*(?:(\d+)\s*m(?:in(?:s|utes?)?)?)?\s*(?:(\d+)\s*s(?:ec(?:s|onds?)?)?)?$/i.exec(raw);
  if (left && (left[1] || left[2] || left[3])) {
    const seconds = Number(left[1] ?? 0) * 3600 + Number(left[2] ?? 0) * 60 + Number(left[3] ?? 0);
    return new Date(now.getTime() + seconds * 1000).toISOString();
  }
  const clock = /^(\d{1,2}):(\d{2})$/.exec(raw);
  if (clock) {
    const [hours, minutes] = [Number(clock[1]), Number(clock[2])];
    if (hours <= 23 && minutes <= 59) {
      const at = new Date(now);
      at.setHours(hours, minutes, 0, 0);
      if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
      return at.toISOString();
    }
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.exec(raw);
  if (iso && !Number.isNaN(Date.parse(raw))) {
    const at = new Date(Date.parse(raw));
    if (Math.abs(at.getTime() - now.getTime()) <= MAX_ETA_MS) return at.toISOString();
  }
  return undefined;
}

export function cleanDetail(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const line = value.replace(/\s+/g, " ").trim();
  const chars = Array.from(line);
  return chars.length > MAX_DETAIL_LENGTH ? `${chars.slice(0, MAX_DETAIL_LENGTH - 1).join("")}…` : line;
}

export function cleanMetrics(raw: Record<string, string | number | null | undefined> | undefined): TicketMetrics | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: TicketMetrics = {};
  for (const [key, value] of Object.entries(raw)) {
    const k = key.trim().slice(0, 40);
    if (!k) continue;
    if (value === null || value === "") {
      out[k] = "";
    } else if (typeof value === "number" && Number.isFinite(value)) {
      out[k] = Math.round(value * 10000) / 10000;
    } else if (typeof value === "string") {
      out[k] = value.trim().slice(0, 120);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export async function ingestProgressPayload(
  at: DashboardAt,
  payload: ScriptProgressPayload,
  now: () => Date = () => new Date(),
): Promise<{ applied: boolean; ticketId?: string }> {
  const by = payload.agentId || undefined;
  const percent = parsePercentValue(payload.progress);
  const eta = parseEtaValue(payload.eta, now());
  const detail = cleanDetail(payload.detail);
  const metrics = cleanMetrics(payload.metrics);
  const status: TicketStatus | undefined = payload.status ? (normalizeTicketStatus(payload.status) ?? undefined) : undefined;
  const stage = payload.stage !== undefined ? payload.stage.trim() : undefined;
  const note = payload.note !== undefined ? payload.note.trim() : undefined;

  let applied = false;
  let resolvedTicketId = payload.ticket?.trim() || undefined;
  const after = (run: Parameters<typeof saveRunCopy>[1]) => saveRunCopy(at.root, run);

  const hasTicketFields =
    status !== undefined ||
    stage !== undefined ||
    note !== undefined ||
    percent !== undefined ||
    eta !== undefined ||
    detail !== undefined ||
    metrics !== undefined;

  // If a script sends ticket fields before a run exists and provides a title, auto-start the run.
  if (hasTicketFields || resolvedTicketId) {
    const result = await appendProgress(
      at,
      now,
      ({ dashboard, nextIds }) => {
        let ticket = resolvedTicketId ? dashboard.tickets.find((t) => t.id === resolvedTicketId) : undefined;
        if (!ticket && !resolvedTicketId) {
          ticket =
            dashboard.tickets.find((t) => t.status === "working") ??
            dashboard.tickets.find((t) => !isSettled(t));
        }
        if (!ticket) {
          // If there is no matching ticket yet, create one automatically so scripts never lose updates!
          const id = resolvedTicketId ?? nextIds.ticket;
          return {
            event: {
              type: "ticket.add",
              id,
              title: payload.title?.trim() || (resolvedTicketId ? `Job ${resolvedTicketId}` : "Script job"),
              status: status ?? "working",
              ...(stage ? { stage } : {}),
              ...(by ? { by } : {}),
            },
            result: { created: true, ticketId: id },
          };
        }
        return {
          event: {
            type: "ticket.update",
            id: ticket.id,
            ...(status !== undefined ? { status } : {}),
            ...(stage !== undefined ? { stage } : {}),
            ...(note !== undefined ? { note } : {}),
            ...(percent !== undefined ? { progress: percent } : {}),
            ...(eta !== undefined ? { eta } : {}),
            ...(detail !== undefined ? { detail } : {}),
            ...(metrics !== undefined ? { metrics } : {}),
            ...(by ? { by } : {}),
          },
          result: { created: false, ticketId: ticket.id },
        };
      },
      after,
    );
    resolvedTicketId = result.ticketId;
    applied = true;

    // If we just created the ticket and also had progress/eta/detail/metrics, apply them immediately.
    if (result.created && (percent !== undefined || eta !== undefined || detail !== undefined || metrics !== undefined || note !== undefined)) {
      await appendProgress(
        at,
        now,
        () => ({
          event: {
            type: "ticket.update",
            id: result.ticketId,
            ...(note !== undefined ? { note } : {}),
            ...(percent !== undefined ? { progress: percent } : {}),
            ...(eta !== undefined ? { eta } : {}),
            ...(detail !== undefined ? { detail } : {}),
            ...(metrics !== undefined ? { metrics } : {}),
            ...(by ? { by } : {}),
          },
          result: undefined,
        }),
        after,
      );
    }
  }

  if (payload.ticker !== undefined) {
    const text = payload.ticker.trim();
    await appendProgress(
      at,
      now,
      () => ({
        event: text ? { type: "ticker.set", text, ...(by ? { by } : {}) } : { type: "ticker.clear", ...(by ? { by } : {}) },
        result: undefined,
      }),
      after,
    );
    applied = true;
  }

  if (payload.activity?.trim()) {
    const text = payload.activity.trim();
    await appendProgress(
      at,
      now,
      ({ nextIds }) => ({
        event: {
          type: "activity.add",
          id: nextIds.activity,
          text,
          ...(resolvedTicketId ? { ticket: resolvedTicketId } : {}),
          ...(by ? { by } : {}),
        },
        result: undefined,
      }),
      after,
    );
    applied = true;
  }

  if (payload.deliverable?.title?.trim() && payload.deliverable?.target?.trim()) {
    const target = payload.deliverable.target.trim();
    const isUrl = /^https?:\/\//i.test(target);
    await appendProgress(
      at,
      now,
      ({ nextIds }) => ({
        event: {
          type: "deliverable.add",
          id: nextIds.deliverable,
          title: payload.deliverable!.title.trim(),
          ...(isUrl ? { url: target } : { path: target }),
          ...(resolvedTicketId ? { ticket: resolvedTicketId } : {}),
          ...(payload.deliverable!.kind ? { kind: payload.deliverable!.kind } : {}),
          ...(by ? { by } : {}),
        },
        result: undefined,
      }),
      after,
    );
    applied = true;
  }

  if (payload.stuck?.trim()) {
    const reason = payload.stuck.trim();
    await appendProgress(
      at,
      now,
      ({ nextIds }) => ({
        event: {
          type: "stuck.set",
          id: nextIds.stuck,
          reason,
          ...(resolvedTicketId ? { ticket: resolvedTicketId } : {}),
          ...(by ? { by } : {}),
        },
        result: undefined,
      }),
      after,
    );
    applied = true;
  }

  if (payload.finish?.trim()) {
    const outcome = payload.finish.trim();
    await appendProgress(
      at,
      now,
      () => ({
        event: { type: "run.finish", outcome, ...(by ? { by } : {}) },
        result: undefined,
      }),
      after,
    );
    applied = true;
  }

  return { applied, ticketId: resolvedTicketId };
}
