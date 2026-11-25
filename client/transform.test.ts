import type { PluginTimelineTransformResult } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SUBAGENT_LIST_TIMELINE_KIND, SUBAGENT_TIMELINE_KIND } from "../shared/contracts";
import {
  extractChildId,
  extractSwarmWorkers,
  registerSubagentTransforms,
  transformSwarmCall,
} from "./transform";

const ID_1 = "11111111-1111-4111-8111-111111111111";
const ID_2 = "22222222-2222-4222-8222-222222222222";
const ID_3 = "33333333-3333-4333-8333-333333333333";

type RegisteredTransform = (input: { item: unknown; phase: "streaming" | "complete" }) => PluginTimelineTransformResult | undefined;

function createToolTransformer() {
  const transformers = new Map<string, RegisteredTransform>();
  const client = {
    addTimelineTransformer(contribution: { id: string; transform: RegisteredTransform }) {
      transformers.set(contribution.id, contribution.transform);
      return () => {
        transformers.delete(contribution.id);
      };
    },
  } as unknown as PluginClientContext;
  const cleanup = registerSubagentTransforms(client);
  const transformTool = transformers.get("antigravity-subagents");
  if (!transformTool) throw new Error("Expected antigravity-subagents transformer to register");
  return { transformTool, cleanup };
}

describe("extractChildId", () => {
  it("supports both snake_case conversation_id and camelCase conversationId on objects", () => {
    expect(extractChildId({ conversation_id: ID_1 })).toBe(ID_1);
    expect(extractChildId({ conversationId: ID_2 })).toBe(ID_2);
    expect(extractChildId(`Spawned worker with id ${ID_3}`)).toBe(ID_3);
    expect(extractChildId({ output: JSON.stringify({ conversation_id: ID_1 }) })).toBe(ID_1);
    expect(extractChildId(null)).toBe("");
  });
});

describe("transformSwarmCall", () => {
  it("renders a single swarm add call while streaming and after completion with snake_case conversation_id", () => {
    const streaming = transformSwarmCall({
      callId: "call-1",
      status: "running",
      input: { action: "add", name: "backend", brief: "Implement swarm detection in server/subagents.ts" },
      output: null,
    });
    expect(streaming).toEqual({
      items: [
        {
          type: "plugin",
          kind: SUBAGENT_TIMELINE_KIND,
          version: 1,
          data: {
            id: "",
            role: "backend",
            type: "swarm",
            task: "Implement swarm detection in server/subagents.ts",
            status: "running",
          },
        },
      ],
    });

    const completed = transformSwarmCall({
      callId: "call-1",
      status: "completed",
      input: { action: "add", name: "backend", brief: "Implement swarm detection in server/subagents.ts" },
      output: JSON.stringify({ name: "backend", conversation_id: ID_1 }),
    });
    expect(completed).toEqual({
      items: [
        {
          type: "plugin",
          kind: SUBAGENT_TIMELINE_KIND,
          version: 1,
          data: {
            id: ID_1,
            role: "backend",
            type: "swarm",
            task: "Implement swarm detection in server/subagents.ts",
            status: "completed",
          },
        },
      ],
    });
  });

  it("expands multi-worker swarm add (n: 2) into multiple cards with stable ids", () => {
    const result = transformSwarmCall({
      callId: "call-n2",
      status: "completed",
      input: { action: "add", name: "worker", n: 2, brief: "Audit module" },
      output: {
        workers: [
          { name: "worker-1", conversation_id: ID_1 },
          { name: "worker-2", conversationId: ID_2 },
        ],
      },
    });
    expect(result).toEqual({
      items: [
        {
          type: "plugin",
          id: "call-n2-0",
          kind: SUBAGENT_TIMELINE_KIND,
          version: 1,
          data: {
            id: ID_1,
            role: "worker-1",
            type: "swarm",
            task: "Audit module",
            status: "completed",
          },
        },
        {
          type: "plugin",
          id: "call-n2-1",
          kind: SUBAGENT_TIMELINE_KIND,
          version: 1,
          data: {
            id: ID_2,
            role: "worker-2",
            type: "swarm",
            task: "Audit module",
            status: "completed",
          },
        },
      ],
    });
  });

  it("expands sharded swarm add (tasks) with slice + brief and stable ids even while streaming", () => {
    const streaming = transformSwarmCall({
      callId: "call-tasks",
      status: "running",
      input: {
        action: "add",
        name: "reviewer",
        tasks: ["client/transform.ts", "client/subagents.tsx"],
        brief: "Check edge cases",
      },
      output: undefined,
    });
    expect(streaming?.items).toHaveLength(2);
    expect(streaming?.items[0]).toMatchObject({
      id: "call-tasks-0",
      kind: SUBAGENT_TIMELINE_KIND,
      data: {
        id: "",
        role: "reviewer-1",
        type: "swarm",
        task: "client/transform.ts\n\nCheck edge cases",
        status: "running",
      },
    });
    expect(streaming?.items[1]).toMatchObject({
      id: "call-tasks-1",
      kind: SUBAGENT_TIMELINE_KIND,
      data: {
        id: "",
        role: "reviewer-2",
        type: "swarm",
        task: "client/subagents.tsx\n\nCheck edge cases",
        status: "running",
      },
    });

    const workers = extractSwarmWorkers(
      { action: "add", name: "reviewer", tasks: ["slice A", "slice B"], brief: "Shared brief" },
      `Spawned workers:\n${JSON.stringify([
        { name: "reviewer-2", conversation_id: ID_2 },
        { name: "reviewer-1", conversation_id: ID_1 },
      ])}`,
    );
    expect(workers).toEqual([
      { id: ID_1, role: "reviewer-1", task: "slice A\n\nShared brief" },
      { id: ID_2, role: "reviewer-2", task: "slice B\n\nShared brief" },
    ]);
  });

  it("parses swarm status and normalizes working, waiting, and killed states", () => {
    const result = transformSwarmCall({
      callId: "call-status",
      status: "completed",
      input: { action: "status" },
      output: JSON.stringify({
        members: [
          { name: "backend", conversation_id: ID_1, state: "working" },
          { name: "frontend", conversationId: ID_2, status: "waiting" },
          { role: "qa", conversation_id: ID_3, state: "killed" },
        ],
      }),
    });
    expect(result).toEqual({
      items: [
        {
          type: "plugin",
          kind: SUBAGENT_LIST_TIMELINE_KIND,
          version: 1,
          data: {
            action: "swarm:status",
            states: [
              { id: ID_1, role: "backend", state: "running" },
              { id: ID_2, role: "frontend", state: "idle" },
              { id: ID_3, role: "qa", state: "stopped" },
            ],
            status: "completed",
          },
        },
      ],
    });
  });

  it("transforms swarm kill, title, model, models, and unknown actions into compact check rows", () => {
    expect(
      transformSwarmCall({
        callId: "call-kill",
        status: "completed",
        input: { action: "kill", name: "backend" },
        output: `Killed backend (${ID_1})`,
      }),
    ).toEqual({
      items: [
        {
          type: "plugin",
          kind: SUBAGENT_LIST_TIMELINE_KIND,
          version: 1,
          data: {
            action: "swarm:kill",
            states: [{ id: ID_1, role: "backend", state: "stopped" }],
            status: "completed",
          },
        },
      ],
    });

    expect(
      transformSwarmCall({
        callId: "call-title",
        status: "completed",
        input: { action: "title", title: "Release audit" },
        output: "ok",
      }),
    ).toEqual({
      items: [
        {
          type: "plugin",
          kind: SUBAGENT_LIST_TIMELINE_KIND,
          version: 1,
          data: {
            action: "swarm:title",
            states: [],
            detail: "Release audit",
            status: "completed",
          },
        },
      ],
    });

    expect(
      transformSwarmCall({
        callId: "call-model",
        status: "completed",
        input: { action: "model", name: "backend", model: "gemini-4-pro" },
        output: "ok",
      }),
    ).toEqual({
      items: [
        {
          type: "plugin",
          kind: SUBAGENT_LIST_TIMELINE_KIND,
          version: 1,
          data: {
            action: "swarm:model",
            states: [],
            detail: "backend → gemini-4-pro",
            status: "completed",
          },
        },
      ],
    });

    expect(
      transformSwarmCall({
        callId: "call-models",
        status: "completed",
        input: { action: "models" },
        output: "[]",
      }),
    ).toEqual({
      items: [
        {
          type: "plugin",
          kind: SUBAGENT_LIST_TIMELINE_KIND,
          version: 1,
          data: {
            action: "swarm:models",
            states: [],
            status: "completed",
          },
        },
      ],
    });

    expect(
      transformSwarmCall({
        callId: "call-unknown",
        status: "completed",
        input: { action: "pause" },
        output: "ok",
      }),
    ).toEqual({
      items: [
        {
          type: "plugin",
          kind: SUBAGENT_LIST_TIMELINE_KIND,
          version: 1,
          data: {
            action: "swarm:pause",
            states: [],
            status: "completed",
          },
        },
      ],
    });
  });
});

describe("registerSubagentTransforms", () => {
  it("intercepts swarm tool calls while keeping invoke_subagent and manage_subagents intact", () => {
    const { transformTool, cleanup } = createToolTransformer();
    try {
      const swarmRes = transformTool({
        phase: "complete",
        item: {
          type: "tool_call",
          callId: "c-swarm",
          name: "swarm",
          status: "completed",
          detail: {
            type: "unknown",
            input: { action: "add", name: "worker", brief: "Run tests" },
            output: JSON.stringify({ name: "worker", conversation_id: ID_1 }),
          },
        },
      });
      expect(swarmRes?.items[0]).toMatchObject({
        kind: SUBAGENT_TIMELINE_KIND,
        data: { id: ID_1, role: "worker", type: "swarm", task: "Run tests", status: "completed" },
      });

      const invokeRes = transformTool({
        phase: "complete",
        item: {
          type: "tool_call",
          callId: "c-invoke",
          name: "invoke_subagent",
          status: "completed",
          detail: {
            type: "unknown",
            input: { Prompt: "Inspect parser", Role: "Codebase Researcher", TypeName: "research" },
            output: `Launched subagent ${ID_2}`,
          },
        },
      });
      expect(invokeRes).toEqual({
        items: [
          {
            type: "plugin",
            kind: SUBAGENT_TIMELINE_KIND,
            version: 1,
            data: {
              id: ID_2,
              role: "Codebase Researcher",
              type: "research",
              task: "Inspect parser",
              status: "completed",
            },
          },
        ],
      });

      const manageRes = transformTool({
        phase: "complete",
        item: {
          type: "tool_call",
          callId: "c-manage",
          name: "manage_subagents",
          status: "completed",
          detail: {
            type: "unknown",
            input: { Action: "list" },
            output: `You have 2 active subagents:\n${JSON.stringify([
              { conversationId: ID_1, role: "Researcher", state: "running" },
              { conversationId: ID_2, role: "Tester", state: "idle" },
            ])}`,
          },
        },
      });
      expect(manageRes).toEqual({
        items: [
          {
            type: "plugin",
            kind: SUBAGENT_LIST_TIMELINE_KIND,
            version: 1,
            data: {
              action: "list",
              states: [
                { id: ID_1, role: "Researcher", state: "running" },
                { id: ID_2, role: "Tester", state: "done" },
              ],
              status: "completed",
            },
          },
        ],
      });
    } finally {
      cleanup();
    }
  });
});
