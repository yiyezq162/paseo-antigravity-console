import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  ACCOUNT_METADATA_KEY,
  SYSTEM_ACCOUNT_ID,
  accountIdFromMetadata,
  isAntigravityProvider,
  quotaPoolForModel,
  type FallbackEvent,
  type FallbackSettings,
} from "../shared/contracts";
import type { AccountService } from "./accounts";
import { sessionEnv } from "./agy";
import { conversationIdFrom } from "./context";
import { belowSoftQuota } from "./fallback";
import type { PaseoApi } from "./types";

/** Tracks deferred account switches and reloads that already selected a target. */
export class PendingSwitches {
  private readonly pending = new Map<string, string>();
  private readonly operations = new Map<string, Promise<unknown>>();
  private readonly manualListeners = new Set<(agentId: string) => void>();

  set(agentId: string, accountId: string): void {
    this.pending.set(agentId, accountId);
  }

  take(agentId: string): string | undefined {
    const value = this.pending.get(agentId);
    this.pending.delete(agentId);
    return value;
  }

  delete(agentId: string): void {
    this.pending.delete(agentId);
  }

  isSwitching(agentId: string): boolean {
    return this.pending.has(agentId) || this.operations.has(agentId);
  }

  onManualSwitch(listener: (agentId: string) => void): () => void {
    this.manualListeners.add(listener);
    return () => this.manualListeners.delete(listener);
  }

  notifyManualSwitch(agentId: string): void {
    for (const listener of this.manualListeners) listener(agentId);
  }

  async run<T>(agentId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.operations.get(agentId) ?? Promise.resolve();
    const next = previous.then(task, task);
    this.operations.set(agentId, next);
    try {
      return await next;
    } finally {
      if (this.operations.get(agentId) === next) this.operations.delete(agentId);
    }
  }
}

export interface SwitchInput {
  agentId: string;
  accountId: string;
  when: "now" | "after-turn";
  /** True when the user explicitly chose the account (bypasses automatic open redirect). */
  manual?: boolean;
  /** Live account when it differs from the agent's saved selection. */
  runningAccountId?: string;
  signal?: AbortSignal;
}

export interface SwitchOutcome {
  result: "switched" | "scheduled" | "unchanged";
  accountLabel: string;
}

/** Moves an agent to another account. The conversation stays because the store is shared. */
export async function switchAgentAccount(
  paseo: PaseoApi,
  service: AccountService,
  pending: PendingSwitches,
  input: SwitchInput,
): Promise<SwitchOutcome> {
  if (input.manual) pending.notifyManualSwitch(input.agentId);
  return pending.run(input.agentId, () => applyAccountSwitch(paseo, service, pending, input));
}

async function applyAccountSwitch(
  paseo: PaseoApi,
  service: AccountService,
  pending: PendingSwitches,
  input: SwitchInput,
): Promise<SwitchOutcome> {
  const target = service.requireAccount(input.accountId);
  if (target?.unsafeDetail) throw new Error(target.unsafeDetail);
  const accountLabel = service.labelOf(input.accountId);
  if (input.signal?.aborted) return { result: "unchanged", accountLabel };
  const status = target ? (await service.quotaFor(input.accountId, 5 * 60_000)).status : service.knownStatus(input.accountId);
  if (target && status === "signed-out") {
    throw new Error(`Sign in to "${accountLabel}" in Antigravity accounts before moving an agent to it.`);
  }
  if (!input.manual && status === "banned") {
    throw new Error(`"${accountLabel}" is banned from Antigravity.`);
  }
  const handle = paseo.agents.ref(input.agentId);
  const refreshed = await handle.refresh();
  if (!refreshed) throw new Error("That agent no longer exists.");
  const agent = refreshed.agent;
  if (!isAntigravityProvider(agent.provider)) {
    throw new Error("Only Antigravity agents can switch Google accounts.");
  }
  if (agent.archivedAt) throw new Error("That agent is archived.");
  const current = accountIdFromMetadata(agent.metadata);
  if (input.signal?.aborted) return { result: "unchanged", accountLabel };
  if (current === input.accountId && (input.runningAccountId ?? current) === input.accountId) {
    pending.delete(input.agentId);
    return { result: "unchanged", accountLabel };
  }
  // An explicit "default" keeps the system choice even when another account is the default.
  await handle.setMetadata({ [ACCOUNT_METADATA_KEY]: input.accountId });
  const running = agent.status === "running" || agent.status === "initializing";
  if (input.when === "after-turn" && running) {
    pending.set(input.agentId, input.accountId);
    if (input.manual) await service.recordLastUsed(input.accountId);
    return { result: "scheduled", accountLabel };
  }
  pending.delete(input.agentId);
  try {
    await handle.reload();
  } catch (error) {
    // Put the agent back where it worked, then report why the new account failed.
    const reason = error instanceof Error ? error.message : String(error);
    await handle.setMetadata({ [ACCOUNT_METADATA_KEY]: current }).catch(() => undefined);
    const restored = await handle.reload().then(
      () => true,
      () => false,
    );
    throw new Error(
      `"${accountLabel}" could not open this agent: ${reason}` +
        (restored ? ` The agent stays on "${service.labelOf(current)}".` : ""),
    );
  }
  if (input.manual) await service.recordLastUsed(input.accountId);
  return { result: "switched", accountLabel };
}

export interface MigrateInput {
  fromAccountId: string;
  toAccountId: string;
  mode: "idle-only" | "after-turn" | "now";
}

export interface MigrateOutcome {
  switched: number;
  scheduled: number;
  skipped: number;
  failed: Array<{ agentId: string; title: string | null; error: string }>;
  targetLabel: string;
}

/** Moves all matching Antigravity agents from one account onto another. */
export async function migrateAccountAgents(
  paseo: PaseoApi,
  service: AccountService,
  pending: PendingSwitches,
  input: MigrateInput,
): Promise<MigrateOutcome> {
  if (input.fromAccountId === input.toAccountId) {
    throw new Error("Choose a different target account.");
  }
  service.requireAccount(input.fromAccountId);
  const target = service.requireAccount(input.toAccountId);
  if (target?.unsafeDetail) throw new Error(target.unsafeDetail);
  const targetLabel = service.labelOf(input.toAccountId);
  const status = target ? (await service.quotaFor(input.toAccountId, 5 * 60_000)).status : service.knownStatus(input.toAccountId);
  if (status === "banned") {
    throw new Error(`"${targetLabel}" is banned from Antigravity.`);
  }
  if (target && status === "signed-out") {
    throw new Error(`Sign in to "${targetLabel}" before migrating agents to it.`);
  }
  const { entries } = await paseo.agents.list();
  let switched = 0;
  let scheduled = 0;
  let skipped = 0;
  const failed: MigrateOutcome["failed"] = [];

  for (const { agent } of entries) {
    if (agent.archivedAt || !isAntigravityProvider(agent.provider)) continue;
    if (accountIdFromMetadata(agent.metadata) !== input.fromAccountId) continue;
    const running = agent.status === "running" || agent.status === "initializing";
    if (running && input.mode === "idle-only") {
      skipped += 1;
      continue;
    }
    try {
      const outcome = await switchAgentAccount(paseo, service, pending, {
        agentId: agent.id,
        accountId: input.toAccountId,
        when: input.mode === "now" ? "now" : "after-turn",
        manual: true,
      });
      if (outcome.result === "switched") switched += 1;
      else if (outcome.result === "scheduled") scheduled += 1;
      else skipped += 1;
    } catch (error) {
      failed.push({
        agentId: agent.id,
        title: agent.title ?? null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { switched, scheduled, skipped, failed, targetLabel };
}

/** The fallback controller's account selection for new agents and session opens. */
export interface OpenFallback {
  setActiveAccounts(accounts: ReadonlyMap<string, string>): void;
  healthOf(accountId: string, model?: string | null): Promise<FallbackEvent["reason"] | null>;
  redirectForOpen(
    paseo: PaseoApi,
    agentId: string,
    accountId: string,
    reason: FallbackEvent["reason"],
    record: boolean,
    model?: string | null,
  ): Promise<string | null>;
  pickNext(
    current: string,
    tried: ReadonlySet<string>,
    model?: string | null,
    strategy?: FallbackSettings["strategy"],
    healthyOnly?: boolean,
  ): Promise<string | null>;
}

export interface HookObservers {
  onConversationAccount?: (conversationId: string, accountId: string) => void;
  onAgentArchived?: (agentId: string) => void;
}

export function verifyActiveAgentIsolation(service: AccountService, activeAccounts: ReadonlyMap<string, string>): Promise<void> {
  const accounts = new Set(activeAccounts.values());
  const hasActiveSystemAgent = accounts.delete(SYSTEM_ACCOUNT_ID);
  return service.verifyRuntimeIsolation([...accounts], { hasActiveSystemAgent });
}

function hasActiveProfileAgent(activeAccounts: ReadonlyMap<string, string>): boolean {
  return [...activeAccounts.values()].some((id) => id !== SYSTEM_ACCOUNT_ID);
}

export function registerHooks(
  server: PluginServerContext,
  service: AccountService,
  pending: PendingSwitches,
  fallback?: OpenFallback,
  observers?: HookObservers,
  activeAccounts = new Map<string, string>(),
): Array<() => void> {
  const removers: Array<() => void> = [];
  fallback?.setActiveAccounts(activeAccounts);

  // New Antigravity agents get the default account (or best fallback when configured & default is unavailable).
  removers.push(
    server.addHook("agent.create.before", async ({ request }) => {
      if (!isAntigravityProvider(request.config.provider)) return undefined;
      await service.init();
      const metadata = request.metadata ?? {};
      if (typeof metadata[ACCOUNT_METADATA_KEY] === "string") {
        await service.recordLastUsed(accountIdFromMetadata(metadata));
        return undefined;
      }
      const state = await service.state();
      const model = request.config.model ?? null;
      let chosen = state.effectiveDefaultAccountId;
      const fallbackSettings = service.fallbackSettings();
      if (fallbackSettings.enabled && fallback) {
        const problem = await fallback.healthOf(chosen, model);
        const low = belowSoftQuota(service.knownQuota(chosen), quotaPoolForModel(model), fallbackSettings.softQuotaThreshold);
        if (problem || low) {
          const better = await fallback.pickNext(chosen, new Set([chosen]), model, undefined, !problem);
          if (better) chosen = better;
        }
      }
      if (chosen !== SYSTEM_ACCOUNT_ID) {
        const account = service.store.get(chosen);
        const status = service.knownStatus(chosen);
        if (account && !account.unsafeDetail && status !== "signed-out" && status !== "banned") {
          await service.recordLastUsed(chosen);
          return { ...request, metadata: { ...metadata, [ACCOUNT_METADATA_KEY]: chosen } };
        }
      }
      if (service.isBanned(SYSTEM_ACCOUNT_ID)) {
        throw new Error("The system sign-in is banned from Antigravity. Choose another account.");
      }
      if (chosen !== SYSTEM_ACCOUNT_ID) {
        console.warn(
          `antigravity-accounts: default account ${chosen} cannot run; new agent stays on the system sign-in`,
        );
      }
      await service.recordLastUsed(SYSTEM_ACCOUNT_ID);
      return undefined;
    }),
  );

  // Every launch of an Antigravity session gets the environment of its account.
  removers.push(
    server.addHook("agent.open.before", async ({ request }, { paseo }) => {
      if (!isAntigravityProvider(request.provider)) return undefined;
      await service.init();
      let accountId = accountIdFromMetadata(request.metadata);
      // Fallback: an account known to be unable to serve gives way to the next one that can,
      // unless an account switch is already applying a selected target.
      if (service.fallbackSettings().enabled && fallback && !pending.isSwitching(request.agentId)) {
        const snapshot = await paseo.agents
          .ref(request.agentId)
          .refresh()
          .catch(() => null);
        const model = snapshot?.agent.model ?? null;
        const reason = await fallback.healthOf(accountId, model);
        if (reason) {
          const next = await fallback.redirectForOpen(
            paseo,
            request.agentId,
            accountId,
            reason,
            request.purpose === "interactive",
            model,
          );
          if (next) accountId = next;
        }
      }
      const account = accountId === SYSTEM_ACCOUNT_ID ? null : service.store.get(accountId);
      if (accountId !== SYSTEM_ACCOUNT_ID) {
        const problem = !account
          ? "The Antigravity account this agent was using has been removed."
          : account.unsafeDetail;
        if (problem) {
          // Reading history is harmless on the system sign-in; running a turn is not.
          if (request.purpose === "history") accountId = SYSTEM_ACCOUNT_ID;
          else {
            throw new Error(
              `${problem} Switch the agent to another account with the account pill above the composer.`,
            );
          }
        }
      }
      if (accountId !== SYSTEM_ACCOUNT_ID) {
        if (hasActiveProfileAgent(activeAccounts)) {
          await verifyActiveAgentIsolation(service, activeAccounts);
        } else {
          await service.keychainGuard.captureBaseline(true);
        }
        await service.ensureAccountProfile(accountId);
      }
      if (request.purpose !== "history") activeAccounts.set(request.agentId, accountId);
      return {
        ...request,
        env: { ...request.env, ...sessionEnv(accountId, request.env) },
      };
    }),
  );

  removers.push(
    server.addHook("agent.turn.before", async ({ agent }) => {
      if (!isAntigravityProvider(agent.provider)) return;
      await service.init();
      const accountId = activeAccounts.get(agent.id) ?? accountIdFromMetadata(agent.metadata);
      if (!activeAccounts.has(agent.id)) activeAccounts.set(agent.id, accountId);
      if (!agent.background && !agent.parentAgentId) await service.recordLastUsed(accountId);
    }),
    server.addHook("agent.close.after", async ({ agent }) => {
      activeAccounts.delete(agent.id);
    }),
  );

  // A finished turn used quota: re-read that account's quota shortly after and record attribution.
  const quotaRefresh = new Map<string, NodeJS.Timeout>();
  removers.push(
    server.addHook("agent.turn.after", async ({ agent }, { paseo }) => {
      if (!isAntigravityProvider(agent.provider)) return;
      await service.init();
      const accountId = activeAccounts.get(agent.id) ?? accountIdFromMetadata(agent.metadata);
      if (accountId !== SYSTEM_ACCOUNT_ID) {
        const hasActiveSystemAgent = [...activeAccounts.values()].includes(SYSTEM_ACCOUNT_ID);
        await service.verifyRuntimeIsolation([accountId], { hasActiveSystemAgent }).catch((error: unknown) => {
          console.error("antigravity-accounts: runtime keychain isolation check failed", error);
        });
      } else if (!hasActiveProfileAgent(activeAccounts)) {
        await service.keychainGuard.captureBaseline(true).catch(() => undefined);
      }
      if (observers?.onConversationAccount) {
        void paseo.agents
          .ref(agent.id)
          .refresh()
          .then((snapshot) => {
            const conversationId = conversationIdFrom(snapshot?.agent.persistence);
            if (conversationId) observers.onConversationAccount?.(conversationId, accountId);
          })
          .catch(() => undefined);
      }
      clearTimeout(quotaRefresh.get(accountId));
      quotaRefresh.set(
        accountId,
        setTimeout(() => {
          quotaRefresh.delete(accountId);
          void service.refreshOne(accountId).catch(() => undefined);
        }, 15_000),
      );
    }),
  );
  removers.push(() => {
    for (const timer of quotaRefresh.values()) clearTimeout(timer);
    quotaRefresh.clear();
  });

  // Deferred switches run as soon as the agent's turn ends.
  removers.push(
    server.addHook("agent.turn.after", async ({ agent }, { paseo }) => {
      const target = pending.take(agent.id);
      if (!target) return;
      if (accountIdFromMetadata(agent.metadata) !== target) return;
      pending.notifyManualSwitch(agent.id);
      await pending.run(agent.id, async () => {
        await new Promise((resolve) => setTimeout(resolve, 500));
        await paseo.agents.ref(agent.id).reload().catch((error: unknown) => {
          console.error(`antigravity-accounts: deferred switch of ${agent.id} failed`, error);
        });
      });
    }),
  );

  removers.push(
    server.addHook("agent.archive.after", async ({ agent }) => {
      activeAccounts.delete(agent.id);
      pending.delete(agent.id);
      observers?.onAgentArchived?.(agent.id);
    }),
  );

  removers.push(() => activeAccounts.clear());
  return removers;
}
