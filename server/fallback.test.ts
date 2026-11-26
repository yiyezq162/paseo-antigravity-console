import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { PluginHookContext, PluginHookPayload, PluginServerContext, PluginTurnOutcome } from "@getpaseo/plugin/server";
import { ACCOUNT_METADATA_KEY, SYSTEM_ACCOUNT_ID, type AccountSummary, type FallbackStrategy, type QuotaGroup } from "../shared/contracts";
import type { AccountService } from "./accounts";
import type { FallbackController } from "./fallback";
import type { PaseoApi } from "./types";

const { probeAccount, runAgy } = vi.hoisted(() => ({ probeAccount: vi.fn(), runAgy: vi.fn() }));
vi.mock("./agy", async (original: () => Promise<typeof import("./agy")>) => ({
  ...await original(),
  probeAccount,
  runAgy,
  readAccountEmail: vi.fn().mockResolvedValue(null),
  readPlan: vi.fn().mockResolvedValue(null),
}));

const TOS_ERROR = "agent executor error: generating and executing: transport error (PermissionDenied, HTTP 403): This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.: PERMISSION_DENIED (code 403): This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.";
const INLINE_TOS_ERROR = "This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.";
const REGION_ERROR = "403 User location is not supported";
const LIMITED = "a01010101";
const BANNED = "a02020202";
const AVAILABLE = "a03030303";
const OTHER_LIMITED = "a04040404";

function quota(remainingFraction: number, resetTime: string | null = null): QuotaGroup[] {
  return [{
    name: "Gemini models",
    buckets: [{ id: "gemini-5h", name: "5 hours", window: "5h", remainingFraction, resetTime, disabled: false }],
  }];
}

let tmp: string;
let service: AccountService | undefined;
let fallback: FallbackController | undefined;
let keychain: typeof import("./keychain");
let removeHooks: Array<() => void> = [];

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-fallback-"));
  vi.stubEnv("PASEO_ANTIGRAVITY_REAL_HOME", path.join(tmp, "real"));
  vi.stubEnv("PASEO_HOME", path.join(tmp, "paseo"));
  vi.resetModules();
  keychain = await import("./keychain");
  keychain.setKeychainRuntime({ platform: "linux", async run() { throw new Error("Unexpected keychain call"); } });
  probeAccount.mockReset().mockResolvedValue({ kind: "signed-in", quota: quota(1) });
  runAgy.mockReset();
});

afterEach(async () => {
  for (const remove of removeHooks) remove();
  removeHooks = [];
  await fallback?.dispose();
  service?.dispose();
  fallback = undefined;
  service = undefined;
  keychain.setKeychainRuntime(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(tmp, { recursive: true });
});

type Seed = [id: string, status: AccountSummary["status"], quota?: QuotaGroup[]];

async function setup(
  accounts: Seed[],
  metadataAccountId = SYSTEM_ACCOUNT_ID,
  delays?: ConstructorParameters<typeof FallbackController>[3],
) {
  const { AccountService } = await import("./accounts");
  const { FallbackController } = await import("./fallback");
  const { PendingSwitches, registerHooks } = await import("./hooks");
  const { OrchestratorSettings } = await import("./orchestrator");
  const { dataDir, storeFile } = await import("./paths");
  const now = new Date().toISOString();
  await fs.mkdir(dataDir(), { recursive: true });
  await fs.writeFile(storeFile(), JSON.stringify({
    order: [SYSTEM_ACCOUNT_ID, ...accounts.map(([id]) => id)],
    accounts: accounts.map(([id, status]) => ({ id, label: id, createdAt: now, bannedDetail: status === "banned" ? TOS_ERROR : null })),
  }));
  await fs.writeFile(path.join(dataDir(), "status.json"), JSON.stringify(Object.fromEntries([
    [SYSTEM_ACCOUNT_ID, { status: "signed-in", checkedAt: now, quota: quota(1) }],
    ...accounts.map(([id, status, groups]) => [id, { status, checkedAt: now, quota: groups ?? null }]),
  ])));
  service = new AccountService();
  vi.spyOn(service, "agy").mockResolvedValue(path.join(tmp, "fake-agy"));
  await service.init();
  const pending = new PendingSwitches();
  const orchestrator = new OrchestratorSettings(service);
  fallback = new FallbackController(service, pending, orchestrator, {
    resumeDelayMs: () => 0,
    switchQueueDelayMs: () => 0,
    retryBaseMs: 0,
    ...delays,
  });
  const hooks = new Map<string, unknown>();
  const server = {
    addHook(name: string, callback: unknown) {
      hooks.set(name, callback);
      return () => hooks.delete(name);
    },
  } as unknown as PluginServerContext;
  const activeAccounts = new Map<string, string>();
  removeHooks = [...registerHooks(server, service, pending, fallback, undefined, activeAccounts), fallback.register(server)];
  const agent = {
    id: "agent-1",
    provider: "antigravity",
    cwd: tmp,
    workspaceId: null,
    parentAgentId: null,
    title: null,
    background: false,
    metadata: { [ACCOUNT_METADATA_KEY]: metadataAccountId },
    status: "idle",
    archivedAt: null,
    model: "gemini-3-pro",
  };
  const handle = {
    refresh: vi.fn(async () => ({ agent })),
    setMetadata: vi.fn(async (metadata: typeof agent.metadata) => { agent.metadata = metadata; }),
    reload: vi.fn().mockResolvedValue(undefined),
    send: vi.fn().mockResolvedValue(undefined),
    timeline: {
      append: vi.fn().mockResolvedValue(undefined),
      refetch: vi.fn().mockResolvedValue({ entries: [
        { turnId: "turn-1", item: { type: "assistant_message", text: "Done." } },
      ] }),
    },
  };
  const listAgents = vi.fn().mockResolvedValue({ entries: [] });
  const paseo = { agents: { ref: () => handle, list: listAgents } } as unknown as PaseoApi;
  const hookContext: PluginHookContext = { paseo, signal: new AbortController().signal };
  const afterTurn = hooks.get("agent.turn.after") as (event: PluginHookPayload<"agent.turn.after">, context: PluginHookContext) => Promise<void>;
  const turn = async (outcome: PluginTurnOutcome, turnId: string | null = "turn-1") => {
    await afterTurn({ agent, turnId, outcome }, hookContext);
    if (!delays) await delay(0);
  };
  const fail = (message: string, code?: string) => turn({ kind: "failed", error: { message, code } });
  return { service, fallback, pending, paseo, listAgents, agent, handle, turn, fail, activeAccounts, hooks, hookContext, orchestrator };
}

it.each([
  [TOS_ERROR, undefined, "banned"],
  [INLINE_TOS_ERROR, undefined, "banned"],
  ["This account was disabled for violation of Terms of Service", "PERMISSION_DENIED", "banned"],
  ["HTTP 403: violation of Terms of Service; quota unavailable", undefined, "banned"],
  [REGION_ERROR, undefined, "region"],
  ["Antigravity is not currently available in your location", "403", "region"],
  ["Quota exhausted", "429", "quota"],
  ["Unsupported region", "429", "rate-limit"],
  ["Unsupported region", "403", "region"],
  ["MODEL_CAPACITY_EXHAUSTED: Resource exhausted", "429", "transient"],
  ["Service overloaded, individual quota unavailable", "429", "transient"],
  ["Too many requests", undefined, "rate-limit"],
  ["requests per minute exceeded", undefined, "rate-limit"],
  ["Weekly quota reached; too many requests", "429", "quota"],
  ["HTTP 403: access forbidden", undefined, "auth"],
  ["Invalid credentials", "401", "auth"],
  ["503 server unavailable", undefined, "transient"],
  ["Unexpected response", undefined, "error"],
])("classifies Antigravity failures (%s)", async (message: string, code: string | undefined, expected: string) => {
  const { classify } = await import("./fallback");
  expect(classify(message, code)).toBe(expected);
});

it.each(["order", "quota", "reset"])("keeps limited and skips banned with the %s strategy", async (strategy: FallbackStrategy) => {
  const { fallback } = await setup([
    [BANNED, "banned", quota(1, new Date(Date.now() + 60_000).toISOString())],
    [LIMITED, "limited"],
    [OTHER_LIMITED, "limited"],
    [AVAILABLE, "signed-in", quota(0.5)],
  ]);
  expect(await fallback.pickNext(SYSTEM_ACCOUNT_ID, new Set(), undefined, strategy))
    .toBe(strategy === "order" ? LIMITED : AVAILABLE);
  expect(await fallback.pickNext(SYSTEM_ACCOUNT_ID, new Set([AVAILABLE]), undefined, strategy)).toBe(LIMITED);
  expect(await fallback.pickNext(SYSTEM_ACCOUNT_ID, new Set([AVAILABLE, LIMITED]), undefined, strategy)).toBe(OTHER_LIMITED);
  expect(await fallback.pickNext(SYSTEM_ACCOUNT_ID, new Set([AVAILABLE, LIMITED, OTHER_LIMITED]), undefined, strategy)).toBeNull();
});

it("uses cached effort variants to support base models in fallback while keeping explicit efforts exact", async () => {
  const paths = await import("./paths");
  const { service, fallback, orchestrator } = await setup([[LIMITED, "limited"]]);
  vi.spyOn(paths, "resolveAgy").mockResolvedValue(path.join(tmp, "fake-agy"));
  vi.spyOn(service, "ensureAccountProfile").mockResolvedValue(paths.profileHome(LIMITED));
  runAgy.mockResolvedValue({
    code: 0,
    stdout: ["low", "medium", "high", "xhigh"]
      .map((effort) => `gemini-4-hydrogen-${effort}\tGemini 4 Hydrogen (${effort})`)
      .join("\n"),
    stderr: "",
    timedOut: false,
    stopped: false,
  });

  expect(orchestrator.supportsModel(LIMITED, "gemini-4-hydrogen")).toBeNull();
  await orchestrator.state();

  expect(orchestrator.supportsModel(LIMITED, "gemini-4-hydrogen")).toBe(true);
  expect(orchestrator.supportsModel(LIMITED, " Antigravity/Gemini-4-Hydrogen ")).toBe(true);
  expect(orchestrator.supportsModel(LIMITED, "gemini-4-hydrogen-high")).toBe(true);
  expect(orchestrator.supportsModel(LIMITED, "Gemini 4 Hydrogen")).toBe(true);
  expect(orchestrator.supportsModel(LIMITED, "Gemini 4 Hydrogen (High)")).toBe(true);
  expect(orchestrator.supportsModel(LIMITED, "gemini-4-hydrogen-max")).toBe(false);
  expect(orchestrator.supportsModel(LIMITED, "gemini-4-neon")).toBe(false);

  expect(await fallback.pickNext(SYSTEM_ACCOUNT_ID, new Set(), "gemini-4-hydrogen")).toBe(LIMITED);
  expect(await fallback.pickNext(SYSTEM_ACCOUNT_ID, new Set(), "gemini-4-hydrogen-max")).toBeNull();
});

it("skips an unknown account when its fresh status is banned", async () => {
  const { service, fallback } = await setup([[BANNED, "unknown"], [LIMITED, "limited"]]);
  vi.spyOn(service, "refreshOne").mockImplementation((id: string) => service.markBanned(id, TOS_ERROR));
  expect(await fallback.pickNext(SYSTEM_ACCOUNT_ID, new Set())).toBe(LIMITED);
  expect(service.isBanned(BANNED)).toBe(true);
});

it("persists a ToS ban and immediately switches without probing, cooling down, or retrying", async () => {
  const { service, fallback, handle, fail } = await setup([[BANNED, "banned"], [LIMITED, "limited"]]);
  await fail(TOS_ERROR);
  expect(service.store.snapshot().systemBannedDetail).toBe(TOS_ERROR.slice(0, 400));
  expect(await fallback.healthOf(SYSTEM_ACCOUNT_ID)).toBe("banned");
  expect(await fallback.healthOf(LIMITED)).toBeNull();
  expect(fallback.cooldownsOf(SYSTEM_ACCOUNT_ID)).toEqual([]);
  expect(probeAccount).not.toHaveBeenCalled();
  expect(handle.setMetadata).toHaveBeenCalledWith({ [ACCOUNT_METADATA_KEY]: LIMITED });
  expect(handle.timeline.append).toHaveBeenCalledTimes(1);
  expect(handle.timeline.append).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ event: "switch", reason: "banned", to: LIMITED }),
  }));
  expect(handle.send).toHaveBeenCalledWith("Continue.");

  await service.refreshOne(SYSTEM_ACCOUNT_ID);
  expect(probeAccount).toHaveBeenCalledTimes(1);
  expect(await service.quotaFor(SYSTEM_ACCOUNT_ID, 0)).toMatchObject({ status: "banned", quota: null });
});

it("switches and resumes when agy emits its ToS warning on a completed turn", async () => {
  const { service, handle, turn } = await setup([[LIMITED, "limited"]]);
  await service.markBanned(SYSTEM_ACCOUNT_ID, "Earlier ban");
  handle.timeline.refetch.mockResolvedValue({ entries: [
    { turnId: "turn-0", item: { type: "reasoning", text: "Earlier turn" } },
    { turnId: "turn-1", item: { type: "assistant_message", text: `\n⚠ ${INLINE_TOS_ERROR.slice(0, 42)}` } },
    { turnId: "turn-1", item: { type: "assistant_message", text: `${INLINE_TOS_ERROR.slice(42)}\n` } },
  ] });

  await turn({ kind: "completed" });

  expect(handle.timeline.refetch).toHaveBeenCalledWith({ direction: "tail", limit: 1, wholeTurns: true });
  expect(service.store.snapshot().systemBannedDetail).toBe(INLINE_TOS_ERROR);
  expect(probeAccount).not.toHaveBeenCalled();
  expect(handle.setMetadata).toHaveBeenCalledWith({ [ACCOUNT_METADATA_KEY]: LIMITED });
  expect(handle.timeline.append).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    data: expect.objectContaining({ event: "switch", reason: "banned", message: INLINE_TOS_ERROR, to: LIMITED }),
  }));
  expect(handle.send).toHaveBeenCalledExactlyOnceWith("Continue.");
});

it.each([
  ["a quoted warning", `The CLI reports “${INLINE_TOS_ERROR}”`, []],
  ["a warning following reasoning", `⚠ ${INLINE_TOS_ERROR}`, [{ type: "reasoning", text: "Explain the warning." }]],
  ["a warning following a tool call", `⚠ ${INLINE_TOS_ERROR}`, [{ type: "tool_call" }]],
  ["a longer answer headed by a warning", `⚠ ${INLINE_TOS_ERROR} ${"More context. ".repeat(50)}`, []],
  ["a warning unrelated to account eligibility", "⚠ The connection timed out.", []],
])("does not mark a ban or switch for %s", async (_label: string, text: string, prior: Array<{ type: string }>) => {
  const { service, handle, turn } = await setup([[LIMITED, "limited"]]);
  handle.timeline.refetch.mockResolvedValue({ entries: [
    ...prior.map((item) => ({ turnId: "turn-1", item })),
    { turnId: "turn-1", item: { type: "assistant_message", text } },
  ] });

  await turn({ kind: "completed" });

  expect(service.isBanned(SYSTEM_ACCOUNT_ID)).toBe(false);
  expect(handle.timeline.append).not.toHaveBeenCalled();
  expect(handle.send).not.toHaveBeenCalled();
});

it("accepts a structured timeline error even when the completed turn has a tool call", async () => {
  const { service, handle, turn } = await setup([[LIMITED, "limited"]]);
  handle.timeline.refetch.mockResolvedValue({ entries: [
    { turnId: "turn-1", item: { type: "tool_call" } },
    { turnId: "turn-1", item: { type: "error", message: TOS_ERROR } },
  ] });

  await turn({ kind: "completed" });

  expect(service.isBanned(SYSTEM_ACCOUNT_ID)).toBe(true);
  expect(handle.setMetadata).toHaveBeenCalledWith({ [ACCOUNT_METADATA_KEY]: LIMITED });
  expect(handle.send).toHaveBeenCalledWith("Continue.");
});

it.each(["turn-1", null])("switches on a region warning after the last user message without timeline turn IDs (%s)", async (turnId: string | null) => {
  const { service, fallback, handle, turn } = await setup([[LIMITED, "limited"]]);
  probeAccount.mockResolvedValue({ kind: "limited", detail: REGION_ERROR });
  handle.timeline.refetch.mockResolvedValue({ entries: [
    { item: { type: "error", message: TOS_ERROR } },
    { item: { type: "user_message", text: "Continue." } },
    { item: { type: "assistant_message", text: `\n⚠ ${REGION_ERROR}\n` } },
  ] });

  await turn({ kind: "completed" }, turnId);

  expect(service.isBanned(SYSTEM_ACCOUNT_ID)).toBe(false);
  expect(service.knownStatus(SYSTEM_ACCOUNT_ID)).toBe("limited");
  expect(fallback.cooldownsOf(SYSTEM_ACCOUNT_ID)).toEqual([
    { pool: "all", reason: "region", until: expect.any(String) },
  ]);
  expect(handle.timeline.append).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    data: expect.objectContaining({ event: "switch", reason: "region", message: REGION_ERROR, to: LIMITED }),
  }));
  expect(handle.send).toHaveBeenCalledExactlyOnceWith("Continue.");
});

it("preserves the fallback chain across a completed turn with an inline error", async () => {
  const { service, fallback, handle, turn, fail } = await setup([[LIMITED, "limited"]]);
  vi.spyOn(service, "refreshOne").mockResolvedValue(undefined);
  await fail(REGION_ERROR);
  expect(handle.setMetadata).toHaveBeenCalledWith({ [ACCOUNT_METADATA_KEY]: LIMITED });
  fallback.clearCooldown(SYSTEM_ACCOUNT_ID);
  handle.timeline.refetch.mockResolvedValue({ entries: [
    { turnId: "turn-1", item: { type: "assistant_message", text: `⚠ ${REGION_ERROR}` } },
  ] });

  await turn({ kind: "completed" });

  expect(handle.timeline.append).toHaveBeenLastCalledWith(expect.objectContaining({
    data: expect.objectContaining({ event: "exhausted", reason: "region", from: LIMITED }),
  }));
  expect(handle.send).toHaveBeenCalledTimes(1);
});

it("keeps a ban when refetch is missing, fails, or returns a different turn", async () => {
  const { service, handle, turn } = await setup([[LIMITED, "limited"]]);
  await service.markBanned(SYSTEM_ACCOUNT_ID, TOS_ERROR);
  handle.timeline.refetch.mockResolvedValueOnce({ entries: [
    { turnId: "newer-turn", item: { type: "assistant_message", text: "Done." } },
  ] });
  await turn({ kind: "completed" });
  expect(service.isBanned(SYSTEM_ACCOUNT_ID)).toBe(true);

  handle.timeline.refetch.mockRejectedValueOnce(new Error("Timeline unavailable"));
  await turn({ kind: "completed" });
  expect(service.isBanned(SYSTEM_ACCOUNT_ID)).toBe(true);

  Reflect.deleteProperty(handle.timeline, "refetch");
  await expect(turn({ kind: "completed" })).resolves.toBeUndefined();
  expect(service.isBanned(SYSTEM_ACCOUNT_ID)).toBe(true);
  expect(handle.send).not.toHaveBeenCalled();
});

it("attributes ban and recovery to the live account when the saved selection differs", async () => {
  const { service, fallback, handle, fail, turn, activeAccounts } = await setup([[LIMITED, "limited"]], LIMITED);
  activeAccounts.set("agent-1", SYSTEM_ACCOUNT_ID);
  await fail(TOS_ERROR);
  expect(service.isBanned(LIMITED)).toBe(false);
  expect(service.isBanned(SYSTEM_ACCOUNT_ID)).toBe(true);
  expect(handle.reload).toHaveBeenCalledOnce();
  await turn({ kind: "canceled", reason: "test cancellation" });
  expect(service.isBanned(SYSTEM_ACCOUNT_ID)).toBe(true);
  await turn({ kind: "completed" });
  expect(service.isBanned(SYSTEM_ACCOUNT_ID)).toBe(false);
  expect(service.knownStatus(SYSTEM_ACCOUNT_ID)).toBe("unknown");
  expect(await fallback.healthOf(SYSTEM_ACCOUNT_ID)).toBeNull();
});

it("records a ToS failure with fallback off and clears it on a completed turn", async () => {
  const { service, handle, fail, turn } = await setup([[LIMITED, "limited"]]);
  await service.setFallback({ enabled: false });
  await fail(TOS_ERROR);
  expect(service.isBanned(SYSTEM_ACCOUNT_ID)).toBe(true);
  expect(handle.reload).not.toHaveBeenCalled();
  expect(handle.send).not.toHaveBeenCalled();
  await turn({ kind: "completed" });
  expect(service.isBanned(SYSTEM_ACCOUNT_ID)).toBe(false);
});

it("cools a regional failure for ten minutes across model pools, then makes the account eligible again", async () => {
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const { service, fallback, handle, fail } = await setup([[LIMITED, "limited"]]);
  probeAccount.mockResolvedValue({ kind: "limited", detail: REGION_ERROR });
  await fail(REGION_ERROR);
  expect(service.isBanned(SYSTEM_ACCOUNT_ID)).toBe(false);
  expect(service.knownStatus(SYSTEM_ACCOUNT_ID)).toBe("limited");
  expect(probeAccount).toHaveBeenCalledTimes(1);
  expect(fallback.cooldownsOf(SYSTEM_ACCOUNT_ID)).toEqual([
    { pool: "all", reason: "region", until: new Date(now + 10 * 60_000).toISOString() },
  ]);
  expect(await fallback.healthOf(SYSTEM_ACCOUNT_ID, "claude-sonnet-4-6")).toBe("region");
  expect(await fallback.pickNext(LIMITED, new Set())).toBeNull();
  expect(handle.timeline.append).toHaveBeenCalledTimes(1);
  expect(handle.timeline.append).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ event: "switch", reason: "region", to: LIMITED }),
  }));
  expect(handle.send).toHaveBeenCalledWith("Continue.");
  vi.mocked(Date.now).mockReturnValue(now + 10 * 60_000);
  expect(await fallback.healthOf(SYSTEM_ACCOUNT_ID)).toBeNull();
  expect(await fallback.pickNext(LIMITED, new Set())).toBe(SYSTEM_ACCOUNT_ID);
});

it("still uses the exhausted model pool's reset time for 429 cooldowns", async () => {
  const { service, fallback, handle, fail } = await setup([[LIMITED, "limited"]]);
  const resetTime = new Date(Date.now() + 12 * 60_000).toISOString();
  probeAccount.mockResolvedValue({ kind: "signed-in", quota: quota(0, resetTime) });
  await fail("429 Resource exhausted");
  expect(service.isBanned(SYSTEM_ACCOUNT_ID)).toBe(false);
  expect(probeAccount).toHaveBeenCalledTimes(1);
  expect(fallback.cooldownsOf(SYSTEM_ACCOUNT_ID)).toEqual([{ pool: "gemini", reason: "quota", until: resetTime }]);
  expect(await fallback.healthOf(SYSTEM_ACCOUNT_ID, "claude-sonnet-4-6")).toBeNull();
  expect(handle.timeline.append).toHaveBeenCalledTimes(1);
  expect(handle.timeline.append).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ event: "switch", reason: "quota", to: LIMITED }),
  }));
  expect(handle.send).toHaveBeenCalledWith("Continue.");
});

it("uses a limited default and routes a banned default to a limited account", async () => {
  const { service, hooks, hookContext } = await setup([[LIMITED, "limited"], [BANNED, "banned"]]);
  const create = hooks.get("agent.create.before") as (event: unknown, context: PluginHookContext) => Promise<unknown>;
  const request = { config: { provider: "antigravity" }, metadata: {} };
  const expected = { ...request, metadata: { [ACCOUNT_METADATA_KEY]: LIMITED } };
  await service.setDefault(LIMITED);
  expect(await create({ request }, hookContext)).toEqual(expected);
  await service.setDefault(SYSTEM_ACCOUNT_ID);
  await service.markBanned(SYSTEM_ACCOUNT_ID, TOS_ERROR);
  expect(await create({ request }, hookContext)).toEqual(expected);
  await service.markBanned(LIMITED, TOS_ERROR);
  await expect(create({ request }, hookContext)).rejects.toThrow("The system sign-in is banned");
});

it("allows migration onto a limited account and rejects banned system and profile accounts", async () => {
  const { migrateAccountAgents } = await import("./hooks");
  const { service, paseo, pending, listAgents } = await setup([[LIMITED, "limited"], [BANNED, "banned"]]);
  await service.markBanned(SYSTEM_ACCOUNT_ID, TOS_ERROR);
  for (const toAccountId of [BANNED, SYSTEM_ACCOUNT_ID]) {
    await expect(migrateAccountAgents(paseo, service, pending, { fromAccountId: LIMITED, toAccountId, mode: "now" }))
      .rejects.toThrow("is banned from Antigravity");
  }
  expect(listAgents).not.toHaveBeenCalled();
  await expect(migrateAccountAgents(paseo, service, pending, { fromAccountId: BANNED, toAccountId: LIMITED, mode: "now" }))
    .resolves.toMatchObject({ targetLabel: LIMITED });
  expect(listAgents).toHaveBeenCalledOnce();
});

it("reports limited quota as unavailable and a persisted ban as an error", async () => {
  const { createUsageSource } = await import("./usage");
  const { service } = await setup([[LIMITED, "limited"], [BANNED, "banned"]]);
  const usage = createUsageSource(service);
  await expect(usage.fetch({ accountId: LIMITED })).resolves.toMatchObject({
    status: "unavailable", problem: { kind: "no_quota" },
  });
  await expect(usage.fetch({ accountId: BANNED })).resolves.toEqual({ status: "error", error: TOS_ERROR });
  expect(probeAccount).not.toHaveBeenCalled();
});

it("retries capacity congestion on the same account, then stops without cooling or switching", async () => {
  const { service, fallback, handle, fail } = await setup([[AVAILABLE, "signed-in", quota(1)]], SYSTEM_ACCOUNT_ID, {
    retryBaseMs: 100,
  });
  await service.setFallback({ retries: 1 });
  vi.useFakeTimers();
  try {
    await fail("429 RESOURCE_EXHAUSTED: MODEL_CAPACITY_EXHAUSTED");
    expect(handle.timeline.append).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ event: "retry", reason: "transient", attempt: 1 }),
    }));
    await vi.advanceTimersByTimeAsync(99);
    expect(handle.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(handle.send).toHaveBeenCalledExactlyOnceWith("Continue.");

    await fail("MODEL_CAPACITY_EXHAUSTED", "429");
    expect(handle.timeline.append).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ event: "exhausted", reason: "transient" }),
    }));
    expect(handle.reload).not.toHaveBeenCalled();
    expect(fallback.cooldownsOf(SYSTEM_ACCOUNT_ID)).toEqual([]);
    expect(probeAccount).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("backs off on a short 429 first, then cools the pool for three minutes and delays the resume", async () => {
  const { service, fallback, handle, turn, fail } = await setup([[AVAILABLE, "signed-in", quota(0.8)]], SYSTEM_ACCOUNT_ID, {
    retryBaseMs: 100,
    resumeDelayMs: () => 50,
  });
  await service.setFallback({ retries: 1 });
  vi.useFakeTimers();
  try {
    handle.timeline.refetch.mockResolvedValueOnce({
      entries: [{ turnId: "turn-1", item: { type: "assistant_message", text: "⚠ Too many requests" } }],
    });
    await turn({ kind: "completed" });
    expect(fallback.cooldownsOf(SYSTEM_ACCOUNT_ID)).toEqual([]);
    expect(handle.timeline.append).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ event: "retry", reason: "rate-limit", attempt: 1 }),
    }));
    await vi.advanceTimersByTimeAsync(100);
    expect(handle.send).toHaveBeenCalledExactlyOnceWith("Continue.");
    expect(handle.reload).not.toHaveBeenCalled();

    await fail("Too many requests", "429");
    expect(handle.reload).toHaveBeenCalledOnce();
    expect(fallback.cooldownsOf(SYSTEM_ACCOUNT_ID)).toEqual([
      { pool: "gemini", reason: "rate-limit", until: new Date(Date.now() + 3 * 60_000).toISOString() },
    ]);
    expect((await service.state()).effectiveDefaultAccountId).toBe(AVAILABLE);
    await vi.advanceTimersByTimeAsync(49);
    expect(handle.send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(handle.send).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["new turn", "manual choice"])("cancels a delayed resume after a %s", async (interrupt: string) => {
  const { switchAgentAccount } = await import("./hooks");
  const { service, pending, agent, paseo, handle, fail, hooks, hookContext } = await setup([
    [AVAILABLE, "signed-in", quota(0.8)], [LIMITED, "limited"],
  ], SYSTEM_ACCOUNT_ID, { resumeDelayMs: () => 200 });
  vi.useFakeTimers();
  try {
    await fail("Quota exhausted", "429");
    expect(handle.reload).toHaveBeenCalledOnce();
    if (interrupt === "new turn") {
      const before = hooks.get("agent.turn.before") as (event: unknown, context: PluginHookContext) => Promise<void>;
      await before({ agent, turnId: "next-turn" }, hookContext);
    } else {
      await expect(switchAgentAccount(paseo, service, pending, {
        agentId: agent.id, accountId: LIMITED, when: "now", manual: true,
      })).resolves.toMatchObject({ result: "switched" });
      expect((await service.state()).lastUsedAccountId).toBe(LIMITED);
    }
    await vi.advanceTimersByTimeAsync(200);
    expect(handle.send).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("persists cooldowns with mode 0600 and reloads, reconciles, clears and prunes them", async () => {
  const { FallbackController } = await import("./fallback");
  const { cooldownsFile } = await import("./paths");
  const { service, pending, fallback, fail } = await setup([[AVAILABLE, "signed-in", quota(0.8)]]);
  const file = cooldownsFile();
  await fail("Quota exhausted");
  const [cooldown] = fallback.cooldownsOf(SYSTEM_ACCOUNT_ID);
  expect(cooldown).toMatchObject({ reason: "quota", pool: "gemini" });
  await vi.waitFor(async () => {
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({
      [SYSTEM_ACCOUNT_ID]: { gemini: { reason: "quota", until: Date.parse(cooldown!.until) } },
    });
  });
  expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  await fallback.dispose();

  const reloaded = new FallbackController(service, pending);
  await reloaded.load();
  expect(reloaded.cooldownsOf(SYSTEM_ACCOUNT_ID)).toEqual([cooldown]);
  expect(await reloaded.healthOf(SYSTEM_ACCOUNT_ID)).toBe("quota");
  reloaded.reconcileStatus(SYSTEM_ACCOUNT_ID, "signed-in", quota(0.6));
  await reloaded.dispose();
  expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({});

  const now = Date.now();
  await fs.writeFile(file, JSON.stringify({
    [SYSTEM_ACCOUNT_ID]: { all: { until: now - 1, reason: "auth" } },
    [AVAILABLE]: { gemini: { until: now + 120_000, reason: "rate-limit" } },
  }));
  const pruned = new FallbackController(service, pending);
  await pruned.load();
  expect(pruned.cooldownsOf(SYSTEM_ACCOUNT_ID)).toEqual([]);
  await vi.waitFor(async () => {
    expect(JSON.parse(await fs.readFile(file, "utf8"))).not.toHaveProperty(SYSTEM_ACCOUNT_ID);
  });
  expect(pruned.clearCooldown(AVAILABLE)).toBe(true);
  await pruned.dispose();
  expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({});

  await fs.writeFile(file, "{broken");
  const corrupt = new FallbackController(service, pending);
  await corrupt.load();
  expect(corrupt.cooldownsOf(SYSTEM_ACCOUNT_ID)).toEqual([]);
  await corrupt.dispose();
});

it("prefers healthy accounts, falls back by highest soft quota, and honors a zero threshold", async () => {
  const { service, fallback } = await setup([
    [LIMITED, "signed-in", quota(0.02)],
    [OTHER_LIMITED, "signed-in", quota(0.05)],
    [AVAILABLE, "signed-in", quota(0.6)],
    [BANNED, "signed-in", quota(0.001)],
  ]);
  for (const strategy of ["order", "quota", "reset"] as const) {
    expect(await fallback.pickNext(SYSTEM_ACCOUNT_ID, new Set(), undefined, strategy)).toBe(AVAILABLE);
    expect(await fallback.pickNext(SYSTEM_ACCOUNT_ID, new Set([AVAILABLE]), undefined, strategy)).toBe(OTHER_LIMITED);
  }
  await service.setFallback({ softQuotaThreshold: 0 });
  expect(await fallback.pickNext(SYSTEM_ACCOUNT_ID, new Set())).toBe(LIMITED);
});

it("routes a soft-low default only to a healthy account and keeps completed sessions sticky", async () => {
  const { service, handle, turn, hooks, hookContext } = await setup([
    [LIMITED, "signed-in", quota(0.05)],
    [OTHER_LIMITED, "signed-in", quota(0.04)],
    [AVAILABLE, "signed-in", quota(0.6)],
  ], LIMITED);
  await service.setAccountOptions(SYSTEM_ACCOUNT_ID, { fallbackEnabled: false });
  await service.recordLastUsed(LIMITED);
  const create = hooks.get("agent.create.before") as (event: unknown, context: PluginHookContext) => Promise<unknown>;
  const request = { config: { provider: "antigravity" }, metadata: {} };
  await expect(create({ request }, hookContext)).resolves.toEqual({
    ...request, metadata: { [ACCOUNT_METADATA_KEY]: AVAILABLE },
  });
  expect((await service.state()).effectiveDefaultAccountId).toBe(AVAILABLE);

  const explicit = { ...request, metadata: { [ACCOUNT_METADATA_KEY]: LIMITED } };
  await expect(create({ request: explicit }, hookContext)).resolves.toBeUndefined();
  expect((await service.state()).effectiveDefaultAccountId).toBe(LIMITED);
  await service.setAccountOptions(AVAILABLE, { fallbackEnabled: false });
  await expect(create({ request }, hookContext)).resolves.toEqual(explicit);
  await turn({ kind: "completed" });
  expect(handle.reload).not.toHaveBeenCalled();
});

it("records the interactive open redirect after metadata is updated and skips history attribution", async () => {
  const { service, fallback, agent, handle, paseo } = await setup([[AVAILABLE, "signed-in", quota(0.6)]]);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    expect(await fallback.redirectForOpen(paseo, agent.id, SYSTEM_ACCOUNT_ID, "quota", false)).toBe(AVAILABLE);
    expect((await service.state()).lastUsedAccountId).toBeNull();
    expect(await fallback.redirectForOpen(paseo, agent.id, SYSTEM_ACCOUNT_ID, "quota", true)).toBe(AVAILABLE);
    expect(handle.setMetadata).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1500);
    await vi.waitFor(async () => expect((await service.state()).lastUsedAccountId).toBe(AVAILABLE));
    expect(handle.setMetadata).toHaveBeenCalledExactlyOnceWith({ [ACCOUNT_METADATA_KEY]: AVAILABLE });
    expect(handle.timeline.append).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ event: "switch", reason: "quota", to: AVAILABLE }),
    }));
  } finally {
    vi.useRealTimers();
  }
});

it("throttles the third switch within the window, allows bans through, and ages out old switches", async () => {
  const clock = vi.spyOn(Date, "now");
  const now = Date.now();
  clock.mockReturnValue(now);
  const { service, handle, turn, fail } = await setup([
    [LIMITED, "limited"], [AVAILABLE, "signed-in", quota(0.9)], [OTHER_LIMITED, "limited"],
  ], SYSTEM_ACCOUNT_ID, { switchWindowMs: 1000 });
  vi.spyOn(service, "refreshOne").mockResolvedValue(undefined);
  await fail(REGION_ERROR);
  await fail(REGION_ERROR);
  await fail(REGION_ERROR);
  expect(handle.reload).toHaveBeenCalledTimes(2);
  expect(handle.timeline.append).toHaveBeenLastCalledWith(expect.objectContaining({
    data: expect.objectContaining({ event: "throttled", reason: "region" }),
  }));

  await fail(TOS_ERROR);
  expect(handle.reload).toHaveBeenCalledTimes(3);
  expect(handle.timeline.append).toHaveBeenLastCalledWith(expect.objectContaining({
    data: expect.objectContaining({ event: "switch", reason: "banned", to: OTHER_LIMITED }),
  }));

  clock.mockReturnValue(now + 10 * 60_000);
  await turn({ kind: "completed" });
  await fail(REGION_ERROR);
  expect(handle.reload).toHaveBeenCalledTimes(4);
  expect(handle.timeline.append).toHaveBeenLastCalledWith(expect.objectContaining({
    data: expect.objectContaining({ event: "switch", reason: "region" }),
  }));
});

it("serializes concurrent agents' reloads and waits between switching them", async () => {
  const { service, agent, handle, fail, hooks, hookContext, paseo } = await setup([
    [AVAILABLE, "signed-in", quota(0.9)],
  ], SYSTEM_ACCOUNT_ID, { switchQueueDelayMs: () => 30 });
  vi.spyOn(service, "refreshOne").mockResolvedValue(undefined);
  let releaseFirst!: () => void;
  let firstFinishedAt = 0;
  let secondStartedAt = 0;
  handle.reload.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => { releaseFirst = resolve; });
    firstFinishedAt = Date.now();
  });
  const second = { ...agent, id: "agent-2" };
  const secondHandle = {
    ...handle,
    refresh: vi.fn(async () => ({ agent: second })),
    setMetadata: vi.fn(async (metadata: typeof second.metadata) => { second.metadata = metadata; }),
    reload: vi.fn(async () => { secondStartedAt = Date.now(); }),
  };
  vi.spyOn(paseo.agents, "ref").mockImplementation((id: string) => (id === agent.id ? handle : secondHandle));
  const after = hooks.get("agent.turn.after") as (event: unknown, context: PluginHookContext) => Promise<void>;
  const first = fail(REGION_ERROR);
  await vi.waitFor(() => expect(handle.reload).toHaveBeenCalledOnce());
  const parallel = after({
    agent: second, turnId: "turn-2", outcome: { kind: "failed", error: { message: REGION_ERROR } },
  }, hookContext);
  await delay(20);
  expect(secondHandle.reload).not.toHaveBeenCalled();
  releaseFirst();
  await Promise.all([first, parallel]);
  expect(secondHandle.reload).toHaveBeenCalledOnce();
  expect(secondStartedAt - firstFinishedAt).toBeGreaterThanOrEqual(30);
});

it("records a deferred manual selection but leaves the last-used account untouched on unchanged or failed switches", async () => {
  const { switchAgentAccount } = await import("./hooks");
  const { service, pending, agent, handle, paseo } = await setup([[AVAILABLE, "signed-in", quota(0.6)]]);
  const choose = (accountId: string, when: "now" | "after-turn" = "now") =>
    switchAgentAccount(paseo, service, pending, { agentId: agent.id, accountId, when, manual: true });
  await expect(choose(SYSTEM_ACCOUNT_ID)).resolves.toMatchObject({ result: "unchanged" });
  handle.reload.mockRejectedValueOnce(new Error("Could not launch"));
  await expect(choose(AVAILABLE)).rejects.toThrow("Could not launch");
  expect((await service.state()).lastUsedAccountId).toBeNull();

  agent.status = "running";
  await expect(choose(AVAILABLE, "after-turn")).resolves.toMatchObject({ result: "scheduled" });
  expect((await service.state()).lastUsedAccountId).toBe(AVAILABLE);
});

it.each([true, false])("checks the effective account at startup only when its quota cache needs warming (stale=%s)", async (stale: boolean) => {
  const { service } = await setup([[AVAILABLE, "signed-in", quota(0.6)]]);
  const { AccountService } = await import("./accounts");
  const { dataDir } = await import("./paths");
  const { default: contribute } = await import("../index.server");
  await service.recordLastUsed(AVAILABLE);
  if (stale) {
    const file = path.join(dataDir(), "status.json");
    const statuses = JSON.parse(await fs.readFile(file, "utf8"));
    statuses[AVAILABLE].checkedAt = new Date(Date.now() - 11 * 60_000).toISOString();
    await fs.writeFile(file, JSON.stringify(statuses));
  }

  vi.spyOn(AccountService.prototype, "agy").mockResolvedValue(path.join(tmp, "fake-agy"));
  const refreshOne = vi.spyOn(AccountService.prototype, "refreshOne").mockResolvedValue(undefined);
  const refreshAll = vi.spyOn(AccountService.prototype, "refreshAll").mockResolvedValue(undefined);
  let listAccounts!: (input: { refresh?: boolean }) => Promise<unknown>;
  const server = {
    addHook: () => () => undefined,
    handle({ name }: { name: string }, handler: typeof listAccounts) {
      if (name === "accounts.list") listAccounts = handler;
    },
    registerUsageSource: () => undefined,
  } as unknown as PluginServerContext;
  vi.useFakeTimers();
  const dispose = contribute(server);
  try {
    await listAccounts({});
    await vi.advanceTimersByTimeAsync(2_999);
    expect(refreshOne).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(refreshOne.mock.calls).toEqual(stale ? [[AVAILABLE]] : []);
    expect(refreshAll).not.toHaveBeenCalled();

    refreshOne.mockClear();
    await vi.advanceTimersByTimeAsync(8 * 60_000 - 3_001);
    expect(refreshOne).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(refreshOne).toHaveBeenCalledExactlyOnceWith(AVAILABLE);
    await vi.advanceTimersByTimeAsync(37 * 60_000 - 1);
    expect(refreshOne).toHaveBeenCalledTimes(5);
    expect(refreshAll).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(refreshAll).toHaveBeenCalledExactlyOnceWith({ background: true });
  } finally {
    dispose();
    vi.useRealTimers();
  }
});
