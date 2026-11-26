import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  ACCOUNT_METADATA_KEY,
  FALLBACK_TIMELINE_KIND,
  SYSTEM_ACCOUNT_ID,
  accountIdSchema,
  accountIdFromMetadata,
  failureReasonSchema,
  isAntigravityProvider,
  quotaPoolForModel,
  type AccountCooldown,
  type AccountSummary,
  type FallbackEvent,
  type FallbackSettings,
  type FallbackStrategy,
  type QuotaGroup,
  type QuotaPool,
} from "../shared/contracts";
import type { AccountService } from "./accounts";
import { isRegionError, isTosBannedError } from "./agy";
import { switchAgentAccount, type PendingSwitches } from "./hooks";
import { cooldownsFile } from "./paths";
import type { PaseoApi } from "./types";

export type FailureKind = FallbackEvent["reason"];

/** The prompt that resumes an agent after a retry or an account switch; the conversation carries the task. */
const RESUME_PROMPT = "Continue.";

const CAPACITY = /model.?capacity.?exhausted|capacity.?exhausted|no.?capacity|overloaded/i;
const QUOTA = /resource.?exhausted|quota|usage.?limit|limit (reached|exceeded)|individual.?quota|5h|weekly|daily.?limit|exhausted/i;
const RATE_LIMIT = /\b429\b|rate.?limit|too many requests|requests per minute|\brpm\b|\btpm\b/i;
const AUTH = /authenticat|sign.?in|log.?in|unauthori[sz]ed|\b401\b|\b403\b|permission.?denied|invalid.?grant|credentials/i;
const TRANSIENT =
  /\b5\d\d\b|unavailable|deadline|timed? ?out|timeout|econn|etimedout|socket|network|overloaded|capacity|internal|temporar|did not initialize|exited/i;

export function classify(message: string, code?: string): FailureKind {
  const text = `${code ?? ""} ${message}`;
  if (isTosBannedError(text)) return "banned";
  if (CAPACITY.test(text)) return "transient";
  if (QUOTA.test(text)) return "quota";
  if (RATE_LIMIT.test(text)) return "rate-limit";
  if (isRegionError(text)) return "region";
  if (AUTH.test(text)) return "auth";
  if (TRANSIENT.test(text)) return "transient";
  return "error";
}

/** agy can surface a provider failure as an assistant warning and still complete the ACP turn. */
async function inspectCompletedTurn(paseo: PaseoApi, agentId: string, turnId: string | null): Promise<{ failure: string | null } | null> {
  const page = await paseo.agents.ref(agentId).timeline?.refetch?.({ direction: "tail", limit: 1, wholeTurns: true })
    .catch(() => null);
  if (!page || page.error) return null;
  const { entries } = page;
  const turn = turnId && entries.some((entry) => entry.turnId !== undefined)
    ? entries.filter((entry) => entry.turnId === turnId)
    : entries.slice(entries.findLastIndex(({ item }) => item.type === "user_message") + 1);
  const items = turn.map(({ item }) => item);
  if (!items.some((item) => item.type !== "user_message")) return null;

  const error = items.find((item) => item.type === "error");
  if (error) return { failure: error.message };
  if (items.some((item) => item.type === "tool_call" || item.type === "reasoning")) return { failure: null };

  const text = items.flatMap((item) => item.type === "assistant_message" ? [item.text] : []).join("").trim();
  const warningPrefix = /^⚠\s+/;
  if (text.length > 600 || !warningPrefix.test(text)) return { failure: null };
  const message = text.replace(warningPrefix, "");
  const reason = classify(message);
  const providerWarning = reason === "banned" || reason === "region" || reason === "quota" ||
    reason === "rate-limit" || reason === "auth" || CAPACITY.test(message);
  return { failure: providerWarning ? message : null };
}

interface Chain {
  /** Retries spent on the current account. */
  attempts: number;
  /** Accounts this failure chain already ran on. */
  tried: Set<string>;
}

const COOLDOWN_POOLS = ["all", "gemini", "third-party"] as const;
const cooldownEntrySchema = z.object({
  until: z.number().int().min(0).max(8_640_000_000_000_000),
  reason: failureReasonSchema,
});
const cooldownStateSchema = z.partialRecord(z.enum(COOLDOWN_POOLS), cooldownEntrySchema);
const cooldownsSchema = z.record(accountIdSchema, cooldownStateSchema);
type CooldownEntry = z.infer<typeof cooldownEntrySchema>;
type AccountCooldownState = z.infer<typeof cooldownStateSchema>;

interface FallbackOptions {
  resumeDelayMs?: () => number;
  switchQueueDelayMs?: () => number;
  switchWindowMs?: number;
  retryBaseMs?: number;
}

export interface ModelSupport {
  supportsModel(accountId: string, model: string | null | undefined): boolean | null;
}

/** Picks the QuotaGroup matching a model pool (`gemini` vs `third-party`). */
export function groupForPool(
  groups: readonly QuotaGroup[] | null,
  pool: "gemini" | "third-party",
): QuotaGroup | null {
  if (!groups?.length) return null;
  if (pool === "third-party") {
    return (
      groups.find((group) => /claude|gpt|3p|third/i.test(group.name)) ??
      groups.find((group) => !/gemini/i.test(group.name)) ??
      null
    );
  }
  return groups.find((group) => /gemini/i.test(group.name) && !/argon/i.test(group.name)) ?? groups[0] ?? null;
}

/** Earliest reset among exhausted buckets in the target pool, else null. */
export function resetOfExhausted(
  groups: readonly QuotaGroup[] | null,
  pool: "gemini" | "third-party",
): number | null {
  const group = groupForPool(groups, pool);
  let earliest: number | null = null;
  for (const bucket of group?.buckets ?? []) {
    if (bucket.disabled || bucket.remainingFraction === null || bucket.remainingFraction > 0.001) continue;
    const at = bucket.resetTime ? Date.parse(bucket.resetTime) : NaN;
    if (Number.isFinite(at) && (earliest === null || at < earliest)) earliest = at;
  }
  return earliest;
}

/** True when a known quota says the account cannot serve the next request for `pool`. */
export function exhausted(
  groups: readonly QuotaGroup[] | null,
  pool: "gemini" | "third-party",
): boolean {
  const group = groupForPool(groups, pool);
  return (group?.buckets ?? []).some(
    (bucket) => !bucket.disabled && bucket.remainingFraction !== null && bucket.remainingFraction <= 0.001,
  );
}

/** Minimum remaining fraction (0..1) across active buckets of `pool`, or -1 when unknown. */
function poolRemainingScore(groups: readonly QuotaGroup[] | null, pool: "gemini" | "third-party"): number {
  const group = groupForPool(groups, pool);
  const fractions = (group?.buckets ?? [])
    .filter((bucket) => !bucket.disabled && bucket.remainingFraction !== null)
    .map((bucket) => bucket.remainingFraction!);
  if (!fractions.length) return -1;
  return Math.min(...fractions);
}

export function belowSoftQuota(
  groups: readonly QuotaGroup[] | null,
  pool: "gemini" | "third-party",
  threshold: number,
): boolean {
  const score = poolRemainingScore(groups, pool);
  return threshold > 0 && score >= 0 && score <= threshold;
}

/** Earliest reset timestamp among active non-empty buckets of `pool`, or Infinity when unknown. */
function poolSoonestReset(groups: readonly QuotaGroup[] | null, pool: "gemini" | "third-party"): number {
  const group = groupForPool(groups, pool);
  let soonest = Infinity;
  for (const bucket of group?.buckets ?? []) {
    if (bucket.disabled || !bucket.resetTime) continue;
    const at = Date.parse(bucket.resetTime);
    if (Number.isFinite(at) && at < soonest) soonest = at;
  }
  return soonest;
}

export class FallbackController {
  private readonly chains = new Map<string, Chain>();
  /** Account id → active cooldowns (whole account or per quota pool). */
  private readonly cooldowns = new Map<string, AccountCooldownState>();
  private cooldownsLoaded?: Promise<void>;
  private cooldownSaveTimer?: NodeJS.Timeout;
  private cooldownWriting = Promise.resolve();
  /** Per-agent pending retry timer, canceled when a new turn starts or completes. */
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  private readonly automaticTurns = new Map<string, AbortController>();
  private readonly redirectTimers = new Map<string, { timer: NodeJS.Timeout; work: AbortController }>();
  private readonly switchHistory = new Map<string, number[]>();
  private readonly lifetime = new AbortController();
  private switchQueue = Promise.resolve();
  private nextSwitchAt = 0;
  private readonly resumeDelayMs: () => number;
  private readonly switchQueueDelayMs: () => number;
  private readonly switchWindowMs: number;
  private readonly retryBaseMs: number;
  private readonly rateLimitRetryBaseMs: number;
  private activeAccounts?: ReadonlyMap<string, string>;
  private noteSeq = 0;

  constructor(
    private readonly service: AccountService,
    private readonly pending: PendingSwitches,
    private readonly models?: ModelSupport,
    options?: FallbackOptions,
  ) {
    this.service.setCooldownProvider((accountId) => this.cooldownsOf(accountId));
    this.resumeDelayMs = options?.resumeDelayMs ?? (() => 3000 + Math.floor(Math.random() * 4001));
    this.switchQueueDelayMs = options?.switchQueueDelayMs ?? (() => 1500 + Math.floor(Math.random() * 1501));
    this.switchWindowMs = options?.switchWindowMs ?? 10 * 60_000;
    this.retryBaseMs = options?.retryBaseMs ?? 5000;
    this.rateLimitRetryBaseMs = options?.retryBaseMs ?? 8000;
  }

  private queueSwitch<T>(task: () => Promise<T>): Promise<T> {
    const run = this.switchQueue.then(task);
    this.switchQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async waitForSwitchSlot(signal = this.lifetime.signal): Promise<boolean> {
    if (signal.aborted) return false;
    const wait = this.nextSwitchAt - Date.now();
    if (wait > 0) await delay(wait, undefined, { signal }).catch(() => undefined);
    return !signal.aborted;
  }

  private markSwitchSlotUsed(): void {
    this.nextSwitchAt = Date.now() + this.switchQueueDelayMs();
  }

  private recentSwitches(agentId: string): number[] {
    const since = Date.now() - this.switchWindowMs;
    const recent = this.switchHistory.get(agentId)?.filter((at) => at > since) ?? [];
    if (recent.length) this.switchHistory.set(agentId, recent);
    else this.switchHistory.delete(agentId);
    return recent;
  }

  private isThrottled(agentId: string, reason: FailureKind, max: number): boolean {
    return reason !== "banned" && max > 0 && this.recentSwitches(agentId).length >= max;
  }

  private recordSwitch(agentId: string): void {
    this.switchHistory.set(agentId, [...this.recentSwitches(agentId), Date.now()]);
  }

  private async noteThrottled(paseo: PaseoApi, agentId: string, event: Omit<FallbackEvent, "event">): Promise<void> {
    this.chains.delete(agentId);
    await this.note(paseo, agentId, {
      ...event,
      event: "throttled",
      message: "Automatic account switching paused because the recent switch limit was reached.",
    });
  }

  load(): Promise<void> {
    this.cooldownsLoaded ??= (async () => {
      let entries: z.infer<typeof cooldownsSchema>;
      try {
        entries = cooldownsSchema.parse(JSON.parse(await fs.readFile(cooldownsFile(), "utf8")));
      } catch {
        return;
      }
      if (this.lifetime.signal.aborted) return;
      for (const [id, entry] of Object.entries(entries)) {
        this.cooldowns.set(id, entry);
        this.cooldownsOf(id);
      }
    })();
    return this.cooldownsLoaded;
  }

  private saveCooldowns(): void {
    if (this.cooldownSaveTimer || this.lifetime.signal.aborted) return;
    this.cooldownSaveTimer = setTimeout(() => {
      this.cooldownSaveTimer = undefined;
      this.writeCooldowns();
    }, 300);
    this.cooldownSaveTimer.unref();
  }

  private writeCooldowns(): void {
    const body = `${JSON.stringify(Object.fromEntries(this.cooldowns), null, 2)}\n`;
    const file = cooldownsFile();
    this.cooldownWriting = this.cooldownWriting.then(async () => {
      const temp = `${file}.${randomUUID()}.tmp`;
      try {
        await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        await fs.writeFile(temp, body, { mode: 0o600 });
        await fs.rename(temp, file);
      } catch (error) {
        await fs.unlink(temp).catch(() => undefined);
        console.error("antigravity-accounts: could not save cooldowns", error);
      }
    });
  }

  setActiveAccounts(accounts: ReadonlyMap<string, string>): void {
    this.activeAccounts = accounts;
  }

  /** Active (non-expired) cooldown entries for an account. */
  cooldownsOf(accountId: string): AccountCooldown[] {
    const entry = this.pruneCooldowns(accountId);
    if (!entry) return [];
    const active: AccountCooldown[] = [];
    for (const pool of COOLDOWN_POOLS) {
      const item = entry[pool];
      if (item) active.push({ pool, reason: item.reason, until: new Date(item.until).toISOString() });
    }
    return active;
  }

  private pruneCooldowns(accountId: string): AccountCooldownState | undefined {
    const entry = this.cooldowns.get(accountId);
    if (!entry) return;
    const now = Date.now();
    for (const pool of COOLDOWN_POOLS) {
      const item = entry[pool];
      if (item && item.until <= now) {
        delete entry[pool];
        this.saveCooldowns();
      }
    }
    if (entry.all || entry.gemini || entry["third-party"]) return entry;
    this.cooldowns.delete(accountId);
  }

  private activeCooldown(accountId: string, pool: "gemini" | "third-party"): CooldownEntry | null {
    const entry = this.pruneCooldowns(accountId);
    return entry?.all ?? entry?.[pool] ?? null;
  }

  private setCooldown(accountId: string, pool: QuotaPool, until: number, reason: FailureKind): void {
    const entry = this.cooldowns.get(accountId) ?? {};
    entry[pool] = { until, reason };
    this.cooldowns.set(accountId, entry);
    this.saveCooldowns();
    this.service.notifyChange();
  }

  /** Clears active cooldowns for one account (or all accounts when omitted). */
  clearCooldown(accountId?: string): boolean {
    if (accountId ? !this.cooldowns.delete(accountId) : this.cooldowns.size === 0) return false;
    if (!accountId) this.cooldowns.clear();
    this.saveCooldowns();
    this.service.notifyChange();
    return true;
  }

  /** Automatically clears cooldowns that fresh account status proves have resolved. */
  reconcileStatus(accountId: string, status: AccountSummary["status"], quota: QuotaGroup[] | null): void {
    const entry = this.cooldowns.get(accountId);
    if (!entry || status !== "signed-in") return;
    let changed = false;
    if (entry.all?.reason === "auth") {
      delete entry.all;
      changed = true;
    }
    for (const pool of ["gemini", "third-party"] as const) {
      if (entry[pool]?.reason === "quota" && !exhausted(quota, pool) && poolRemainingScore(quota, pool) > 0.01) {
        delete entry[pool];
        changed = true;
      }
    }
    if (!entry.all && !entry.gemini && !entry["third-party"]) this.cooldowns.delete(accountId);
    if (changed) {
      this.saveCooldowns();
      this.service.notifyChange();
    }
  }

  private cancelRetry(agentId: string): void {
    this.automaticTurns.get(agentId)?.abort();
    this.automaticTurns.delete(agentId);
    const timer = this.retryTimers.get(agentId);
    if (timer) {
      clearTimeout(timer);
      this.retryTimers.delete(agentId);
    }
  }

  register(server: PluginServerContext): () => void {
    const removers = [
      this.pending.onManualSwitch((agentId) => {
        this.cancelRetry(agentId);
        this.cancelRedirect(agentId);
        this.chains.delete(agentId);
      }),
      this.service.onStatusUpdated(({ accountId, status, quota }) => {
        this.reconcileStatus(accountId, status, quota);
      }),
      server.addHook("agent.turn.before", async ({ agent }) => {
        if (!isAntigravityProvider(agent.provider)) return;
        if (this.retryTimers.has(agent.id)) this.chains.delete(agent.id);
        this.cancelRetry(agent.id);
      }),
      server.addHook("agent.archive.after", async ({ agent }) => {
        this.cancelRetry(agent.id);
        this.cancelRedirect(agent.id);
        this.chains.delete(agent.id);
        this.switchHistory.delete(agent.id);
      }),
      server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
        if (!isAntigravityProvider(agent.provider) || this.pending.isSwitching(agent.id)) return;
        this.cancelRetry(agent.id);
        if (outcome.kind === "canceled") {
          this.chains.delete(agent.id);
          return;
        }
        const work = new AbortController();
        this.automaticTurns.set(agent.id, work);
        const accountId = this.activeAccounts?.get(agent.id) ?? accountIdFromMetadata(agent.metadata);
        try {
          await Promise.all([this.service.init(), this.load()]);
          if (work.signal.aborted) return;
          if (outcome.kind === "completed") {
            const turn = await inspectCompletedTurn(paseo, agent.id, turnId);
            if (!turn || work.signal.aborted) return;
            if (turn.failure !== null) {
              await this.handleFailure(paseo, agent.id, accountId, { message: turn.failure }, this.service.fallbackSettings(), work);
              return;
            }
            this.chains.delete(agent.id);
            if (this.service.isBanned(accountId)) await this.service.clearBanned(accountId);
            return;
          }
          await this.handleFailure(paseo, agent.id, accountId, outcome.error, this.service.fallbackSettings(), work);
        } catch (error) {
          console.error(`antigravity-accounts: fallback for ${agent.id} failed`, error);
        } finally {
          if (this.automaticTurns.get(agent.id) === work && !this.retryTimers.has(agent.id)) {
            this.automaticTurns.delete(agent.id);
          }
        }
      }),
    ];
    return () => {
      for (const remove of removers) remove();
    };
  }

  private async handleFailure(
    paseo: PaseoApi,
    agentId: string,
    current: string,
    error: { message: string; code?: string },
    { enabled, retries, strategy, maxSwitchesPerWindow }: FallbackSettings,
    work: AbortController,
  ): Promise<void> {
    const { signal } = work;
    const reason = classify(error.message, error.code);
    const capacity = reason === "transient" && CAPACITY.test(`${error.code ?? ""} ${error.message}`);
    const message = error.message.slice(0, 400);
    if (reason === "banned") await this.service.markBanned(current, message);
    if (!enabled || signal.aborted) return;

    const snapshot = await paseo.agents.ref(agentId).refresh().catch(() => null);
    if (!snapshot || snapshot.agent.archivedAt || signal.aborted) return;
    const model = snapshot.agent.model ?? null;
    const pool = quotaPoolForModel(model);
    const chain = this.chains.get(agentId) ?? { attempts: 0, tried: new Set<string>() };
    this.chains.set(agentId, chain);
    chain.tried.add(current);
    const fromLabel = this.service.labelOf(current);
    const event = { reason, from: fromLabel, to: null, retries, message };

    if ((reason === "transient" || reason === "error" || reason === "rate-limit") && chain.attempts < retries) {
      chain.attempts += 1;
      const attempt = chain.attempts;
      await this.note(paseo, agentId, { ...event, event: "retry", attempt });
      const baseMs = reason === "rate-limit" ? this.rateLimitRetryBaseMs : this.retryBaseMs;
      this.scheduleRetry(agentId, attempt * baseMs, work, () => this.resume(paseo, agentId, signal));
      return;
    }
    if (capacity) {
      this.chains.delete(agentId);
      await this.note(paseo, agentId, { ...event, event: "exhausted", attempt: chain.attempts });
      return;
    }

    if (reason === "region") this.setCooldown(current, "all", Date.now() + 10 * 60_000, reason);
    if (reason !== "banned" && reason !== "rate-limit") {
      await this.service.refreshOne(current).catch(() => undefined);
    }
    if (reason !== "banned" && reason !== "region") {
      const now = Date.now();
      const reset = reason === "quota" ? resetOfExhausted(this.service.knownQuota(current), pool) : null;
      const minutes = { quota: 30, "rate-limit": 3, auth: 360, transient: 10, error: 10 };
      const until = reset !== null && reset > now ? reset : now + minutes[reason] * 60_000;
      this.setCooldown(current, reason === "auth" ? "all" : pool, until, reason);
    }

    await this.queueSwitch(async () => {
      while (await this.waitForSwitchSlot(signal)) {
        if (!this.service.fallbackSettings().enabled) return;
        if (this.isThrottled(agentId, reason, maxSwitchesPerWindow)) {
          await this.noteThrottled(paseo, agentId, { ...event, attempt: chain.attempts });
          return;
        }
        const next = await this.pickNext(current, chain.tried, model, strategy);
        if (signal.aborted) return;
        if (!next) {
          this.chains.delete(agentId);
          await this.note(paseo, agentId, { ...event, event: "exhausted", attempt: chain.attempts });
          return;
        }
        chain.tried.add(next);
        try {
          const { result } = await switchAgentAccount(paseo, this.service, this.pending, {
            agentId, accountId: next, when: "now", runningAccountId: current, signal,
          });
          if (result === "unchanged") return;
        } catch (switchError) {
          console.warn(
            `antigravity-accounts: fallback candidate ${next} could not take ${agentId}:`,
            switchError instanceof Error ? switchError.message : String(switchError),
          );
          continue;
        } finally {
          this.markSwitchSlotUsed();
        }
        this.recordSwitch(agentId);
        chain.attempts = 0;
        await this.service.recordLastUsed(next);
        await this.note(paseo, agentId, { ...event, event: "switch", to: this.service.labelOf(next), attempt: 0 });
        this.scheduleRetry(agentId, this.resumeDelayMs(), work, () => this.resume(paseo, agentId, signal));
        return;
      }
    });
  }

  /**
   * The next account after `current` that can take work for `model`, respecting `fallbackEnabled`,
   * cooldowns for the model's quota pool, model support, and the configured selection strategy.
   */
  async pickNext(
    current: string,
    tried: ReadonlySet<string>,
    model?: string | null,
    strategy: FallbackStrategy = this.service.fallbackSettings().strategy,
    healthyOnly = false,
  ): Promise<string | null> {
    await this.load();
    const pool = quotaPoolForModel(model);
    const state = await this.service.state();
    const start = state.accounts.findIndex((account) => account.id === current);
    const ordered = [...state.accounts.slice(start + 1), ...state.accounts.slice(0, Math.max(0, start))];

    type Candidate = { id: string; orderIndex: number; score: number; soonestReset: number };
    const healthy: Candidate[] = [];
    const softLow: Candidate[] = [];
    for (let index = 0; index < ordered.length; index += 1) {
      const account = ordered[index]!;
      const id = account.id;
      if (tried.has(id)) continue;
      if (!account.fallbackEnabled) continue;
      if (this.activeCooldown(id, pool)) continue;
      if (!account.usable || account.status === "signed-out" || account.status === "banned") continue;
      if (this.models?.supportsModel(id, model) === false) continue;
      if (id !== SYSTEM_ACCOUNT_ID && account.status === "unknown") {
        // Never checked: look once before sending work there.
        await this.service.refreshOne(id).catch(() => undefined);
      }
      const fresh = (await this.service.state()).accounts.find((entry) => entry.id === id);
      if (!fresh || !fresh.usable || !fresh.fallbackEnabled || fresh.status === "signed-out" || fresh.status === "banned") continue;
      if (this.models?.supportsModel(id, model) === false) continue;
      const known = fresh.quota;
      if (exhausted(known, pool) || this.activeCooldown(id, pool)) continue;
      const tier = belowSoftQuota(known, pool, state.fallback.softQuotaThreshold) ? softLow : healthy;
      tier.push({
        id,
        orderIndex: index,
        score: poolRemainingScore(known, pool),
        soonestReset: poolSoonestReset(known, pool),
      });
    }

    if (!healthy.length) {
      if (healthyOnly) return null;
      softLow.sort((a, b) => b.score - a.score || a.orderIndex - b.orderIndex);
      return softLow[0]?.id ?? null;
    }
    if (strategy === "quota") {
      healthy.sort((a, b) => b.score - a.score || a.orderIndex - b.orderIndex);
    } else if (strategy === "reset") {
      healthy.sort((a, b) =>
        (a.soonestReset === b.soonestReset ? 0 : a.soonestReset < b.soonestReset ? -1 : 1) ||
        b.score - a.score || a.orderIndex - b.orderIndex,
      );
    }
    return healthy[0]!.id;
  }

  /**
   * Why an account cannot take a session right now, or null. Uses only what is already known:
   * a ban, a missing sign-in file, a signed-out or unsafe account, an exhausted quota, or a cooldown.
   */
  async healthOf(accountId: string, model?: string | null): Promise<FailureKind | null> {
    await this.load();
    const pool = quotaPoolForModel(model);
    const state = await this.service.state();
    const account = state.accounts.find((entry) => entry.id === accountId);
    if (account?.status === "banned") return "banned";
    const cooling = this.activeCooldown(accountId, pool);
    if (cooling) return cooling.reason;
    if (!account || !account.usable || account.status === "signed-out") return "auth";
    if (account.kind === "profile" && !(await this.service.hasSignInFile(accountId))) return "auth";
    if (exhausted(this.service.knownQuota(accountId), pool)) return "quota";
    return null;
  }

  /**
   * Called while an agent's session opens on an account that cannot take it. Returns the account to
   * open on instead and, once the open is over, records the change on the agent and in its timeline.
   */
  async redirectForOpen(
    paseo: PaseoApi,
    agentId: string,
    accountId: string,
    reason: FailureKind,
    record: boolean,
    model?: string | null,
  ): Promise<string | null> {
    if (!record) return this.pickNext(accountId, new Set([accountId]), model);
    return this.queueSwitch(async () => {
      if (!(await this.waitForSwitchSlot()) || this.pending.isSwitching(agentId)) return null;
      const { enabled, retries, maxSwitchesPerWindow } = this.service.fallbackSettings();
      if (!enabled) return null;
      const event = { reason, from: this.service.labelOf(accountId), to: null, attempt: 0, retries, message: "" };
      if (this.isThrottled(agentId, reason, maxSwitchesPerWindow)) {
        this.laterRedirect(agentId, () => this.noteThrottled(paseo, agentId, event));
        return null;
      }
      const next = await this.pickNext(accountId, new Set([accountId]), model);
      if (!next || this.lifetime.signal.aborted || this.pending.isSwitching(agentId)) return null;
      this.markSwitchSlotUsed();
      // Touch the agent after the open hook returns so this cannot deadlock the session open.
      this.laterRedirect(agentId, async (signal) => {
        const handle = paseo.agents.ref(agentId);
        const snapshot = await handle.refresh().catch(() => null);
        if (!snapshot || snapshot.agent.archivedAt || signal.aborted) return;
        if (accountIdFromMetadata(snapshot.agent.metadata) !== accountId) return;
        await handle.setMetadata({ [ACCOUNT_METADATA_KEY]: next });
        this.recordSwitch(agentId);
        await this.service.recordLastUsed(next);
        await this.note(paseo, agentId, { ...event, event: "switch", to: this.service.labelOf(next) });
      });
      return next;
    });
  }

  /** Sends the resume prompt unless the agent is already busy, archived, or fallback was turned off. */
  private async resume(paseo: PaseoApi, agentId: string, signal: AbortSignal): Promise<void> {
    if (!this.service.fallbackSettings().enabled) {
      this.chains.delete(agentId);
      return;
    }
    const handle = paseo.agents.ref(agentId);
    const snapshot = await handle.refresh().catch(() => null);
    if (signal.aborted) return;
    if (!snapshot || snapshot.agent.archivedAt) {
      this.chains.delete(agentId);
      return;
    }
    if (snapshot.agent.status === "running" || snapshot.agent.status === "initializing") return;
    await handle.send(RESUME_PROMPT);
  }

  private async note(paseo: PaseoApi, agentId: string, event: FallbackEvent): Promise<void> {
    await paseo.agents
      .ref(agentId)
      .timeline.append({
        type: "plugin",
        id: `fallback-${Date.now()}-${++this.noteSeq}`,
        kind: FALLBACK_TIMELINE_KIND,
        version: 1,
        data: event,
      })
      .catch((error: unknown) => console.error("antigravity-accounts: could not add the fallback note", error));
  }

  private scheduleRetry(agentId: string, ms: number, work: AbortController, task: () => Promise<void>): void {
    if (work.signal.aborted) return;
    const timer = setTimeout(() => {
      this.retryTimers.delete(agentId);
      void task()
        .catch((error: unknown) => console.error("antigravity-accounts: retry failed", error))
        .finally(() => {
          if (this.automaticTurns.get(agentId) === work) this.automaticTurns.delete(agentId);
        });
    }, ms);
    this.retryTimers.set(agentId, timer);
  }

  private cancelRedirect(agentId: string): void {
    const pending = this.redirectTimers.get(agentId);
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.work.abort();
    this.redirectTimers.delete(agentId);
  }

  private laterRedirect(agentId: string, task: (signal: AbortSignal) => Promise<void>): void {
    this.cancelRedirect(agentId);
    const work = new AbortController();
    const timer = setTimeout(() => {
      void task(work.signal)
        .catch((error: unknown) => console.error("antigravity-accounts: redirect record failed", error))
        .finally(() => {
          if (this.redirectTimers.get(agentId)?.work === work) this.redirectTimers.delete(agentId);
        });
    }, 1500);
    this.redirectTimers.set(agentId, { timer, work });
  }

  async dispose(): Promise<void> {
    this.lifetime.abort();
    for (const id of this.automaticTurns.keys()) this.cancelRetry(id);
    for (const id of this.redirectTimers.keys()) this.cancelRedirect(id);
    this.chains.clear();
    this.switchHistory.clear();
    if (this.cooldownSaveTimer) {
      clearTimeout(this.cooldownSaveTimer);
      this.cooldownSaveTimer = undefined;
      this.writeCooldowns();
    }
    await this.cooldownWriting;
  }
}
