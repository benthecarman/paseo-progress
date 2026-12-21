// Shared per-host attention store populated by a single `progress.attention.subscribe`
// stream, shared across composer pills, chat footer strips, and workspace badges.
import type { AttentionResult } from "../shared/rpc";

type Listener = () => void;

const reports = new Map<string, AttentionResult>();
const listeners = new Set<Listener>();

function emit() {
  for (const listener of listeners) {
    try {
      listener();
    } catch {}
  }
}

export function setAttentionReport(workspaceId: string, report: AttentionResult | undefined): void {
  if (report) reports.set(workspaceId, report);
  else reports.delete(workspaceId);
  emit();
}

export function applyAttentionUpdates(updates: Record<string, AttentionResult>): void {
  let changed = false;
  for (const [workspaceId, report] of Object.entries(updates)) {
    reports.set(workspaceId, report);
    changed = true;
  }
  if (changed) emit();
}

export function clearAttentionStore(): void {
  reports.clear();
  emit();
}

export function getAttentionReport(workspaceId: string): AttentionResult | undefined {
  return reports.get(workspaceId);
}

export function getActiveRunsCount(): number {
  let count = 0;
  for (const report of reports.values()) {
    if (report.configured && (report.run !== "closed" || report.questions > 0 || report.stuck > 0)) count++;
  }
  return count;
}

export function getActiveRunsBadgeTone(): "accent" | "warning" | "danger" {
  let hasQuestions = false;
  for (const report of reports.values()) {
    if (!report.configured) continue;
    if (report.stuck > 0) return "danger";
    if (report.questions > 0) hasQuestions = true;
  }
  return hasQuestions ? "warning" : "accent";
}

export function subscribeAttentionStore(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
