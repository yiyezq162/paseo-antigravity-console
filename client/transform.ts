import type { PluginTimelineItem, PluginTimelineTransformResult } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  ASK_QUESTION_TIMELINE_KIND,
  SUBAGENT_LIST_TIMELINE_KIND,
  SUBAGENT_TIMELINE_KIND,
  type AskQuestionCard,
  type SubagentCard,
  type SubagentCheck,
} from "../shared/contracts";
import {
  extractToolOutput,
  formatQuestionEcho,
  normalizeEchoText,
  parseAskQuestions,
} from "./questionModel";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_ANYWHERE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const UUID_GLOBAL = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** agy logs live under `<home>/.gemini/antigravity-cli/brain/<conversation>/`. */
const AGY_LOG = /[/\\]brain[/\\][0-9a-f-]{36}[/\\]/i;
const MAX_ECHO_CACHE = 200;

export interface SwarmToolCallInput {
  callId: string;
  status: SubagentCard["status"];
  input: unknown;
  output: unknown;
}

export interface SwarmWorkerCardSpec {
  id: string;
  role: string | null;
  task: string;
}

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function readConversationId(record: Readonly<Record<string, unknown>>): string {
  for (const key of ["conversation_id", "conversationId", "id"] as const) {
    const val = record[key];
    if (typeof val === "string" && UUID.test(val.trim())) return val.trim();
  }
  return "";
}

export function extractChildId(output: unknown): string {
  const text = extractToolOutput(output);
  if (text) return UUID_ANYWHERE.exec(text)?.[0] ?? "";
  if (output && typeof output === "object") {
    const id = readConversationId(output as Record<string, unknown>);
    if (id) return id;
  }
  return "";
}

function parseJsonValue(output: unknown): unknown {
  if (typeof output === "string") {
    const trimmed = output.trim();
    if (!trimmed) return null;
    try {
      return JSON.parse(trimmed);
    } catch {
      const arrayStart = trimmed.indexOf("[");
      const arrayEnd = trimmed.lastIndexOf("]");
      if (arrayStart >= 0 && arrayEnd > arrayStart) {
        try {
          return JSON.parse(trimmed.slice(arrayStart, arrayEnd + 1));
        } catch {
          // Fall through to object slice.
        }
      }
      const objStart = trimmed.indexOf("{");
      const objEnd = trimmed.lastIndexOf("}");
      if (objStart >= 0 && objEnd > objStart) {
        try {
          return JSON.parse(trimmed.slice(objStart, objEnd + 1));
        } catch {
          return null;
        }
      }
      return null;
    }
  }
  if (output && typeof output === "object" && !Array.isArray(output)) {
    const record = output as Record<string, unknown>;
    if (
      typeof record.output === "string" &&
      !("conversation_id" in record) &&
      !("conversationId" in record) &&
      !("members" in record) &&
      !("workers" in record) &&
      !("roster" in record) &&
      !("added" in record)
    ) {
      return parseJsonValue(record.output);
    }
  }
  return output ?? null;
}

interface ParsedSwarmEntry {
  id: string;
  name: string | null;
  state: string | null;
}

function collectSwarmEntries(value: unknown, out: ParsedSwarmEntry[], seenIds: Set<string>): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectSwarmEntries(item, out, seenIds);
    return;
  }
  const record = value as Record<string, unknown>;
  const id = readConversationId(record);
  const name = readString(record.name) ?? readString(record.role);
  const state = readString(record.state) ?? readString(record.status);

  if (id || (name && state)) {
    if (!id || !seenIds.has(id)) {
      if (id) seenIds.add(id);
      out.push({ id, name, state });
    }
  }

  for (const key of ["workers", "members", "added", "roster", "agents", "items", "swarm"] as const) {
    if (key in record) collectSwarmEntries(record[key], out, seenIds);
  }
}

function parseSwarmOutputEntries(output: unknown): ParsedSwarmEntry[] {
  const entries: ParsedSwarmEntry[] = [];
  const seenIds = new Set<string>();
  const parsed = parseJsonValue(output);
  if (parsed) collectSwarmEntries(parsed, entries, seenIds);
  if (entries.length > 0) return entries;

  const text = extractToolOutput(output);
  if (!text) return entries;

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const idMatch = UUID_ANYWHERE.exec(trimmed);
    const id = idMatch?.[0] ?? "";
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    const nameMatch =
      /(?:^|[\s@])([a-z0-9][a-z0-9_-]{0,23})(?:\s*[:(\[]|\s+-\s+|\s+→)/i.exec(trimmed) ??
      /"(?:name|role)"\s*:\s*"([^"]+)"/i.exec(trimmed);
    entries.push({ id, name: nameMatch?.[1] ?? null, state: null });
  }

  if (entries.length === 0) {
    for (const match of text.matchAll(UUID_GLOBAL)) {
      const id = match[0];
      if (!seenIds.has(id)) {
        seenIds.add(id);
        entries.push({ id, name: null, state: null });
      }
    }
  }
  return entries;
}

function normalizeSwarmState(state: string): string {
  const value = state.trim().toLowerCase();
  if (value === "working" || value === "running" || value === "active") return "running";
  if (value === "waiting" || value === "idle") return "idle";
  if (value === "done" || value === "completed" || value === "finished") return "done";
  if (value === "stopped" || value === "killed" || value === "canceled" || value === "cancelled") return "stopped";
  if (value === "failed" || value === "error") return "failed";
  return value;
}

export function extractSwarmWorkers(input: unknown, output: unknown): SwarmWorkerCardSpec[] {
  const record = (input && typeof input === "object" ? input : {}) as {
    name?: unknown;
    brief?: unknown;
    n?: unknown;
    tasks?: unknown;
  };
  const baseName = readString(record.name);
  const brief = typeof record.brief === "string" ? record.brief.trim() : "";
  const rawTasks = Array.isArray(record.tasks)
    ? record.tasks.filter((task): task is string => typeof task === "string" && task.trim().length > 0).map((t) => t.trim())
    : [];
  const repeatCount =
    typeof record.n === "number" && Number.isFinite(record.n) && record.n > 1 ? Math.floor(record.n) : 1;

  const expected: Array<{ role: string | null; task: string }> =
    rawTasks.length > 0
      ? rawTasks.map((slice, index) => ({
          role: baseName ? `${baseName}-${index + 1}` : null,
          task: brief ? `${slice}\n\n${brief}` : slice,
        }))
      : repeatCount > 1
        ? Array.from({ length: repeatCount }, (_, index) => ({
            role: baseName ? `${baseName}-${index + 1}` : null,
            task: brief,
          }))
        : [{ role: baseName, task: brief }];

  const returned = parseSwarmOutputEntries(output).filter((entry) => entry.id || entry.name);
  const total = Math.max(expected.length, returned.length);
  const usedReturned = new Set<number>();

  return Array.from({ length: total }, (_, index) => {
    const spec = expected[index];
    let matchIndex = -1;
    if (spec?.role) {
      matchIndex = returned.findIndex((entry, idx) => !usedReturned.has(idx) && entry.name === spec.role);
    }
    if (matchIndex < 0 && index < returned.length && !usedReturned.has(index)) {
      matchIndex = index;
    }
    if (matchIndex < 0) {
      matchIndex = returned.findIndex((_, idx) => !usedReturned.has(idx));
    }
    const matched = matchIndex >= 0 ? returned[matchIndex] : undefined;
    if (matchIndex >= 0) usedReturned.add(matchIndex);

    const fallbackRole = baseName ? (total > 1 ? `${baseName}-${index + 1}` : baseName) : null;
    return {
      id: matched?.id ?? "",
      role: matched?.name ?? spec?.role ?? fallbackRole,
      task: cut((spec?.task ?? brief).trim(), 600),
    };
  });
}

function swarmStatusStates(output: unknown): SubagentCheck["states"] {
  const entries = parseSwarmOutputEntries(output);
  if (entries.length > 0) {
    return entries.map((entry, index) => ({
      id: entry.id || entry.name || `#${index + 1}`,
      role: entry.name,
      state: entry.state ? normalizeSwarmState(entry.state) : "idle",
    }));
  }
  const text = extractToolOutput(output);
  if (!text) return [];
  const states: SubagentCheck["states"] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /\b(working|waiting|stopped|killed|running|idle|done|failed)\b/i.exec(trimmed);
    if (!match) continue;
    const roleMatch = /^(?:[-*•]\s*)?@?([a-z0-9][a-z0-9_-]{0,23})\b/i.exec(trimmed);
    const id = UUID_ANYWHERE.exec(trimmed)?.[0] ?? roleMatch?.[1] ?? `#${states.length + 1}`;
    states.push({
      id,
      role: roleMatch?.[1] ?? null,
      state: normalizeSwarmState(match[1]!),
    });
  }
  return states;
}

export function transformSwarmCall(call: SwarmToolCallInput): PluginTimelineTransformResult | undefined {
  const input = (call.input && typeof call.input === "object" ? call.input : null) as {
    action?: unknown;
    name?: unknown;
    title?: unknown;
    model?: unknown;
  } | null;
  const action = readString(input?.action);
  if (!action) return undefined;

  if (action === "add") {
    const workers = extractSwarmWorkers(call.input, call.output);
    const items: PluginTimelineItem[] = workers.map((worker, index) => {
      const data: SubagentCard = {
        id: worker.id,
        role: worker.role,
        type: "swarm",
        task: worker.task,
        status: call.status,
      };
      return {
        type: "plugin",
        ...(workers.length > 1 ? { id: `${call.callId}-${index}` } : {}),
        kind: SUBAGENT_TIMELINE_KIND,
        version: 1,
        data,
      };
    });
    return { items };
  }

  let data: SubagentCheck;
  if (action === "status") {
    data = {
      action: "swarm:status",
      states: swarmStatusStates(call.output),
      status: call.status,
    };
  } else if (action === "kill") {
    const name = readString(input?.name);
    const extractedId = extractChildId(call.output);
    data = {
      action: "swarm:kill",
      states: [{ id: extractedId || "#1", role: name, state: "stopped" }],
      status: call.status,
    };
  } else if (action === "title") {
    const title = readString(input?.title);
    data = {
      action: "swarm:title",
      states: [],
      detail: title,
      status: call.status,
    };
  } else if (action === "model") {
    const name = readString(input?.name);
    const model = readString(input?.model);
    data = {
      action: "swarm:model",
      states: [],
      detail: [name, model].filter(Boolean).join(" → ") || null,
      status: call.status,
    };
  } else if (action === "models") {
    data = {
      action: "swarm:models",
      states: [],
      status: call.status,
    };
  } else {
    data = {
      action: `swarm:${action}`,
      states: [],
      status: call.status,
    };
  }

  return { items: [{ type: "plugin", kind: SUBAGENT_LIST_TIMELINE_KIND, version: 1, data }] };
}

/** The JSON list `manage_subagents` prints after "You have N active subagent(s):". */
function listedStates(output: unknown): SubagentCheck["states"] {
  if (typeof output !== "string") return [];
  const start = output.indexOf("[");
  const end = output.lastIndexOf("]");
  if (start < 0 || end <= start) return [];
  try {
    const parsed: unknown = JSON.parse(output.slice(start, end + 1));
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const record = entry as { conversationId?: unknown; role?: unknown; state?: unknown };
      if (typeof record.conversationId !== "string") return [];
      return [
        {
          id: record.conversationId,
          role: typeof record.role === "string" ? record.role : null,
          state: typeof record.state === "string" ? normalizeState(record.state) : "idle",
        },
      ];
    });
  } catch {
    return [];
  }
}

function normalizeState(state: string): string {
  const value = state.toLowerCase();
  if (value === "running" || value === "active") return "running";
  // agy reports a subagent that ended its turn as `idle`: in a check, that is a finished one.
  if (value === "completed" || value === "done" || value === "finished" || value === "idle") return "done";
  if (value === "killed" || value === "canceled" || value === "cancelled" || value === "stopped") return "stopped";
  if (value === "failed" || value === "error") return "failed";
  return value;
}

/** Ids and roles a `kill` or `kill_all` call names. */
function killedStates(input: unknown, output: unknown): SubagentCheck["states"] {
  const record = (input && typeof input === "object" ? input : {}) as { ConversationIds?: unknown };
  const ids = Array.isArray(record.ConversationIds)
    ? record.ConversationIds.filter((id): id is string => typeof id === "string")
    : [];
  const roles =
    typeof output === "string" ? (/Killed roles:\s*([^\n]+)/.exec(output)?.[1] ?? "").split(/,\s*/).filter(Boolean) : [];
  const reportedCount =
    typeof output === "string" ? Number(/killed\s+(\d+)\s+subagent/i.exec(output)?.[1] ?? 0) : 0;
  const count = Math.max(ids.length, roles.length, Number.isFinite(reportedCount) ? reportedCount : 0);
  return Array.from({ length: count }, (_, index) => ({
    id: ids[index] ?? `#${index + 1}`,
    role: roles[index] ?? null,
    state: "stopped",
  }));
}

/**
 * Antigravity's own timeline rows:
 * - `invoke_subagent` becomes a live card of the child it started;
 * - `manage_subagents` becomes a one-line summary;
 * - `ask_question` becomes an interactive question card (and hides agy's duplicate plain-text list).
 */
export function registerSubagentTransforms(client: PluginClientContext) {
  const knownQuestionEchoes = new Set<string>();

  function rememberEcho(signature: string) {
    if (!signature) return;
    knownQuestionEchoes.delete(signature);
    knownQuestionEchoes.add(signature);
    if (knownQuestionEchoes.size > MAX_ECHO_CACHE) {
      const oldest = knownQuestionEchoes.keys().next().value;
      if (oldest) knownQuestionEchoes.delete(oldest);
    }
  }

  const removeToolTransform = client.addTimelineTransformer({
    id: "antigravity-subagents",
    query: { itemType: "tool_call" },
    transform({ item }) {
      const status = item.status;
      if (item.name === "invoke_subagent" && item.detail.type === "sub_agent") {
        const detail = item.detail;
        const childId = detail.childSessionId && UUID.test(detail.childSessionId) ? detail.childSessionId : "";
        // Only agy's subagents: other providers have their own subagent views.
        if (childId && detail.log && !AGY_LOG.test(detail.log)) return undefined;
        const data: SubagentCard = {
          id: childId,
          type: detail.subAgentType ?? null,
          task: cut((detail.description ?? "").trim(), 600),
          status,
        };
        return { items: [{ type: "plugin", kind: SUBAGENT_TIMELINE_KIND, version: 1, data }] };
      }
      // Paseo 0.17+ runs Antigravity over generic ACP where `invoke_subagent` arrives as `unknown` with `{ Prompt, Role, TypeName }`.
      if (item.name === "invoke_subagent" && item.detail.type === "unknown") {
        const input = item.detail.input as { Prompt?: unknown; Role?: unknown; TypeName?: unknown } | null;
        if (!input || typeof input !== "object") return undefined;
        const prompt = typeof input.Prompt === "string" ? input.Prompt.trim() : "";
        const role = typeof input.Role === "string" && input.Role.trim() ? input.Role.trim() : null;
        const typeName = typeof input.TypeName === "string" && input.TypeName.trim() ? input.TypeName.trim() : null;
        if (!prompt && !role && !typeName) return undefined;
        const data: SubagentCard = {
          id: extractChildId(item.detail.output),
          role,
          type: typeName,
          task: cut(prompt, 600),
          status,
        };
        return { items: [{ type: "plugin", kind: SUBAGENT_TIMELINE_KIND, version: 1, data }] };
      }
      if (item.name === "manage_subagents" && item.detail.type === "unknown") {
        const input = item.detail.input as { Action?: unknown } | null;
        const action = typeof input?.Action === "string" ? input.Action : "";
        if (!action) return undefined;
        const states =
          action === "kill" || action === "kill_all"
            ? killedStates(item.detail.input, item.detail.output)
            : listedStates(item.detail.output);
        const data: SubagentCheck = { action, states, status };
        return { items: [{ type: "plugin", kind: SUBAGENT_LIST_TIMELINE_KIND, version: 1, data }] };
      }
      if (item.name === "swarm" && item.detail.type === "unknown") {
        return transformSwarmCall({
          callId: item.callId,
          status,
          input: item.detail.input,
          output: item.detail.output,
        });
      }
      if (item.name === "ask_question" && item.detail.type === "unknown") {
        const questions = parseAskQuestions(item.detail.input);
        if (!questions) return undefined;
        if (questions.some((entry) => entry.options.length > 0)) {
          rememberEcho(formatQuestionEcho(questions));
        }
        const data: AskQuestionCard = {
          callId: item.callId,
          questions,
          output: extractToolOutput(item.detail.output),
          status,
        };
        return { items: [{ type: "plugin", kind: ASK_QUESTION_TIMELINE_KIND, version: 1, data }] };
      }
      return undefined;
    },
  });

  const removeEchoTransform = client.addTimelineTransformer({
    id: "antigravity-ask-question-echo",
    query: { itemType: "assistant_message" },
    transform({ item }) {
      if (knownQuestionEchoes.size === 0) return undefined;
      const normalized = normalizeEchoText(item.text);
      if (normalized && knownQuestionEchoes.has(normalized)) {
        return { items: [] };
      }
      return undefined;
    },
  });

  return () => {
    removeToolTransform();
    removeEchoTransform();
    knownQuestionEchoes.clear();
  };
}
