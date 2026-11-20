import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, readdir, readFile, stat } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { addCodexMcpConfig, addJsonMcpConfig, mcpArgs, mcpCommand } from "./config-writers.js";
import { credentialsPath, normalizeApiKey, pendingKeySave, promptApiKey, readApiKey, saveApiKey, userHome } from "./credentials.js";
import { readFileIfPresent, writeLocalFile } from "./local-files.js";

const agents = ["claude", "codex", "cursor"] as const;
type Agent = (typeof agents)[number];
const claudeArgs = ["mcp", "add", "freepost", "-s", "user", "--", mcpCommand, ...mcpArgs];

interface LoginOptions {
  key?: string;
  yes?: boolean;
  checkConnection?: (key: string) => Promise<void>;
  env?: NodeJS.ProcessEnv;
  output?: (message: string) => void;
}

interface SetupOptions extends LoginOptions {
  dryRun?: boolean;
  only?: string;
  skillDir?: string;
}

type SkillFile = { path: string; contents: Buffer };
type AgentLocation = { config: string; skill: string; detect: string };

function agentLocations(env: NodeJS.ProcessEnv): Record<Agent, AgentLocation> {
  const home = userHome(env);
  const claude = resolve(env.CLAUDE_CONFIG_DIR || join(home, ".claude"));
  const codex = resolve(env.CODEX_HOME || join(home, ".codex"));
  const cursor = join(home, ".cursor");
  return {
    claude: {
      config: join(env.CLAUDE_CONFIG_DIR ? claude : home, ".claude.json"),
      skill: join(claude, "skills", "freepost"),
      detect: claude,
    },
    codex: {
      config: join(codex, "config.toml"),
      skill: join(home, ".agents", "skills", "freepost"),
      detect: codex,
    },
    cursor: {
      config: join(cursor, "mcp.json"),
      skill: join(cursor, "skills", "freepost"),
      detect: cursor,
    },
  };
}

async function accessible(path: string, mode?: number): Promise<boolean> {
  try {
    await access(path, mode);
    return true;
  } catch {
    return false;
  }
}

async function onPath(command: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const extensions = process.platform === "win32" ? [".exe", ".cmd", ".bat"] : [""];
  for (const directory of env.PATH?.split(delimiter) ?? []) {
    if (!directory) continue;
    for (const extension of extensions) {
      const path = join(directory, command + extension);
      if (await accessible(path, constants.X_OK) && (await stat(path)).isFile()) return true;
    }
  }
  return false;
}

async function selectAgents(
  only: string | undefined,
  env: NodeJS.ProcessEnv,
  locations: Record<Agent, AgentLocation>,
  claudeInstalled: boolean,
): Promise<Agent[]> {
  if (only !== undefined) {
    const requested = only.split(",").map((value) => value.trim());
    const selected = agents.filter((agent) => requested.includes(agent));
    if (requested.some((agent) => !agents.some((supported) => supported === agent))) {
      throw new Error("--only accepts a comma-separated list of claude, codex, and cursor.");
    }
    return selected;
  }

  const present = await Promise.all(agents.map(async (agent) => {
    const location = locations[agent];
    if (await accessible(location.detect) || await accessible(location.config)) return true;
    if (agent === "claude") return claudeInstalled;
    return (await onPath(agent, env)) || (agent === "cursor" && await onPath("cursor-agent", env));
  }));
  const detected = agents.filter((_, index) => present[index]);
  return detected.length ? detected : [...agents];
}

async function registerWithClaude(env: NodeJS.ProcessEnv): Promise<void> {
  const childEnv = { ...env };
  delete childEnv.FREEPOST_API_KEY;
  await new Promise<void>((resolvePromise, reject) => {
    const failed = () => reject(new Error("Claude Code could not register Freepost. Check the user MCP configuration and retry."));
    const child = spawn("claude", claudeArgs, {
      env: childEnv,
      shell: process.platform === "win32",
      stdio: "ignore",
      timeout: 15_000,
    });
    child.once("error", failed);
    child.once("close", (code) => {
      if (code === 0) resolvePromise();
      else failed();
    });
  });
}

async function readSkill(root: string, subdir = ""): Promise<SkillFile[]> {
  const entries = await readdir(join(root, subdir), { withFileTypes: true });
  const changes: SkillFile[] = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const path = join(subdir, entry.name);
    if (entry.isDirectory()) changes.push(...await readSkill(root, path));
    if (entry.isFile()) changes.push({ path, contents: await readFile(join(root, path)) });
  }
  return changes;
}

async function planAgent(agent: Agent, location: AgentLocation, skillFiles: SkillFile[]) {
  const source = (await readFileIfPresent(location.config))?.toString("utf8") ?? "";
  let config: string;
  try {
    config = agent === "codex" ? addCodexMcpConfig(source) : addJsonMcpConfig(source, agent);
  } catch (error) {
    if (error instanceof Error) throw new Error(`${location.config}: ${error.message}`);
    throw error;
  }
  const skillChanges: SkillFile[] = [];
  for (const file of skillFiles) {
    const path = join(location.skill, file.path);
    const existing = await readFileIfPresent(path);
    if (!existing?.equals(file.contents)) skillChanges.push({ path, contents: file.contents });
  }
  return { location, agent, config, needsConfig: config !== source, skillChanges };
}

function inputKey(key: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  const supplied = key ?? (env.FREEPOST_API_KEY?.trim() || undefined);
  return supplied === undefined ? undefined : normalizeApiKey(supplied);
}

async function validateConnection(key: string, check: LoginOptions["checkConnection"]): Promise<void> {
  try {
    await check?.(key);
  } catch (error) {
    if (error instanceof Error) throw new Error(error.message.replaceAll(key, "[redacted]"));
    throw new Error("Could not verify the Freepost connection.");
  }
}

async function applyCredential(key: string, env: NodeJS.ProcessEnv, output: (message: string) => void, dryRun = false) {
  const path = credentialsPath(env);
  if (await pendingKeySave(key, env)) {
    if (!dryRun) await saveApiKey(key, env);
    output(`${dryRun ? "Would save" : "Saved"} the workspace API key to ${path}.`);
  } else {
    output(`Workspace API key already saved at ${path}.`);
  }
}

export async function runLogin(options: LoginOptions = {}): Promise<void> {
  const { env = process.env, output = console.log } = options;
  const key = inputKey(options.key, env) ?? (options.yes ? await readApiKey(env) : await promptApiKey());
  if (!key) throw new Error("Supply --key or set FREEPOST_API_KEY with --yes.");
  await validateConnection(key, options.checkConnection);
  await applyCredential(key, env, output);
}

export async function runSetup(options: SetupOptions = {}): Promise<void> {
  const { env = process.env, output = console.log, dryRun = false } = options;
  const locations = agentLocations(env);
  const claudeInstalled = await onPath("claude", env);
  const selected = await selectAgents(options.only, env, locations, claudeInstalled);
  const skillDir = options.skillDir ?? fileURLToPath(new URL("../skills/freepost/", import.meta.url));
  const skillFiles = await readSkill(skillDir);
  if (!skillFiles.some((file) => file.path === "SKILL.md")) throw new Error("The bundled Freepost skill is missing SKILL.md.");
  const plans = await Promise.all(selected.map((agent) => planAgent(agent, locations[agent], skillFiles)));

  let key = inputKey(options.key, env) ?? await readApiKey(env);
  if (!dryRun) {
    if (!key && options.yes) throw new Error("Supply --key or set FREEPOST_API_KEY with --yes.");
    key ??= await promptApiKey();
    await validateConnection(key, options.checkConnection);
  }
  if (key) await applyCredential(key, env, output, dryRun);
  else output(`Would prompt for a workspace API key and save it to ${credentialsPath(env)}.`);
  if (dryRun && options.checkConnection) output("Would check the connection to Freepost.");

  for (const { location, agent, config, needsConfig, skillChanges } of plans) {
    if (!needsConfig) {
      output(`MCP already configured at ${location.config}.`);
    } else if (agent === "claude" && claudeInstalled) {
      if (!dryRun) await registerWithClaude(env);
      output(`${dryRun ? "Would run" : "Ran"} claude ${claudeArgs.join(" ")} (${location.config}).`);
    } else {
      if (!dryRun) await writeLocalFile(location.config, config);
      output(`${dryRun ? "Would configure" : "Configured"} MCP at ${location.config}.`);
    }

    if (skillChanges.length) {
      if (!dryRun) {
        for (const change of skillChanges) await writeLocalFile(change.path, change.contents);
      }
      output(`${dryRun ? "Would install" : "Installed"} the Freepost skill at ${location.skill} (${skillChanges.length} files).`);
    } else {
      output(`Freepost skill already installed at ${location.skill}.`);
    }
  }
}
