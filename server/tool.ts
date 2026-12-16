import type { AgentToolContext, AgentToolDefinition, AgentToolResult, PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { DELIVERABLE_KINDS, normalizeTicketStatus, TICKET_STATUSES } from "../shared/events.ts";
import type { ToolsState } from "../shared/rpc.ts";
import { PROGRESS_TOOL_NAMES, type ProgressToolName } from "../shared/tools.ts";
import { parseWorkspaceId } from "../shared/workspace.ts";
import { commandSummary, runCli } from "./cli.ts";
import type { TicketFileWatcher } from "./file-watcher.ts";
import type { HttpIngestServer } from "./http-ingest.ts";
import type { InboxWatcher } from "./inbox.ts";
import { findRootAsync } from "./paths.ts";
import { findPluginDirectory } from "./skill.ts";

// defineAgentTool's typing for a tool named by its key in `tools`. Paseo
// validates the input before execute.
type Tool = Omit<AgentToolDefinition, "name">;

function agentTool<Input extends z.ZodType>(
  tool: Omit<Tool, "input" | "execute"> & {
    input: Input;
    execute(input: z.output<Input>, context: AgentToolContext): Promise<AgentToolResult>;
  },
): Tool {
  return { ...tool, execute: (input, context) => tool.execute(input as z.output<Input>, context) };
}

async function run(args: string[], { agent }: AgentToolContext): Promise<AgentToolResult> {
  const lines: string[] = [];
  const code = await runCli(args, { cwd: agent.cwd, agentId: agent.id, workspace: parseWorkspaceId(agent.workspaceId), out: (line) => lines.push(line) });
  return { text: lines.join("\n"), isError: code !== 0 };
}

type Flags = Record<string, string | number | string[] | undefined>;

// Flags go as --name=value so a value starting with "-" stays a value, and the
// positionals follow "--" so a title starting with "-" isn't read as a flag.
function commandArgs(command: string, positionals: string[], flags: Flags = {}): string[] {
  const options = Object.entries(flags).flatMap(([name, value]) => (value === undefined ? [] : [value].flat().map((entry) => `--${name}=${entry}`)));
  return [...command.split(" "), ...options, "--", ...positionals];
}

// The command's --help summary, with its flags renamed to this tool's fields.
const FIELD_FOR_FLAG: Record<string, string> = {
  estimate: "estimateMinutes",
  option: "options",
  file: "files",
  metric: "metrics",
  "watch-file": "watchFile",
};
function toolSummary(command: string): string {
  return commandSummary(command).replace(
    /--([a-z]+(?:-[a-z]+)*)/g,
    (_, flag: string) => FIELD_FOR_FLAG[flag] ?? flag.replace(/-([a-z])/g, (_m, letter: string) => letter.toUpperCase()),
  );
}

function commandTool<Input extends z.ZodType>(title: string, command: string, input: Input, args: (input: z.output<Input>) => string[]) {
  return agentTool({
    title: `Progress: ${title}`,
    description: `Progress dashboard for this worktree in Paseo. ${toolSummary(command)}`,
    input,
    execute: (value, context) => run(args(value), context),
  });
}

// Claude Code hides a tool's inputs until the agent loads it, so an agent
// that skipped loading the answer tool guesses its field names.
export const ANSWER_NOTE =
  "When the user replies, record it with progress_question_answer: id is this question's reference, choice is the option letter or their own short answer, and words is what they said.";

function withNote(tool: Tool, note: string): Tool {
  return {
    ...tool,
    async execute(input, context) {
      const result = await tool.execute(input, context);
      return result.isError ? result : { ...result, text: `${result.text}\n${note}` };
    },
  };
}

const ticketId = (what: string) => z.string().describe(`${what}, like T03`);
const estimate = z.number().int().describe("Whole minutes, like 90");
const ticketSource = z.string().describe("Spec file path or http(s) link where the ticket is written up");
const watchFileField = z.string().describe('Path to a JSON/JSONL status file written by a script for live updates; "" clears it');
const statusField = z
  .string()
  .refine((value) => normalizeTicketStatus(value) !== null, {
    message: `Expected one of ${TICKET_STATUSES.join(", ")} (or aliases like pending, in_progress, running, completed, failed)`,
  })
  .transform((value) => normalizeTicketStatus(value)!)
  .describe(`Ticket status: ${TICKET_STATUSES.join(", ")} (also accepts pending, in_progress, running, completed, failed)`);
const metricsField = z
  .record(z.string(), z.union([z.number(), z.string()]))
  .describe('Key-value metrics like { loss: 0.31, gpu: "4x B300", cost: "$12" }; "" clears a key');

const initialTicketInput = z.object({
  title: z.string().describe('Like "Ticket 01: Export button"'),
  estimateMinutes: estimate.optional(),
  status: statusField.optional(),
  stage: z.string().optional(),
  waitsFor: ticketId("A ticket this one can't start before").optional(),
  source: ticketSource.optional(),
  watchFile: z.string().optional(),
});

function metricsToFlags(metrics: Record<string, string | number> | undefined): string[] | undefined {
  if (!metrics) return undefined;
  const list = Object.entries(metrics).map(([k, v]) => `${k}=${v}`);
  return list.length ? list : undefined;
}

// Keyed by name, so the compiler holds this to the shared list.
const tools: Record<ProgressToolName, Tool> = {
  progress_show: commandTool("Show", "show", z.object({}), () => ["show"]),
  progress_start: agentTool({
    title: "Progress: Start run",
    description: `Progress dashboard for this worktree in Paseo. ${toolSummary("start")} Optionally pass tickets[] to create all initial tickets in one call.`,
    input: z.object({
      title: z.string(),
      subtitle: z.string().optional(),
      itemLabel: z.string().optional().describe('What to call each item instead of "Ticket", like Step'),
      tickets: z.array(initialTicketInput).optional().describe("Optional initial tickets to add immediately after starting the run"),
    }),
    async execute({ title, subtitle, itemLabel, tickets }, context) {
      const started = await run(commandArgs("start", [title], { subtitle, "item-label": itemLabel }), context);
      if (started.isError || !tickets?.length) return started;
      const lines = [started.text ?? ""];
      for (const item of tickets) {
        const added = await run(
          commandArgs("ticket add", [item.title], {
            estimate: item.estimateMinutes,
            status: item.status,
            stage: item.stage,
            "waits-for": item.waitsFor,
            source: item.source,
            "watch-file": item.watchFile,
          }),
          context,
        );
        if (added.text) lines.push(added.text);
        if (added.isError) return { text: lines.join("\n"), isError: true };
      }
      return { text: lines.join("\n"), isError: false };
    },
  }),
  progress_ticket_add: commandTool(
    "Add ticket",
    "ticket add",
    z.object({
      title: z.string().describe('Like "Ticket 01: Export button"'),
      estimateMinutes: estimate.optional(),
      status: statusField.optional(),
      stage: z.string().optional().describe("The step in progress when it starts as working, like Build"),
      waitsFor: ticketId("A ticket this one can't start before").optional(),
      source: ticketSource.optional(),
      watchFile: z.string().optional().describe("Path to a JSON/JSONL status file written by a script for automatic live updates"),
    }),
    ({ title, estimateMinutes, status, stage, waitsFor, source, watchFile }) =>
      commandArgs("ticket add", [title], {
        estimate: estimateMinutes,
        status,
        stage,
        "waits-for": waitsFor,
        source,
        "watch-file": watchFile,
      }),
  ),
  progress_ticket_update: commandTool(
    "Update ticket",
    "ticket update",
    z.object({
      id: ticketId("The ticket"),
      status: statusField.optional(),
      stage: z.string().optional().describe('The step in progress, like Build or Fixes; "" clears it'),
      title: z.string().optional(),
      estimateMinutes: estimate.optional(),
      note: z.string().optional(),
      waitsFor: z.string().optional().describe('A ticket this one can\'t start before, like T02; "" clears it'),
      source: z.string().optional().describe('Spec file path or http(s) link where the ticket is written up; "" clears it'),
      watchFile: watchFileField.optional(),
      progress: z
        .union([z.number(), z.string()])
        .optional()
        .describe(
          'Percent done, 0 to 100, like 73, or a count like "26000/36400"; "" clears it. Only for a job that measures its own progress, like a training run; never estimate one for coding work.',
        ),
      eta: z
        .string()
        .optional()
        .describe(
          'When it should be done: time left like "25m" or "1h 20m", a clock time like "16:10", or an ISO time; "" clears it. Only for a job that measures its own progress, like a training run; never estimate one for coding work.',
        ),
      detail: z
        .string()
        .optional()
        .describe(
          'One line about where it is, like "Step 26000/36400"; "" clears it. Only for a job that measures its own progress, like a training run; never estimate one for coding work.',
        ),
      metrics: metricsField.optional(),
    }),
    ({ id, status, stage, title, estimateMinutes, note, waitsFor, source, watchFile, progress, eta, detail, metrics }) =>
      commandArgs("ticket update", [id], {
        status,
        stage,
        title,
        estimate: estimateMinutes,
        note,
        "waits-for": waitsFor,
        source,
        "watch-file": watchFile,
        progress,
        eta,
        detail,
        metric: metricsToFlags(metrics),
      }),
  ),
  progress_question_ask: withNote(
    commandTool(
      "Ask question",
      "question ask",
      z.object({
        title: z.string().describe("A short title"),
        question: z.string(),
        options: z.array(
          z.object({
            letter: z.string().describe("A, B, C, ..."),
            label: z.string(),
            consequence: z.string().describe("What picking it means for the user"),
          }),
        ),
        recommend: z.string().describe("The option letter you would pick"),
        big: z.string().optional().describe("Only for a big question: which test it meets, in a few plain words"),
        background: z.string().optional(),
        files: z
          .array(
            z.object({
              target: z.string().describe("A file path or http(s) link, like a screenshot"),
              label: z.string().optional(),
            }),
          )
          .optional(),
        ticket: ticketId("The ticket it's about").optional(),
      }),
      ({ title, question, options, recommend, big, background, files, ticket }) =>
        commandArgs("question ask", [title, question], {
          option: options.map(({ letter, label, consequence }) => `${letter}=${label} | ${consequence}`),
          recommend,
          big,
          background,
          file: files?.map(({ target, label }) => (label ? `${target}=${label}` : target)),
          ticket,
        }),
    ),
    ANSWER_NOTE,
  ),
  progress_question_answer: commandTool(
    "Record answer",
    "question answer",
    z.object({
      id: z.string().describe("The question, like Q2"),
      choice: z.string().describe("An option letter, or the user's own short answer"),
      words: z.string().optional().describe("What the user said"),
    }),
    ({ id, choice, words }) => commandArgs("question answer", [id, choice], { words }),
  ),
  progress_deliverable_add: commandTool(
    "Add deliverable",
    "deliverable add",
    z.object({
      title: z.string(),
      target: z.string().describe("A file or folder path, or an http(s) link"),
      ticket: ticketId("The ticket it belongs to").optional(),
      kind: z.enum(DELIVERABLE_KINDS).optional(),
    }),
    ({ title, target, ticket, kind }) => commandArgs("deliverable add", [title, target], { ticket, kind }),
  ),
  progress_activity_add: commandTool(
    "Log activity",
    "activity add",
    z.object({ text: z.string(), ticket: ticketId("The ticket it's about").optional() }),
    ({ text, ticket }) => commandArgs("activity add", [text], { ticket }),
  ),
  progress_ticker: commandTool("Set ticker", "ticker set", z.object({ text: z.string() }), ({ text }) => commandArgs("ticker set", [text])),
  progress_finish: commandTool("Finish run", "finish", z.object({ outcome: z.string().describe("One line") }), ({ outcome }) =>
    commandArgs("finish", [outcome]),
  ),
  paseo_progress: agentTool({
    title: "Progress",
    description: [
      "Record progress for this worktree on the Progress panel in Paseo. Works like the paseo-progress command:",
      'pass its arguments as a list, like ["ticket", "add", "Fix login"].',
      'Pass ["--help"] to list the commands, or add "--help" after any command for its options.',
    ].join(" "),
    input: z.object({ args: z.array(z.string()).min(1).describe("Arguments for paseo-progress, one per item") }),
    // install-launcher writes a program wherever it's told, such as a git hook,
    // so only the user installs it. Every other command writes only in
    // Progress's own folder and the run-history folder the user chose.
    execute: async ({ args }, context) =>
      args[0] === "install-launcher"
        ? {
            text: "Agents can't install the paseo-progress command. The user installs it with Install command in the Progress panel.",
            isError: true,
          }
        : run(args, context),
  }),
};

export const progressTools: AgentToolDefinition[] = PROGRESS_TOOL_NAMES.map((name) => ({ name, ...tools[name] }));

export const PROGRESS_PROMPT = [
  "The user follows your work on the Progress panel in Paseo.",
  "For jobs taking >5 steps or >30 minutes, or producing files to review, track them with progress_start (accepts tickets[] in one call), progress_ticker, progress_deliverable_add, and progress_finish.",
  "For long-running scripts, training, or evals, let the script feed progress directly instead of making repeated tool calls:",
  '(1) wrap commands with `paseo-progress run --ticket T01 --complete -- <cmd>` or pipe stdout through `paseo-progress pipe --ticket T01` (auto-parses tqdm, %, step X/Y, ETA, metrics, and `PASEO_PROGRESS {...}` JSON lines),',
  '(2) append JSON lines to `$PASEO_PROGRESS_INBOX` (zero deps),',
  "(3) set `watchFile` on a ticket so Paseo watches a script's JSON status file, or",
  "(4) for remote jobs (Modal/SSH), POST JSON to `$PASEO_PROGRESS_URL` with `Authorization: Bearer $PASEO_PROGRESS_TOKEN`.",
  "Skip Progress for quick answers, lookups, and small edits.",
].join(" ");

export interface ProgressHookDeps {
  inbox?: InboxWatcher;
  fileWatcher?: TicketFileWatcher;
  httpIngest?: HttpIngestServer;
}

async function buildProgressEnv(
  cwd: string,
  workspaceId: string | null,
  agentId: string | null,
  deps: ProgressHookDeps,
): Promise<Record<string, string>> {
  const env: Record<string, string> = {};
  const pluginDir = await findPluginDirectory().catch(() => null);
  if (pluginDir) env.PASEO_PROGRESS_PLUGIN_DIR = pluginDir;
  if (workspaceId) env.PASEO_PROGRESS_WORKSPACE_ID = workspaceId;
  if (agentId) env.PASEO_PROGRESS_AGENT_ID = agentId;

  const root = await findRootAsync(cwd).catch(() => cwd);
  const at = { root, workspace: parseWorkspaceId(workspaceId) };
  if (deps.inbox) {
    const inboxFile = await deps.inbox.register(at).catch(() => null);
    if (inboxFile) env.PASEO_PROGRESS_INBOX = inboxFile;
  }
  if (deps.fileWatcher) {
    void deps.fileWatcher.syncWorkspace(at).catch(() => {});
  }
  if (deps.httpIngest) {
    const creds = await deps.httpIngest.credentialsFor(at).catch(() => null);
    if (creds) {
      env.PASEO_PROGRESS_URL = creds.url;
      env.PASEO_PROGRESS_TOKEN = creds.token;
    }
  }
  return env;
}

export function attachProgressTools(server: PluginServerContext, deps: ProgressHookDeps = {}): () => void {
  const cleanups: Array<() => void> = [];

  cleanups.push(
    server.addHook("agent.open.before", async ({ request }, { paseo }) => {
      const injectedEnv =
        request.purpose === "interactive"
          ? await buildProgressEnv(request.cwd, request.workspaceId, request.agentId, deps)
          : {};
      const includeNote = await getsNote(request, paseo);
      return {
        ...request,
        env: { ...request.env, ...injectedEnv },
        tools: [...request.tools, ...progressTools],
        ...(includeNote ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), PROGRESS_PROMPT] } : {}),
      };
    }),
  );

  cleanups.push(
    server.addHook("terminal.create.before", async ({ request }) => {
      const injectedEnv = await buildProgressEnv(request.cwd, request.workspaceId, null, deps);
      if (!Object.keys(injectedEnv).length) return;
      return {
        ...request,
        env: { ...request.env, ...injectedEnv },
      };
    }),
  );

  cleanups.push(
    server.addHook("command.run.before", async ({ request }) => {
      const injectedEnv = await buildProgressEnv(request.cwd, request.workspaceId, null, deps);
      if (!Object.keys(injectedEnv).length) return;
      return {
        ...request,
        env: { ...request.env, ...injectedEnv },
      };
    }),
  );

  return () => {
    for (const stop of cleanups) stop();
  };
}

// Helpers hidden from tabs and history-only opens run no job of their own.
// Prefer `request.capabilities.tools` directly (zero IPC per agent open) and fall
// back to `paseo.config.get()` only for older mock/daemon shapes without capabilities.
async function getsNote(
  request: { background?: boolean; purpose?: string; provider: string; capabilities?: { tools?: boolean } },
  paseo: PluginHandlerContext["paseo"],
): Promise<boolean> {
  if (request.background || request.purpose !== "interactive" || request.provider === "zcode") return false;
  if (request.capabilities && typeof request.capabilities.tools === "boolean") {
    return request.capabilities.tools;
  }
  return (await toolsState(paseo).catch(() => "off")) === "on";
}

// Tools reach agents only while the host's "Enable Paseo tools" setting is on,
// which needs Paseo's tools (mcp.enabled) on as well.
export async function toolsState(paseo: PluginHandlerContext["paseo"]): Promise<ToolsState> {
  const { config } = await paseo.config.get();
  return config.mcp.enabled !== false && config.mcp.injectIntoAgents ? "on" : "off";
}

export async function handleToolsStatus(_input: unknown, { paseo }: PluginHandlerContext): Promise<{ state: ToolsState }> {
  return { state: await toolsState(paseo) };
}
