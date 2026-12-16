import { messagesFor, type ProgressMessages } from "./i18n";
import type { AttentionResult } from "../shared/rpc";
import { anyAgentRunning } from "../shared/dashboard";

// What an agent's Progress pill shows, decided in one place so its label, its
// icon and what pressing it does can't disagree.
// - "attention": questions waiting or something stuck; opens a popover.
// - "open": a one-tap way into the panel while a run is open and the panel
//   is out of sight (shows live % · ETA when available).
export type Pill = { mode: "attention"; label: string; icon: "stuck" | "questions" } | { mode: "open"; label: string; icon: "working" | "checklist" };

function compactEta(etaIso: string | undefined, nowMs: number): string | null {
  if (!etaIso) return null;
  const diffMin = Math.round((Date.parse(etaIso) - nowMs) / 60_000);
  if (!Number.isFinite(diffMin) || diffMin <= 0) return null;
  if (diffMin < 60) return `${diffMin}m`;
  const h = Math.floor(diffMin / 60);
  const m = diffMin % 60;
  return m ? `${h}h${m}m` : `${h}h`;
}

// What needs the user first, else the way into the panel. Null when there's no pill.
export function pillFor(
  report: AttentionResult | undefined,
  workspace: { panelShowing: boolean; running: boolean },
  m: ProgressMessages = messagesFor("en"),
  nowMs = Date.now(),
): Pill | null {
  if (!report?.configured) return null;
  const { questions, stuck } = report;
  if (questions || stuck) {
    // Paseo cuts composer pills off at 160 px, so when something is stuck
    // too, the questions shorten to "2Q" to leave room for "1 stuck".
    const parts = [];
    if (questions) parts.push(stuck ? m.shortQuestions(questions) : m.questionCount(questions));
    if (stuck) parts.push(m.stuckCount(stuck));
    return { mode: "attention", label: parts.join(" · "), icon: stuck ? "stuck" : "questions" };
  }
  if (report.run === "closed" || workspace.panelShowing) return null;
  const icon = report.run === "ticketsLeft" && workspace.running ? "working" : "checklist";
  const p = report.progress;
  let label = "Progress";
  if (p?.percent !== undefined) {
    const pct = `${Math.round(p.percent)}%`;
    const eta = compactEta(p.eta, nowMs);
    label = eta ? `${pct} · ${eta}` : pct;
  } else if (p && p.totalCount > 0) {
    label = `${p.doneCount}/${p.totalCount}`;
  }
  return { mode: "open", label, icon };
}

// Whether an agent that wrote to one of the run's working tickets is running,
// in this workspace or another (a helper in its own worktree).
export function runsElsewhere(report: AttentionResult | undefined, runningAgents: ReadonlySet<string>): boolean {
  return anyAgentRunning(report?.agents, runningAgents);
}

// A worktree with nothing going on (no file, or a closed run with nothing
// waiting), which the pill checks less often.
export function isIdle(report: AttentionResult): boolean {
  return report.run === "closed" && !report.questions && !report.stuck;
}
