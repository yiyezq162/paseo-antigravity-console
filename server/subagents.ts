import fs from "node:fs/promises";
import path from "node:path";
import type {
  SubagentArtifactInfo,
  SubagentDetail,
  SubagentList,
  SubagentState,
  SubagentSummary,
  TranscriptEntry,
} from "../shared/contracts";
import type { ContextReader } from "./context";
import { REAL_CLI_DIR } from "./paths";
import type { PaseoApi } from "./types";

/**
 * agy runs subagents as conversations of their own. Every conversation keeps a JSON-lines log at
 * `brain/<id>/.system_generated/logs/transcript.jsonl` (agy hands the same path to the parent model).
 * A parent's log holds its `invoke_subagent` and `swarm` calls. agy also persists subagent
 * descriptors, a swarm roster, and reports sent through the inbox or swarm board.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CREATED_ID = /Created the following subagent:[\s\S]*?"conversationId"\s*:\s*"([0-9a-f-]{36})"/i;
const SWARM_CREATED_ID = /"(?:conversation_id|conversationId)"\s*:\s*"([0-9a-f-]{36})"/gi;
const TIME_HEADER = /^(?:(?:Created|Completed) At: [^\n]*\n)+/;
/** A child with no new step for this long is no longer running, whatever its last step says. */
const STALE_MS = 12 * 60_000;
const MAX_DEPTH = 3;
const MAX_ENTRIES = 300;
const MAX_LOG_CACHE = 120;
const MAX_ARTIFACT_BYTES = 256 * 1024;
/** Step states agy may still rewrite in place. */
const UNFINISHED = new Set(["RUNNING", "PENDING", "GENERATING", "WAITING", "QUEUED"]);
/** How far back an unfinished step is looked for when resuming a read. */
const RESUME_WINDOW = 64;

interface ToolCall {
  name: string;
  args: Record<string, unknown>;
}

interface Row {
  step_index: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  content?: string;
  thinking?: string;
  tool_calls?: ToolCall[];
  model?: string;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
}

interface Child {
  id: string;
  role: string | null;
  type: string | null;
  task: string;
  isSwarm?: boolean;
  modelHint?: string;
  /** Discovery time when agy has not created the worker's own log or database yet. */
  discoveredAt?: number;
  /** An empty string means agy recorded the stop without a timestamp. */
  killedAt: string | null;
}

interface SwarmMember {
  id: string;
  model: string | null;
  killed: boolean;
  discoveredAt?: number;
}

interface Report {
  at: string | null;
  content: string;
}

interface CachedLog {
  size: number;
  mtimeMs: number;
  rows: Row[];
  /** Byte offset where each row's line starts. */
  starts: number[];
}

function brainDir(conversationId: string): string {
  return path.join(REAL_CLI_DIR, "brain", conversationId);
}

function logPath(conversationId: string): string {
  return path.join(brainDir(conversationId), ".system_generated", "logs", "transcript.jsonl");
}

function inboxDir(conversationId: string): string {
  return path.join(brainDir(conversationId), ".system_generated", "messages");
}

function swarmDir(conversationId: string): string {
  return path.join(brainDir(conversationId), ".system_generated", "swarm");
}

function jsonObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function textField(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function childId(value: Record<string, unknown>, parentId: string): string | null {
  const id = value.conversation_id ?? value.conversationId;
  return typeof id === "string" && UUID.test(id) && id.toLowerCase() !== parentId.toLowerCase() ? id : null;
}

async function readObject(file: string): Promise<Record<string, unknown> | null> {
  try {
    return jsonObject(JSON.parse(await fs.readFile(file, "utf8")));
  } catch {
    return null;
  }
}

async function swarmMembers(parentId: string): Promise<Map<string, SwarmMember>> {
  const file = path.join(swarmDir(parentId), "members.json");
  const roster = await readObject(file);
  const members = new Map<string, SwarmMember>();
  const records = jsonObject(roster?.members);
  if (!records) return members;
  const discoveredAt = (await fs.stat(file).catch(() => null))?.mtimeMs;
  for (const [name, value] of Object.entries(records)) {
    const record = jsonObject(value);
    if (!record) continue;
    const id = childId(record, parentId);
    if (id) members.set(name, { id, model: textField(record.model), killed: record.killed === true, discoveredAt });
  }
  return members;
}

async function childDescriptors(parentId: string): Promise<Array<Child & { spawnStepIndex: number }>> {
  const dir = path.join(brainDir(parentId), ".system_generated", "subagents");
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  const descriptors = await Promise.all(names.filter((name) => name.endsWith(".json")).sort().map(async (name) => {
    const file = path.join(dir, name);
    const record = await readObject(file);
    if (!record) return null;
    const id = childId(record, parentId);
    if (!id) return null;
    const descriptor = jsonObject(record.subagentDescriptor ?? record.descriptor);
    return {
      id,
      role: textField(descriptor?.role),
      type: textField(descriptor?.typeName),
      task: "",
      discoveredAt: (await fs.stat(file).catch(() => null))?.mtimeMs,
      killedAt: typeof record.state === "string" && /KILLED|STOPPED|TERMINATED|CANCELED|DEAD/i.test(record.state) ? "" : null,
      spawnStepIndex: typeof record.spawnStepIndex === "number" ? record.spawnStepIndex : Number.MAX_SAFE_INTEGER,
    };
  }));
  return descriptors.filter((entry) => entry !== null).sort((a, b) => a.spawnStepIndex - b.spawnStepIndex);
}

/**
 * Tool arguments are JSON-encoded strings in the log (`"Role": "\"Auditor\""`). Long values are
 * cut short by agy, which leaves an unterminated JSON string; those are decoded leniently.
 */
function argValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const text = value.trim();
  if (!text || !/^["[{]|^(true|false|null|-?\d)/.test(text)) return value;
  try {
    return JSON.parse(text);
  } catch {
    if (!text.startsWith('"')) return value;
    const body = text.slice(1).replace(/\\$/, "");
    try {
      return JSON.parse(`"${body}"`);
    } catch {
      return body.replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
  }
}

function argText(call: ToolCall, key: string): string | null {
  const value = argValue(call.args?.[key]);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function oneLine(text: string, max = 140): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

const SUMMARY_KEYS = [
  "toolSummary",
  "CommandLine",
  "Path",
  "AbsolutePath",
  "TargetFile",
  "File",
  "DirectoryPath",
  "SearchPath",
  "Query",
  "Pattern",
  "Url",
  "Role",
  "Action",
];

export function describeCall(call: ToolCall): string {
  const pathLike = new Set(["Path", "AbsolutePath", "TargetFile", "File", "DirectoryPath", "SearchPath"]);
  for (const key of SUMMARY_KEYS) {
    const value = argText(call, key);
    if (!value) continue;
    if (pathLike.has(key)) {
      const start = argText(call, "StartLine");
      const end = argText(call, "EndLine");
      const range = start && end ? ` ${start}–${end}` : "";
      return oneLine(`${path.basename(value)}${range}`);
    }
    return oneLine(value);
  }
  for (const value of Object.values(call.args ?? {})) {
    const parsed = argValue(value);
    if (typeof parsed === "string" && parsed.trim()) return oneLine(parsed);
  }
  return "";
}

function stripTimes(text: string): string {
  return text.replace(TIME_HEADER, "").trim();
}

/** Reads both the JSON roster printed by `swarm add` and partially logged tool results. */
function swarmAddWorkers(content: string, parentId: string): Map<string, string | null> {
  const workers = new Map<string, string | null>();
  for (const match of content.matchAll(SWARM_CREATED_ID)) {
    const id = match[1]!;
    if (UUID.test(id) && id.toLowerCase() !== parentId.toLowerCase()) workers.set(id, null);
  }
  function visit(value: unknown): void {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    const record = jsonObject(value);
    if (!record) return;
    const id = childId(record, parentId);
    if (id) workers.set(id, textField(record.name) ?? workers.get(id) ?? null);
    for (const item of Object.values(record)) visit(item);
  }
  const start = content.search(/[\[{]/);
  const end = Math.max(content.lastIndexOf("}"), content.lastIndexOf("]"));
  if (start < 0 || end < start) return workers;
  try {
    visit(JSON.parse(content.slice(start, end + 1)));
  } catch {
    // A tool result can contain several JSON objects, or end in a truncated one.
    for (const [object] of content.matchAll(/\{[^{}]*\}/g)) {
      try { visit(JSON.parse(object)); } catch { /* Keep the id found in the text. */ }
    }
  }
  return workers;
}

function clip(text: string | null | undefined, max: number): string | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

/** The text of a message, without agy's `<SYSTEM_MESSAGE>` or `<USER_REQUEST>` wrapper. */
function messageBody(content: string): string {
  if (content.includes("<SYSTEM_MESSAGE>")) {
    const inner = /content=([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/.exec(content)?.[1];
    if (inner !== undefined) return inner.trim();
  }
  const request = /<USER_REQUEST>([\s\S]*?)(?:<\/USER_REQUEST>|$)/.exec(content)?.[1];
  return (request ?? content).trim();
}

/** A swarm worker can receive a board notification before its first message from the parent. */
function sentBy(rows: readonly Row[], parentId: string): boolean | null {
  let anotherParent = false;
  for (const row of rows) {
    if (row.type !== "SYSTEM_MESSAGE" && row.type !== "USER_INPUT") continue;
    for (const [, sender] of (row.content ?? "").matchAll(/\bsender=([0-9a-f-]{36})(?![0-9a-f-])/gi)) {
      if (!sender || !UUID.test(sender)) continue;
      if (sender.toLowerCase() === parentId.toLowerCase()) return true;
      anotherParent = true;
    }
  }
  return anotherParent ? false : null;
}

/** Roles and types `manage_subagents` listed, by conversation id. */
function listedRoles(content: string): Map<string, { role: string | null; type: string | null }> {
  const result = new Map<string, { role: string | null; type: string | null }>();
  const start = content.indexOf("[");
  const end = content.lastIndexOf("]");
  if (start < 0 || end <= start) return result;
  try {
    const entries: unknown = JSON.parse(content.slice(start, end + 1));
    for (const entry of Array.isArray(entries) ? entries : []) {
      const record = entry as { conversationId?: unknown; role?: unknown; type?: unknown };
      if (typeof record.conversationId !== "string") continue;
      result.set(record.conversationId, {
        role: typeof record.role === "string" ? record.role : null,
        type: typeof record.type === "string" ? record.type : null,
      });
    }
  } catch {
    // Not a list.
  }
  return result;
}

function parseTime(iso: string | null | undefined): number {
  if (!iso) return NaN;
  return Date.parse(iso);
}

/** Lists user-facing artifact files saved directly under a subagent's brain directory. */
async function listArtifacts(conversationId: string): Promise<SubagentArtifactInfo[]> {
  const root = brainDir(conversationId);
  const rootStat = await fs.lstat(root).catch(() => null);
  if (!rootStat?.isDirectory()) return [];
  const found: SubagentArtifactInfo[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 2) await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (entry.name.endsWith(".metadata.json") || entry.name.endsWith(".resolved")) continue;
      const stat = await fs.stat(full).catch(() => null);
      if (!stat) continue;
      const rel = path.relative(root, full).split(path.sep).join("/");
      found.push({
        path: rel,
        name: entry.name,
        size: stat.size,
        updatedAt: new Date(stat.mtimeMs).toISOString(),
        isMarkdown: /\.(md|markdown)$/i.test(entry.name),
      });
    }
  }
  await walk(root, 0);
  return found.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, 40);
}

export class SubagentReader {
  private readonly logs = new Map<string, CachedLog>();
  private readonly listCache = new Map<string, { at: number; value: SubagentList }>();

  constructor(private readonly agents: ContextReader) {}

  private rememberLog(file: string, entry: CachedLog): void {
    this.logs.delete(file);
    this.logs.set(file, entry);
    if (this.logs.size > MAX_LOG_CACHE) {
      const oldest = this.logs.keys().next().value;
      if (oldest) this.logs.delete(oldest);
    }
  }

  /**
   * Reads a conversation log incrementally. agy appends a line per step and rewrites a step's line
   * while it runs, so reading resumes at the earliest step that may still change.
   */
  private async rows(conversationId: string): Promise<{ rows: Row[]; mtimeMs: number } | null> {
    const file = logPath(conversationId);
    const stat = await fs.stat(file).catch(() => null);
    if (!stat?.isFile()) return null;
    const cached = this.logs.get(file);
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      this.rememberLog(file, cached);
      return { rows: cached.rows, mtimeMs: stat.mtimeMs };
    }
    let keep = 0;
    if (cached?.rows.length) {
      keep = cached.rows.length - 1;
      for (let index = Math.max(0, cached.rows.length - RESUME_WINDOW); index < cached.rows.length; index += 1) {
        if (UNFINISHED.has(cached.rows[index]!.status ?? "")) {
          keep = index;
          break;
        }
      }
    }
    const offset = cached?.rows.length ? cached.starts[keep]! : 0;
    const parsed = await readRows(file, offset, stat.size);
    // The first line read must be the step it resumes at; anything else means the file was rewritten.
    const aligned =
      !cached?.rows.length || (parsed !== null && parsed.rows[0]?.step_index === cached.rows[keep]!.step_index);
    const next: CachedLog = aligned && parsed
      ? {
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          rows: [...(cached?.rows.slice(0, keep) ?? []), ...parsed.rows],
          starts: [...(cached?.starts.slice(0, keep) ?? []), ...parsed.starts],
        }
      : { size: stat.size, mtimeMs: stat.mtimeMs, ...((await readRows(file, 0, stat.size)) ?? { rows: [], starts: [] }) };
    dedupe(next);
    this.rememberLog(file, next);
    return { rows: next.rows, mtimeMs: stat.mtimeMs };
  }

  /**
   * The children a conversation created, with the role and task it gave each. Each tool call of a
   * response gets one result line, in call order, before the next response; an `invoke_subagent`
   * result names the conversation it created.
   */
  private async children(conversationId: string, members: ReadonlyMap<string, SwarmMember>): Promise<Child[]> {
    const [log, descriptors] = await Promise.all([this.rows(conversationId), childDescriptors(conversationId)]);
    const found = new Map<string, Child>();
    const killed = new Map<string, string>();
    const killedWorkers = new Map<string, string>();
    const listed = new Map<string, { role: string | null; type: string | null }>();
    let queue: ToolCall[] = [];
    for (const row of log?.rows ?? []) {
      if (row.type === "PLANNER_RESPONSE") {
        // A result that never arrived must not shift the next response's pairing.
        queue = [...(row.tool_calls ?? [])];
        for (const call of queue) {
          if (call.name === "swarm" && argText(call, "action") === "kill") {
            const name = argText(call, "name");
            if (name) killedWorkers.set(name, row.created_at ?? "");
          }
          if (call.name !== "manage_subagents") continue;
          const action = argText(call, "Action");
          const at = row.created_at ?? "";
          if (action === "kill") {
            const ids = argValue(call.args?.ConversationIds);
            for (const id of Array.isArray(ids) ? ids : []) {
              if (typeof id === "string") killed.set(id, at);
            }
          } else if (action === "kill_all") {
            // Every subagent spawned before this `kill_all` call was terminated.
            for (const child of found.values()) {
              if (!killed.has(child.id)) killed.set(child.id, at);
            }
          }
        }
        continue;
      }
      if (row.type !== "GENERIC") continue;
      const call = queue.shift();
      if (!call || !row.content) continue;
      if (call.name === "manage_subagents") {
        for (const [id, entry] of listedRoles(row.content)) listed.set(id, entry);
        continue;
      }
      if (call.name === "swarm" && argText(call, "action") === "add") {
        const workers = swarmAddWorkers(row.content, conversationId);
        const name = argText(call, "name");
        const brief = argText(call, "brief");
        const modelHint = argText(call, "model") ?? undefined;
        const tasks = argValue(call.args?.tasks);
        const count = argValue(call.args?.n);
        const batch = workers.size > 1 || (typeof count === "number" && count > 1) || (Array.isArray(tasks) && tasks.length > 1);
        const discoveredAt = parseTime(row.created_at) || undefined;
        let index = 0;
        for (const [id, resultName] of workers) {
          const role = resultName ?? (name && batch ? `${name}-${index + 1}` : name);
          const task = Array.isArray(tasks) ? textField(tasks[index]) : null;
          index += 1;
          if (found.has(id)) continue;
          found.set(id, {
            id, role, type: "swarm", isSwarm: true, modelHint, discoveredAt,
            task: [task, brief].filter(Boolean).join("\n\n"),
            killedAt: null,
          });
        }
        continue;
      }
      if (call.name !== "invoke_subagent") continue;
      const id = CREATED_ID.exec(row.content)?.[1];
      if (!id || !UUID.test(id) || found.has(id)) continue;
      found.set(id, {
        id,
        role: argText(call, "Role"),
        type: argText(call, "TypeName"),
        task: argText(call, "Prompt") ?? "",
        killedAt: null,
      });
    }
    for (const [name, member] of members) {
      const child: Child = found.get(member.id) ?? { id: member.id, role: null, type: null, task: "", killedAt: null };
      child.role ??= name;
      child.type ??= "swarm";
      child.isSwarm = true;
      child.modelHint ??= member.model ?? undefined;
      child.discoveredAt ??= member.discoveredAt;
      const killedAt = killedWorkers.get(name);
      if (killedAt !== undefined) child.killedAt = killedAt;
      else if (member.killed) child.killedAt ??= "";
      found.set(member.id, child);
    }
    for (const descriptor of descriptors) {
      const child = found.get(descriptor.id);
      if (!child) found.set(descriptor.id, descriptor);
      else {
        child.role ??= descriptor.role;
        child.type ??= descriptor.type;
        child.discoveredAt ??= descriptor.discoveredAt;
        child.killedAt ??= descriptor.killedAt;
      }
    }
    for (const child of found.values()) {
      if (killed.has(child.id)) child.killedAt = killed.get(child.id) ?? "";
      if (child.isSwarm && child.role) child.killedAt = killedWorkers.get(child.role) ?? child.killedAt;
      const entry = listed.get(child.id);
      child.role ??= entry?.role ?? null;
      child.type ??= entry?.type ?? null;
    }
    return [...found.values()];
  }

  /** The latest inbox report by sender, with a swarm board post as a fallback. */
  private async reports(conversationId: string, roster?: ReadonlyMap<string, SwarmMember>): Promise<Map<string, Report>> {
    const result = new Map<string, Report>();
    const dir = inboxDir(conversationId);
    const names = await fs.readdir(dir).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.endsWith(".json") || name === "read.json") continue;
      try {
        const message = JSON.parse(await fs.readFile(path.join(dir, name), "utf8")) as {
          sender?: unknown;
          timestamp?: unknown;
          content?: unknown;
        };
        if (typeof message.sender !== "string" || typeof message.content !== "string") continue;
        const at = typeof message.timestamp === "string" ? message.timestamp : null;
        const previous = result.get(message.sender);
        if (!previous || (at && (!previous.at || at > previous.at))) {
          result.set(message.sender, { at, content: message.content });
        }
      } catch {
        // Not a message file.
      }
    }
    const members = roster ?? await swarmMembers(conversationId);
    if (!members.size) return result;
    const board = await fs.readFile(path.join(swarmDir(conversationId), "board.jsonl"), "utf8").catch(() => "");
    const latest = new Map<string, Report & { seq: number }>();
    for (const line of board.split("\n")) {
      if (!line.trim()) continue;
      try {
        const post = JSON.parse(line) as { agent?: unknown; text?: unknown; seq?: unknown; time?: unknown } | null;
        if (!post || typeof post.agent !== "string" || typeof post.text !== "string" || typeof post.seq !== "number") continue;
        const member = members.get(post.agent);
        if (!member || result.has(member.id)) continue;
        const previous = latest.get(member.id);
        if (!previous || post.seq >= previous.seq) {
          const rawTime = textField(post.time);
          const timeMs = parseTime(rawTime);
          const at = Number.isFinite(timeMs) ? new Date(timeMs).toISOString() : rawTime;
          latest.set(member.id, { seq: post.seq, at, content: post.text });
        }
      } catch {
        // The board can end with a line agy has not finished writing.
      }
    }
    for (const [id, report] of latest) result.set(id, report);
    return result;
  }

  private async summarize(
    child: Child,
    parentId: string,
    depth: number,
    reported: Report | undefined,
    parentClosed: boolean,
  ): Promise<SubagentSummary> {
    const log = await this.rows(child.id);
    const rows = log?.rows ?? [];
    let tools = 0;
    let input = 0;
    let output = 0;
    let cached = 0;
    let model: string | null = null;
    let lastCall: ToolCall | null = null;
    let lastInputTime = NaN;
    let pendingCalls: ToolCall[] = [];
    let waitDone = false;
    for (const row of rows) {
      tools += row.tool_calls?.length ?? 0;
      input += row.input_tokens ?? 0;
      output += row.output_tokens ?? 0;
      cached += row.cache_read_tokens ?? 0;
      if (row.model) model = row.model;
      if (row.type === "SYSTEM_MESSAGE" || row.type === "USER_INPUT") {
        const at = parseTime(row.created_at);
        if (Number.isFinite(at)) lastInputTime = at;
        waitDone = false;
        pendingCalls = [];
      }
      const calls = row.tool_calls ?? [];
      if (calls.length) lastCall = calls[calls.length - 1]!;
      if (row.type === "PLANNER_RESPONSE") {
        pendingCalls = [...calls];
        waitDone = false;
      } else if (row.type === "GENERIC" && pendingCalls.shift()?.name === "swarm_wait") {
        waitDone = row.status === "DONE";
      }
      if (UNFINISHED.has(row.status ?? "")) waitDone = false;
    }
    const last = rows[rows.length - 1];
    const dbStat = await fs
      .stat(path.join(REAL_CLI_DIR, "conversations", `${child.id}.db-wal`))
      .catch(() => fs.stat(path.join(REAL_CLI_DIR, "conversations", `${child.id}.db`)).catch(() => null));
    const touched = Math.max(log?.mtimeMs ?? 0, dbStat?.mtimeMs ?? 0) || child.discoveredAt || 0;
    const finalAnswer = last?.type === "PLANNER_RESPONSE" && last.status === "DONE" && !(last.tool_calls?.length);
    // A report only covers the latest turn if it was sent after (or alongside) the latest input to the subagent.
    const reportedMs = parseTime(reported?.at);
    const reportedCurrentTurn = Boolean(
      reported && (!Number.isFinite(lastInputTime) || !Number.isFinite(reportedMs) || reportedMs >= lastInputTime - 2000),
    );
    // A tool error is routine; an error in the model's own step ends the run.
    const failed = Boolean(last && (last.type?.includes("ERROR") || (last.status === "ERROR" && last.type !== "GENERIC")));
    let state: SubagentState;
    let phase: "thinking" | "tool" | null = null;
    if (child.killedAt !== null && (child.isSwarm || !(finalAnswer && reportedCurrentTurn))) state = "stopped";
    else if (!last) state = parentClosed ? "stopped" : "running";
    else if (last.status === "CANCELED" || last.status === "INTERRUPTED") state = "stopped";
    else if (failed) state = "failed";
    else if (finalAnswer || waitDone) state = reportedCurrentTurn ? "done" : parentClosed ? "stopped" : "idle";
    else {
      state = "running";
      phase = last.type === "PLANNER_RESPONSE" && last.tool_calls?.length && last.status === "DONE" ? "tool" : "thinking";
      if (last.type === "GENERIC" && last.status === "RUNNING") phase = "tool";
    }
    if (state === "running" && (parentClosed || Date.now() - touched > STALE_MS)) {
      state = "stopped";
      phase = null;
    }
    const activity =
      state === "running" && phase === "thinking"
        ? null
        : lastCall
          ? `${lastCall.name}${describeCall(lastCall) ? ` · ${describeCall(lastCall)}` : ""}`
          : null;
    const updatedAt = last?.created_at ?? (touched ? new Date(touched).toISOString() : null);
    // Swarm's first message can be a board notification; its task comes from the add call.
    const task = child.isSwarm && child.task
      ? child.task
      : messageBody(rows.find((row) => row.type === "SYSTEM_MESSAGE")?.content ?? "") || child.task;
    return {
      id: child.id,
      parentId,
      depth,
      role: child.role,
      type: child.type,
      task: oneLine(task, 600),
      state,
      phase,
      activity,
      steps: rows.length,
      tools,
      model: model ?? child.modelHint ?? null,
      inputTokens: input,
      outputTokens: output,
      cachedTokens: cached,
      startedAt: rows[0]?.created_at ?? null,
      updatedAt,
      reportedAt: reportedCurrentTurn ? (reported?.at ?? null) : null,
    };
  }

  private async collect(
    conversationId: string,
    depth: number,
    parentClosed: boolean,
    out: SubagentSummary[],
    visited: Set<string>,
  ): Promise<void> {
    if (depth > MAX_DEPTH) return;
    const members = await swarmMembers(conversationId);
    const children = await this.children(conversationId, members);
    if (!children.length) return;
    const inbox = await this.reports(conversationId, members);
    for (const child of children) {
      const key = child.id.toLowerCase();
      if (visited.has(key)) continue;
      const own = await this.rows(child.id);
      if (own && sentBy(own.rows, conversationId) === false) continue;
      visited.add(key);
      const summary = await this.summarize(child, conversationId, depth, inbox.get(child.id), parentClosed);
      out.push(summary);
      await this.collect(child.id, depth + 1, parentClosed || summary.state === "stopped", out, visited);
    }
  }

  async list(paseo: PaseoApi, agentId: string): Promise<SubagentList> {
    const cached = this.listCache.get(agentId);
    if (cached && Date.now() - cached.at < 1500) return cached.value;
    const info = await this.agents.conversationOf(paseo, agentId);
    const value: SubagentList = { conversationId: info?.conversationId ?? null, subagents: [] };
    if (info?.conversationId) {
      await this.collect(info.conversationId, 1, info.closed, value.subagents, new Set([info.conversationId.toLowerCase()]));
    }
    this.listCache.set(agentId, { at: Date.now(), value });
    return value;
  }

  async counts(paseo: PaseoApi, agentIds: readonly string[]): Promise<Record<string, { total: number; running: number }>> {
    const result: Record<string, { total: number; running: number }> = {};
    await Promise.all(
      [...new Set(agentIds)].map(async (agentId) => {
        const list = await this.list(paseo, agentId).catch(() => null);
        if (!list) return;
        result[agentId] = {
          total: list.subagents.length,
          running: list.subagents.filter((subagent) => subagent.state === "running").length,
        };
      }),
    );
    return result;
  }

  async detail(paseo: PaseoApi, agentId: string, subagentId: string): Promise<SubagentDetail> {
    const list = await this.list(paseo, agentId);
    const summary = list.subagents.find((subagent) => subagent.id === subagentId) ?? null;
    // Only conversations this agent created can be read through it.
    if (!summary) return { summary: null, entries: [], report: null, artifacts: [], truncated: false };
    const [log, inbox, artifacts] = await Promise.all([
      this.rows(subagentId),
      this.reports(summary.parentId),
      listArtifacts(subagentId),
    ]);
    const rows = log?.rows ?? [];
    const entries: TranscriptEntry[] = [];
    const open: TranscriptEntry["tools"] = [];
    let report: string | null = null;
    for (const row of rows) {
      if (row.type === "SYSTEM_MESSAGE" || row.type === "USER_INPUT") {
        entries.push({
          index: row.step_index,
          kind: entries.length === 0 ? "task" : "message",
          at: row.created_at ?? null,
          text: clip(messageBody(row.content ?? ""), 4000),
          thinking: null,
          tools: [],
          model: null,
        });
        continue;
      }
      if (row.type === "PLANNER_RESPONSE") {
        const tools = (row.tool_calls ?? []).map((call) => {
          const recipient = argText(call, "Recipient");
          if (call.name === "send_message" && (!recipient || recipient === summary.parentId)) {
            report = argText(call, "Message") ?? report;
          }
          return { name: call.name, summary: describeCall(call), output: null, failed: false };
        });
        // Results of an interrupted response never arrive; they must not shift this one's.
        open.length = 0;
        open.push(...tools);
        entries.push({
          index: row.step_index,
          kind: row.status === "ERROR" ? "error" : "response",
          at: row.created_at ?? null,
          text: clip(row.content, 4000),
          thinking: clip(row.thinking, 1500),
          tools,
          model: row.model ?? null,
        });
        continue;
      }
      if (row.type === "GENERIC") {
        const tool = open.shift();
        if (tool) {
          tool.output = clip(stripTimes(row.content ?? ""), 1200);
          tool.failed = row.status === "ERROR";
        }
        continue;
      }
      if (row.type?.includes("ERROR") || row.status === "ERROR") {
        entries.push({
          index: row.step_index,
          kind: "error",
          at: row.created_at ?? null,
          text: clip(row.content, 1200),
          thinking: null,
          tools: [],
          model: null,
        });
      }
    }
    const full = inbox.get(subagentId)?.content ?? null;
    const truncated = entries.length > MAX_ENTRIES;
    const task = entries[0]?.kind === "task" ? entries[0] : null;
    return {
      summary,
      // Keep the task when only the latest steps fit.
      entries: truncated ? [...(task ? [task] : []), ...entries.slice(-(MAX_ENTRIES - 1))] : entries,
      report: full ?? report,
      artifacts,
      truncated,
    };
  }

  /** Reads a text artifact written by a subagent inside its own brain folder (never follows symlinks). */
  async artifact(
    paseo: PaseoApi,
    agentId: string,
    subagentId: string,
    relativePath: string,
  ): Promise<{ path: string; content: string; truncated: boolean; isMarkdown: boolean }> {
    const list = await this.list(paseo, agentId);
    if (!list.subagents.some((subagent) => subagent.id === subagentId)) {
      throw new Error("That subagent does not belong to this agent.");
    }
    const root = brainDir(subagentId);
    const rootStat = await fs.lstat(root).catch(() => null);
    if (!rootStat?.isDirectory()) throw new Error("Artifact could not be read.");
    const cleaned = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
    const parts = cleaned.split("/");
    if (!cleaned || parts.some((part) => !part || part === "." || part === ".." || part.startsWith("."))) {
      throw new Error("Invalid artifact path.");
    }
    const target = path.resolve(root, cleaned);
    if (!target.startsWith(root + path.sep)) throw new Error("Invalid artifact path.");
    // Verify every segment from root to target is a real directory or file, never a symlink.
    let current = root;
    for (let i = 0; i < parts.length; i += 1) {
      current = path.join(current, parts[i]!);
      const entryStat = await fs.lstat(current).catch(() => null);
      if (!entryStat || entryStat.isSymbolicLink()) throw new Error("Artifact could not be read.");
      if (i < parts.length - 1 ? !entryStat.isDirectory() : !entryStat.isFile()) {
        throw new Error(i < parts.length - 1 ? "Artifact could not be read." : "Artifact is not a file.");
      }
    }
    const handle = await fs.open(target, "r");
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new Error("Artifact is not a file.");
      const toRead = Math.min(stat.size, MAX_ARTIFACT_BYTES);
      const buffer = Buffer.alloc(toRead);
      let filled = 0;
      while (filled < toRead) {
        const { bytesRead } = await handle.read(buffer, filled, toRead - filled, filled);
        if (bytesRead <= 0) break;
        filled += bytesRead;
      }
      return {
        path: cleaned,
        content: buffer.subarray(0, filled).toString("utf8"),
        truncated: stat.size > MAX_ARTIFACT_BYTES,
        isMarkdown: /\.(md|markdown)$/i.test(cleaned),
      };
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  forget(agentId: string): void {
    const cached = this.listCache.get(agentId);
    if (cached) {
      if (cached.value.conversationId) this.logs.delete(logPath(cached.value.conversationId));
      for (const subagent of cached.value.subagents) this.logs.delete(logPath(subagent.id));
    }
    this.listCache.delete(agentId);
  }
}

/** Parses the complete lines of `file` between `from` and `to`, with each line's start offset. */
async function readRows(file: string, from: number, to: number): Promise<{ rows: Row[]; starts: number[] } | null> {
  const length = Math.max(0, to - from);
  const buffer = Buffer.alloc(length);
  const handle = await fs.open(file, "r").catch(() => null);
  if (!handle) return null;
  let totalRead = 0;
  try {
    while (totalRead < length) {
      const { bytesRead } = await handle.read(buffer, totalRead, length - totalRead, from + totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
  } finally {
    await handle.close();
  }
  const view = buffer.subarray(0, totalRead);
  const rows: Row[] = [];
  const starts: number[] = [];
  let start = 0;
  for (;;) {
    const newline = view.indexOf(0x0a, start);
    // A line without its newline is still being written: leave it for the next read.
    if (newline < 0) break;
    const line = view.subarray(start, newline).toString("utf8").trim();
    if (line) {
      try {
        const row = JSON.parse(line) as Row;
        if (typeof row.step_index === "number") {
          rows.push(row);
          starts.push(from + start);
        }
      } catch {
        if (rows.length === 0 && from > 0) return null;
      }
    }
    start = newline + 1;
  }
  return { rows, starts };
}

/** Keeps the newest line of a step that agy wrote more than once. */
function dedupe(log: CachedLog): void {
  const seen = new Set<number>();
  let duplicate = false;
  for (const row of log.rows) {
    if (seen.has(row.step_index)) duplicate = true;
    seen.add(row.step_index);
  }
  if (!duplicate) return;
  const rows: Row[] = [];
  const starts: number[] = [];
  const kept = new Set<number>();
  for (let index = log.rows.length - 1; index >= 0; index -= 1) {
    const row = log.rows[index]!;
    if (kept.has(row.step_index)) continue;
    kept.add(row.step_index);
    rows.unshift(row);
    starts.unshift(log.starts[index]!);
  }
  log.rows = rows;
  log.starts = starts;
}
