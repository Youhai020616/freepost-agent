import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { credentialsPath, readApiKey } from "../src/credentials.js";
import { runLogin, runSetup } from "../src/setup.js";

const fakeKey = "fp_test_local-setup";
const rotatedKey = "fp_test_local-rotation";
let root: string;
let home: string;
let env: NodeJS.ProcessEnv;
let skillDir: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "freepost-setup-"));
  home = join(root, "home");
  env = { HOME: home, PATH: "" };
  skillDir = join(root, "skill");
  const references = join(skillDir, "references", "platforms");
  await mkdir(home);
  await mkdir(references, { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"), "# Freepost\n");
  await writeFile(join(references, "twitter.md"), "# X\n");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("freepost setup", () => {
  it("plans setup on an empty home without prompting, writing or checking the API", async () => {
    const output = vi.fn();
    const checkConnection = vi.fn();
    await runSetup({ env, skillDir, output, checkConnection, dryRun: true });
    expect(await readdir(home)).toEqual([]);
    expect(checkConnection).not.toHaveBeenCalled();
    const log = output.mock.calls.flat().join("\n");
    expect(log).toContain("Would prompt for a workspace API key");
    expect(log).toContain("Would check the connection to Freepost");
    expect(log).toContain(join(home, ".claude.json"));
    expect(log).toContain(join(home, ".codex", "config.toml"));
    expect(log).toContain(join(home, ".cursor", "mcp.json"));

    output.mockClear();
    await runSetup({ env, skillDir, output, checkConnection, dryRun: true, key: fakeKey, only: "claude" });
    expect(await readdir(home)).toEqual([]);
    expect(checkConnection).not.toHaveBeenCalled();
    expect(output.mock.calls.flat().join("\n")).not.toContain(fakeKey);
  });

  it("stores one private key and installs all selected configs and skill references idempotently", async () => {
    const output = vi.fn();
    const checkConnection = vi.fn();
    const only = "claude,codex,cursor";
    await runSetup({ env, skillDir, output, checkConnection, only, yes: true, key: fakeKey });
    const credentials = credentialsPath(env);
    expect(await readApiKey(env)).toBe(fakeKey);
    if (process.platform !== "win32") expect((await stat(credentials)).mode & 0o777).toBe(0o600);
    expect(checkConnection).toHaveBeenCalledWith(fakeKey);
    expect(output.mock.calls.flat().join("\n")).not.toContain(fakeKey);

    const configs = [
      join(home, ".claude.json"),
      join(home, ".codex", "config.toml"),
      join(home, ".cursor", "mcp.json"),
    ];
    const refs = [".claude", ".agents", ".cursor"].map((directory) =>
      join(home, directory, "skills", "freepost", "references", "platforms", "twitter.md"));
    for (const config of configs) expect(await readFile(config, "utf8")).not.toContain(fakeKey);
    for (const ref of refs) expect(await readFile(ref, "utf8")).toBe("# X\n");
    const files = [...configs, ...refs, credentials];
    const snapshots = await Promise.all(files.map((file) => stat(file, { bigint: true })));

    output.mockClear();
    await runSetup({ env, skillDir, output, checkConnection, only, yes: true });
    expect(output.mock.calls.flat().every((message) => message.includes("already"))).toBe(true);
    const rerun = await Promise.all(files.map((file) => stat(file, { bigint: true })));
    expect(rerun.map(({ ino, mtimeNs }) => [ino, mtimeNs])).toEqual(snapshots.map(({ ino, mtimeNs }) => [ino, mtimeNs]));
  });

  it("limits setup to selected agents and defaults to installed configurations", async () => {
    const output = vi.fn();
    await mkdir(join(home, ".cursor"));
    await runSetup({ env, skillDir, output, dryRun: true });
    expect(output.mock.calls.flat().join("\n")).toContain(join(home, ".cursor", "mcp.json"));
    expect(output.mock.calls.flat().join("\n")).not.toContain(join(home, ".claude.json"));
    await runSetup({ env, skillDir, output, key: fakeKey, only: "codex" });
    expect((await readdir(home)).sort()).toEqual([".agents", ".codex", ".config", ".cursor"]);
    await expect(runSetup({ env, skillDir, output, dryRun: true, only: "codex,unknown" })).rejects.toThrow("--only accepts");
  });

  it.skipIf(process.platform === "win32")("uses the Claude CLI when available and skips it on a second run", async () => {
    const bin = join(root, "bin");
    await mkdir(bin);
    const executable = join(bin, "claude");
    await writeFile(executable, `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(path.join(process.env.HOME, "claude-args"), JSON.stringify({
  args, sentKey: Boolean(process.env.FREEPOST_API_KEY),
}) + "\\n");
fs.writeFileSync(path.join(process.env.HOME, ".claude.json"), JSON.stringify({
  mcpServers: { freepost: { type: "stdio", command: args[6], args: args.slice(7) } },
}));
`, { mode: 0o700 });
    const output = vi.fn();
    const claudeEnv = { ...env, PATH: [bin, dirname(process.execPath), "/usr/bin"].join(delimiter), FREEPOST_API_KEY: fakeKey };
    const options = { env: claudeEnv, skillDir, output, only: "claude", yes: true };
    await runSetup({ ...options, dryRun: true });
    expect(await readdir(home)).toEqual([]);
    expect(output.mock.calls.flat().join("\n")).toContain("Would run claude mcp add freepost -s user -- npx -y freepost mcp");
    await runSetup(options);
    await runSetup(options);

    const calls = (await readFile(join(home, "claude-args"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(calls).toEqual([{
      args: ["mcp", "add", "freepost", "-s", "user", "--", "npx", "-y", "freepost", "mcp"],
      sentKey: false,
    }]);
  });

  it("leaves every config alone when credential verification fails", async () => {
    const checkConnection = vi.fn(async () => { throw new Error(`Server rejected ${fakeKey}`); });
    await expect(runSetup({ env, skillDir, key: fakeKey, checkConnection })).rejects.toThrow("Server rejected [redacted]");
    expect(await readdir(home)).toEqual([]);
    await expect(runSetup({ env, skillDir, yes: true })).rejects.toThrow("Supply --key or set FREEPOST_API_KEY");
  });

  it("fails before saving the credential when a selected config is invalid", async () => {
    const malformed = "{invalid";
    const config = join(home, ".claude.json");
    await writeFile(config, malformed);
    await expect(runSetup({ env, skillDir, key: fakeKey, only: "claude" })).rejects.toThrow("Could not parse");
    expect(await readFile(config, "utf8")).toBe(malformed);
    expect(await readApiKey(env)).toBeUndefined();
  });
});

describe("freepost login", () => {
  it("honors key precedence and persists an explicit replacement", async () => {
    const output = vi.fn();
    const checkConnection = vi.fn();
    await runLogin({ env: { ...env, FREEPOST_API_KEY: fakeKey }, key: rotatedKey, output, checkConnection, yes: true });
    expect(checkConnection).toHaveBeenCalledWith(rotatedKey);
    expect(await readApiKey(env)).toBe(rotatedKey);
    expect(await readApiKey({ ...env, FREEPOST_API_KEY: fakeKey })).toBe(fakeKey);
    expect(output.mock.calls.flat().join("\n")).not.toContain(rotatedKey);
  });

  it.skipIf(process.platform === "win32")("requires private permissions and replaces an insecure file on login", async () => {
    const output = vi.fn();
    await runLogin({ env, key: fakeKey, output });
    await chmod(credentialsPath(env), 0o644);
    await expect(readApiKey(env)).rejects.toThrow("mode 0600");
    await runLogin({ env, key: rotatedKey, output });
    expect(await readApiKey(env)).toBe(rotatedKey);
    expect((await stat(credentialsPath(env))).mode & 0o777).toBe(0o600);
  });

  it.each(["corrupt", "x".repeat(4097)])("replaces a malformed regular credentials file (%#)", async (value) => {
    const output = vi.fn();
    const path = credentialsPath(env);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, value, { mode: 0o600 });
    await expect(readApiKey(env)).rejects.toThrow();
    await runLogin({ env, key: rotatedKey, output });
    expect(await readApiKey(env)).toBe(rotatedKey);
  });

  it.skipIf(process.platform === "win32")("leaves a symlink and its destination intact", async () => {
    const path = credentialsPath(env);
    const unrelated = join(root, "unrelated");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(unrelated, "untouched", { mode: 0o600 });
    await symlink(unrelated, path);
    await expect(readApiKey(env)).rejects.toThrow();
    await expect(runLogin({ env, key: rotatedKey })).rejects.toThrow();
    expect(await readFile(unrelated, "utf8")).toBe("untouched");
    expect(await readFile(path, "utf8")).toBe("untouched");
  });
});
