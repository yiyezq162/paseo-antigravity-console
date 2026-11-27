import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  SYSTEM_ACCOUNT_ID,
  type AccountCooldown,
  type AccountSummary,
  type AccountsState,
  type FallbackSettings,
  type NewAgentAccountMode,
  type OrchestratorChoice,
  type QuotaGroup,
  type SavedFiles,
} from "../shared/contracts";
import { agyVersion, isEligibilityProbeError, probeAccount, readAccountEmail, readPlan, type AccountPlan, type ProbeResult } from "./agy";
import {
  AGY_KEYCHAIN_ACCOUNT,
  AGY_KEYCHAIN_SERVICE,
  SystemKeychainGuard,
  hasProfileCredential,
  isMacKeychainSupported,
  readKeychainEntry,
  snapshotSystemKeychain,
  verifyProfileIsolation,
  type SystemKeychainSnapshot,
} from "./keychain";
import { dataDir, displayPath, profileHome, profileKeychainPath, resolveAgy } from "./paths";
import {
  deleteSignIn,
  ensureProfile,
  recoverSavedFiles,
  recoveryFolder,
  removeProfile,
  savedFiles,
  scanAfterSignIn,
} from "./profile";
import { RETRYABLE_INPUT_PREFIX, SignInManager } from "./signin";
import { AccountStore, orderedAccountIds, type StoreData, type StoredAccount } from "./store";

const statusFile = () => path.join(dataDir(), "status.json");

interface RuntimeStatus {
  status: AccountSummary["status"];
  statusDetail: string | null;
  checkedAt: string | null;
  quota: QuotaGroup[] | null;
  /** The plan agy reported, and when it was last asked. */
  plan: AccountPlan | null;
  planCheckedAt: string | null;
}

const UNKNOWN: RuntimeStatus = {
  status: "unknown",
  statusDetail: null,
  checkedAt: null,
  quota: null,
  plan: null,
  planCheckedAt: null,
};

function withBannedDetail(status: RuntimeStatus, detail: string | null): RuntimeStatus {
  return detail === null ? status : { ...status, status: "banned", statusDetail: detail, quota: null };
}

function setBannedDetail(data: StoreData, accountId: string, detail: string | null): void {
  if (accountId === SYSTEM_ACCOUNT_ID) data.systemBannedDetail = detail;
  else {
    const account = data.accounts.find((entry) => entry.id === accountId);
    if (account) account.bannedDetail = detail;
  }
}

/** Plans rarely change: ask again after this long, or sooner while none is known. */
const PLAN_MAX_AGE_MS = 6 * 60 * 60_000;
const PLAN_RETRY_MS = 30 * 60_000;

export interface StatusUpdateEvent {
  accountId: string;
  status: AccountSummary["status"];
  quota: QuotaGroup[] | null;
  signedInChanged: boolean;
}

/** Owns the account list, sign-in state, and change notifications. */
export class AccountService {
  readonly store = new AccountStore();
  readonly signIns = new SignInManager();
  readonly keychainGuard = new SystemKeychainGuard();
  private readonly signInBackups = new Map<string, SystemKeychainSnapshot>();
  private readonly verifiedProfiles = new Set<string>();
  private keychainOperation: Promise<unknown> = Promise.resolve();
  private readonly runtime = new Map<string, RuntimeStatus>();
  private readonly probing = new Map<string, { epoch: number; task: Promise<void> }>();
  private readonly epochs = new Map<string, number>();
  private readonly listeners = new Set<(revision: number) => void>();
  private readonly statusListeners = new Set<(event: StatusUpdateEvent) => void>();
  private cooldownProvider: (accountId: string) => AccountCooldown[] = () => [];
  /** Starts from the clock so it keeps increasing across daemon and plugin restarts. */
  private revision = Date.now();
  private agyPath: string | null = null;
  private agyVersionValue: string | null = null;
  private agyChecked = false;

  private initialized: Promise<void> | null = null;
  private saveTimer: NodeJS.Timeout | null = null;
  private statusWriting: Promise<void> = Promise.resolve();
  private statusWriteSeq = 0;

  /** Loads the account list and the last known statuses, so a restart shows quota at once. */
  init(): Promise<void> {
    this.initialized ??= (async () => {
      await this.store.load();
      try {
        const raw = JSON.parse(await fs.readFile(statusFile(), "utf8")) as Record<string, RuntimeStatus>;
        for (const [id, status] of Object.entries(raw)) {
          if (!this.exists(id)) continue;
          // A cleared ban may still appear in the debounced cache after a restart.
          const bannedDetail = this.bannedDetail(id);
          if (status.status === "banned" && bannedDetail === null) continue;
          // Older caches have no plan fields.
          const cached = { ...UNKNOWN, ...status };
          if (cached.status === "error" && isEligibilityProbeError(cached.statusDetail ?? "")) cached.status = "limited";
          this.runtime.set(id, withBannedDetail(cached, bannedDetail));
        }
      } catch {
        // No cache yet.
      }
      await this.keychainGuard.captureBaseline().catch(() => undefined);
    })();
    return this.initialized;
  }

  private bumpEpoch(accountId: string): number {
    const next = (this.epochs.get(accountId) ?? 0) + 1;
    this.epochs.set(accountId, next);
    return next;
  }

  private epochOf(accountId: string): number {
    return this.epochs.get(accountId) ?? 0;
  }

  private exists(accountId: string): boolean {
    return accountId === SYSTEM_ACCOUNT_ID || Boolean(this.store.get(accountId));
  }

  private saveStatuses(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      const body = JSON.stringify(Object.fromEntries(this.runtime), null, 1);
      const file = statusFile();
      const seq = ++this.statusWriteSeq;
      const temp = `${file}.${process.pid}.${Date.now()}.${seq}.tmp`;
      this.statusWriting = this.statusWriting
        .then(async () => {
          await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
          await fs.writeFile(temp, body, { mode: 0o600 });
          await fs.rename(temp, file);
        })
        .catch(async (error: unknown) => {
          await fs.rm(temp, { force: true }).catch(() => undefined);
          console.error("antigravity-accounts: could not save statuses", error);
        });
    }, 1000);
  }

  setCooldownProvider(provider: (accountId: string) => AccountCooldown[]): void {
    this.cooldownProvider = provider;
  }

  onChange(listener: (revision: number) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onStatusUpdated(listener: (event: StatusUpdateEvent) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  currentRevision(): number {
    return this.revision;
  }

  /** Publishes a revision bump (e.g. when a cooldown is set or cleared). */
  notifyChange(): void {
    this.changed();
  }

  private changed(): void {
    this.revision += 1;
    this.saveStatuses();
    for (const listener of this.listeners) {
      try {
        listener(this.revision);
      } catch (error) {
        console.error("antigravity-accounts: change listener failed", error);
      }
    }
  }

  private emitStatus(event: StatusUpdateEvent): void {
    for (const listener of this.statusListeners) {
      try {
        listener(event);
      } catch (error) {
        console.error("antigravity-accounts: status listener failed", error);
      }
    }
  }

  async agy(force = false): Promise<string | null> {
    if (!this.agyChecked || force || !this.agyPath) {
      const previous = this.agyPath;
      this.agyPath = await resolveAgy();
      this.agyChecked = true;
      if (this.agyPath && (this.agyPath !== previous || !this.agyVersionValue)) {
        this.agyVersionValue = await agyVersion(this.agyPath).catch(() => null);
      }
    }
    return this.agyPath;
  }

  async requireAgy(): Promise<string> {
    const agy = await this.agy();
    if (!agy) throw new Error("agy was not found on this host. Install the Antigravity CLI first.");
    return agy;
  }

  /** Throws unless the id names an existing account. */
  requireAccount(accountId: string): StoredAccount | null {
    if (accountId === SYSTEM_ACCOUNT_ID) return null;
    const account = this.store.get(accountId);
    if (!account) throw new Error("That Antigravity account no longer exists.");
    return account;
  }

  requireProfileAccount(accountId: string): StoredAccount {
    const account = this.requireAccount(accountId);
    if (!account) throw new Error("The system sign-in is managed by agy itself.");
    return account;
  }

  labelOf(accountId: string): string {
    if (accountId === SYSTEM_ACCOUNT_ID) return this.store.snapshot().systemLabel;
    return this.store.get(accountId)?.label ?? accountId;
  }

  private serializeKeychainOperation<T>(task: () => Promise<T>): Promise<T> {
    const next = this.keychainOperation.then(task);
    this.keychainOperation = next.catch(() => undefined);
    return next;
  }

  private async markUnsafe(accountIds: readonly string[], detail: string): Promise<void> {
    const affected = [...new Set(accountIds)].filter((id) => this.store.get(id));
    if (!affected.length) return;
    for (const id of affected) {
      this.bumpEpoch(id);
      this.verifiedProfiles.delete(id);
      this.cancelAccountSignIns(id);
      this.runtime.set(id, {
        ...(this.runtime.get(id) ?? UNKNOWN),
        status: "error",
        statusDetail: detail,
        quota: null,
      });
    }
    await this.store.update((data) => {
      let updated = false;
      for (const account of data.accounts) {
        if (affected.includes(account.id) && account.unsafeDetail !== detail) {
          account.unsafeDetail = detail;
          updated = true;
        }
      }
      return updated;
    });
    this.changed();
  }

  private async assertSystemKeychain(
    accountIds: readonly string[],
    { before, runtime = false }: { before?: SystemKeychainSnapshot | null; runtime?: boolean } = {},
  ): Promise<void> {
    const check = await this.keychainGuard.checkAndRecover({ before }).catch(async (error: unknown) => {
      await this.markUnsafe(accountIds, "Could not verify the system keychain after running this account.");
      throw error;
    });
    if (!check.tampered) return;

    let detail = check.detail ?? "The system keychain changed.";
    let affected = accountIds;
    if (runtime && check.restored) {
      const profiles = [...new Set(accountIds)].filter((id) => this.store.get(id));
      if (check.kind === "system-missing") {
        for (const id of profiles) this.verifiedProfiles.delete(id);
        for (const id of profiles) {
          const result = await verifyProfileIsolation(id, profileHome(id), profileKeychainPath(id));
          if (!result.ok) {
            detail += ` Antigravity account isolation could not be verified: ${result.reason}`;
            break;
          }
          this.verifiedProfiles.add(id);
        }
        if (profiles.every((id) => this.verifiedProfiles.has(id))) {
          console.warn("antigravity-accounts: the missing system keychain credential was restored and profile isolation was verified.");
          return;
        }
      } else if (check.kind === "credential-changed" && check.observedRefreshTokenHash) {
        // The guard has already restored the system entry. Attribute the write using its pre-recovery hash.
        const observedHash = check.observedRefreshTokenHash;
        const matches = await Promise.all(profiles.map(async (id) => {
          const entry = await readKeychainEntry(profileHome(id), profileKeychainPath(id),
            AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT, { includeSecret: true });
          return entry.refreshTokenHash === observedHash ? [id] : [];
        })).catch(() => []);
        const matched = matches.flat();
        if (matched.length) affected = matched;
      }
    }
    await this.markUnsafe(affected, detail);
    throw new Error(detail);
  }

  private protectSystemKeychain<T>(
    accountIds: readonly string[],
    task: (before: SystemKeychainSnapshot | null) => Promise<T>,
    options?: { before?: SystemKeychainSnapshot },
  ): Promise<T> {
    if (!isMacKeychainSupported()) return task(null);
    return this.serializeKeychainOperation(async () => {
      const before = options?.before ?? await snapshotSystemKeychain();
      try {
        return await task(before);
      } finally {
        await this.assertSystemKeychain(accountIds, { before });
      }
    });
  }

  async verifyRuntimeIsolation(
    accountIds: readonly string[],
    _options: { hasActiveSystemAgent: boolean },
  ): Promise<void> {
    this.pruneSignInBackups();
    if (!isMacKeychainSupported() || !accountIds.length) return;
    await this.serializeKeychainOperation(() => this.assertSystemKeychain(accountIds, { runtime: true }));
  }

  private async prepareProfile(
    accountId: string,
    orchestrator: OrchestratorChoice | null,
    verify = false,
  ): Promise<string> {
    try {
      const home = await ensureProfile(accountId, orchestrator);
      if (verify || !this.verifiedProfiles.has(accountId)) {
        const isolation = await verifyProfileIsolation(accountId, home, profileKeychainPath(accountId));
        if (!isolation.ok) throw new Error(isolation.reason);
        this.verifiedProfiles.add(accountId);
      }
      return home;
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Unknown profile setup error.";
      const detail = `Antigravity account isolation could not be verified: ${reason}`;
      await this.markUnsafe([accountId], detail);
      throw new Error(detail);
    }
  }

  /** Ensures a profile account's HOME and settings.json (with any per-account Orchestrator override). */
  async ensureAccountProfile(accountId: string): Promise<string | null> {
    if (accountId === SYSTEM_ACCOUNT_ID) return null;
    return this.protectSystemKeychain([accountId], () => {
      const account = this.requireProfileAccount(accountId);
      if (account.unsafeDetail) throw new Error(account.unsafeDetail);
      return this.prepareProfile(accountId, account.orchestrator);
    });
  }

  /** Re-syncs settings.json into every existing profile (e.g. after global Orchestrator settings change). */
  async syncAllProfiles(): Promise<void> {
    const accounts = this.store.snapshot().accounts;
    await Promise.all(
      accounts.map((account) =>
        this.ensureAccountProfile(account.id).catch((error: unknown) => {
          console.error(`antigravity-accounts: could not sync settings for ${account.id}`, error);
        }),
      ),
    );
  }

  private bannedDetail(accountId: string): string | null {
    return accountId === SYSTEM_ACCOUNT_ID
      ? this.store.snapshot().systemBannedDetail
      : this.store.get(accountId)?.bannedDetail ?? null;
  }

  isBanned(accountId: string): boolean {
    return this.bannedDetail(accountId) !== null;
  }

  async markBanned(accountId: string, detail: string): Promise<void> {
    if (!this.exists(accountId)) return;
    const previous = this.knownStatus(accountId);
    await this.store.update((data) => setBannedDetail(data, accountId, detail));
    if (!this.exists(accountId)) return;
    this.runtime.set(accountId, withBannedDetail({
      ...(this.runtime.get(accountId) ?? UNKNOWN),
      checkedAt: new Date().toISOString(),
    }, detail));
    this.emitStatus({ accountId, status: "banned", quota: null, signedInChanged: previous !== "banned" });
    this.changed();
  }

  async clearBanned(accountId: string): Promise<boolean> {
    if (!this.isBanned(accountId)) return false;
    await this.store.update((data) => setBannedDetail(data, accountId, null));
    const previous = this.runtime.get(accountId);
    if (previous?.status === "banned") {
      this.runtime.set(accountId, { ...previous, status: "unknown", statusDetail: null, checkedAt: null, quota: null });
    }
    this.emitStatus({ accountId, status: this.knownStatus(accountId), quota: this.knownQuota(accountId), signedInChanged: true });
    this.changed();
    return true;
  }

  /** Re-checks sign-in and quota for one account. Concurrent calls of the same epoch share one probe. */
  refreshOne(accountId: string, options?: { forcePlan?: boolean; verifySignIn?: boolean; expectedEmail?: string }): Promise<void> {
    const epoch = this.epochOf(accountId);
    const running = this.probing.get(accountId);
    if (running && running.epoch === epoch && !options?.forcePlan) return running.task;
    const task = (async () => {
      if (!this.exists(accountId)) return;
      const checkedAt = new Date().toISOString();
      const previous = this.runtime.get(accountId) ?? UNKNOWN;
      const system = accountId === SYSTEM_ACCOUNT_ID;
      const observed = await this.protectSystemKeychain(system ? [] : [accountId], async (before) => {
        if (!this.exists(accountId) || this.epochOf(accountId) !== epoch) return null;
        const account = this.store.get(accountId);
        if (account) {
          if (account.unsafeDetail && !options?.verifySignIn) return null;
          await this.prepareProfile(accountId, account.orchestrator);
          if (before) await this.assertSystemKeychain([accountId], { before });
        }
        const missingCredential = !system && isMacKeychainSupported() && !(await this.hasSignInFile(accountId));
        const agy = missingCredential ? null : await this.agy();
        if (this.epochOf(accountId) !== epoch) return null;
        let result: ProbeResult;
        if (missingCredential) result = { kind: "signed-out", detail: "Not signed in" };
        else if (agy) result = await probeAccount(agy, accountId);
        else result = { kind: "error", detail: "agy was not found on this host" };
        if (!this.exists(accountId) || this.epochOf(accountId) !== epoch) return null;
        const email = result.kind !== "signed-out" ? await readAccountEmail(accountId) : null;
        if (options?.expectedEmail && email && email !== options.expectedEmail) {
          throw new Error("Antigravity reported a different sign-in email for this profile.");
        }
        const knownEmail = system ? this.store.snapshot().systemEmail : (account?.email ?? null);
        let { plan, planCheckedAt } = previous;
        if (result.kind === "signed-out") {
          plan = null;
          planCheckedAt = null;
        } else if ((result.kind === "signed-in" || result.kind === "limited") && agy) {
          const otherAccount = email !== null && knownEmail !== null && email !== knownEmail;
          const age = planCheckedAt ? Date.now() - Date.parse(planCheckedAt) : Infinity;
          if (otherAccount || (options?.forcePlan && !plan) || age > (plan ? PLAN_MAX_AGE_MS : PLAN_RETRY_MS)) {
            if (this.epochOf(accountId) !== epoch) return null;
            const read = await readPlan(agy, accountId).catch(() => null);
            if (read) {
              plan = read;
              planCheckedAt = new Date().toISOString();
            } else {
              plan = otherAccount ? null : plan;
              planCheckedAt = options?.forcePlan && !plan ? null : new Date().toISOString();
            }
          }
        }
        return { result, email, knownEmail, plan, planCheckedAt };
      });
      if (!observed || !this.exists(accountId) || this.epochOf(accountId) !== epoch) return;
      const { result, email, knownEmail, plan, planCheckedAt } = observed;
      const previousStatus = this.knownStatus(accountId);
      const newEmail = email && email !== knownEmail ? email : null;
      const signedOut = result.kind === "signed-out";
      const clearingSignIn = signedOut && (this.isBanned(accountId) || (!system && knownEmail !== null));
      if (newEmail || result.kind === "banned" || clearingSignIn) {
        await this.store.update((data) => {
          if (this.epochOf(accountId) !== epoch) return;
          const account = data.accounts.find((entry) => entry.id === accountId);
          const storedEmail = system ? data.systemEmail : account?.email;
          if (result.kind === "banned") setBannedDetail(data, accountId, result.detail);
          else if (signedOut || (newEmail && storedEmail && newEmail !== storedEmail)) {
            setBannedDetail(data, accountId, null);
          }
          if (system && newEmail) data.systemEmail = newEmail;
          if (account && (signedOut || newEmail)) account.email = newEmail;
        });
      }
      if (!this.exists(accountId) || this.epochOf(accountId) !== epoch) return;
      const nextStatus = withBannedDetail({
        status: result.kind,
        statusDetail: result.kind === "signed-in" ? null : result.detail,
        checkedAt,
        quota: result.kind === "signed-in" ? result.quota : null,
        plan,
        planCheckedAt,
      }, this.bannedDetail(accountId));
      this.runtime.set(accountId, nextStatus);
      this.emitStatus({
        accountId,
        status: nextStatus.status,
        quota: nextStatus.quota,
        signedInChanged: previousStatus !== nextStatus.status,
      });
    })()
      .catch((error: unknown) => {
        if (!this.exists(accountId) || this.epochOf(accountId) !== epoch) return;
        this.runtime.set(accountId, withBannedDetail({
          ...(this.runtime.get(accountId) ?? UNKNOWN),
          status: "error",
          statusDetail: error instanceof Error ? error.message : String(error),
          checkedAt: new Date().toISOString(),
          quota: null,
        }, this.bannedDetail(accountId)));
      })
      .finally(() => {
        if (this.probing.get(accountId)?.task === task) this.probing.delete(accountId);
        if (this.exists(accountId)) this.changed();
      });
    this.probing.set(accountId, { epoch, task });
    return task;
  }

  async refreshAll(options?: { forcePlan?: boolean; background?: boolean; staggerMs?: () => number }): Promise<void> {
    await this.agy(true);
    const ids = orderedAccountIds(this.store.snapshot());
    const background = options?.background ?? false;
    const staggerMs = options?.staggerMs ?? (background
      ? () => 2000 + Math.floor(Math.random() * 3001)
      : () => 300 + Math.floor(Math.random() * 301));
    const errors: unknown[] = [];
    let probed = false;
    for (const id of ids) {
      if (background) {
        const status = this.knownStatus(id);
        if (this.store.get(id)?.unsafeDetail || status === "banned" || status === "signed-out") continue;
        const cutoff = Date.now() + 5 * 60_000;
        if (this.cooldownProvider(id).some(({ reason, until }) =>
          (reason === "quota" || reason === "auth") && Date.parse(until) > cutoff
        )) continue;
      }
      const wait = probed ? staggerMs() : 0;
      if (wait > 0) await delay(wait);
      probed = true;
      try {
        await this.refreshOne(id, { forcePlan: options?.forcePlan });
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw errors[0];
  }

  /** Last known status without probing. */
  knownStatus(accountId: string): AccountSummary["status"] {
    if (this.isBanned(accountId)) return "banned";
    return this.runtime.get(accountId)?.status ?? "unknown";
  }

  /** Last known quota, probing first when nothing is known yet. */
  async quotaFor(accountId: string, maxAgeMs: number): Promise<RuntimeStatus> {
    const current = this.runtime.get(accountId);
    const bannedDetail = this.bannedDetail(accountId);
    if (bannedDetail !== null) return withBannedDetail(current ?? UNKNOWN, bannedDetail);
    const age = current?.checkedAt ? Date.now() - Date.parse(current.checkedAt) : Infinity;
    if (!current || age > maxAgeMs) await this.refreshOne(accountId);
    return withBannedDetail(this.runtime.get(accountId) ?? UNKNOWN, this.bannedDetail(accountId));
  }

  async state(): Promise<AccountsState> {
    const agy = await this.agy();
    const data = this.store.snapshot();
    const problems: string[] = [];
    if (!agy) problems.push("agy was not found on this host. Install the Antigravity CLI, then refresh.");
    const defaultAccountId = this.exists(data.defaultAccountId) ? data.defaultAccountId : SYSTEM_ACCOUNT_ID;
    const effectiveDefaultAccountId = this.effectiveDefaultAccountId();
    const byId = new Map<string, AccountSummary>();

    const system = withBannedDetail(this.runtime.get(SYSTEM_ACCOUNT_ID) ?? UNKNOWN, data.systemBannedDetail);
    byId.set(SYSTEM_ACCOUNT_ID, {
      id: SYSTEM_ACCOUNT_ID,
      label: data.systemLabel,
      kind: "system",
      isDefaultForNewAgents: effectiveDefaultAccountId === SYSTEM_ACCOUNT_ID,
      status: system.status,
      email: data.systemEmail,
      plan: system.plan?.name ?? null,
      statusDetail: system.statusDetail,
      checkedAt: system.checkedAt,
      quota: system.quota,
      createdAt: null,
      usable: true,
      fallbackEnabled: data.systemFallbackEnabled,
      cooldowns: this.cooldownProvider(SYSTEM_ACCOUNT_ID),
      orchestratorOverride: null,
    });

    for (const account of data.accounts) {
      const current = this.runtime.get(account.id) ?? UNKNOWN;
      const status = account.unsafeDetail === null
        ? withBannedDetail(current, account.bannedDetail)
        : { ...current, status: "error" as const, quota: null };
      byId.set(account.id, {
        id: account.id,
        label: account.label,
        kind: "profile",
        isDefaultForNewAgents: effectiveDefaultAccountId === account.id,
        status: status.status,
        email: status.status === "signed-out" ? null : account.email,
        plan: status.plan?.name ?? null,
        statusDetail: account.unsafeDetail ?? status.statusDetail,
        checkedAt: status.checkedAt,
        quota: status.quota,
        createdAt: account.createdAt,
        usable: account.unsafeDetail === null,
        fallbackEnabled: account.fallbackEnabled,
        cooldowns: this.cooldownProvider(account.id),
        orchestratorOverride: account.orchestrator,
      });
    }

    const accounts = orderedAccountIds(data)
      .map((id) => byId.get(id))
      .filter((entry): entry is AccountSummary => Boolean(entry));

    return {
      accounts,
      defaultAccountId,
      newAgentAccountMode: data.newAgentAccountMode,
      lastUsedAccountId: data.lastUsedAccountId !== null && this.exists(data.lastUsedAccountId) ? data.lastUsedAccountId : null,
      effectiveDefaultAccountId,
      agyPath: agy,
      agyVersion: this.agyVersionValue,
      problems,
      fallback: data.fallback,
      revision: this.revision,
    };
  }

  fallbackSettings(): FallbackSettings {
    return this.store.snapshot().fallback;
  }

  async setFallback(patch: Partial<FallbackSettings>): Promise<void> {
    await this.store.update((data) => {
      data.fallback = { ...data.fallback, ...patch };
    });
    this.changed();
  }

  /** Whether the sign-in file agy wrote for a profile account is still there (true when none was recorded). */
  async hasSignInFile(accountId: string): Promise<boolean> {
    if (accountId !== SYSTEM_ACCOUNT_ID && isMacKeychainSupported()) {
      return hasProfileCredential(profileHome(accountId), profileKeychainPath(accountId));
    }
    const account = this.store.get(accountId);
    const recorded = account?.credentialFiles.find((file) => /oauth-token|token\.json|auth/i.test(file));
    if (!recorded) return true;
    return fs
      .stat(path.join(profileHome(accountId), recorded))
      .then(() => true)
      .catch(() => false);
  }

  /** Last known quota groups, without probing. */
  knownQuota(accountId: string): QuotaGroup[] | null {
    if (this.isBanned(accountId)) return null;
    return this.runtime.get(accountId)?.quota ?? null;
  }

  async create(label: string): Promise<AccountSummary> {
    const id = this.store.newAccountId();
    try {
      await this.protectSystemKeychain([id], () => this.prepareProfile(id, null, true));
    } catch (error) {
      this.verifiedProfiles.delete(id);
      await this.protectSystemKeychain([id], () => removeProfile(id, label));
      throw error;
    }
    await this.store.update((data) => {
      data.accounts.push({
        id,
        label,
        createdAt: new Date().toISOString(),
        email: null,
        credentialFiles: [],
        unsafeDetail: null,
        bannedDetail: null,
        fallbackEnabled: true,
        orchestrator: null,
      });
      const order = orderedAccountIds(data);
      if (!order.includes(id)) order.push(id);
      data.order = order;
    });
    this.runtime.set(id, { ...UNKNOWN, status: "signed-out", statusDetail: "Not signed in yet" });
    this.changed();
    const created = (await this.state()).accounts.find((account) => account.id === id);
    if (!created) throw new Error("The new account could not be read back.");
    return created;
  }

  async rename(accountId: string, label: string): Promise<void> {
    this.requireAccount(accountId);
    await this.store.update((data) => {
      if (accountId === SYSTEM_ACCOUNT_ID) data.systemLabel = label;
      else {
        const account = data.accounts.find((entry) => entry.id === accountId);
        if (account) account.label = label;
      }
    });
    this.changed();
  }

  async move(accountId: string, direction: "up" | "down"): Promise<void> {
    this.requireAccount(accountId);
    await this.store.update((data) => {
      const order = orderedAccountIds(data);
      const index = order.indexOf(accountId);
      if (index < 0) return;
      const target = direction === "up" ? index - 1 : index + 1;
      if (target < 0 || target >= order.length) return;
      const swapped = order[target]!;
      order[target] = order[index]!;
      order[index] = swapped;
      data.order = order;
    });
    this.changed();
  }

  async setAccountOptions(
    accountId: string,
    patch: { fallbackEnabled?: boolean; orchestratorOverride?: OrchestratorChoice | null },
  ): Promise<void> {
    this.requireAccount(accountId);
    if (accountId === SYSTEM_ACCOUNT_ID && patch.orchestratorOverride !== undefined) {
      throw new Error("The system account uses the global Orchestrator setting.");
    }
    await this.store.update((data) => {
      if (accountId === SYSTEM_ACCOUNT_ID) {
        if (patch.fallbackEnabled !== undefined) data.systemFallbackEnabled = patch.fallbackEnabled;
        return;
      }
      const entry = data.accounts.find((candidate) => candidate.id === accountId);
      if (!entry) return;
      if (patch.fallbackEnabled !== undefined) entry.fallbackEnabled = patch.fallbackEnabled;
      if (patch.orchestratorOverride !== undefined) entry.orchestrator = patch.orchestratorOverride;
    });
    if (accountId !== SYSTEM_ACCOUNT_ID && patch.orchestratorOverride !== undefined) {
      await this.ensureAccountProfile(accountId);
    }
    this.changed();
  }

  async setDefault(accountId: string): Promise<void> {
    await this.setDefaultMode({ accountId });
  }

  effectiveDefaultAccountId(): string {
    const { defaultAccountId, lastUsedAccountId, newAgentAccountMode } = this.store.snapshot();
    if (newAgentAccountMode === "last-used" && lastUsedAccountId !== null && this.exists(lastUsedAccountId)) {
      return lastUsedAccountId;
    }
    return this.exists(defaultAccountId) ? defaultAccountId : SYSTEM_ACCOUNT_ID;
  }

  async recordLastUsed(accountId: string): Promise<void> {
    const updated = await this.store.update((data) => {
      if (data.lastUsedAccountId === accountId || !this.exists(accountId)) return false;
      data.lastUsedAccountId = accountId;
      return true;
    });
    if (updated) this.changed();
  }

  async setDefaultMode({ accountId, mode }: { accountId?: string; mode?: NewAgentAccountMode }): Promise<void> {
    if (accountId === undefined && mode === undefined) throw new Error("Choose an account or default account mode.");
    await this.store.update((data) => {
      if (accountId !== undefined) {
        const account = this.requireAccount(accountId);
        if (account?.unsafeDetail) throw new Error(account.unsafeDetail);
        data.defaultAccountId = accountId;
      }
      data.newAgentAccountMode = mode ?? "fixed";
    });
    this.changed();
  }

  /** What removing or recovering a profile account would move out of its home folder, and to where. */
  async savedFiles(accountId: string): Promise<SavedFiles> {
    const account = this.requireProfileAccount(accountId);
    return {
      items: await savedFiles(accountId),
      folder: displayPath(await recoveryFolder(account.label)),
    };
  }

  /** Recovers files agents saved in a profile HOME into ~/Antigravity Console without deleting the account. */
  async recoverSavedFiles(accountId: string): Promise<SavedFiles | null> {
    const account = this.requireProfileAccount(accountId);
    const preserved = await recoverSavedFiles(accountId, account.label);
    return preserved
      ? {
          items: preserved.items,
          folder: displayPath(preserved.folder),
          ...(preserved.copied.length ? { copied: preserved.copied } : {}),
        }
      : null;
  }

  /** Removes a profile account. Returns where its saved files went, or null when it had none. */
  async remove(accountId: string): Promise<SavedFiles | null> {
    const account = this.requireProfileAccount(accountId);
    this.bumpEpoch(accountId);
    this.probing.delete(accountId);
    this.verifiedProfiles.delete(accountId);
    this.cancelAccountSignIns(accountId);
    const preserved = await this.protectSystemKeychain([accountId], () => {
      this.cancelAccountSignIns(accountId);
      return removeProfile(accountId, account.label);
    });
    await this.store.update((data) => {
      data.accounts = data.accounts.filter((entry) => entry.id !== accountId);
      data.order = data.order.filter((id) => id !== accountId);
      if (data.defaultAccountId === accountId) data.defaultAccountId = SYSTEM_ACCOUNT_ID;
      if (data.lastUsedAccountId === accountId) data.lastUsedAccountId = null;
    });
    this.runtime.delete(accountId);
    this.changed();
    return preserved ? { items: preserved.items, folder: displayPath(preserved.folder) } : null;
  }

  async signOut(accountId: string): Promise<void> {
    const account = this.requireProfileAccount(accountId);
    this.bumpEpoch(accountId);
    this.probing.delete(accountId);
    this.verifiedProfiles.delete(accountId);
    this.cancelAccountSignIns(accountId);
    await this.protectSystemKeychain([accountId], () => {
      this.cancelAccountSignIns(accountId);
      return deleteSignIn(accountId, account.credentialFiles);
    });
    await this.store.update((data) => {
      const entry = data.accounts.find((candidate) => candidate.id === accountId);
      if (entry) {
        entry.credentialFiles = [];
        entry.email = null;
        entry.unsafeDetail = null;
        entry.bannedDetail = null;
      }
    });
    this.runtime.set(accountId, { ...UNKNOWN, status: "signed-out", statusDetail: "Signed out" });
    this.emitStatus({ accountId, status: "signed-out", quota: null, signedInChanged: true });
    this.changed();
    await this.refreshOne(accountId);
  }

  /** Rechecks a profile before clearing an earlier isolation failure. */
  async reverifyProfile(accountId: string): Promise<void> {
    const { email: knownEmail } = this.requireProfileAccount(accountId);
    const epoch = this.bumpEpoch(accountId);
    const assertCurrent = () => {
      const account = this.requireProfileAccount(accountId);
      if (this.epochOf(accountId) !== epoch) {
        throw new Error(account.unsafeDetail ?? "This isolation verification was superseded.");
      }
      return account;
    };
    const hasCredential = await this.protectSystemKeychain([accountId], async () => {
      const account = assertCurrent();
      await this.prepareProfile(accountId, account.orchestrator, true);
      return !isMacKeychainSupported() || await this.hasSignInFile(accountId);
    });

    if (hasCredential) {
      const systemEmailBefore = await readAccountEmail(SYSTEM_ACCOUNT_ID) ?? this.store.snapshot().systemEmail;
      assertCurrent();
      await this.refreshOne(accountId, { forcePlan: true, verifySignIn: true, expectedEmail: knownEmail ?? undefined });
      assertCurrent();
      await this.checkSignInEmail(accountId, systemEmailBefore);
      assertCurrent();
      const status = this.runtime.get(accountId);
      if (status?.status !== "signed-in" && status?.status !== "limited") {
        throw new Error(`Could not verify the Antigravity sign-in: ${status?.statusDetail ?? "agy did not confirm the sign-in"}`);
      }
      if (isMacKeychainSupported() && !(await this.hasSignInFile(accountId))) {
        const detail = "agy reported a sign-in but the profile keychain contains no Antigravity credential.";
        await this.markUnsafe([accountId], detail);
        throw new Error(detail);
      }
    }

    await this.store.update((data) => {
      if (this.epochOf(accountId) !== epoch) return false;
      const account = data.accounts.find((entry) => entry.id === accountId)!;
      account.unsafeDetail = null;
      if (!hasCredential) {
        account.email = null;
        account.bannedDetail = null;
      }
    });
    assertCurrent();
    if (!hasCredential) {
      this.runtime.set(accountId, { ...UNKNOWN, status: "signed-out", statusDetail: "Not signed in" });
      this.emitStatus({ accountId, status: "signed-out", quota: null, signedInChanged: true });
    }
    this.changed();
  }

  async startSignIn(accountId: string): Promise<{ loginId: string; url: string; expiresAt: string }> {
    this.requireProfileAccount(accountId);
    const epoch = this.epochOf(accountId);
    const agy = await this.requireAgy();
    return this.protectSystemKeychain([accountId], async (before) => {
      const account = this.requireProfileAccount(accountId);
      await this.prepareProfile(accountId, account.orchestrator, true);
      if (before) await this.assertSystemKeychain([accountId], { before });
      this.cancelAccountSignIns(accountId);
      const session = await this.signIns.start(agy, accountId);
      if (this.epochOf(accountId) !== epoch) {
        this.signIns.cancel(session.loginId);
        throw new Error("This sign-in was superseded.");
      }
      if (before) this.signInBackups.set(session.loginId, before);
      return session;
    });
  }

  /** Completes a sign-in, verifies it, and checks that it stayed inside the profile. */
  async submitSignIn(loginId: string, code: string): Promise<void> {
    const accountId = this.signIns.accountOf(loginId);
    if (!accountId) throw new Error("This sign-in expired or was cancelled. Start again.");
    const startingEpoch = this.epochOf(accountId);
    const systemEmailBefore = this.store.snapshot().systemEmail ?? await readAccountEmail(SYSTEM_ACCOUNT_ID);
    const before = this.signInBackups.get(loginId);
    const submittedAt = Date.now() - 5000;
    const outcome = await this.protectSystemKeychain([accountId], async () => {
      try {
        return await this.signIns.submit(loginId, code);
      } catch (error) {
        if (!(error instanceof Error && error.message.startsWith(RETRYABLE_INPUT_PREFIX))) {
          await this.checkSignInFiles(accountId, submittedAt, systemEmailBefore);
        }
        throw error;
      } finally {
        if (!this.signIns.accountOf(loginId)) this.signInBackups.delete(loginId);
      }
    }, { before });
    if (this.epochOf(accountId) !== startingEpoch) throw new Error("This sign-in was superseded.");
    await this.checkSignInFiles(accountId, outcome.submittedAt, systemEmailBefore);
    const epoch = this.bumpEpoch(accountId);
    this.probing.delete(accountId);
    await this.clearBanned(accountId);
    await this.refreshOne(accountId, { forcePlan: true, verifySignIn: true });
    await this.checkSignInEmail(accountId, systemEmailBefore);
    if (this.epochOf(accountId) !== epoch) {
      throw new Error(this.store.get(accountId)?.unsafeDetail ?? "This sign-in was superseded.");
    }
    const status = this.runtime.get(accountId);
    if (status?.status !== "signed-in" && status?.status !== "limited") {
      const detail = status?.statusDetail ?? "agy did not confirm the sign-in";
      if (
        (status?.status === "error" || status?.status === "banned") &&
        (!isMacKeychainSupported() || await this.hasSignInFile(accountId))
      ) {
        throw new Error(`Signed in, but Antigravity rejected this account: ${detail}`);
      }
      throw new Error(
        outcome.exitedCleanly
          ? `agy accepted the code but the account still is not signed in: ${detail}`
          : `agy did not finish the sign-in: ${detail}`,
      );
    }
    if (isMacKeychainSupported() && !(await this.hasSignInFile(accountId))) {
      const detail = "agy reported a sign-in but the profile keychain contains no Antigravity credential.";
      await this.markUnsafe([accountId], detail);
      throw new Error(detail);
    }
    await this.store.update((data) => {
      const entry = data.accounts.find((candidate) => candidate.id === accountId);
      if (entry && this.epochOf(accountId) === epoch) entry.unsafeDetail = null;
    });
    this.changed();
  }

  private async checkSignInFiles(accountId: string, since: number, systemEmailBefore: string | null): Promise<void> {
    const scan = await scanAfterSignIn(accountId, since);
    if (scan.own.length) {
      await this.store.update((data) => {
        const entry = data.accounts.find((candidate) => candidate.id === accountId);
        if (entry) entry.credentialFiles = scan.own;
      });
    }
    if (scan.leaked.length) {
      const detail = `agy stored this sign-in outside the account's profile (${scan.leaked.map(displayPath).join(", ")}).`;
      await this.markUnsafe([accountId], detail);
      throw new Error(detail);
    }
    await this.checkSignInEmail(accountId, systemEmailBefore);
  }

  private async checkSignInEmail(accountId: string, before: string | null): Promise<void> {
    if (!before) return;
    const [systemEmail, profileEmail] = await Promise.all([
      readAccountEmail(SYSTEM_ACCOUNT_ID),
      readAccountEmail(accountId),
    ]);
    const systemAfter = systemEmail ?? this.store.snapshot().systemEmail;
    const accountEmail = profileEmail ?? this.store.get(accountId)?.email;
    if (systemAfter && systemAfter !== before && systemAfter === accountEmail) {
      const detail = "This sign-in replaced the system sign-in. Sign in to the system account again with agy.";
      await this.markUnsafe([accountId], detail);
      throw new Error(detail);
    }
  }

  private cancelAccountSignIns(accountId: string): void {
    this.signIns.cancelForAccount(accountId);
    this.pruneSignInBackups();
  }

  private pruneSignInBackups(): void {
    for (const loginId of this.signInBackups.keys()) {
      if (!this.signIns.accountOf(loginId)) this.signInBackups.delete(loginId);
    }
  }

  cancelSignIn(loginId: string): void {
    this.signIns.cancel(loginId);
    this.signInBackups.delete(loginId);
  }

  dispose(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.signIns.cancelAll();
    this.signInBackups.clear();
    this.listeners.clear();
    this.statusListeners.clear();
  }
}
