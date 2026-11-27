import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { REAL_HOME, REAL_LOGIN_KEYCHAIN, profileRoot } from "./paths";

export const AGY_KEYCHAIN_SERVICE = "gemini";
export const AGY_KEYCHAIN_ACCOUNT = "antigravity";
export const ISOLATION_PROBE_SERVICE = "paseo-antigravity-isolation-probe";

interface SecurityOptions {
  env: NodeJS.ProcessEnv;
  stdin?: string;
  timeoutMs?: number;
}

interface SecurityResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface KeychainRuntime {
  platform: NodeJS.Platform;
  run(args: readonly string[], options: SecurityOptions): Promise<SecurityResult>;
}

const nativeRuntime: KeychainRuntime = {
  platform: process.platform,
  run(args, { env, stdin, timeoutMs = 10_000 }) {
    return new Promise((resolve, reject) => {
      const child = spawn("/usr/bin/security", args, { env, stdio: ["pipe", "pipe", "pipe"] });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("security timed out"));
      }, timeoutMs);
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
      child.stdin.on("error", () => undefined);
      child.stdin.end(stdin);
      child.once("error", () => {
        clearTimeout(timer);
        reject(new Error("Could not start /usr/bin/security"));
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });
  },
};

let runtime = nativeRuntime;

export function setKeychainRuntime(replacement: KeychainRuntime | null): void {
  runtime = replacement ?? nativeRuntime;
}

export function isMacKeychainSupported(platform = runtime.platform): boolean {
  return platform === "darwin";
}

async function security(home: string, args: readonly string[], stdin?: string): Promise<SecurityResult> {
  try {
    return await runtime.run(args, { env: { ...process.env, HOME: home, LC_ALL: "C" }, stdin, timeoutMs: 10_000 });
  } catch {
    // Command output may contain credential material, including on failure.
    throw new Error(`security ${args[0]} could not complete`);
  }
}

function requireSuccess(result: SecurityResult, operation: string): void {
  if (result.code !== 0) throw new Error(`security ${operation} failed (exit ${result.code ?? "signal"})`);
}

async function run(home: string, args: readonly string[]): Promise<string> {
  const result = await security(home, args);
  requireSuccess(result, args[0]!);
  return result.stdout;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function lstat(file: string) {
  return fs.lstat(file).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
    return null;
  });
}

function inside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function profilePaths(home: string) {
  const library = path.join(home, "Library");
  const keychains = path.join(library, "Keychains");
  const preferences = path.join(library, "Preferences");
  return { library, keychains, preferences, plist: path.join(preferences, "com.apple.security.plist") };
}

async function inspectProfileKeychain(home: string, keychainPath: string, createDirs = false): Promise<boolean> {
  const { library, keychains, preferences, plist } = profilePaths(home);
  if (!(await lstat(home))?.isDirectory() || path.dirname(keychainPath) !== keychains) {
    throw new Error("The profile keychain is outside its own home.");
  }
  for (const dir of [library, keychains, preferences]) {
    const stat = await lstat(dir);
    if (createDirs && !stat) await fs.mkdir(dir, { mode: 0o700 });
    else if (!stat?.isDirectory()) throw new Error(`The profile's ${path.basename(dir)} must be a real directory.`);
  }
  for (const file of [plist, keychainPath]) {
    const stat = await lstat(file);
    if (stat && (!stat.isFile() || stat.nlink !== 1)) {
      throw new Error(`The profile's ${path.basename(file)} must be a private regular file.`);
    }
  }
  return Boolean(await lstat(keychainPath));
}

export async function ensureProfileKeychain(home: string, keychainPath: string): Promise<void> {
  if (!isMacKeychainSupported()) return;
  if (!(await inspectProfileKeychain(home, keychainPath, true))) {
    await run(home, ["create-keychain", "-p", "", keychainPath]);
    try {
      await run(home, ["set-keychain-settings", keychainPath]);
    } catch (error) {
      // A retry must create the keychain again so it cannot skip the failed settings step.
      await run(home, ["delete-keychain", keychainPath]);
      throw error;
    }
  }
  await run(home, ["list-keychains", "-d", "user", "-s", keychainPath]);
  await run(home, ["default-keychain", "-d", "user", "-s", keychainPath]);
  await run(home, ["unlock-keychain", "-p", "", keychainPath]);
}

export interface KeychainEntry {
  exists: boolean;
  keychain: string | null;
  acct: string | null;
  svce: string | null;
  cdat: string | null;
  mdat: string | null;
  payloadHash: string | null;
  refreshTokenHash: string | null;
  secret: Buffer | null;
}

export function parseSecurityEntryOutput(stdout: string): Pick<KeychainEntry, "keychain" | "acct" | "svce" | "cdat" | "mdat"> {
  const field = (name: string) => {
    const value = new RegExp(`^\\s*"${name}"(?:<[^>]*>)?=([^\\n]*)`, "m").exec(stdout)?.[1]?.trim();
    if (!value || value === "<NULL>") return null;
    return /"(.*)"$/.exec(value)?.[1] ?? value;
  };
  return {
    keychain: /^keychain:[ \t]*"(.*)"[ \t]*$/m.exec(stdout)?.[1] ?? null,
    acct: field("acct"),
    svce: field("svce"),
    cdat: field("cdat"),
    mdat: field("mdat"),
  };
}

const absent: KeychainEntry = {
  exists: false,
  keychain: null,
  acct: null,
  svce: null,
  cdat: null,
  mdat: null,
  payloadHash: null,
  refreshTokenHash: null,
  secret: null,
};

function itemNotFound(result: SecurityResult): boolean {
  return result.code === 44 ||
    /could not be found|SecKeychainSearchCopyNext(?::\s*.*(?:not found|no such item)|\s*$)/i.test(result.stderr);
}

function hash(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function readSecret(home: string, selector: string[], keychainPath: string): Promise<Buffer | null> {
  const password = await security(home, [...selector, "-w", keychainPath]);
  if (itemNotFound(password)) return null;
  requireSuccess(password, "find-generic-password");
  const output = password.stdout.replace(/\n$/, "");
  const prefixed = /^0x((?:[\da-f]{2})+)$/i.exec(output);
  const bareHex = /^(?:[\da-f]{2})+$/i.test(output);
  if (!prefixed && !bareHex) return Buffer.from(output);

  // -w prints binary bytes as bare hex on macOS. -g distinguishes that output from a
  // printable password made up of hex digits (or starting with a literal "0x").
  const display = await security(home, [...selector, "-g", keychainPath]);
  if (itemNotFound(display)) return null;
  requireSuccess(display, "find-generic-password");
  const value = /^password:[ \t]?(.*)$/m.exec(display.stderr)?.[1];
  const binary = /^0x((?:[\da-f]{2})+)(?:[ \t]|$)/i.exec(value ?? "");
  if (binary && binary[1]!.toLowerCase() === (prefixed?.[1] ?? output).toLowerCase()) {
    return Buffer.from(binary[1]!, "hex");
  }
  if (value === `"${output}"`) return Buffer.from(output);
  throw new Error("security returned inconsistent password data");
}

export async function readKeychainEntry(
  home: string,
  keychainPath: string,
  service: string,
  account: string,
  options?: { includeSecret?: boolean },
): Promise<KeychainEntry> {
  if (!isMacKeychainSupported() || !(await lstat(keychainPath))) return { ...absent };
  const selector = ["find-generic-password", "-s", service, "-a", account];
  const result = await security(home, [...selector, keychainPath]);
  if (itemNotFound(result)) return { ...absent };
  requireSuccess(result, "find-generic-password");

  const metadata = parseSecurityEntryOutput(result.stdout);
  const secret = options?.includeSecret ? await readSecret(home, selector, keychainPath) : null;
  if (options?.includeSecret && secret === null) return { ...absent };
  let refreshTokenHash: string | null = null;
  if (secret) {
    try {
      const prefix = "go-keyring-base64:";
      const text = secret.toString("utf8");
      const json = text.startsWith(prefix) ? Buffer.from(text.slice(prefix.length), "base64").toString("utf8") : text;
      const payload = JSON.parse(json) as {
        refresh_token?: unknown;
        token?: { refresh_token?: unknown } | null;
      } | null;
      const topLevelToken = payload?.refresh_token;
      const refreshToken = typeof topLevelToken === "string" && topLevelToken
        ? topLevelToken
        : payload?.token?.refresh_token;
      if (typeof refreshToken === "string" && refreshToken) {
        refreshTokenHash = hash(refreshToken);
      }
    } catch {
      // A keychain payload need not be JSON.
    }
  }
  return { ...metadata, exists: true, secret, payloadHash: secret && hash(secret), refreshTokenHash };
}

export interface KeychainConfig {
  defaultKeychain: string | null;
  searchList: string[];
}

async function normalizedPath(file: string): Promise<string> {
  return fs.realpath(file).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
    return path.resolve(file);
  });
}

function keychainPaths(stdout: string): string[] {
  return stdout.split("\n").flatMap((line) => {
    const match = /^[ \t]*"(.*)"[ \t]*$/.exec(line);
    if (match) return [match[1]!];
    if (!line.trim()) return [];
    throw new Error("security returned an invalid keychain path");
  });
}

export async function readKeychainConfig(home: string): Promise<KeychainConfig> {
  if (!isMacKeychainSupported()) return { defaultKeychain: null, searchList: [] };
  const current = await security(home, ["default-keychain", "-d", "user"]);
  if (!/\ba default keychain could not be found\b/i.test(current.stderr)) {
    requireSuccess(current, "default-keychain");
  }
  const [defaultKeychain] = keychainPaths(current.stdout);
  const searchList = keychainPaths(await run(home, ["list-keychains", "-d", "user"]));
  return {
    defaultKeychain: defaultKeychain ? await normalizedPath(defaultKeychain) : null,
    searchList: await Promise.all(searchList.map(normalizedPath)),
  };
}

export interface SystemKeychainSnapshot extends KeychainEntry, KeychainConfig {}

function loginKeychain(realHome: string): string {
  return realHome === REAL_HOME ? REAL_LOGIN_KEYCHAIN : path.join(realHome, "Library", "Keychains", "login.keychain-db");
}

export async function snapshotSystemKeychain(realHome = REAL_HOME): Promise<SystemKeychainSnapshot> {
  const entry = await readKeychainEntry(realHome, loginKeychain(realHome), AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT, {
    includeSecret: true,
  });
  return { ...entry, ...(await readKeychainConfig(realHome)) };
}

async function deleteEntry(home: string, keychainPath: string, service: string, account: string): Promise<void> {
  const result = await security(home, ["delete-generic-password", "-s", service, "-a", account, keychainPath]);
  if (!itemNotFound(result)) requireSuccess(result, "delete-generic-password");
}

const entryFields = ["exists", "acct", "svce", "cdat", "mdat", "payloadHash"] as const;
const configFields = ["defaultKeychain", "searchList"] as const;
type SnapshotField = (typeof entryFields)[number] | (typeof configFields)[number];

function diffSnapshots(before: SystemKeychainSnapshot, after: SystemKeychainSnapshot): SnapshotField[] {
  const changed: SnapshotField[] = [...entryFields, "defaultKeychain" as const]
    .filter((field) => before[field] !== after[field]);
  if (before.searchList.length !== after.searchList.length ||
      before.searchList.some((file, index) => file !== after.searchList[index])) changed.push("searchList");
  return changed;
}

function isSystemTokenRefresh(before: SystemKeychainSnapshot, after: SystemKeychainSnapshot): boolean {
  const changed = diffSnapshots(before, after);
  return before.exists && after.exists && Boolean(before.refreshTokenHash) &&
    before.refreshTokenHash === after.refreshTokenHash && before.acct === after.acct && before.svce === after.svce &&
    !configFields.some((field) => changed.includes(field));
}

function recoveryCommand(keychainPath: string, secret: Buffer): string {
  if (/[\u0000-\u001f\u007f]/.test(keychainPath)) {
    throw new Error("The system login keychain path cannot be restored safely.");
  }
  const prefix = `add-generic-password -U -s ${AGY_KEYCHAIN_SERVICE} -a ${AGY_KEYCHAIN_ACCOUNT}`;
  const command = (flag: string, value: string) =>
    `${prefix} ${flag} ${JSON.stringify(value)} ${JSON.stringify(keychainPath)}\n`;
  // security -i reads at most 4095 bytes per line. For a larger printable payload,
  // send the original text over stdin using -w, which needs less space than hex.
  const hex = command("-X", secret.toString("hex"));
  if (Buffer.byteLength(hex) <= 4095) return hex;
  if (secret.every((byte) => byte >= 0x20 && byte <= 0x7e)) {
    const text = command("-w", secret.toString("ascii"));
    if (Buffer.byteLength(text) <= 4095) return text;
  }
  throw new Error("The system keychain password exceeds the security stdin limit.");
}

export async function restoreSystemKeychain(
  backup: SystemKeychainSnapshot,
  realHome = REAL_HOME,
  current?: SystemKeychainSnapshot,
): Promise<void> {
  if (!isMacKeychainSupported()) return;
  const changed = current ? diffSnapshots(backup, current) : [...entryFields, ...configFields];
  const keychainPath = loginKeychain(realHome);
  try {
    if (entryFields.some((field) => changed.includes(field))) {
      if (backup.exists) {
        if (backup.secret === null) throw new Error("The system keychain backup contains no password data.");
        if (!(await lstat(keychainPath))?.isFile()) throw new Error("The system login keychain is missing.");
        // -i consumes the command via a pipe. -X carries the exact bytes, including NULs,
        // newlines and non-ASCII data, without placing the password in the process arguments.
        const result = await security(realHome, ["-i"], recoveryCommand(keychainPath, backup.secret));
        requireSuccess(result, "add-generic-password");
        if (/add-generic-password: returned -?[1-9]/.test(result.stderr)) {
          throw new Error("security add-generic-password failed in interactive mode");
        }
      } else if (await lstat(keychainPath)) {
        await deleteEntry(realHome, keychainPath, AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT);
      }
    }
  } finally {
    if (changed.includes("searchList")) {
      await run(realHome, ["list-keychains", "-d", "user", "-s", ...backup.searchList]);
    }
    if (changed.includes("defaultKeychain")) {
      const target = backup.defaultKeychain ? [backup.defaultKeychain] : [];
      await run(realHome, ["default-keychain", "-d", "user", "-s", ...target]);
    }
  }
}

export type IsolationResult = { ok: true; mode: "keychain" | "file-fallback" } | { ok: false; reason: string };

export async function verifyProfileIsolation(
  accountId: string,
  home: string,
  keychainPath: string,
  options?: { realHome?: string; profileRootDir?: string },
): Promise<IsolationResult> {
  const realHome = options?.realHome ?? REAL_HOME;
  try {
    const root = await fs.realpath(options?.profileRootDir ?? profileRoot(accountId));
    const homePath = await fs.realpath(home);
    if (!inside(root, homePath) || !(await lstat(home))?.isDirectory()) {
      throw new Error("The profile home is outside its own directory.");
    }
    if (!isMacKeychainSupported()) {
      const gemini = path.join(home, ".gemini");
      const cli = path.join(gemini, "antigravity-cli");
      if (!(await lstat(gemini))?.isDirectory() || !(await lstat(cli))?.isDirectory()) {
        throw new Error("The profile's .gemini/antigravity-cli must be a real directory.");
      }
      const systemCli = await normalizedPath(path.join(realHome, ".gemini", "antigravity-cli"));
      if (await fs.realpath(cli) === systemCli) throw new Error("The profile CLI directory points to the system sign-in.");
      return { ok: true, mode: "file-fallback" };
    }

    if (!(await inspectProfileKeychain(home, keychainPath))) throw new Error("The profile keychain is missing.");
    const keychain = await fs.realpath(keychainPath);
    const system = loginKeychain(realHome);
    const realKeychain = await normalizedPath(system);
    if (!inside(root, keychain) || keychain === realKeychain) {
      throw new Error("The profile keychain points outside its own directory.");
    }
    const before = await snapshotSystemKeychain(realHome);
    if (before.defaultKeychain === keychain || before.searchList.includes(keychain)) {
      throw new Error("The system keychain configuration includes the profile keychain.");
    }
    const config = await readKeychainConfig(home);
    if (config.defaultKeychain !== keychain || config.searchList.length !== 1 || config.searchList[0] !== keychain) {
      throw new Error("The profile does not have an isolated default keychain and search list.");
    }

    const nonce = randomUUID();
    const account = `probe-${accountId}-${nonce}`;
    let leaked = false;
    try {
      await run(home, ["add-generic-password", "-U", "-s", ISOLATION_PROBE_SERVICE, "-a", account, "-w", nonce]);
      const own = await readKeychainEntry(home, keychainPath, ISOLATION_PROBE_SERVICE, account, { includeSecret: true });
      leaked = (await readKeychainEntry(realHome, system, ISOLATION_PROBE_SERVICE, account)).exists;
      if (leaked || !own.secret?.equals(Buffer.from(nonce))) {
        throw new Error("The default-keychain write probe escaped the account's keychain.");
      }
      const after = await snapshotSystemKeychain(realHome);
      if (diffSnapshots(before, after).length && !isSystemTokenRefresh(before, after)) {
        throw new Error("The system keychain changed during the isolation probe.");
      }
    } finally {
      // A failed add may still have written the entry. Check both explicit paths.
      const results = await Promise.allSettled([
        deleteEntry(home, keychainPath, ISOLATION_PROBE_SERVICE, account),
        (async () => {
          if (leaked || (await readKeychainEntry(realHome, system, ISOLATION_PROBE_SERVICE, account)).exists) {
            await deleteEntry(realHome, system, ISOLATION_PROBE_SERVICE, account);
          }
        })(),
      ]);
      if (results.some((result) => result.status === "rejected")) {
        throw new Error("Could not clean up the keychain isolation probe.");
      }
    }
    return { ok: true, mode: "keychain" };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : "Could not verify profile isolation." };
  }
}

export async function hasProfileCredential(home: string, keychainPath: string): Promise<boolean> {
  if (!isMacKeychainSupported() || !(await lstat(keychainPath))) return false;
  if (!(await inspectProfileKeychain(home, keychainPath))) return false;
  return (await readKeychainEntry(home, keychainPath, AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT)).exists;
}

export async function destroyProfileKeychain(home: string, keychainPath: string): Promise<void> {
  if (!isMacKeychainSupported() || !(await lstat(keychainPath))) return;
  if (!(await inspectProfileKeychain(home, keychainPath))) return;
  await deleteEntry(home, keychainPath, AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT);
  await run(home, ["delete-keychain", keychainPath]);
}

export async function clearProfileCredential(home: string, keychainPath: string): Promise<void> {
  if (!isMacKeychainSupported()) return;
  await destroyProfileKeychain(home, keychainPath);
  const dir = path.dirname(keychainPath);
  const name = path.basename(keychainPath);
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if ((entry.isFile() || entry.isSymbolicLink()) &&
        (entry.name === name || entry.name.startsWith(name + "-") || entry.name.startsWith(name + "."))) {
      await fs.unlink(path.join(dir, entry.name));
    }
  }
}

export interface GuardResult {
  tampered: boolean;
  restored: boolean;
  detail: string | null;
  kind: "clean" | "config-changed" | "system-missing" | "credential-changed";
  observedRefreshTokenHash?: string | null;
}

export class SystemKeychainGuard {
  private baseline: SystemKeychainSnapshot | null = null;
  private pending: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly realHome = REAL_HOME,
    private readonly settleDelaysMs: readonly number[] = [150, 250],
  ) {}

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.pending.then(task);
    this.pending = next.catch(() => undefined);
    return next;
  }

  captureBaseline(force = false): Promise<SystemKeychainSnapshot | null> {
    return this.serial(async () => {
      if (!isMacKeychainSupported()) return null;
      if (force || !this.baseline) this.baseline = await snapshotSystemKeychain(this.realHome);
      return this.baseline;
    });
  }

  diffSnapshots(before: SystemKeychainSnapshot, after: SystemKeychainSnapshot): SnapshotField[] {
    return diffSnapshots(before, after);
  }

  checkAndRecover(options: {
    before?: SystemKeychainSnapshot | null;
    allowSystemTokenRefresh?: boolean;
    settleDelaysMs?: readonly number[];
  } = {}): Promise<GuardResult> {
    return this.serial(async () => {
      const clean = { tampered: false, restored: false, detail: null, kind: "clean" } as const;
      if (!isMacKeychainSupported()) return clean;
      const before = options.before ?? this.baseline;
      let after = await snapshotSystemKeychain(this.realHome);
      let fields = before ? diffSnapshots(before, after) : [];
      let configChanged = configFields.some((field) => fields.includes(field));
      if (before?.exists && !after.exists && !configChanged) {
        for (const ms of options.settleDelaysMs ?? this.settleDelaysMs) {
          await delay(ms);
          after = await snapshotSystemKeychain(this.realHome);
          fields = diffSnapshots(before, after);
          configChanged = configFields.some((field) => fields.includes(field));
          if (after.exists || configChanged) break;
        }
      }
      const legalRefresh = (original: SystemKeychainSnapshot) =>
        options.allowSystemTokenRefresh !== false && isSystemTokenRefresh(original, after);
      if (!before || fields.length === 0 || legalRefresh(before)) {
        // An operation can start after an idle agent's write. Its local snapshot must
        // not cause the runtime guard to forget a change it has yet to examine.
        if (!this.baseline || !options.before || !before ||
            diffSnapshots(this.baseline, before).length === 0 || legalRefresh(this.baseline)) {
          this.baseline = after;
        }
        return clean;
      }

      let restored = false;
      try {
        await restoreSystemKeychain(before, this.realHome, after);
        const recovered = await snapshotSystemKeychain(this.realHome);
        // Security sets the item's modification time itself when restoring password bytes.
        restored = diffSnapshots(before, recovered).every((field) => field === "cdat" || field === "mdat");
        if (restored) this.baseline = recovered;
      } catch {
        // Keep the original baseline available for another recovery attempt.
      }
      return {
        tampered: true,
        restored,
        kind: configChanged ? "config-changed" : after.exists ? "credential-changed" : "system-missing",
        ...(!configChanged && after.exists ? { observedRefreshTokenHash: after.refreshTokenHash } : {}),
        detail: `The system keychain changed (${fields.join(", ")}). ` +
          (restored ? "The system keychain was restored." : "The system keychain could not be restored."),
      };
    });
  }
}
