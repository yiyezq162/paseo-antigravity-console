import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { subagentCheckSchema } from "../shared/contracts";
import type { ContextReader } from "./context";
import type { SubagentReader } from "./subagents";
import type { PaseoApi } from "./types";

const uuid = (n: number) => `12345678-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const parentId = uuid(1);
const agentId = "parent-agent";
const paseo = {} as PaseoApi;

let home: string;
let reader: SubagentReader;
let closed: boolean;
let baseTime: number;
const time = (step: number) => new Date(baseTime + step * 5_000).toISOString();

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-swarm-"));
  vi.stubEnv("PASEO_ANTIGRAVITY_REAL_HOME", home);
  vi.resetModules();
  const { SubagentReader } = await import("./subagents");
  reader = new SubagentReader({
    conversationOf: async () => ({ conversationId: parentId, closed, model: null }),
  } as unknown as ContextReader);
  closed = false;
  baseTime = Date.now();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true });
});

function generated(id: string, relativePath: string): string {
  return path.join(home, ".gemini", "antigravity-cli", "brain", id, ".system_generated", relativePath);
}

async function write(id: string, relativePath: string, text: string, append = false): Promise<void> {
  const file = generated(id, relativePath);
  await fs.mkdir(path.dirname(file), { recursive: true });
  if (append) await fs.appendFile(file, text);
  else await fs.writeFile(file, text);
}

function writeJson(id: string, relativePath: string, value: unknown): Promise<void> {
  return write(id, relativePath, JSON.stringify(value));
}

function rows(id: string, ...entries: Array<Record<string, unknown>>): Promise<void> {
  return write(id, "logs/transcript.jsonl", entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n", true);
}

function call(name: string, args: Record<string, unknown> = {}) { return { name, args }; }

function planner(step_index: number, ...tool_calls: ReturnType<typeof call>[]) {
  return { step_index, type: "PLANNER_RESPONSE", status: "DONE", created_at: time(step_index), tool_calls };
}

function result(step_index: number, content = "OK", status = "DONE") {
  return { step_index, type: "GENERIC", status, created_at: time(step_index), content };
}

function input(step_index: number, sender: string, body: string, type = "SYSTEM_MESSAGE") {
  return { step_index, type, status: "DONE", created_at: time(step_index), content: `<SYSTEM_MESSAGE>sender=${sender}\ncontent=${body}</SYSTEM_MESSAGE>` };
}

function member(conversation_id: string, model = "gemini-4-hydrogen-high", killed = false) {
  return { conversation_id, role: "worker", model, wake_mode: "board", killed };
}

function roster(id: string, members: Record<string, unknown>): Promise<void> {
  return writeJson(id, "swarm/members.json", {
    title: "Fixture swarm",
    members: { coordinator: { conversation_id: id, role: "coordinator" }, ...members },
  });
}

it("reads single and batched swarm add results alongside legacy invoke_subagent calls", async () => {
  const single = uuid(2);
  const batchOne = uuid(3);
  const batchTwo = uuid(4);
  const partial = uuid(5);
  const separate = uuid(6);
  const legacy = uuid(7);
  const incompleteBatch = uuid(8);
  await rows(parentId,
    planner(1, call("invoke_subagent", { Role: '"Auditor"', TypeName: '"self"', Prompt: '"Short task"' }),
      call("swarm", { action: '"add"', name: '"requested"', brief: '"Check the parser"', model: '"gemini"' })),
    result(2, `Created the following subagent: ${JSON.stringify({ conversationId: legacy })}`),
    result(3, `Created worker:\n${JSON.stringify({ conversation_id: single, name: "actual" })}`),
    planner(4, call("swarm", { action: "add", name: "review", n: "2", brief: "Shared checklist", tasks: '["Inspect logs", "Check reports"]' })),
    result(5, JSON.stringify([{ conversation_id: batchOne }, { conversation_id: batchTwo, name: "reviewer-b" }])),
    planner(6, call("swarm", { action: "add", name: "scan", tasks: ["Part one", "Part two"] })),
    result(7, `Created {"conversationId":"${separate}","name":"from-json"}\nCreated {"conversation_id":"${partial}"`),
    planner(8, call("swarm", { action: "add", name: "ignored" })),
    result(9, JSON.stringify([{ conversation_id: parentId }, { conversation_id: "invalid" }, { conversation_id: single }])),
    planner(10, call("swarm", { action: "add", name: "chunk", n: 2, brief: "Shared" })),
    result(11, `[{"conversation_id":"${incompleteBatch}"`),
  );
  await rows(single, input(1, "system", "[swarm] new board message"));
  await rows(legacy, input(1, parentId, "Original full task"));

  expect((await reader.list(paseo, agentId)).subagents).toMatchObject([
    { id: legacy, role: "Auditor", type: "self", task: "Original full task" },
    { id: single, role: "actual", type: "swarm", task: "Check the parser", model: "gemini" },
    { id: batchOne, role: "review-1", type: "swarm", task: "Inspect logs Shared checklist" },
    { id: batchTwo, role: "reviewer-b", type: "swarm", task: "Check reports Shared checklist" },
    { id: separate, role: "from-json", type: "swarm", task: "Part one" },
    { id: partial, role: "scan-2", type: "swarm", task: "Part two" },
    { id: incompleteBatch, role: "chunk-1", type: "swarm", task: "Shared" },
  ]);
});

it("merges roster and descriptors without the parent transcript and keeps descriptor spawn order", async () => {
  const swarmed = uuid(2);
  const killed = uuid(3);
  const later = uuid(4);
  const earlier = uuid(5);
  await roster(parentId, {
    "worker-a": member(swarmed, "gemini-from-roster"),
    "worker-b": member(killed, "gemini", true),
    invalid: member("bad-id"),
  });
  await writeJson(parentId, `subagents/${swarmed}.json`, {
    conversationId: swarmed, subagentDescriptor: { typeName: "self", role: "old name" }, spawnStepIndex: 3,
  });
  await writeJson(parentId, `subagents/${later}.json`, {
    conversationId: later, subagentDescriptor: { typeName: "self", role: "Later" }, spawnStepIndex: 343, state: "SUBAGENT_STATE_DEAD",
  });
  await writeJson(parentId, `subagents/${earlier}.json`, {
    conversation_id: earlier, descriptor: { typeName: "audit", role: "Earlier" }, spawnStepIndex: 100, state: "SUBAGENT_STATE_ALIVE",
  });

  expect((await reader.list(paseo, agentId)).subagents).toMatchObject([
    { id: swarmed, role: "worker-a", type: "swarm", model: "gemini-from-roster" },
    { id: killed, role: "worker-b", type: "swarm", state: "stopped" },
    { id: earlier, role: "Earlier", type: "audit", state: "running" },
    { id: later, role: "Later", type: "self", state: "stopped" },
  ]);
});

it("links swarm kill by the roster name and does not recurse through cyclic worker references", async () => {
  const direct = uuid(2);
  const nested = uuid(3);
  await roster(parentId, { "worker-on-roster": member(direct) });
  await roster(direct, { nested: member(nested), root: member(parentId) });
  await roster(nested, { cycle: member(direct) });
  await rows(parentId,
    planner(1, call("swarm", { action: "add", name: "different-call-name", brief: "Assigned job" })),
    result(2, JSON.stringify({ conversation_id: direct })),
    planner(3, call("swarm", { action: '"kill"', name: '"worker-on-roster"' })),
    result(4),
  );

  expect((await reader.list(paseo, agentId)).subagents).toMatchObject([
    { id: direct, parentId, role: "different-call-name", task: "Assigned job", state: "stopped", depth: 1 },
    { id: nested, parentId: direct, state: "stopped", depth: 2 },
  ]);
});

it("checks all sender rows and accepts system-only or untagged swarm workers", async () => {
  const direct = uuid(2);
  const systemOnly = uuid(3);
  const foreign = uuid(4);
  const untagged = uuid(5);
  const differentParent = uuid(6);
  await roster(parentId, { direct: member(direct), system: member(systemOnly), foreign: member(foreign), untagged: member(untagged) });
  await rows(direct,
    input(1, "system", "[swarm] new board message"),
    input(2, differentParent, "Other sender"),
    input(3, parentId, "Coordinator task", "USER_INPUT"),
  );
  await rows(systemOnly, input(1, "system", "[swarm] new board message"));
  await rows(foreign, input(1, "system", "[swarm] new board message"), input(2, differentParent, "Wrong parent"));
  await rows(untagged, { step_index: 1, type: "USER_INPUT", content: "<USER_REQUEST>Task</USER_REQUEST>" });

  expect((await reader.list(paseo, agentId)).subagents.map(({ id }) => id)).toEqual([direct, systemOnly, untagged]);
  expect((await reader.detail(paseo, agentId, foreign)).summary).toBeNull();
});

it("tracks wait, report, wake and kill states across incremental reads and exposes the latest report", async () => {
  const worker = uuid(2);
  const clock = vi.spyOn(Date, "now");
  let now = baseTime;
  const state = async () => {
    now += 2_000;
    clock.mockReturnValue(now);
    return (await reader.list(paseo, agentId)).subagents[0];
  };
  await roster(parentId, { worker: member(worker, "roster-model") });
  await rows(parentId, planner(1, call("swarm", { action: "add", name: "worker", brief: "Review the change" })),
    result(2, JSON.stringify({ conversation_id: worker })));
  await rows(worker,
    input(1, "system", "[swarm] new board message"),
    planner(2, call("swarm_post"), call("swarm_wait")),
    result(3),
  );
  expect(await state()).toMatchObject({ state: "running", task: "Review the change", model: "roster-model" });
  expect(await reader.counts(paseo, [agentId])).toEqual({ [agentId]: { total: 1, running: 1 } });

  await write(parentId, "swarm/board.jsonl", [
    JSON.stringify({ seq: 1, agent: "coordinator", text: "Parent instruction", time: time(2) }),
    JSON.stringify({ seq: 3, agent: "worker", text: "Review complete", time: time(3) }),
    JSON.stringify({ seq: 2, agent: "worker", text: "Older report", time: time(2) }),
    '{"seq":4',
  ].join("\n"));
  await rows(worker, result(4));
  expect(await state()).toMatchObject({ state: "done", reportedAt: time(3), activity: "swarm_wait" });
  expect(await reader.counts(paseo, [agentId])).toEqual({ [agentId]: { total: 1, running: 0 } });
  expect(await reader.detail(paseo, agentId, worker)).toMatchObject({ report: "Review complete", summary: { state: "done" } });

  await writeJson(parentId, "messages/worker.json", { sender: worker, timestamp: time(4), content: "Inbox report" });
  expect(await reader.detail(paseo, agentId, worker)).toMatchObject({ report: "Inbox report" });
  await rows(worker, input(5, parentId, "Wait for new work"), planner(6, call("swarm_wait")), result(7));
  expect(await state()).toMatchObject({ state: "idle", reportedAt: null });
  closed = true;
  expect(await state()).toMatchObject({ state: "stopped" });
  closed = false;

  await rows(worker, input(8, parentId, "Follow-up"), { ...planner(9), status: "RUNNING", model: "transcript-model" });
  expect(await state()).toMatchObject({ state: "running", model: "transcript-model", phase: "thinking" });

  await rows(worker, planner(10, call("swarm_wait")), result(11));
  await writeJson(parentId, "messages/worker.json", { sender: worker, timestamp: time(10), content: "Finished follow-up" });
  expect(await state()).toMatchObject({ state: "done" });
  await roster(parentId, { worker: member(worker, "roster-model", true) });
  expect(await state()).toMatchObject({ state: "stopped" });
});

it("normalizes local swarm board timestamps to UTC ISO strings", async () => {
  const worker = uuid(2);
  baseTime = new Date(2026, 10, 26, 2, 12, 30).getTime();
  await roster(parentId, { worker: member(worker) });
  await rows(worker, input(1, parentId, "Review"), planner(2, call("swarm_wait")), result(3));
  await write(parentId, "swarm/board.jsonl", JSON.stringify({
    seq: 1, agent: "worker", text: "Review complete", time: "2026-11-26 02:12:40",
  }) + "\n");

  expect((await reader.list(paseo, agentId)).subagents[0]).toMatchObject({
    state: "done", reportedAt: new Date(2026, 10, 26, 2, 12, 40).toISOString(),
  });
});

it("accepts optional details on swarm checks and preserves existing check payloads", () => {
  const base = { status: "completed", states: [] };
  const title = { ...base, action: "swarm:title", detail: "Fixture swarm" };
  const model = { ...base, action: "swarm:model", detail: null };
  const legacy = { ...base, action: "list" };
  for (const check of [title, model, legacy]) expect(subagentCheckSchema.parse(check)).toEqual(check);
});
