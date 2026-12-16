import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { parseWorkspaceId } from "../shared/workspace.ts";
import { runCli } from "./cli.ts";
import { handleGetAllRuns, handleGetAttention, handleMutateDashboard } from "./dashboard.ts";
import { TicketFileWatcher } from "./file-watcher.ts";
import { HttpIngestServer } from "./http-ingest.ts";
import { InboxWatcher } from "./inbox.ts";
import { startProgressNotifications } from "./notifications.ts";
import { readProgress } from "./progress-file.ts";
import { parseStreamLine, StreamAggregator } from "./stream-parser.ts";
import { progressTools } from "./tool.ts";

const HOME = await mkdtemp(join(tmpdir(), "progress-v2-home-"));
process.env.HOME = HOME;
test.after(() => rm(HOME, { recursive: true, force: true }));

async function makeWorktree(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "progress-v2-wt-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await promisify(execFile)("git", ["init", "-q"], { cwd: directory });
  const workspace = parseWorkspaceId("ws_v2_test");
  const at = { root: directory, workspace };
  return {
    directory,
    workspace,
    at,
    async call(name: string, input: unknown) {
      const tool = progressTools.find((candidate) => candidate.name === name)!;
      const context: AgentToolContext = {
        agent: { id: "agent-v2", workspaceId: "ws_v2_test", parentAgentId: null, provider: "antigravity", cwd: directory, title: null, background: false, metadata: {} },
        paseo: {} as AgentToolContext["paseo"],
        notifications: { send: async () => ({ status: "sent", notificationId: "n1", suppressed: false }) } as unknown as AgentToolContext["notifications"],
        signal: new AbortController().signal,
      };
      return tool.execute(tool.input.parse(input), context);
    },
    async dashboard() {
      return (await readProgress(at, new Date())).dashboard;
    },
  };
}

test("parseStreamLine extracts tqdm, step counters, metrics, custom regex, and JSON lines", () => {
  const tqdm = parseStreamLine("Train:  64%|██████    | 2600/4000 [04:12<02:20, 10.3it/s, loss=0.314]");
  assert.ok(tqdm);
  assert.equal(tqdm.progress, 64);
  assert.equal(tqdm.eta, "2m 20s");
  assert.equal(tqdm.metrics?.loss, 0.314);
  assert.match(tqdm.detail ?? "", /2600\/4000/);

  const step = parseStreamLine("Step 1200/5000 | loss=0.28 lr=1e-4 ETA: 15m");
  assert.ok(step);
  assert.equal(step.progress, "1200/5000");
  assert.equal(step.eta, "15m");
  assert.equal(step.metrics?.loss, 0.28);
  assert.equal(step.metrics?.lr, 1e-4);

  const prefixedJson = parseStreamLine('PASEO_PROGRESS {"progress":"3/10","detail":"Shard 3","metrics":{"gpu":"4x B300","cost":"$4.20"}}');
  assert.ok(prefixedJson);
  assert.equal(prefixedJson.progress, "3/10");
  assert.equal(prefixedJson.detail, "Shard 3");
  assert.equal(prefixedJson.metrics?.gpu, "4x B300");

  const custom = parseStreamLine("EVAL done=18 total=20", /done=(?<current>\d+)\s+total=(?<total>\d+)/);
  assert.ok(custom);
  assert.equal(custom.progress, "18/20");
});

test("StreamAggregator throttles high-frequency updates and flushes final state", async () => {
  const flushed: Array<Record<string, unknown>> = [];
  const agg = new StreamAggregator({
    intervalMs: 10_000,
    onFlush: async (payload) => {
      flushed.push(payload as Record<string, unknown>);
    },
  });
  agg.pushChunk("Step 1/10 loss=1.0\rStep 2/10 loss=0.8\rStep 3/10 loss=0.5\n");
  await agg.finish();
  assert.ok(flushed.length <= 2, "high-frequency updates coalesce");
  assert.equal(flushed.at(-1)?.progress, "3/10");
  assert.deepEqual(flushed.at(-1)?.metrics, { loss: 0.5 });
});

test("paseo-progress pipe and run feed ticket progress and complete on exit", async (t) => {
  const w = await makeWorktree(t);
  await w.call("progress_start", {
    title: "Ablation run",
    tickets: [{ title: "Train model", status: "in_progress" }],
  });
  assert.equal((await w.dashboard()).tickets[0].status, "working");
  assert.equal((await w.dashboard()).tickets[0].estimateMin, 0);

  const stream = Readable.from([
    "Step 25/100 loss=0.45\n",
    'PASEO_PROGRESS {"progress":"50/100","detail":"Checkpoint 50","metrics":{"gpu":"5090"}}\n',
  ]);
  const code = await runCli(["pipe", "--ticket", "T01", "--throttle", "100"], {
    cwd: w.directory,
    workspace: w.workspace,
    stdin: stream,
    out: () => {},
  });
  assert.equal(code, 0);
  const mid = (await w.dashboard()).tickets[0];
  assert.equal(mid.progress?.percent, 50);
  assert.equal(mid.progress?.detail, "Checkpoint 50");
  assert.equal(mid.metrics?.gpu, "5090");

  // `run --complete` marks done on exit 0 and preserves metrics
  const runCode = await runCli(
    ["run", "--ticket", "T01", "--complete", "--throttle", "100", "--", process.execPath, "-e", 'console.log("Step 100/100 loss=0.12")'],
    { cwd: w.directory, workspace: w.workspace, out: () => {} },
  );
  assert.equal(runCode, 0);
  const doneTicket = (await w.dashboard()).tickets[0];
  assert.equal(doneTicket.status, "done");
  assert.equal(doneTicket.metrics?.loss, 0.12);
});

test("InboxWatcher ingests zero-dependency JSONL lines written to $PASEO_PROGRESS_INBOX", async (t) => {
  const w = await makeWorktree(t);
  await w.call("progress_start", {
    title: "Eval suite",
    tickets: [{ title: "Run evals", status: "working" }],
  });
  const inbox = new InboxWatcher();
  t.after(() => inbox.stop());
  const file = await inbox.register(w.at, HOME);
  await appendFile(file, `${JSON.stringify({ ticket: "T01", progress: "7/10", detail: "7 of 10 benches", metrics: { refusal: "3.2%" } })}\n`);
  await inbox.drainAll();
  const ticket = (await w.dashboard()).tickets[0];
  assert.equal(ticket.progress?.percent, 70);
  assert.equal(ticket.progress?.detail, "7 of 10 benches");
  assert.equal(ticket.metrics?.refusal, "3.2%");
});

test("TicketFileWatcher watches a ticket's external JSON status file", async (t) => {
  const w = await makeWorktree(t);
  const statusFile = join(w.directory, "status.json");
  await writeFile(statusFile, JSON.stringify({ progress: "4/8", detail: "Layer 4", metrics: { tok_s: 1250 } }));
  await w.call("progress_start", {
    title: "Model export",
    tickets: [{ title: "Quantize", status: "working", watchFile: "status.json" }],
  });
  const watcher = new TicketFileWatcher();
  t.after(() => watcher.stop());
  await watcher.syncWorkspace(w.at);
  await new Promise((r) => setTimeout(r, 150));
  const ticket = (await w.dashboard()).tickets[0];
  assert.equal(ticket.progress?.percent, 50);
  assert.equal(ticket.metrics?.tok_s, 1250);
});

test("HttpIngestServer authenticates Bearer tokens and ingests remote progress POSTs", async (t) => {
  const w = await makeWorktree(t);
  await w.call("progress_start", {
    title: "Modal job",
    tickets: [{ title: "4x B300 run", status: "working" }],
  });
  const server = new HttpIngestServer(HOME);
  await server.configure({ enabled: true, bind: "127.0.0.1", port: 0, publicBaseUrl: "" });
  t.after(() => server.stop());

  const creds = await server.credentialsFor(w.at);
  assert.ok(creds);

  const health = await fetch(creds.url.replace("/progress", "/health"));
  assert.equal(health.status, 200);

  const unauth = await fetch(creds.url, { method: "POST", body: JSON.stringify({ progress: 20 }) });
  assert.equal(unauth.status, 401);

  const ok = await fetch(creds.url, {
    method: "POST",
    headers: { authorization: `Bearer ${creds.token}`, "content-type": "application/json" },
    body: JSON.stringify({ ticket: "T01", progress: "80/100", eta: "6m", detail: "Modal step 80", metrics: { cost: "$11.50" } }),
  });
  assert.equal(ok.status, 200);
  const ticket = (await w.dashboard()).tickets[0];
  assert.equal(ticket.progress?.percent, 80);
  assert.equal(ticket.metrics?.cost, "$11.50");

  const attn = await handleGetAttention({ workspaceId: "ws_v2_test", workspaceDirectory: w.directory }, { paseo: {} as never });
  assert.equal(attn.progress?.percent, 80);
  assert.equal(attn.progress?.metrics?.cost, "$11.50");
});

test("handleMutateDashboard and push notifications work for UI actions and lifecycle events", async (t) => {
  const w = await makeWorktree(t);
  const sent: Array<{ title: string; body?: string }> = [];
  const stopNotifs = startProgressNotifications(
    {
      send: async (input: { title: string; body?: string }) => {
        sent.push({ title: input.title, body: input.body });
        return { status: "sent", notificationId: "n1", suppressed: false };
      },
    } as never,
    () => ({ onFinish: true, onStuck: true, onBigQuestion: true, onAnyQuestion: false }),
  );
  t.after(stopNotifs);

  await w.call("progress_start", {
    title: "UI actions test",
    tickets: [{ title: "Step 1", status: "working" }],
  });
  await w.call("paseo_progress", { args: ["stuck", "set", "Waiting on mirror"] });
  await handleMutateDashboard({ action: "clear_stuck", workspaceId: "ws_v2_test", workspaceDirectory: w.directory, stuckId: "S1" }, { paseo: {} as never });
  assert.equal((await w.dashboard()).stuck.length, 0);

  await handleMutateDashboard(
    { action: "set_ticket_status", workspaceId: "ws_v2_test", workspaceDirectory: w.directory, ticketId: "T01", status: "done" },
    { paseo: {} as never },
  );
  assert.equal((await w.dashboard()).tickets[0].status, "done");

  await handleMutateDashboard(
    { action: "finish", workspaceId: "ws_v2_test", workspaceDirectory: w.directory, outcome: "All green" },
    { paseo: {} as never },
  );
  assert.equal((await w.dashboard()).run?.finished?.outcome, "All green");

  await new Promise((r) => setTimeout(r, 30));
  assert.ok(sent.some((n) => n.title === "Progress stuck" && n.body === "Waiting on mirror"));
  assert.ok(sent.some((n) => n.title === "Run finished" && n.body === "All green"));
});

test("handleGetAllRuns paginates paseo.workspaces.list results and finds active runs", async (t) => {
  const w = await makeWorktree(t);
  await w.call("progress_start", {
    title: "DeepSeek v4.1 run",
    tickets: [{ title: "Train", status: "working" }],
  });
  await w.call("progress_ticket_update", { id: "T01", progress: "42/100", metrics: { loss: 0.29 } });

  const mockPaseo = {
    workspaces: {
      list: async (opts?: { page?: { cursor?: string; limit?: number } }) => {
        if (!opts?.page?.cursor) {
          return {
            entries: [
              { id: "ws_empty", name: "empty", projectDisplayName: "other", projectRootPath: "/nonexistent/empty" },
            ],
            pageInfo: { hasMore: true, nextCursor: "page-2" },
          };
        }
        return {
          entries: [
            {
              id: "ws_v2_test",
              name: "creepy-mayfly",
              projectDisplayName: "spellbreaker",
              projectRootPath: w.directory,
              workspaceDirectory: w.directory,
            },
          ],
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
    },
  };

  const { runs } = await handleGetAllRuns({ includeFinished: false }, { paseo: mockPaseo as never });
  assert.equal(runs.length, 1);
  assert.equal(runs[0].workspaceId, "ws_v2_test");
  assert.equal(runs[0].projectName, "spellbreaker");
  assert.equal(runs[0].title, "DeepSeek v4.1 run");
  assert.equal(runs[0].percent, 42);
  assert.equal(runs[0].metrics?.loss, 0.29);
});
