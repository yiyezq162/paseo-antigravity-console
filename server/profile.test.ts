import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { KeychainRuntime } from "./keychain";

let tmp: string;
let paths: typeof import("./paths");
let keychain: typeof import("./keychain");
let profile: typeof import("./profile");
let agy: typeof import("./agy");
let calls: string[];
const id = "a00000001";
const plistName = "com.apple.security.plist";

const fake: KeychainRuntime = {
  platform: "darwin",
  async run(args, { env }) {
    expect(env.HOME).toBe(paths.profileHome(id));
    const [command] = args;
    calls.push(command!);
    if (command === "create-keychain") {
      await fs.writeFile(args.at(-1)!, "account database");
    } else if (command === "default-keychain") {
      await fs.writeFile(paths.profileSecurityPlistPath(id), "account configuration");
    } else if (command === "delete-keychain") {
      await fs.unlink(args.at(-1)!);
    }
    return { code: command === "delete-generic-password" ? 44 : 0, stdout: "", stderr: "" };
  },
};

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-profile-"));
  vi.stubEnv("PASEO_ANTIGRAVITY_REAL_HOME", path.join(tmp, "real"));
  vi.stubEnv("PASEO_HOME", path.join(tmp, "paseo"));
  vi.resetModules();
  [paths, keychain, profile, agy] = await Promise.all([
    import("./paths"), import("./keychain"), import("./profile"), import("./agy"),
  ]);
  calls = [];
  keychain.setKeychainRuntime(fake);
  await fs.mkdir(paths.REAL_KEYCHAINS_DIR, { recursive: true });
  await fs.mkdir(path.join(paths.REAL_LIBRARY, "Preferences"), { recursive: true });
  await fs.writeFile(paths.REAL_LOGIN_KEYCHAIN, "system database");
  await fs.writeFile(path.join(paths.REAL_LIBRARY, "Preferences", plistName), "system configuration");
  await fs.writeFile(path.join(paths.REAL_LIBRARY, "Preferences", plistName + ".lock"), "system lock");
  await fs.writeFile(path.join(paths.REAL_LIBRARY, "Preferences", "editor.plist"), "shared configuration");
  await fs.mkdir(paths.REAL_CLI_DIR, { recursive: true });
  await fs.writeFile(path.join(paths.REAL_GEMINI, "token.json"), "system credential");
  await fs.writeFile(paths.REAL_SETTINGS_FILE, JSON.stringify({ model: "model", orchestrator: { executor: "old" } }));
});

afterEach(async () => {
  keychain.setKeychainRuntime(null);
  vi.unstubAllEnvs();
  await fs.rm(tmp, { recursive: true, force: true });
});

it("migrates a legacy Library symlink and preserves ordinary settings and conversation sharing", async () => {
  await fs.mkdir(paths.profileHome(id), { recursive: true });
  await fs.symlink(paths.REAL_LIBRARY, paths.profileLibraryDir(id));
  await profile.ensureProfile(id, { planner: "planner", executor: null });
  for (const dir of [paths.profileLibraryDir(id), paths.profileKeychainsDir(id), paths.profilePreferencesDir(id)]) {
    expect((await fs.lstat(dir)).isDirectory()).toBe(true);
  }
  expect(await fs.readFile(paths.REAL_LOGIN_KEYCHAIN, "utf8")).toBe("system database");
  expect(await fs.readFile(paths.profileKeychainPath(id), "utf8")).toBe("account database");
  expect(await fs.readFile(paths.profileSecurityPlistPath(id), "utf8")).toBe("account configuration");
  expect(await fs.readlink(path.join(paths.profilePreferencesDir(id), "editor.plist")))
    .toBe(path.join(paths.REAL_LIBRARY, "Preferences", "editor.plist"));
  expect(await fs.readdir(paths.profilePreferencesDir(id))).not.toContain(plistName + ".lock");
  expect(await fs.readlink(path.join(paths.profileCliDir(id), "conversations")))
    .toBe(path.join(paths.REAL_CLI_DIR, "conversations"));
  expect(JSON.parse(await fs.readFile(path.join(paths.profileCliDir(id), "settings.json"), "utf8")))
    .toEqual({ model: "model", orchestrator: { planner: "planner" } });
  expect(await fs.readdir(path.join(paths.profileHome(id), ".gemini"))).not.toContain("token.json");

  await fs.unlink(paths.profileSecurityPlistPath(id));
  await fs.symlink(path.join(paths.REAL_LIBRARY, "Preferences", plistName), paths.profileSecurityPlistPath(id));
  await fs.symlink(path.join(paths.REAL_LIBRARY, "Preferences", plistName + ".lock"), paths.profileSecurityPlistPath(id) + ".lock");
  await profile.ensureProfile(id);
  expect((await fs.lstat(paths.profileSecurityPlistPath(id))).isFile()).toBe(true);
  expect(await fs.readFile(path.join(paths.REAL_LIBRARY, "Preferences", plistName), "utf8")).toBe("system configuration");
  await expect(fs.lstat(paths.profileSecurityPlistPath(id) + ".lock")).rejects.toMatchObject({ code: "ENOENT" });
});

it("recovers user files within Library and Preferences without recovering a keychain or plist", async () => {
  const home = await profile.ensureProfile(id);
  await fs.writeFile(path.join(home, "notes.txt"), "notes");
  await fs.writeFile(path.join(paths.profileLibraryDir(id), "design.txt"), "design");
  await fs.writeFile(path.join(paths.profilePreferencesDir(id), "local.plist"), "local");
  await fs.writeFile(paths.profileSecurityPlistPath(id) + ".backup", "sensitive");
  await fs.writeFile(paths.profileKeychainPath(id) + "-lock", "lock");
  const safe = ["Library/design.txt", "Library/Preferences/local.plist", "notes.txt"];
  expect(await profile.savedFiles(id)).toEqual(safe);
  const preserved = await profile.removeProfile(id, "Work");
  expect(preserved?.items).toEqual(safe);
  expect(await fs.readdir(path.join(preserved!.folder, "Library"))).toEqual(["Preferences", "design.txt"]);
  expect(await fs.readdir(path.join(preserved!.folder, "Library", "Preferences"))).toEqual(["local.plist"]);
  expect(calls).toContain("delete-keychain");
  await expect(fs.lstat(paths.profileRoot(id))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fs.readFile(paths.REAL_LOGIN_KEYCHAIN, "utf8")).toBe("system database");
});

it("does not traverse a linked Library or CLI during destructive profile cleanup", async () => {
  await fs.mkdir(path.join(paths.profileHome(id), ".gemini"), { recursive: true });
  await fs.symlink(paths.REAL_LIBRARY, paths.profileLibraryDir(id));
  await fs.symlink(paths.REAL_CLI_DIR, paths.profileCliDir(id));
  await fs.writeFile(path.join(paths.REAL_CLI_DIR, "token.json"), "system token");
  expect(await profile.deleteSignIn(id, [".gemini/antigravity-cli/token.json"])).toEqual([]);
  expect(await profile.removeProfile(id, "Work")).toBeNull();
  expect(await fs.readFile(path.join(paths.REAL_CLI_DIR, "token.json"), "utf8")).toBe("system token");
  expect(await fs.readFile(paths.REAL_LOGIN_KEYCHAIN, "utf8")).toBe("system database");
  expect(calls).toEqual([]);
});

it("clears recorded credentials, keychain lock files, and only a real ACP cache file", async () => {
  await profile.ensureProfile(id);
  const cli = paths.profileCliDir(id);
  const cache = path.join(cli, "cache", "acp-auth-state.json");
  const file = path.join(cli, "login.json");
  await fs.mkdir(path.dirname(cache));
  await fs.writeFile(cache, "fixture");
  await fs.writeFile(file, "fixture");
  await fs.writeFile(paths.profileKeychainPath(id) + ".lock", "");
  expect((await profile.deleteSignIn(id, [".gemini/antigravity-cli/login.json"])).sort()).toEqual([
    ".gemini/antigravity-cli/cache/acp-auth-state.json", ".gemini/antigravity-cli/login.json",
  ]);
  expect(await fs.readdir(paths.profileKeychainsDir(id))).toEqual([]);
  await fs.symlink(paths.REAL_LOGIN_KEYCHAIN, cache);
  expect(await profile.deleteSignIn(id, [])).toEqual([]);
  expect((await fs.lstat(cache)).isSymbolicLink()).toBe(true);
});

it("uses the file fallback on non-macOS and leaves the macOS session SSH environment alone", async () => {
  expect(agy.sessionEnv(id, {})).toEqual({ HOME: paths.profileHome(id), ANTIGRAVITY_HOME: paths.profileCliDir(id) });
  keychain.setKeychainRuntime({ ...fake, platform: "linux" });
  await profile.ensureProfile(id);
  expect((await fs.lstat(paths.profileLibraryDir(id))).isSymbolicLink()).toBe(true);
  expect(agy.sessionEnv(id, {}).SSH_CONNECTION).toBe(agy.FAKE_SSH_CONNECTION);
  expect(agy.sessionEnv(id, { SSH_CONNECTION: "real connection" }).SSH_CONNECTION).toBe("real connection");
  expect(calls).toEqual([]);
});

it("removes legacy root state links while sharing configuration and keeping local state", async () => {
  const isolated = [
    "antigravity", ".DS_Store", "installation_id", "device-id.json", "machineid",
    "telemetry.json", "state.json", "cache", "logs", "tmp", "app.LOG", "process.lock", "usage.db", "usage.sqlite",
  ];
  const shared = ["config", "settings.json", ".env", "GEMINI.md", "skills", "commands", "policies"];
  const gemini = path.join(paths.profileHome(id), ".gemini");
  await fs.mkdir(gemini, { recursive: true });
  for (const name of [...isolated, ...shared]) {
    const source = path.join(paths.REAL_GEMINI, name);
    if (["antigravity", "cache", "logs", "tmp", "skills", "commands", "policies"].includes(name)) await fs.mkdir(source);
    else await fs.writeFile(source, "system fixture");
    if (isolated.includes(name)) await fs.symlink(source, path.join(gemini, name));
  }
  await fs.writeFile(path.join(gemini, "local-state.sqlite"), "profile-owned state");
  await profile.ensureProfile(id);

  for (const name of isolated) {
    await expect(fs.lstat(path.join(gemini, name))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.lstat(path.join(paths.REAL_GEMINI, name))).resolves.toBeDefined();
  }
  for (const name of shared) {
    expect(await fs.readlink(path.join(gemini, name))).toBe(path.join(paths.REAL_GEMINI, name));
  }
  expect(await fs.readFile(path.join(gemini, "local-state.sqlite"), "utf8")).toBe("profile-owned state");
  expect((await fs.lstat(paths.profileCliDir(id))).isDirectory()).toBe(true);
});
