#!/usr/bin/env node
import { readFile, stat } from "node:fs/promises";
import { parseArgs, type ParseArgsConfig } from "node:util";

import { version } from "../package.json";
import { checkConnection, FreepostClient, redactSecret } from "./api.js";
import { readApiKey } from "./credentials.js";
import { callTool, runMcp } from "./mcp.js";
import { runLogin, runSetup } from "./setup.js";

const setupOptions = {
  key: { type: "string" },
  yes: { type: "boolean" },
  only: { type: "string" },
  "dry-run": { type: "boolean" },
} as const;
const loginOptions = { key: setupOptions.key, yes: setupOptions.yes };
const listOptions = { limit: { type: "string" } } as const;
const publishOptions = {
  confirmed: { type: "boolean" },
  "idempotency-key": { type: "string" },
} as const;

const usage = {
  setup: "setup [--dry-run] [--yes] [--key KEY] [--only claude,codex,cursor]",
  login: "login [--yes] [--key KEY]",
  doctor: "doctor",
  mcp: "mcp",
  accounts: "accounts",
  usage: "usage",
  rules: "rules [platform] [--account ID]",
  posts: "posts [--status STATUS] [--limit N]",
  post: "post ID",
  publication: "publication ID",
  media: "media [--limit N]",
  upload: "upload FILE_OR_PUBLIC_URL [--poster FILE]",
  validate: "validate JSON|@FILE|-",
  draft: "draft JSON|@FILE|-",
  update: "update ID JSON|@FILE|-",
  delete: "delete ID",
  publish: "publish ID --idempotency-key KEY --confirmed",
  schedule: "schedule ID ISO_TIME --idempotency-key KEY --confirmed",
  cancel: "cancel SCHEDULE_ID",
};
type Command = keyof typeof usage;

function help(command?: Command) {
  if (command) return `Usage: freepost ${usage[command]}`;
  return `Freepost CLI and stdio MCP server

Usage: freepost <command> [options]

  ${Object.values(usage).join("\n  ")}

JSON input can be inline, read from @FILE, or read from stdin with -.
Use --version or <command> --help for more information.
`;
}

function parse<T extends NonNullable<ParseArgsConfig["options"]>>(command: Command, args: string[], options: T, min = 0, max = min) {
  try {
    const parsed = parseArgs({ args, options, allowPositionals: true });
    if (parsed.positionals.length >= min && parsed.positionals.length <= max) return parsed;
  } catch {
    // Argument parser errors may include the user's raw input.
  }
  throw new Error(help(command));
}

function writeJson(value: unknown, key?: string) {
  console.log(redactSecret(JSON.stringify(value, null, 2), key));
}

async function jsonInput(input: string): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    let text = input;
    if (input === "-") {
      process.stdin.setEncoding("utf8");
      text = "";
      for await (const chunk of process.stdin) text += chunk as string;
    } else if (input.startsWith("@")) {
      text = await readFile(input.slice(1), "utf8");
    }
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Could not read a JSON object from the supplied argument, file, or stdin.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected a JSON object with tool arguments.");
  }
  return parsed as Record<string, unknown>;
}

async function encodeFile(path: string, maxMiB: number) {
  const limit = maxMiB * 1024 * 1024;
  let fileSize: number;
  try {
    const info = await stat(path);
    if (!info.isFile()) throw new Error();
    fileSize = info.size;
  } catch {
    throw new Error("Could not open the media file.");
  }
  if (fileSize > limit) throw new Error(`File exceeds the ${maxMiB} MiB upload limit.`);
  const data = await readFile(path).catch(() => { throw new Error("Could not read the media file."); });
  if (data.length > limit) throw new Error(`File exceeds the ${maxMiB} MiB upload limit.`);
  return data.toString("base64");
}

async function toolInput(command: Command, args: string[]): Promise<{ name: string; arguments: Record<string, unknown> }> {
  switch (command) {
    case "accounts":
    case "usage":
      parse(command, args, {});
      return { name: command === "accounts" ? "accounts_list" : "usage_get", arguments: {} };
    case "rules": {
      const { values, positionals: [platform] } = parse(command, args, { account: { type: "string" } } as const, 0, 1);
      return { name: "platforms_rules", arguments: { platform, accountId: values.account } };
    }
    case "post":
    case "publication":
    case "delete":
    case "cancel": {
      const tools = { post: "posts_get", publication: "publications_get", delete: "posts_delete", cancel: "schedules_cancel" };
      const { positionals: [id] } = parse(command, args, {}, 1);
      return { name: tools[command], arguments: { id } };
    }
    case "upload": {
      const { values, positionals: [source] } = parse(command, args, { poster: { type: "string" } } as const, 1);
      if (/^https?:\/\//i.test(source)) {
        if (values.poster) throw new Error("A poster requires a local media file.");
        return { name: "media_upload", arguments: { url: source } };
      }
      const fileBase64 = await encodeFile(source, 10);
      const posterBase64 = values.poster ? await encodeFile(values.poster, 2) : undefined;
      return { name: "media_upload", arguments: { fileBase64, posterBase64 } };
    }
    case "validate":
    case "draft": {
      const { positionals: [input] } = parse(command, args, {}, 1);
      return { name: command === "validate" ? "posts_validate" : "posts_create", arguments: await jsonInput(input) };
    }
    case "update": {
      const { positionals: [id, input] } = parse(command, args, {}, 2);
      return { name: "posts_update", arguments: { ...await jsonInput(input), id } };
    }
    case "publish":
    case "schedule": {
      const { values, positionals: [id, scheduledAt] } = parse(command, args, publishOptions, command === "publish" ? 1 : 2);
      if (!values.confirmed || !values["idempotency-key"]) throw new Error(help(command));
      return {
        name: command === "publish" ? "posts_publish" : "posts_schedule",
        arguments: { id, scheduledAt, confirmed: values.confirmed, idempotencyKey: values["idempotency-key"] },
      };
    }
    default:
      throw new Error(help(command));
  }
}

function listQuery(command: "posts" | "media", args: string[]) {
  const values = command === "posts"
    ? parse(command, args, { ...listOptions, status: { type: "string" } } as const).values
    : { ...parse(command, args, listOptions).values, status: undefined };
  const query = new URLSearchParams();
  if (values.limit !== undefined) {
    if (!/^\d+$/.test(values.limit) || Number(values.limit) < 1 || Number(values.limit) > 100) {
      throw new Error("--limit must be an integer from 1 to 100.");
    }
    query.set("limit", values.limit);
  }
  if (values.status) query.set("status", values.status);
  return query;
}

async function verifyKey(key: string) {
  await checkConnection(key);
  console.log("Verified the API key with Freepost.");
}

async function main([command, ...args]: string[]) {
  if (!command || command === "--help" || command === "-h") return console.log(help());
  if (command === "--version" || command === "-v") return console.log(version);
  if (!Object.hasOwn(usage, command)) throw new Error("Unknown command. Run freepost --help.");
  const name = command as Command;
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) return console.log(help(name));

  if (name === "setup") {
    const { values } = parse(name, args, setupOptions);
    return runSetup({ key: values.key, yes: values.yes, only: values.only, dryRun: values["dry-run"], checkConnection: verifyKey });
  }
  if (name === "login") {
    const { values } = parse(name, args, loginOptions);
    return runLogin({ ...values, checkConnection: verifyKey });
  }
  if (name === "doctor") {
    parse(name, args, {});
    const key = await readApiKey();
    return writeJson(await checkConnection(key), key);
  }
  if (name === "mcp") {
    parse(name, args, {});
    return runMcp();
  }

  const key = await readApiKey();
  const api = new FreepostClient(key);
  try {
    if (name === "posts" || name === "media") return writeJson(await api.list(name, listQuery(name, args)), key);
    const result = await callTool(api, await toolInput(name, args));
    if (result.isError) {
      console.error(redactSecret(result.content.map(content => content.type === "text" ? content.text : "").join("\n"), key));
      process.exitCode = 1;
      return;
    }
    writeJson(result.structuredContent ?? result.content, key);
  } catch (error) {
    throw new Error(redactSecret(error instanceof Error ? error.message : "Freepost command failed.", key));
  } finally {
    await api.close();
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  const keyArg = process.argv.find(arg => arg.startsWith("--key="))?.slice("--key=".length);
  const keyPosition = process.argv.indexOf("--key");
  const explicitKey = keyArg ?? (keyPosition >= 0 ? process.argv[keyPosition + 1] : undefined);
  const message = error instanceof Error ? error.message : "Freepost command failed.";
  console.error(redactSecret(redactSecret(message, explicitKey), process.env.FREEPOST_API_KEY));
  process.exitCode = 1;
}
