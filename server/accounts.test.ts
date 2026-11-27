import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { AccountService } from "./accounts";
import type { ProbeResult } from "./agy";
import type { KeychainRuntime } from "./keychain";
import { isEligibilityProbeError, isRegionError, isTosBannedError } from "./agy";

const agy = vi.hoisted(() => ({ probeAccount: vi.fn(), readAccountEmail: vi.fn(), readPlan: vi.fn() }));
vi.mock("./agy", async (original: () => Promise<typeof import("./agy")>) => ({ ...await original(), ...agy }));

const systemPayload = JSON.stringify({ refresh_token: "system", access_token: "original" });
const profilePayload = JSON.stringify({ refresh_token: "profile", access_token: "initial" });
const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const absent = { code: 44, stdout: "", stderr: "" };

let tmp: string;
let service: AccountService;
let paths: typeof import("./paths");
let keychain: typeof import("./keychain");
let systemId: string;
let system: string;
let preferences: Map<string, { defaultFile?: string; search: string[] }>;
let credentials: Map<string, { value: string; version: number }>;
let failIsolation: boolean;
let sharePreferences: boolean;
let calls: string[][];
let pendingLogins: Map<string, string>;
let submit: () => Promise<{ exitedCleanly: boolean; submittedAt: number }>;
let counter: number;
let version: number;
const item = (file: string, account = "antigravity") => `${file}:${account}`;
const write = (file: string, value: string, account?: string) =>
  credentials.set(item(file, account), { value, version: ++version });

const fake: KeychainRuntime = {
  platform: "darwin",
  async run(args, { env, stdin }) {
    const home = env.HOME!;
    expect(path.relative(tmp, home)).not.toMatch(/^\.\./);
    calls.push([...args]);
    const [command] = args;
    const last = args.at(-1)!;
    const domain = sharePreferences ? paths.REAL_HOME : home;
    const config = preferences.get(domain) ?? { search: [] };
    preferences.set(domain, config);
    switch (command) {
      case "create-keychain":
        await fs.writeFile(last, "fixture");
        return ok();
      case "delete-keychain":
        await fs.unlink(last);
        return ok();
      case "list-keychains":
        if (args[3] === "-s") config.search = args.slice(4);
        return ok(config.search.map((file) => `    "${file}"\n`).join(""));
      case "default-keychain":
        if (args[3] === "-s") config.defaultFile = args[4];
        return ok(config.defaultFile ? `    "${config.defaultFile}"\n` : "");
      case "unlock-keychain":
      case "set-keychain-settings":
        return ok();
      case "-i": {
        const match = / -X "([0-9a-f]*)" (".*")\n$/.exec(stdin ?? "");
        if (!match) throw new Error("Malformed stdin");
        write(JSON.parse(match[2]!), Buffer.from(match[1]!, "hex").toString());
        return ok();
      }
      default: {
        const account = args[args.indexOf("-a") + 1]!;
        if (command === "add-generic-password") {
          write(failIsolation ? system : config.defaultFile!, last, account);
          return ok();
        }
        if (command === "delete-generic-password") return credentials.delete(item(last, account)) ? ok() : absent;
        if (command !== "find-generic-password") throw new Error("Unexpected fake command");
        const entry = credentials.get(item(last, account));
        if (!entry) return absent;
        if (args.includes("-w")) return ok(entry.value + "\n");
        return ok(`keychain: "${last}"\n    "acct"<blob>="${account}"\n    "svce"<blob>="${args[2]}"\n    "mdat"<timedate>="${entry.version}"\n`);
      }
    }
  },
};

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-accounts-"));
  vi.stubEnv("PASEO_ANTIGRAVITY_REAL_HOME", path.join(tmp, "real"));
  vi.stubEnv("PASEO_HOME", path.join(tmp, "paseo"));
  vi.resetModules();
  const [{ AccountService }, contracts, pathModule, keychainModule] = await Promise.all([
    import("./accounts"), import("../shared/contracts"), import("./paths"), import("./keychain"),
  ]);
  paths = pathModule;
  keychain = keychainModule;
  systemId = contracts.SYSTEM_ACCOUNT_ID;
  system = paths.REAL_LOGIN_KEYCHAIN;
  await fs.mkdir(paths.REAL_KEYCHAINS_DIR, { recursive: true });
  await fs.writeFile(system, "system fixture");
  calls = [];
  pendingLogins = new Map();
  counter = 0;
  version = 0;
  failIsolation = false;
  sharePreferences = false;
  credentials = new Map();
  preferences = new Map([[paths.REAL_HOME, { defaultFile: system, search: [system] }]]);
  write(system, systemPayload);
  keychain.setKeychainRuntime(fake);
  service = new AccountService();
  vi.spyOn(service, "agy").mockResolvedValue(path.join(tmp, "fake-agy"));
  vi.spyOn(service.signIns, "start").mockImplementation(async (_file: string, id: string) => {
    const loginId = "login-" + ++counter;
    pendingLogins.set(loginId, id);
    return { loginId, url: "https://example.invalid/signin", expiresAt: new Date().toISOString() };
  });
  vi.spyOn(service.signIns, "accountOf").mockImplementation((id: string) => pendingLogins.get(id));
  vi.spyOn(service.signIns, "cancel").mockImplementation((id: string) => { pendingLogins.delete(id); });
  vi.spyOn(service.signIns, "cancelForAccount").mockImplementation((accountId: string) => {
    for (const [id, account] of pendingLogins) if (accountId === account) pendingLogins.delete(id);
  });
  submit = async () => ({ exitedCleanly: true, submittedAt: Date.now() - 10 });
  vi.spyOn(service.signIns, "submit").mockImplementation(async (id: string) => {
    try {
      const result = await submit();
      pendingLogins.delete(id);
      return result;
    } catch (error) {
      if (!(error instanceof Error && error.message.startsWith("Invalid input: "))) pendingLogins.delete(id);
      throw error;
    }
  });
  agy.probeAccount.mockReset().mockResolvedValue({ kind: "signed-in", quota: [] } satisfies ProbeResult);
  agy.readAccountEmail.mockReset().mockResolvedValue(null);
  agy.readPlan.mockReset().mockResolvedValue(null);
  await service.init();
});

afterEach(async () => {
  service.dispose();
  keychain.setKeychainRuntime(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(tmp, { recursive: true, force: true });
});

it("rejects and removes a profile with a leaking probe before storing the account", async () => {
  failIsolation = true;
  await expect(service.create("Leaking")).rejects.toThrow("write probe escaped");
  expect(service.store.snapshot().accounts).toEqual([]);
  await expect(fs.lstat(paths.storeFile())).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fs.readdir(path.join(paths.dataDir(), "profiles"))).toEqual([]);
  expect([...credentials.keys()]).toEqual([item(system)]);
});

it("restores system default and search list if setup used a shared domain", async () => {
  sharePreferences = true;
  await expect(service.create("Shared")).rejects.toThrow("system keychain changed");
  expect(preferences.get(paths.REAL_HOME)).toEqual({
    defaultFile: await fs.realpath(system), search: [await fs.realpath(system)],
  });
  expect(service.store.snapshot().accounts).toEqual([]);
});

it("creates and signs in with a separate keychain credential", async () => {
  const account = await service.create("Work");
  expect(account.status).toBe("signed-out");
  expect(await service.hasSignInFile(account.id)).toBe(false);
  const { loginId } = await service.startSignIn(account.id);
  submit = async () => {
    write(paths.profileKeychainPath(account.id), profilePayload);
    return { exitedCleanly: true, submittedAt: Date.now() - 10 };
  };
  await service.submitSignIn(loginId, "code");
  expect(service.knownStatus(account.id)).toBe("signed-in");
  expect(await service.hasSignInFile(account.id)).toBe(true);
  expect(service.store.get(account.id)?.unsafeDetail).toBeNull();
  expect(credentials.get(item(system))?.value).toBe(systemPayload);
});

it("accepts a limited account after OAuth and clears an older ban", async () => {
  const account = await service.create("Work");
  await service.markBanned(account.id, "Old ToS ban");
  const { loginId } = await service.startSignIn(account.id);
  const detail = "Eligibility check failed: Antigravity is not currently available in your location.";
  const email = "restricted@example.invalid";
  submit = async () => {
    write(paths.profileKeychainPath(account.id), profilePayload);
    return { exitedCleanly: true, submittedAt: Date.now() - 10 };
  };
  agy.probeAccount.mockResolvedValue({ kind: "limited", detail } satisfies ProbeResult);
  agy.readAccountEmail.mockImplementation(async (id: string) => id === account.id ? email : null);
  agy.readPlan.mockResolvedValue({ id: "free", name: "Free" });

  await service.submitSignIn(loginId, "code");
  expect(service.knownStatus(account.id)).toBe("limited");
  expect(await service.hasSignInFile(account.id)).toBe(true);
  expect(service.store.get(account.id)).toMatchObject({ email, unsafeDetail: null, bannedDetail: null });
  expect((await service.state()).accounts.find((entry) => entry.id === account.id)).toMatchObject({
    status: "limited", statusDetail: detail, quota: null, plan: "Free", usable: true,
  });
  expect(credentials.get(item(system))?.value).toBe(systemPayload);
});

it("keeps an account banned when the new sign-in probe confirms a ban", async () => {
  const account = await service.create("Work");
  const { loginId } = await service.startSignIn(account.id);
  const detail = "HTTP 403: service disabled for violation of Terms of Service";
  submit = async () => {
    write(paths.profileKeychainPath(account.id), profilePayload);
    return { exitedCleanly: true, submittedAt: Date.now() - 10 };
  };
  agy.probeAccount.mockResolvedValue({ kind: "banned", detail } satisfies ProbeResult);

  await expect(service.submitSignIn(loginId, "code"))
    .rejects.toThrow(`Signed in, but Antigravity rejected this account: ${detail}`);
  expect(service.store.get(account.id)?.bannedDetail).toBe(detail);
});

it("upgrades cached eligibility errors and loads older accounts without banned details", async () => {
  const profileId = "a01010101";
  await fs.mkdir(paths.dataDir(), { recursive: true });
  await fs.writeFile(paths.storeFile(), JSON.stringify({
    accounts: [{ id: profileId, label: "Old profile", createdAt: "2026-01-01" }],
  }));
  await fs.writeFile(path.join(paths.dataDir(), "status.json"), JSON.stringify({
    [profileId]: { status: "error", statusDetail: "Eligibility check failed: unsupported country" },
    [systemId]: { status: "error", statusDetail: "agy exited with code 1" },
  }));
  const { AccountService: Service } = await import("./accounts");
  const restored = new Service();
  await restored.init();
  expect(restored.store.snapshot().systemBannedDetail).toBeNull();
  expect(restored.store.get(profileId)?.bannedDetail).toBeNull();
  expect(restored.knownStatus(profileId)).toBe("limited");
  expect(restored.knownStatus(systemId)).toBe("error");
  restored.dispose();
});

it("persists system and profile bans through restart and signed-in, limited or failed quota probes", async () => {
  const account = await service.create("Work");
  write(paths.profileKeychainPath(account.id), profilePayload);
  agy.readAccountEmail.mockImplementation(async (id: string) => `${id}@example.invalid`);
  await service.refreshOne(account.id);
  await service.refreshOne(systemId);
  const detail = "HTTP 403: service disabled for violation of Terms of Service";
  const statusUpdated = vi.fn();
  const changed = vi.fn();
  service.onStatusUpdated(statusUpdated);
  service.onChange(changed);
  await service.markBanned(account.id, detail);
  await service.markBanned(systemId, detail);
  expect(statusUpdated).toHaveBeenCalledWith({ accountId: account.id, status: "banned", quota: null, signedInChanged: true });
  expect(changed).toHaveBeenCalledTimes(2);
  const { AccountService: Service } = await import("./accounts");
  const restored = new Service();
  vi.spyOn(restored, "agy").mockResolvedValue(path.join(tmp, "fake-agy"));
  await restored.init();
  expect(restored.store.snapshot().systemBannedDetail).toBe(detail);
  expect(restored.store.get(account.id)?.bannedDetail).toBe(detail);

  agy.probeAccount.mockClear();
  for (const id of [systemId, account.id]) {
    expect(restored.knownStatus(id)).toBe("banned");
    expect(await restored.quotaFor(id, 0)).toMatchObject({ status: "banned", statusDetail: detail, quota: null });
  }
  expect(agy.probeAccount).not.toHaveBeenCalled();

  const results: ProbeResult[] = [
    { kind: "signed-in", quota: [] },
    { kind: "limited", detail: "Unsupported region" },
    { kind: "error", detail: "Could not connect" },
  ];
  for (const result of results) {
    agy.probeAccount.mockResolvedValue(result);
    await restored.refreshOne(account.id);
    await restored.refreshOne(systemId);
    for (const entry of (await restored.state()).accounts) {
      expect(entry).toMatchObject({ status: "banned", statusDetail: detail, quota: null });
    }
  }
  expect(restored.store.snapshot().systemBannedDetail).toBe(detail);
  expect(restored.store.get(account.id)?.bannedDetail).toBe(detail);
  restored.dispose();
});

it("clears the old ban when the probed identity changes or the account signs out", async () => {
  const account = await service.create("Work");
  write(paths.profileKeychainPath(account.id), profilePayload);
  agy.readAccountEmail.mockResolvedValue("original@example.invalid");
  await service.refreshOne(account.id);
  await service.markBanned(account.id, "Old ToS ban");
  agy.readAccountEmail.mockResolvedValue("replacement@example.invalid");
  await service.refreshOne(account.id);
  expect(service.store.get(account.id)).toMatchObject({ email: "replacement@example.invalid", bannedDetail: null });
  expect(service.knownStatus(account.id)).toBe("signed-in");

  await service.markBanned(account.id, "Old ToS ban");
  await service.signOut(account.id);
  expect(service.isBanned(account.id)).toBe(false);
  expect(service.knownStatus(account.id)).toBe("signed-out");

  await service.markBanned(systemId, "Old ToS ban");
  agy.probeAccount.mockResolvedValue({ kind: "signed-out", detail: "Not signed in" } satisfies ProbeResult);
  await service.refreshOne(systemId);
  expect(service.isBanned(systemId)).toBe(false);
  expect(service.knownStatus(systemId)).toBe("signed-out");
});

it("keeps profile isolation warnings visible when the account is also banned", async () => {
  const account = await service.create("Work");
  failIsolation = true;
  await expect(service.startSignIn(account.id)).rejects.toThrow("write probe escaped");
  await service.markBanned(account.id, "403: violation of Terms of Service");
  const summary = (await service.state()).accounts.find((entry) => entry.id === account.id);
  expect(summary).toMatchObject({ status: "error", statusDetail: expect.stringContaining("could not be verified"), quota: null, usable: false });
  expect(service.knownStatus(account.id)).toBe("banned");
});

it("recognizes a ToS permission failure or the exact agy account-disabled warning", () => {
  expect(isTosBannedError("PermissionDenied: disabled for violation of Terms of Service")).toBe(true);
  expect(isTosBannedError("HTTP 403: disabled for violation of terms of service")).toBe(true);
  expect(isTosBannedError("This service has been disabled in this account for violation of Terms of Service.")).toBe(true);
  expect(isTosBannedError("HTTP 403: access forbidden")).toBe(false);
  expect(isTosBannedError("Warning about a violation of Terms of Service")).toBe(false);
  expect(isTosBannedError("This account was disabled for violation of Terms of Service")).toBe(false);
  expect(isTosBannedError("Authentication failed: invalid credentials")).toBe(false);
  expect(isEligibilityProbeError("HTTP 403: eligibility check failed after a violation of Terms of Service")).toBe(false);
});

it.each([
  "not currently available in your location",
  "not available in your country",
  "unsupported region",
  "User location is not supported",
])("recognizes regional eligibility errors: %s", (detail: string) => {
  expect(isRegionError(detail)).toBe(true);
  expect(isEligibilityProbeError(detail)).toBe(true);
});

it("recognizes eligibility failures outside the region-specific messages", () => {
  for (const detail of ["Eligibility check failed", "User is not eligible", "Account is ineligible"]) {
    expect(isEligibilityProbeError(detail)).toBe(true);
    expect(isRegionError(detail)).toBe(false);
  }
  expect(isEligibilityProbeError("HTTP 403: access forbidden")).toBe(false);
});

it.each([
  ["signed-out", "Authentication failed: invalid credentials", true],
  ["signed-out", "Authentication required: 403 disabled for violation of Terms of Service", false],
  ["banned", "HTTP 403: disabled for violation of Terms of Service", true],
  ["limited", "Eligibility check failed: unsupported country", true],
  ["limited", "403 User location is not supported", false],
  ["error", "HTTP 403: access forbidden", false],
])("classifies agy probe output as %s", async (kind: string, detail: string, json: boolean) => {
  const { probeAccount } = await vi.importActual("./agy") as typeof import("./agy");
  const executable = path.join(tmp, "fake-agy");
  const output = json ? JSON.stringify({ status: "ERROR", error: detail }) : detail;
  const stream = json ? "stdout" : "stderr";
  await fs.writeFile(executable, `#!/usr/bin/env node\nprocess.${stream}.write(${JSON.stringify(`${output}\n`)});\n`, { mode: 0o700 });
  expect(await probeAccount(executable, systemId)).toMatchObject({ kind });
});

it("refuses to start a sign-in after isolation fails", async () => {
  const account = await service.create("Work");
  failIsolation = true;
  await expect(service.startSignIn(account.id)).rejects.toThrow("write probe escaped");
  expect(service.signIns.start).not.toHaveBeenCalled();
  expect(service.store.get(account.id)?.unsafeDetail).toContain("could not be verified");
});

it("repairs a shared preferences domain before agy can launch", async () => {
  const account = await service.create("Work");
  sharePreferences = true;
  await expect(service.startSignIn(account.id)).rejects.toThrow("system keychain was restored");
  expect(service.signIns.start).not.toHaveBeenCalled();
  expect(preferences.get(paths.REAL_HOME)).toEqual({
    defaultFile: await fs.realpath(system), search: [await fs.realpath(system)],
  });
});

it.each([true, false])("restores a changed system credential even when agy success is %s", async (exitedCleanly: boolean) => {
  const account = await service.create("Work");
  const { loginId } = await service.startSignIn(account.id);
  submit = async () => {
    write(system, profilePayload);
    if (!exitedCleanly) throw new Error("agy rejected the code");
    return { exitedCleanly, submittedAt: Date.now() - 10 };
  };
  await expect(service.submitSignIn(loginId, "code")).rejects.toThrow("system keychain was restored");
  expect(credentials.get(item(system))?.value).toBe(systemPayload);
  expect(service.store.get(account.id)?.unsafeDetail).toContain("system keychain changed");
  expect(agy.probeAccount).not.toHaveBeenCalled();
});

it("keeps the pre-login snapshot across a retryable input error", async () => {
  const account = await service.create("Work");
  const { loginId } = await service.startSignIn(account.id);
  submit = async () => { throw new Error("Invalid input: retry"); };
  await expect(service.submitSignIn(loginId, "bad input")).rejects.toThrow("Invalid input");
  expect(pendingLogins.has(loginId)).toBe(true);
  write(system, profilePayload);
  submit = async () => { throw new Error("agy rejected the code"); };
  await expect(service.submitSignIn(loginId, "code")).rejects.toThrow("system keychain was restored");
  expect(credentials.get(item(system))?.value).toBe(systemPayload);
});

it("keeps macOS sessions unchanged and runs plugin agy commands headlessly", async () => {
  const { sessionEnv, commandEnv } = await import("./agy");
  const id = "a00000001";
  vi.stubEnv("SSH_CONNECTION", undefined);
  const session = { HOME: paths.profileHome(id), ANTIGRAVITY_HOME: paths.profileCliDir(id) };
  expect(sessionEnv(id, {})).toEqual(session);
  expect(commandEnv(id)).toMatchObject({ ...session, SSH_CONNECTION: expect.any(String) });
  expect(commandEnv(systemId).SSH_CONNECTION).toBeTruthy();

  const current = { SSH_CONNECTION: "existing SSH connection" };
  expect({ ...current, ...sessionEnv(id, current) }).toEqual({ ...current, ...session });
  vi.stubEnv("SSH_CONNECTION", current.SSH_CONNECTION);
  expect(commandEnv(id).SSH_CONNECTION).toBe(current.SSH_CONNECTION);
});

it("marks an empty macOS profile signed-out without launching agy", async () => {
  const account = await service.create("Work");
  vi.mocked(service.agy).mockClear();
  const onStatus = vi.fn();
  service.onStatusUpdated(onStatus);
  await service.refreshOne(account.id);
  expect(onStatus).toHaveBeenCalledWith(expect.objectContaining({ accountId: account.id, status: "signed-out", quota: null }));
  expect(service.agy).not.toHaveBeenCalled();
  expect(agy.probeAccount).not.toHaveBeenCalled();
  expect(agy.readPlan).not.toHaveBeenCalled();
});

it("rejects an agy sign-in that leaves the profile keychain empty without probing usage", async () => {
  const account = await service.create("Work");
  const { loginId } = await service.startSignIn(account.id);
  await expect(service.submitSignIn(loginId, "code")).rejects.toThrow("Not signed in");
  expect(service.knownStatus(account.id)).toBe("signed-out");
  expect(agy.probeAccount).not.toHaveBeenCalled();
});

it("disables a profile whose credential disappears during a successful usage probe", async () => {
  const account = await service.create("Work");
  const { loginId } = await service.startSignIn(account.id);
  const database = paths.profileKeychainPath(account.id);
  submit = async () => {
    write(database, profilePayload);
    return { exitedCleanly: true, submittedAt: Date.now() - 10 };
  };
  agy.probeAccount.mockImplementationOnce(async () => {
    credentials.delete(item(database));
    return { kind: "signed-in", quota: [] };
  });
  await expect(service.submitSignIn(loginId, "code")).rejects.toThrow("contains no Antigravity credential");
  expect(service.store.get(account.id)?.unsafeDetail).toContain("contains no Antigravity credential");
});

it("saves both system and profile emails when their usage probes fail", async () => {
  const account = await service.create("Work");
  write(paths.profileKeychainPath(account.id), profilePayload);
  const systemEmail = "system@example.invalid";
  const profileEmail = "work@example.invalid";
  agy.probeAccount.mockResolvedValue({ kind: "error", detail: "Quota probe disconnected" } satisfies ProbeResult);
  agy.readAccountEmail.mockImplementation(async (id: string) => id === systemId ? systemEmail : profileEmail);

  await service.refreshOne(systemId);
  await service.refreshOne(account.id);

  expect(service.knownStatus(systemId)).toBe("error");
  expect(service.knownStatus(account.id)).toBe("error");
  const stored = JSON.parse(await fs.readFile(paths.storeFile(), "utf8"));
  expect(stored).toMatchObject({ systemEmail, accounts: [{ id: account.id, email: profileEmail }] });
});

it("allows a system token refresh during either quota probe and restores a different token written during a profile plan probe", async () => {
  const account = await service.create("Work");
  const refreshed = JSON.stringify({ refresh_token: "system", access_token: "updated" });
  agy.probeAccount.mockImplementationOnce(async () => {
    write(system, refreshed);
    return { kind: "signed-in", quota: [] };
  });
  await service.refreshOne(systemId);
  expect(credentials.get(item(system))?.value).toBe(refreshed);
  write(paths.profileKeychainPath(account.id), profilePayload);
  const refreshedDuringProfileProbe = JSON.stringify({ refresh_token: "system", access_token: "updated again" });
  agy.probeAccount.mockImplementationOnce(async () => {
    write(system, refreshedDuringProfileProbe);
    return { kind: "signed-in", quota: [] };
  });
  await service.refreshOne(account.id);
  expect(credentials.get(item(system))?.value).toBe(refreshedDuringProfileProbe);
  expect(service.store.get(account.id)?.unsafeDetail).toBeNull();
  expect(service.knownStatus(account.id)).toBe("signed-in");

  agy.readPlan.mockImplementationOnce(async () => {
    write(system, profilePayload);
    throw new Error("plan failed");
  });
  await service.refreshOne(account.id, { forcePlan: true });
  expect(credentials.get(item(system))?.value).toBe(refreshedDuringProfileProbe);
  expect(service.store.get(account.id)?.unsafeDetail).toContain("system keychain changed");
  expect(service.knownStatus(account.id)).toBe("error");
});

it("accepts an external system refresh and restores a runtime write with no active system agent", async () => {
  const first = await service.create("First");
  const second = await service.create("Second");
  const refreshed = JSON.stringify({ refresh_token: "system", access_token: "updated" });
  write(system, refreshed);
  await service.verifyRuntimeIsolation([first.id, second.id], { hasActiveSystemAgent: false });
  expect(service.store.get(first.id)?.unsafeDetail).toBeNull();
  expect(service.store.get(second.id)?.unsafeDetail).toBeNull();
  write(system, profilePayload);
  await expect(service.verifyRuntimeIsolation([first.id, second.id], { hasActiveSystemAgent: false }))
    .rejects.toThrow("system keychain was restored");
  expect(credentials.get(item(system))?.value).toBe(refreshed);
  expect(service.store.get(first.id)?.unsafeDetail).toContain("system keychain changed");
  expect(service.store.get(second.id)?.unsafeDetail).toContain("system keychain changed");
  await expect(service.ensureAccountProfile(first.id)).rejects.toThrow("system keychain changed");
});

it("attributes a restored runtime write to the profile with the matching refresh token", async () => {
  const first = await service.create("First");
  const second = await service.create("Second");
  write(paths.profileKeychainPath(second.id), profilePayload);
  write(system, JSON.stringify({ refresh_token: "profile", access_token: "different access" }));

  await expect(service.verifyRuntimeIsolation([first.id, second.id], { hasActiveSystemAgent: true }))
    .rejects.toThrow("system keychain was restored");
  expect(credentials.get(item(system))?.value).toBe(systemPayload);
  expect(service.store.get(first.id)?.unsafeDetail).toBeNull();
  expect(service.store.get(second.id)?.unsafeDetail).toContain("system keychain changed");
});

it("keeps active profiles usable after restoring a missing system credential and rerunning their probes", async () => {
  const first = await service.create("First");
  const second = await service.create("Second");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const { hooks, active, agentFor, clear } = await registerAccountHooks();
  const firstAgent = agentFor("first", first.id);
  active.set(firstAgent.id, first.id);
  active.set("second", second.id);
  active.set("system", systemId);
  active.set("stale", "affffffff");
  const firstCall = calls.length;
  credentials.delete(item(system));

  try {
    await hooks.get("agent.turn.after")!({ agent: firstAgent }, {});
  } finally {
    clear();
  }

  expect(credentials.get(item(system))?.value).toBe(systemPayload);
  expect(service.store.get(first.id)?.unsafeDetail).toBeNull();
  expect(service.store.get(second.id)?.unsafeDetail).toBeNull();
  expect(calls.slice(firstCall).filter(([command]) => command === "add-generic-password")).toHaveLength(2);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("profile isolation was verified"));
});

it("keeps the runtime shutdown when the isolation probe fails after restoring the system credential", async () => {
  const account = await service.create("Work");
  credentials.delete(item(system));
  failIsolation = true;

  await expect(service.verifyRuntimeIsolation([account.id], { hasActiveSystemAgent: true }))
    .rejects.toThrow("write probe escaped");
  expect(credentials.get(item(system))?.value).toBe(systemPayload);
  expect(service.store.get(account.id)?.unsafeDetail).toContain("write probe escaped");
});

it("disables the active profile when the missing system credential cannot be restored", async () => {
  const account = await service.create("Work");
  await fs.unlink(system);

  await expect(service.verifyRuntimeIsolation([account.id], { hasActiveSystemAgent: true }))
    .rejects.toThrow("system keychain could not be restored");
  expect(service.store.get(account.id)?.unsafeDetail).toContain("system keychain could not be restored");
});

it.each(["signed-in", "limited", "signed-out"] as const)("reverifies a disabled profile as usable and %s", async (status: "signed-in" | "limited" | "signed-out") => {
  const account = await service.create("Work");
  const email = "same@example.invalid";
  await service.store.update((data) => { data.accounts[0]!.email = email; });
  write(system, profilePayload);
  await expect(service.verifyRuntimeIsolation([account.id], { hasActiveSystemAgent: false })).rejects.toThrow();
  if (status !== "signed-out") {
    write(paths.profileKeychainPath(account.id), profilePayload);
    agy.probeAccount.mockImplementationOnce(async () => {
      agy.readAccountEmail.mockResolvedValue(email);
      return status === "signed-in" ? { kind: status, quota: [] } : { kind: status, detail: "Region restricted" };
    });
  }
  const changed = vi.fn();
  service.onChange(changed);

  await service.reverifyProfile(account.id);

  expect(service.store.get(account.id)?.unsafeDetail).toBeNull();
  expect((await service.state()).accounts.find(({ id }) => id === account.id)).toMatchObject({
    usable: true, status, email: status === "signed-out" ? null : email,
    ...(status === "signed-out" && { statusDetail: "Not signed in" }),
  });
  expect(agy.probeAccount).toHaveBeenCalledTimes(status === "signed-out" ? 0 : 1);
  expect(changed).toHaveBeenCalled();
});

it("keeps a disabled profile unusable when re-verification exposes a leaking probe", async () => {
  const account = await service.create("Work");
  write(paths.profileKeychainPath(account.id), profilePayload);
  write(system, profilePayload);
  await expect(service.verifyRuntimeIsolation([account.id], { hasActiveSystemAgent: false })).rejects.toThrow();
  failIsolation = true;

  await expect(service.reverifyProfile(account.id)).rejects.toThrow("write probe escaped");
  expect(agy.probeAccount).not.toHaveBeenCalled();
  expect(service.store.get(account.id)?.unsafeDetail).toContain("write probe escaped");
  expect((await service.state()).accounts.find(({ id }) => id === account.id)).toMatchObject({ usable: false });
});

it("keeps the unsafe state when the refresh during re-verification repeats the original system write", async () => {
  const account = await service.create("Work");
  write(paths.profileKeychainPath(account.id), profilePayload);
  write(system, profilePayload);
  await expect(service.verifyRuntimeIsolation([account.id], { hasActiveSystemAgent: false })).rejects.toThrow();
  const unsafeDetail = service.store.get(account.id)?.unsafeDetail;
  agy.probeAccount.mockImplementationOnce(async () => {
    write(system, profilePayload);
    return { kind: "signed-in", quota: [] };
  });

  await expect(service.reverifyProfile(account.id)).rejects.toThrow("system keychain was restored");
  expect(credentials.get(item(system))?.value).toBe(systemPayload);
  expect(service.store.get(account.id)?.unsafeDetail).toBe(unsafeDetail);
});

it("keeps a disabled profile and its known email when re-verification finds a different sign-in", async () => {
  const account = await service.create("Work");
  const email = "original@example.invalid";
  await service.store.update((data) => { data.accounts[0]!.email = email; });
  write(paths.profileKeychainPath(account.id), profilePayload);
  write(system, profilePayload);
  await expect(service.verifyRuntimeIsolation([account.id], { hasActiveSystemAgent: false })).rejects.toThrow();
  agy.readAccountEmail.mockImplementation(async (id: string) => id === account.id ? "other@example.invalid" : null);

  await expect(service.reverifyProfile(account.id)).rejects.toThrow("different sign-in email");
  expect(service.store.get(account.id)).toMatchObject({ email, unsafeDetail: expect.any(String) });
});

async function registerAccountHooks() {
  const { PendingSwitches, registerHooks, verifyActiveAgentIsolation } = await import("./hooks");
  const { ACCOUNT_METADATA_KEY } = await import("../shared/contracts");
  const hooks = new Map<string, (...args: any[]) => Promise<unknown>>();
  const server = {
    addHook(name: string, listener: (...args: any[]) => Promise<unknown>) {
      // The relevant hooks have one callback per event in this fixture.
      if (!hooks.has(name)) hooks.set(name, listener);
      return () => hooks.delete(name);
    },
  } as unknown as PluginServerContext;
  const active = new Map<string, string>();
  const removers = registerHooks(server, service, new PendingSwitches(), undefined, undefined, active);
  const agentFor = (id: string, accountId: string) => ({
    id,
    provider: "antigravity",
    background: false,
    parentAgentId: null,
    metadata: { [ACCOUNT_METADATA_KEY]: accountId },
  });
  const open = (agent: ReturnType<typeof agentFor>) => hooks.get("agent.open.before")!({
    request: { agentId: agent.id, provider: agent.provider, metadata: agent.metadata, purpose: "interactive", env: {} },
  }, {});
  const clear = () => { for (const remove of removers) remove(); };
  return { hooks, active, agentFor, open, clear, verifyActiveAgentIsolation };
}

it("tracks the launched account across open, turn, and archive hooks", async () => {
  const account = await service.create("Work");
  const { hooks, active, agentFor, open, clear, verifyActiveAgentIsolation } = await registerAccountHooks();
  try {
    const agent = agentFor("agent", account.id);
    const opened = await open(agent);
    expect(opened).toMatchObject({ env: { HOME: paths.profileHome(account.id) } });
    expect(active.get(agent.id)).toBe(account.id);
    await service.recordLastUsed(systemId);
    await hooks.get("agent.turn.before")!({ agent: { ...agent, metadata: {} } });
    expect(active.get(agent.id)).toBe(account.id);
    expect(await service.state()).toMatchObject({
      lastUsedAccountId: account.id,
      effectiveDefaultAccountId: account.id,
    });
    write(system, profilePayload);
    await expect(verifyActiveAgentIsolation(service, active)).rejects.toThrow("system keychain was restored");
    await hooks.get("agent.turn.after")!({ agent }, {});
    await hooks.get("agent.archive.after")!({ agent });
    expect(active.size).toBe(0);
    await expect(open(agent)).rejects.toThrow("system keychain changed");
  } finally {
    clear();
  }
});

it.each([
  ["background agent", { background: true }],
  ["subagent", { parentAgentId: "parent" }],
])("keeps the last-used account when a %s starts a turn", async (_label: string, flags: {
  background?: boolean;
  parentAgentId?: string;
}) => {
  const account = await service.create("Work");
  await service.recordLastUsed(systemId);
  const { hooks, active, agentFor, clear } = await registerAccountHooks();
  try {
    const agent = { ...agentFor("agent", account.id), ...flags };
    await hooks.get("agent.turn.before")!({ agent });
    expect(active.get(agent.id)).toBe(account.id);
    expect(await service.state()).toMatchObject({
      lastUsedAccountId: systemId,
      effectiveDefaultAccountId: systemId,
    });
  } finally {
    clear();
  }
});

it("keeps a manual system re-login when the first profile agent opens and finishes a turn", async () => {
  const account = await service.create("Work");
  const { hooks, agentFor, open, clear } = await registerAccountHooks();
  try {
    const relogged = JSON.stringify({ refresh_token: "new-system-account", access_token: "signed-in-again" });
    write(system, relogged);
    const agent = agentFor("profile-agent", account.id);
    await open(agent);
    await hooks.get("agent.turn.after")!({ agent }, {});
    expect(service.store.get(account.id)?.unsafeDetail).toBeNull();
    expect(credentials.get(item(system))?.value).toBe(relogged);
  } finally {
    clear();
  }
});

it("advances the baseline at the end of a system turn without active profiles", async () => {
  const account = await service.create("Work");
  const { hooks, active, agentFor, open, clear } = await registerAccountHooks();
  try {
    const systemAgent = agentFor("system-agent", systemId);
    await open(systemAgent);
    const refreshed = JSON.stringify({ refresh_token: "system", access_token: "system-agent-refreshed" });
    write(system, refreshed);
    await hooks.get("agent.turn.after")!({ agent: systemAgent }, {});
    const baseline = await service.keychainGuard.captureBaseline();
    expect(baseline?.payloadHash).toBe((await keychain.snapshotSystemKeychain()).payloadHash);
    await hooks.get("agent.close.after")!({ agent: systemAgent });
    expect(active.has(systemAgent.id)).toBe(false);

    const agent = agentFor("profile-agent", account.id);
    await open(agent);
    await hooks.get("agent.turn.after")!({ agent }, {});
    expect(service.store.get(account.id)?.unsafeDetail).toBeNull();
    expect(credentials.get(item(system))?.value).toBe(refreshed);
  } finally {
    clear();
  }
});

it("checks and restores the existing baseline before opening another profile agent", async () => {
  const first = await service.create("First");
  const second = await service.create("Second");
  const { hooks, active, agentFor, open, clear } = await registerAccountHooks();
  try {
    await open(agentFor("first", first.id));
    const systemAgent = agentFor("system-agent", systemId);
    await open(systemAgent);
    write(system, profilePayload);
    await hooks.get("agent.turn.after")!({ agent: systemAgent }, {});
    await expect(open(agentFor("second", second.id))).rejects.toThrow("system keychain was restored");
    expect(credentials.get(item(system))?.value).toBe(systemPayload);
    expect(service.store.get(first.id)?.unsafeDetail).toContain("system keychain changed");
    expect(service.store.get(second.id)?.unsafeDetail).toBeNull();
    expect(active.has("second")).toBe(false);
  } finally {
    clear();
  }
});

it("cancels pending logins and clears only the profile on sign-out and removal", async () => {
  const account = await service.create("Work");
  const first = await service.startSignIn(account.id);
  write(paths.profileKeychainPath(account.id), profilePayload);
  await service.signOut(account.id);
  expect(service.signIns.accountOf(first.loginId)).toBeUndefined();
  expect(await service.hasSignInFile(account.id)).toBe(false);
  expect(service.knownStatus(account.id)).toBe("signed-out");
  expect(agy.probeAccount).not.toHaveBeenCalled();
  const second = await service.startSignIn(account.id);
  await service.remove(account.id);
  expect(service.signIns.accountOf(second.loginId)).toBeUndefined();
  expect(service.store.get(account.id)).toBeUndefined();
  expect(credentials.get(item(system))?.value).toBe(systemPayload);
  await expect(fs.lstat(paths.profileRoot(account.id))).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps file credential checks and catches identity changes when the fallback probe is signed out", async () => {
  keychain.setKeychainRuntime({ ...fake, platform: "linux" });
  const account = await service.create("Work");
  await service.store.update((data) => { data.systemEmail = "system@example.invalid"; });
  const { loginId } = await service.startSignIn(account.id);
  const credential = path.join(paths.profileCliDir(account.id), "oauth-token.json");
  submit = async () => {
    await fs.writeFile(credential, "{}");
    return { exitedCleanly: true, submittedAt: Date.now() - 5000 };
  };
  agy.probeAccount.mockImplementationOnce(async () => {
    agy.readAccountEmail.mockResolvedValue("profile@example.invalid");
    return { kind: "signed-out", detail: "Not signed in" };
  });
  const securityCalls = calls.length;
  await expect(service.submitSignIn(loginId, "code")).rejects.toThrow("replaced the system sign-in");
  expect(service.store.get(account.id)?.unsafeDetail).toContain("replaced the system sign-in");
  expect(await service.hasSignInFile(account.id)).toBe(true);
  await fs.unlink(credential);
  expect(await service.hasSignInFile(account.id)).toBe(false);
  expect(calls).toHaveLength(securityCalls);
});

it("loads an older store with last-used mode and fills the fallback defaults", async () => {
  const { AccountStore } = await import("./store");
  const id = "a12345678";
  await fs.mkdir(paths.dataDir(), { recursive: true });
  await fs.writeFile(paths.storeFile(), JSON.stringify({
    defaultAccountId: id,
    accounts: [{ id, label: "Saved account", createdAt: new Date().toISOString() }],
    fallback: { enabled: false, retries: 1, strategy: "quota" },
  }));
  const store = new AccountStore();
  await expect(store.load()).resolves.toMatchObject({
    defaultAccountId: id,
    newAgentAccountMode: "last-used",
    lastUsedAccountId: null,
    fallback: { enabled: false, retries: 1, strategy: "quota", softQuotaThreshold: 0.05, maxSwitchesPerWindow: 2 },
  });
});

it("records sticky selection atomically, supports both default RPC shapes, and clears a removed selection", async () => {
  const { AccountStore } = await import("./store");
  const { setDefaultAccountRpc } = await import("../shared/contracts");
  const first = await service.create("First");
  const second = await service.create("Second");
  await expect(service.setDefaultMode({})).rejects.toThrow("Choose an account or default account mode.");
  await expect(service.setDefaultMode({ accountId: "affffffff" })).rejects.toThrow("no longer exists");
  const before = service.currentRevision();
  await service.recordLastUsed("affffffff");
  expect(service.currentRevision()).toBe(before);
  await Promise.all([
    service.recordLastUsed(first.id),
    service.recordLastUsed(second.id),
    service.recordLastUsed(first.id),
  ]);
  expect(service.effectiveDefaultAccountId()).toBe(first.id);
  const recorded = service.currentRevision();
  await service.recordLastUsed(first.id);
  expect(service.currentRevision()).toBe(recorded);
  await expect(new AccountStore().load()).resolves.toMatchObject({ lastUsedAccountId: first.id });

  await service.setDefaultMode(setDefaultAccountRpc.input.parse({ accountId: second.id }));
  expect(await service.state()).toMatchObject({
    defaultAccountId: second.id,
    effectiveDefaultAccountId: second.id,
    newAgentAccountMode: "fixed",
    lastUsedAccountId: first.id,
  });
  await service.setDefaultMode(setDefaultAccountRpc.input.parse({ mode: "last-used" }));
  expect(service.effectiveDefaultAccountId()).toBe(first.id);
  await service.remove(first.id);
  expect(await service.state()).toMatchObject({
    defaultAccountId: second.id,
    effectiveDefaultAccountId: second.id,
    lastUsedAccountId: null,
  });
});

it("staggers a serial background refresh and skips unusable, signed-out, banned and long-cooled accounts", async () => {
  const signedOut = await service.create("Signed out");
  const [banned, unsafe, longQuota, longAuth, nearQuota, shortRate] = [
    "a10000001", "a10000002", "a10000003", "a10000004", "a10000005", "a10000006",
  ] as const;
  await service.store.update((data) => {
    const template = data.accounts[0]!;
    for (const id of [banned, unsafe, longQuota, longAuth, nearQuota, shortRate]) {
      data.accounts.push({
        ...template, id, label: id, bannedDetail: id === banned ? "Banned" : null,
        unsafeDetail: id === unsafe ? "Unsafe profile" : null,
      });
    }
  });
  const now = Date.now();
  service.setCooldownProvider((id) => {
    if (id === longQuota || id === nearQuota) {
      return [{ pool: "gemini", reason: "quota", until: new Date(now + (id === longQuota ? 6 : 4) * 60_000).toISOString() }];
    }
    if (id === longAuth) return [{ pool: "all", reason: "auth", until: new Date(now + 6 * 60_000).toISOString() }];
    if (id === shortRate) return [{ pool: "gemini", reason: "rate-limit", until: new Date(now + 3 * 60_000).toISOString() }];
    return [];
  });
  let releaseFirst!: () => void;
  let firstFinished = 0;
  const dates: number[] = [];
  const probe = vi.spyOn(service, "refreshOne").mockImplementation(async (id: string) => {
    dates.push(Date.now());
    if (id === systemId && dates.length === 1) {
      await new Promise<void>((resolve) => { releaseFirst = resolve; });
      firstFinished = Date.now();
    }
  });
  const staggerMs = vi.fn(() => 25);
  const sweep = service.refreshAll({ background: true, staggerMs });
  await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
  expect(staggerMs).not.toHaveBeenCalled();
  releaseFirst();
  await sweep;
  expect(probe.mock.calls.map(([id]: [string]) => id)).toEqual([systemId, nearQuota, shortRate]);
  expect(staggerMs).toHaveBeenCalledTimes(2);
  expect(dates[1]! - firstFinished).toBeGreaterThanOrEqual(25);
  expect(dates[2]! - dates[1]!).toBeGreaterThanOrEqual(25);

  probe.mockClear();
  await service.refreshAll({ forcePlan: true, staggerMs: () => 0 });
  expect(probe.mock.calls.map(([id]: [string]) => id)).toEqual([
    systemId, signedOut.id, banned, unsafe, longQuota, longAuth, nearQuota, shortRate,
  ]);
  expect(probe).toHaveBeenLastCalledWith(shortRate, { forcePlan: true });
});
