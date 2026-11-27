import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  AGY_KEYCHAIN_ACCOUNT, AGY_KEYCHAIN_SERVICE, ISOLATION_PROBE_SERVICE, SystemKeychainGuard,
  clearProfileCredential, ensureProfileKeychain, hasProfileCredential, isMacKeychainSupported,
  parseSecurityEntryOutput, readKeychainConfig, readKeychainEntry, restoreSystemKeychain,
  setKeychainRuntime, snapshotSystemKeychain, verifyProfileIsolation,
  type KeychainConfig, type KeychainRuntime,
} from "./keychain";

const success = (stdout = "", stderr = "") => ({ code: 0, stdout, stderr });
const missing = { code: 44, stdout: "", stderr: "" };
const loginItem = (file: string) => [file, AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT].join(":");
const payload = (refreshToken: string, accessToken = "initial") =>
  Buffer.from(JSON.stringify({ refresh_token: refreshToken, access_token: accessToken }));
const wrappedPayload = (refreshToken: string, accessToken: string, email = "system@example.invalid") => {
  const json = JSON.stringify({
    token: { refresh_token: refreshToken, access_token: accessToken },
    auth_method: "oauth-personal",
    id_token_email: email,
  });
  return Buffer.from("go-keyring-base64:" + Buffer.from(json).toString("base64"));
};

let tmp: string;
let realHome: string;
let system: string;
let profile: string;
let home: string;
let keychain: string;
let domains: Map<string, KeychainConfig>;
let entries: Map<string, { secret: Buffer; mdat: string }>;
let calls: Array<{ home: string; args: readonly string[]; stdin?: string }>;
let routeProbeToSystem: boolean;
let intercept: ((args: readonly string[]) => ReturnType<typeof success> | typeof missing | undefined) | undefined;

const fake: KeychainRuntime = {
  platform: "darwin",
  async run(args, options) {
    const targetHome = options.env.HOME!;
    expect([home, realHome]).toContain(targetHome);
    expect(options.timeoutMs).toBe(10_000);
    calls.push({ home: targetHome, args, stdin: options.stdin });
    const override = intercept?.(args);
    if (override) return override;
    const [command] = args;
    const last = args.at(-1)!;
    const config = domains.get(targetHome) ?? { defaultKeychain: null, searchList: [] };
    domains.set(targetHome, config);
    if (command === "create-keychain") {
      await fs.writeFile(last, "fixture", { mode: 0o600 });
      return success();
    }
    if (command === "delete-keychain") {
      await fs.unlink(last);
      return success();
    }
    if (command === "default-keychain") {
      if (args[3] === "-s") config.defaultKeychain = args[4] ?? null;
      return success(config.defaultKeychain ? `    "${config.defaultKeychain}"\n` : "");
    }
    if (command === "list-keychains") {
      if (args[3] === "-s") config.searchList = args.slice(4);
      return success(config.searchList.map((file) => `    "${file}"\n`).join(""));
    }
    if (command === "set-keychain-settings" || command === "unlock-keychain") return success();
    if (command === "-i") {
      const match = / -(X|w) ("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")\n$/.exec(options.stdin ?? "");
      if (!match) return { code: 0, stdout: "", stderr: "add-generic-password: returned 1" };
      const secret = Buffer.from(JSON.parse(match[2]!), match[1] === "X" ? "hex" : "ascii");
      entries.set(loginItem(JSON.parse(match[3]!)), { secret, mdat: "restored" });
      return success();
    }
    const service = args[args.indexOf("-s") + 1];
    const account = args[args.indexOf("-a") + 1];
    const item = [last, service, account].join(":");
    if (command === "delete-generic-password") return entries.delete(item) ? success() : missing;
    if (command === "add-generic-password") {
      const dest = routeProbeToSystem ? system : config.defaultKeychain;
      entries.set([dest, service, account].join(":"), { secret: Buffer.from(last), mdat: "probe" });
      return success();
    }
    if (command !== "find-generic-password") throw new Error("Unexpected fake command");
    const entry = entries.get(item);
    if (!entry) return missing;
    const printable = entry.secret.every((byte) => byte >= 0x20 && byte <= 0x7e);
    if (args.includes("-w")) return success(entry.secret.toString(printable ? "ascii" : "hex") + "\n");
    if (args.includes("-g")) {
      return success("", "password: " + (printable ? `"${entry.secret}"` : `0x${entry.secret.toString("hex")} `) + "\n");
    }
    return success([
      `keychain: "${last}"`, 'class: "genp"', "attributes:",
      `    "acct"<blob>="${account}"`, `    "svce"<blob>="${service}"`,
      '    "cdat"<timedate>=0x32303236 "20261125000000Z\\000"',
      `    "mdat"<timedate>=0x32303236 "${entry.mdat}"`, "",
    ].join("\n"));
  },
};

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-keychain-"));
  realHome = path.join(tmp, "real home");
  system = path.join(realHome, "Library", "Keychains", "login.keychain-db");
  profile = path.join(tmp, "profile");
  home = path.join(profile, "home");
  keychain = path.join(home, "Library", "Keychains", "account.keychain-db");
  await fs.mkdir(path.dirname(system), { recursive: true });
  await fs.writeFile(system, "fixture");
  await fs.mkdir(home, { recursive: true });
  domains = new Map([[realHome, { defaultKeychain: system, searchList: [system] }]]);
  entries = new Map([[loginItem(system), { secret: payload("system"), mdat: "initial" }]]);
  calls = [];
  routeProbeToSystem = false;
  intercept = undefined;
  setKeychainRuntime(fake);
});

afterEach(async () => {
  setKeychainRuntime(null);
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("macOS keychain commands", () => {
  it("creates a private keychain once, applies settings, restricts the search list, and unlocks each time", async () => {
    const hostHome = process.env.HOME;
    await ensureProfileKeychain(home, keychain);
    await ensureProfileKeychain(home, keychain);
    expect(calls.map(({ args }) => args[0])).toEqual([
      "create-keychain", "set-keychain-settings", "list-keychains", "default-keychain", "unlock-keychain",
      "list-keychains", "default-keychain", "unlock-keychain",
    ]);
    expect(calls[2]?.args).toEqual(["list-keychains", "-d", "user", "-s", keychain]);
    expect((await fs.stat(path.dirname(keychain))).mode & 0o777).toBe(0o700);
    expect(process.env.HOME).toBe(hostHome);
  });

  it("surfaces setup errors and retries settings on a new keychain", async () => {
    intercept = ([command]) => command === "set-keychain-settings" ?
      { code: 1, stdout: "", stderr: "sample sensitive diagnostics" } : undefined;
    await expect(ensureProfileKeychain(home, keychain)).rejects.toThrow(/^security set-keychain-settings failed/);
    await expect(fs.lstat(keychain)).rejects.toMatchObject({ code: "ENOENT" });
    intercept = undefined;
    await ensureProfileKeychain(home, keychain);
  });

  it("parses attributes and canonicalizes configured paths", async () => {
    expect(parseSecurityEntryOutput('keychain: "/fixture"\n    "acct"<blob>="a"\n    "svce"<blob>="s"\n    "cdat"<timedate>=0x23 "date"\n    "mdat"<timedate>=<NULL>'))
      .toEqual({ keychain: "/fixture", acct: "a", svce: "s", cdat: "date", mdat: null });
    const alias = path.join(tmp, "alias");
    await fs.symlink(system, alias);
    domains.set(realHome, { defaultKeychain: alias, searchList: [system, alias] });
    const normalized = await fs.realpath(system);
    expect(await readKeychainConfig(realHome)).toEqual({ defaultKeychain: normalized, searchList: [normalized, normalized] });
  });

  it("distinguishes a missing item from an unreadable item", async () => {
    entries.delete(loginItem(system));
    expect((await snapshotSystemKeychain(realHome)).exists).toBe(false);
    intercept = ([command]) => command === "find-generic-password" ?
      { code: 1, stdout: "", stderr: "SecKeychainSearchCopyNext: User interaction is not allowed." } : undefined;
    await expect(snapshotSystemKeychain(realHome)).rejects.toThrow("find-generic-password failed");
  });

  it.each([
    Buffer.from("0x00ff"), Buffer.from("deadbeef"), Buffer.from("  trailing  "),
    Buffer.from([0, 0x7f, 0xff, 0x0a]), Buffer.from("多行\n凭证\n"), Buffer.alloc(0),
    Buffer.from('{"token":"' + "x".repeat(2200) + '"}'),
  ])("backs up and restores bytes through stdin", async (secret: Buffer) => {
    entries.set(loginItem(system), { secret, mdat: "initial" });
    const before = await snapshotSystemKeychain(realHome);
    expect(before.secret).toEqual(secret);
    expect(before.payloadHash).toMatch(/^[a-f0-9]{64}$/);
    entries.set(loginItem(system), { secret: payload("overwritten"), mdat: "updated" });
    await restoreSystemKeychain(before, realHome, await snapshotSystemKeychain(realHome));
    const command = calls.find(({ args }) => args[0] === "-i");
    expect(command?.args).toEqual(["-i"]);
    expect(command?.stdin).toContain("add-generic-password");
    expect(entries.get(loginItem(system))?.secret).toEqual(secret);
  });

  it("removes the local credential, database, and lock files, then rebuilds cleanly", async () => {
    await ensureProfileKeychain(home, keychain);
    entries.set(loginItem(keychain), { secret: payload("profile"), mdat: "initial" });
    await fs.writeFile(keychain + "-lock", "");
    expect(await hasProfileCredential(home, keychain)).toBe(true);
    await clearProfileCredential(home, keychain);
    expect(await fs.readdir(path.dirname(keychain))).toEqual([]);
    await ensureProfileKeychain(home, keychain);
    expect(await hasProfileCredential(home, keychain)).toBe(false);
    expect(entries.get(loginItem(system))?.secret).toEqual(payload("system"));
  });
});

describe("isolation verification", () => {
  const verify = () => verifyProfileIsolation("fixture", home, keychain, { realHome, profileRootDir: profile });

  it("exercises an unqualified write and cleans the probe", async () => {
    await ensureProfileKeychain(home, keychain);
    expect(await verify()).toEqual({ ok: true, mode: "keychain" });
    const write = calls.find(({ args }) => args[0] === "add-generic-password");
    expect(write?.args.slice(0, 7)).toEqual([
      "add-generic-password", "-U", "-s", ISOLATION_PROBE_SERVICE, "-a", expect.stringMatching(/^probe-fixture-/), "-w",
    ]);
    expect(write?.args).toHaveLength(8);
    expect([...entries.keys()]).toEqual([loginItem(system)]);
  });

  it.each([
    ["the same refresh token", "system", { ok: true, mode: "keychain" }],
    ["a different refresh token", "other", { ok: false, reason: expect.stringContaining("changed during the isolation probe") }],
  ])("checks a concurrent system update with %s during the probe", async (
    _label: string, refreshToken: string, expected: object,
  ) => {
    await ensureProfileKeychain(home, keychain);
    intercept = ([command]) => {
      if (command === "add-generic-password") {
        entries.set(loginItem(system), { secret: payload(refreshToken, "refreshed"), mdat: "later" });
      }
      return undefined;
    };
    expect(await verify()).toMatchObject(expected);
    expect([...entries.keys()]).toEqual([loginItem(system)]);
  });

  it("removes a probe that escaped into the system keychain even during a valid system refresh", async () => {
    await ensureProfileKeychain(home, keychain);
    routeProbeToSystem = true;
    intercept = ([command]) => {
      if (command === "add-generic-password") {
        entries.set(loginItem(system), { secret: payload("system", "refreshed"), mdat: "later" });
      }
      return undefined;
    };
    expect(await verify()).toMatchObject({ ok: false, reason: expect.stringContaining("escaped") });
    expect([...entries.keys()]).toEqual([loginItem(system)]);
  });

  it("fails closed before writing when the default or search list contains the system keychain", async () => {
    await ensureProfileKeychain(home, keychain);
    domains.get(home)!.searchList.push(system);
    expect(await verify()).toMatchObject({ ok: false, reason: expect.stringContaining("search list") });
    expect(calls.some(({ args }) => args[0] === "add-generic-password")).toBe(false);
  });

  it("rejects symlinked preferences and a keychain hardlinked to the login database", async () => {
    await ensureProfileKeychain(home, keychain);
    const plist = path.join(home, "Library", "Preferences", "com.apple.security.plist");
    await fs.symlink(system, plist);
    expect(await verify()).toMatchObject({ ok: false, reason: expect.stringContaining("private regular file") });
    await fs.unlink(plist);
    await fs.unlink(keychain);
    await fs.link(system, keychain);
    expect(await verify()).toMatchObject({ ok: false, reason: expect.stringContaining("private regular file") });
  });

  it("uses file fallback without calling security and rejects a linked CLI directory", async () => {
    setKeychainRuntime({ ...fake, platform: "linux" });
    expect(isMacKeychainSupported()).toBe(false);
    const cli = path.join(home, ".gemini", "antigravity-cli");
    await fs.mkdir(cli, { recursive: true });
    await ensureProfileKeychain(home, keychain);
    expect(await verify()).toEqual({ ok: true, mode: "file-fallback" });
    await fs.rmdir(cli);
    await fs.symlink(realHome, cli);
    expect(await verify()).toMatchObject({ ok: false });
    expect(calls).toEqual([]);
  });
});

describe("system keychain guard", () => {
  it("accepts a wrapped agy token refresh and keeps the original wrapped bytes", async () => {
    const original = wrappedPayload("system", "initial");
    const refreshed = wrappedPayload("system", "refreshed");
    entries.set(loginItem(system), { secret: original, mdat: "initial" });
    const guard = new SystemKeychainGuard(realHome);
    const before = await guard.captureBaseline();
    expect(before?.refreshTokenHash).toMatch(/^[a-f0-9]{64}$/);
    entries.set(loginItem(system), { secret: refreshed, mdat: "later" });
    expect(await guard.checkAndRecover()).toMatchObject({ tampered: false });
    const after = await guard.captureBaseline();
    expect(after?.refreshTokenHash).toBe(before?.refreshTokenHash);
    expect(after?.payloadHash).not.toBe(before?.payloadHash);
    expect(after?.secret).toEqual(refreshed);
  });

  it.each([false, true])("accepts a token refresh after a transient missing read (password lookup: %s)", async (duringPassword: boolean) => {
    const refreshed = payload("system", "refreshed");
    const guard = new SystemKeychainGuard(realHome, [0]);
    const before = await guard.captureBaseline();
    intercept = (args) => {
      if (args[0] !== "find-generic-password" || args.at(-1) !== system || args.includes("-w") !== duringPassword) return;
      intercept = undefined;
      entries.set(loginItem(system), { secret: refreshed, mdat: "refreshed" });
      return missing;
    };

    expect(await guard.checkAndRecover()).toEqual({ tampered: false, restored: false, detail: null, kind: "clean" });
    expect((await guard.captureBaseline())?.refreshTokenHash).toBe(before?.refreshTokenHash);
    expect((await guard.captureBaseline())?.secret).toEqual(refreshed);
    expect(calls.some(({ args }) => args[0] === "-i")).toBe(false);
  });

  it("restores the wrapped credential after a different account writes to the system keychain", async () => {
    const original = wrappedPayload("system", "initial");
    entries.set(loginItem(system), { secret: original, mdat: "initial" });
    const guard = new SystemKeychainGuard(realHome);
    await guard.captureBaseline();
    entries.set(loginItem(system), {
      secret: wrappedPayload("other", "initial", "other@example.invalid"),
      mdat: "later",
    });
    expect(await guard.checkAndRecover()).toMatchObject({ kind: "credential-changed", tampered: true, restored: true });
    expect(entries.get(loginItem(system))?.secret).toEqual(original);
  });

  it("updates the baseline by default and restores it when refresh is explicitly disabled", async () => {
    const guard = new SystemKeychainGuard(realHome);
    await guard.captureBaseline();
    entries.set(loginItem(system), { secret: payload("system", "new access"), mdat: "later" });
    expect(await guard.checkAndRecover()).toMatchObject({ tampered: false });
    expect((await guard.captureBaseline())?.secret).toEqual(payload("system", "new access"));
    entries.set(loginItem(system), { secret: payload("system", "unauthorized access"), mdat: "newer" });
    expect(await guard.checkAndRecover({ allowSystemTokenRefresh: false })).toMatchObject({ tampered: true, restored: true });
    expect(entries.get(loginItem(system))?.secret).toEqual(payload("system", "new access"));
  });

  it("restores both preferences and bytes when the refresh token or preferences change", async () => {
    const guard = new SystemKeychainGuard(realHome);
    await guard.captureBaseline();
    const alternate = path.join(tmp, "other-keychain");
    entries.set(loginItem(system), { secret: payload("other"), mdat: "newer" });
    domains.set(realHome, { defaultKeychain: alternate, searchList: [alternate, system] });
    expect(await guard.checkAndRecover()).toEqual({
      kind: "config-changed", tampered: true, restored: true, detail: expect.stringContaining("defaultKeychain, searchList"),
    });
    expect(entries.get(loginItem(system))?.secret).toEqual(payload("system"));
    expect(await readKeychainConfig(realHome)).toEqual({
      defaultKeychain: await fs.realpath(system), searchList: [await fs.realpath(system)],
    });
    expect(await guard.checkAndRecover()).toMatchObject({ tampered: false });
  });

  it.each(["defaultKeychain", "searchList"])("restores changes to %s even when the refresh token matches", async (field: string) => {
    const guard = new SystemKeychainGuard(realHome);
    await guard.captureBaseline();
    const alternate = path.join(tmp, "other-keychain");
    const config = domains.get(realHome)!;
    if (field === "defaultKeychain") config.defaultKeychain = alternate;
    else config.searchList = [alternate, system];
    entries.set(loginItem(system), { secret: payload("system", "refreshed"), mdat: "later" });
    expect(await guard.checkAndRecover()).toMatchObject({
      tampered: true, restored: true, detail: expect.stringContaining(field),
    });
    expect(entries.get(loginItem(system))?.secret).toEqual(payload("system"));
    const keychainPath = await fs.realpath(system);
    expect(await readKeychainConfig(realHome)).toEqual({ defaultKeychain: keychainPath, searchList: [keychainPath] });
  });

  it("removes a newly added credential when the system was signed out", async () => {
    const guard = new SystemKeychainGuard(realHome);
    entries.delete(loginItem(system));
    await guard.captureBaseline();
    entries.set(loginItem(system), { secret: payload("other"), mdat: "newer" });
    expect(await guard.checkAndRecover()).toMatchObject({ kind: "credential-changed", tampered: true, restored: true });
    expect(entries.has(loginItem(system))).toBe(false);
  });

  it("restores a deleted system credential", async () => {
    const guard = new SystemKeychainGuard(realHome);
    await guard.captureBaseline();
    entries.delete(loginItem(system));
    expect(await guard.checkAndRecover({ settleDelaysMs: [0, 0] }))
      .toMatchObject({ kind: "system-missing", tampered: true, restored: true });
    expect(entries.get(loginItem(system))?.secret).toEqual(payload("system"));
  });

  it("restores changed bytes when the payload has no parseable refresh token", async () => {
    const initial = Buffer.from("opaque initial payload");
    entries.set(loginItem(system), { secret: initial, mdat: "initial" });
    const guard = new SystemKeychainGuard(realHome);
    expect((await guard.captureBaseline())?.refreshTokenHash).toBeNull();
    entries.set(loginItem(system), { secret: Buffer.from("opaque changed payload"), mdat: "later" });
    expect(await guard.checkAndRecover()).toMatchObject({ tampered: true, restored: true });
    expect(entries.get(loginItem(system))?.secret).toEqual(initial);
  });

  it("does not let a clean local snapshot hide an earlier runtime write", async () => {
    const guard = new SystemKeychainGuard(realHome);
    await guard.captureBaseline();
    entries.set(loginItem(system), { secret: payload("other"), mdat: "newer" });
    const before = await snapshotSystemKeychain(realHome);
    expect(await guard.checkAndRecover({ before })).toMatchObject({ tampered: false });
    expect(await guard.checkAndRecover()).toMatchObject({ tampered: true, restored: true });
    expect(entries.get(loginItem(system))?.secret).toEqual(payload("system"));
  });

  it("preserves the baseline for retry after a failed recovery and redacts diagnostics", async () => {
    const guard = new SystemKeychainGuard(realHome);
    await guard.captureBaseline();
    entries.set(loginItem(system), { secret: payload("other"), mdat: "newer" });
    intercept = ([command]) => command === "-i" ?
      { code: 0, stdout: "", stderr: "sample sensitive data\nadd-generic-password: returned 1\n" } : undefined;
    expect(await guard.checkAndRecover()).toMatchObject({ tampered: true, restored: false });
    intercept = undefined;
    expect(await guard.checkAndRecover()).toMatchObject({ tampered: true, restored: true });
  });
});
