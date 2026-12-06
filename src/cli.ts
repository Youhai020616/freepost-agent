#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { parseArgs, type ParseArgsConfig } from "node:util";

import { version } from "../package.json";
import { checkConnection, FreepostClient, getDiagnostics, redactSecret } from "./api.js";
import { readApiKey } from "./credentials.js";
import { callTool, runMcp } from "./mcp.js";
import { resolveRunnerConfig } from "./runner/config.js";
import { checkRunnerStatus, runLocalRunnerDaemon } from "./runner/daemon.js";
import { runLogin, runSetup } from "./setup.js";
import { VIDEO_COVER_PLATFORMS } from "./video-cover-platforms.generated.js";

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
const draftOptions = {
  cover: { type: "string" },
  "cover-media-id": { type: "string" },
} as const;
const confirmedOption = {
  confirmed: { type: "boolean" },
} as const;
const warmupRunOptions = {
  ...confirmedOption,
  timezone: { type: "string" },
} as const;
const commentsOptions = {
  view: { type: "string" },
  platform: { type: "string" },
  account: { type: "string" },
  cursor: { type: "string" },
  limit: { type: "string" },
} as const;
const commentsRefreshOptions = {
  account: { type: "string" },
} as const;
const analyticsPeriodOptions = {
  period: { type: "string" },
  start: { type: "string" },
  end: { type: "string" },
} as const;
const analyticsFilterOptions = {
  ...analyticsPeriodOptions,
  platform: { type: "string" },
  account: { type: "string" },
  "content-type": { type: "string" },
} as const;
const analyticsOptions = {
  ...analyticsFilterOptions,
  view: { type: "string" },
  page: { type: "string" },
} as const;
const runnerOptions = {
  token: { type: "string" },
  url: { type: "string" },
  "publisher-url": { type: "string" },
  "publisher-secret": { type: "string" },
  "data-dir": { type: "string" },
  "media-dir": { type: "string" },
  headed: { type: "boolean" },
  headless: { type: "boolean" },
  "poll-ms": { type: "string" },
} as const;

const usage = {
  setup: "setup [--dry-run] [--yes] [--key KEY] [--only claude,codex,cursor]",
  login: "login [--yes] [--key KEY]",
  doctor: "doctor",
  mcp: "mcp",
  runner: "runner <start|status> [--token TOKEN] [--url APP_URL] [--publisher-url URL] [--publisher-secret SECRET] [--headed | --headless] [--poll-ms N]",
  accounts: "accounts",
  usage: "usage",
  rules: "rules [platform] [--account ID]",
  posts: "posts [--status STATUS] [--limit N]",
  post: "post ID",
  publication: "publication ID",
  media: "media [--limit N]",
  upload: "upload FILE_OR_PUBLIC_URL [--poster FILE]",
  validate: "validate JSON|@FILE|-",
  draft: "draft JSON|@FILE|- [--cover FILE | --cover-media-id ID]",
  update: "update ID JSON|@FILE|-",
  delete: "delete ID",
  publish: "publish ID --idempotency-key KEY --confirmed",
  schedule: "schedule ID ISO_TIME --idempotency-key KEY --confirmed",
  cancel: "cancel SCHEDULE_ID",
  comments: "comments [--view VIEW] [--platform PLATFORM] [--account ID] [--cursor CURSOR] [--limit N]",
  "comments-refresh": "comments-refresh [--account ID]",
  "comment-triage": "comment-triage COMMENT_ID NEW|NEEDS_REPLY|IGNORED|ESCALATED",
  "reply-draft": "reply-draft COMMENT_ID TEXT",
  analytics: "analytics [--period 7d|30d|90d|custom] [--start YYYY-MM-DD] [--end YYYY-MM-DD] [--platform PLATFORM] [--account ID] [--content-type TYPE] [--view VIEW] [--page N]",
  "post-analytics": "post-analytics TARGET_ID [--period 7d|30d|90d|custom] [--start YYYY-MM-DD] [--end YYYY-MM-DD]",
  "analytics-refresh": "analytics-refresh ACCOUNT_ID",
  reports: "reports [--period 7d|30d|90d|custom] [--start YYYY-MM-DD] [--end YYYY-MM-DD] [--platform PLATFORM] [--account ID] [--content-type TYPE]",
  warmup: "warmup ACCOUNT_ID",
  "warmup-update": "warmup-update ACCOUNT_ID JSON|@FILE|- --confirmed",
  "warmup-run": "warmup-run ACCOUNT_ID [--timezone TZ] --confirmed",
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

async function uploadDraftCover(api: FreepostClient, draft: Record<string, unknown>, path: string) {
  const { mediaIds, targetAccounts, idempotencyKey } = draft;
  if (typeof idempotencyKey !== "string" || !idempotencyKey.trim() || idempotencyKey.trim().length > 255) {
    throw new Error("A draft with --cover requires a valid idempotencyKey in the draft JSON.");
  }
  const videoRequired = "--cover requires exactly one video attachment in mediaIds.";
  if (!Array.isArray(mediaIds) || mediaIds.length !== 1 || typeof mediaIds[0] !== "string" || !/^[A-Za-z0-9_-]+$/.test(mediaIds[0])) {
    throw new Error(videoRequired);
  }
  if (targetAccounts !== undefined && (!Array.isArray(targetAccounts) || targetAccounts.length > 1
    || (targetAccounts.length === 1 && (typeof targetAccounts[0] !== "string" || !targetAccounts[0])))) {
    throw new Error("Provide at most one connected account ID in targetAccounts.");
  }
  let platform = draft.platform;
  const accountId = targetAccounts?.[0];
  if (accountId !== undefined) {
    const result = await api.callTool({ name: "platforms_rules", arguments: { accountId } });
    if (result.isError) {
      const message = result.content.map(content => content.type === "text" ? content.text : "").join("\n");
      throw new Error(`Could not check whether the connected account supports custom video covers. ${message}`);
    }
    const rules = result.structuredContent?.data;
    const accountPlatform = Array.isArray(rules) && rules.length === 1 ? rules[0]?.platform : undefined;
    if (platform !== undefined && accountPlatform !== platform) {
      throw new Error("The selected account does not match the draft's platform.");
    }
    platform = accountPlatform;
  }
  if (!VIDEO_COVER_PLATFORMS.some(candidate => candidate === platform)) {
    throw new Error(`--cover requires a target that supports custom video covers (${VIDEO_COVER_PLATFORMS.join(", ")}).`);
  }
  if (!(await api.getMediaMime(mediaIds[0])).startsWith("video/")) throw new Error(videoRequired);

  const coverId = await api.uploadCover(path);
  // Each upload makes a new media ID. Keep the create request replayable.
  console.error(`Uploaded cover ${coverId}. For a retry, use --cover-media-id ${coverId} with the same draft and idempotency key.`);
  return coverId;
}

function definedArgs(entries: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined));
}

function parseIntegerFlag(raw: string | undefined, flag: string, min: number, max: number): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) {
    throw new Error(`${flag} must be an integer from ${min} to ${max}.`);
  }
  return Number(raw);
}

async function toolInput(api: FreepostClient, command: Command, args: string[]): Promise<{ name: string; arguments: Record<string, unknown> }> {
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
    case "validate": {
      const { positionals: [input] } = parse(command, args, {}, 1);
      return { name: "posts_validate", arguments: await jsonInput(input) };
    }
    case "draft": {
      const { values, positionals: [input] } = parse(command, args, draftOptions, 1);
      const draft = await jsonInput(input);
      const coverPath = values.cover;
      const coverMediaId = values["cover-media-id"];
      if (coverPath !== undefined || coverMediaId !== undefined) {
        const { targetSettings } = draft;
        if (targetSettings !== undefined && (!targetSettings || typeof targetSettings !== "object" || Array.isArray(targetSettings))) {
          throw new Error("targetSettings must be a JSON object.");
        }
        if (coverPath === "" || coverMediaId === "") throw new Error(help(command));
        if ((coverPath !== undefined && coverMediaId !== undefined) || (targetSettings && "coverMediaId" in targetSettings)) {
          throw new Error("Supply the cover once, using --cover, --cover-media-id or targetSettings.coverMediaId.");
        }
        draft.targetSettings = {
          ...targetSettings,
          coverMediaId: coverPath !== undefined ? await uploadDraftCover(api, draft, coverPath) : coverMediaId,
        };
      }
      return { name: "posts_create", arguments: draft };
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
    case "comments": {
      const { values } = parse(command, args, commentsOptions);
      const limit = parseIntegerFlag(values.limit, "--limit", 1, 50);
      return {
        name: "comments_list",
        arguments: definedArgs({
          view: values.view,
          platform: values.platform,
          socialAccountId: values.account,
          cursor: values.cursor,
          limit,
        }),
      };
    }
    case "comments-refresh": {
      const { values } = parse(command, args, commentsRefreshOptions);
      return {
        name: "comments_refresh",
        arguments: definedArgs({ socialAccountId: values.account }),
      };
    }
    case "comment-triage": {
      const { positionals: [id, triage] } = parse(command, args, {}, 2);
      return { name: "comments_triage", arguments: { id, triage } };
    }
    case "reply-draft": {
      const { positionals: [id, content] } = parse(command, args, {}, 2);
      return { name: "comments_draftReply", arguments: { id, content } };
    }
    case "analytics": {
      const { values } = parse(command, args, analyticsOptions);
      const page = parseIntegerFlag(values.page, "--page", 1, 100000);
      return {
        name: "analytics_performance",
        arguments: definedArgs({
          period: values.period,
          start: values.start,
          end: values.end,
          platform: values.platform,
          accountId: values.account,
          contentType: values["content-type"],
          view: values.view,
          page,
        }),
      };
    }
    case "post-analytics": {
      const { values, positionals: [targetId] } = parse(command, args, analyticsPeriodOptions, 1);
      return {
        name: "analytics_postPerformance",
        arguments: definedArgs({
          targetId,
          period: values.period,
          start: values.start,
          end: values.end,
        }),
      };
    }
    case "analytics-refresh": {
      const { positionals: [accountId] } = parse(command, args, {}, 1);
      return { name: "analytics_refresh", arguments: { accountId } };
    }
    case "reports": {
      const { values } = parse(command, args, analyticsFilterOptions);
      return {
        name: "analytics_reports",
        arguments: definedArgs({
          period: values.period,
          start: values.start,
          end: values.end,
          platform: values.platform,
          accountId: values.account,
          contentType: values["content-type"],
        }),
      };
    }
    case "warmup": {
      const { positionals: [id] } = parse(command, args, {}, 1);
      return { name: "accounts_warmupGet", arguments: { id } };
    }
    case "warmup-update": {
      const { values, positionals: [id, input] } = parse(command, args, confirmedOption, 2);
      if (!values.confirmed) throw new Error(help(command));
      return {
        name: "accounts_warmupUpdate",
        arguments: { ...await jsonInput(input), id, confirmed: values.confirmed },
      };
    }
    case "warmup-run": {
      const { values, positionals: [id] } = parse(command, args, warmupRunOptions, 1);
      if (!values.confirmed) throw new Error(help(command));
      return {
        name: "accounts_warmupRunNow",
        arguments: definedArgs({ id, timezone: values.timezone, confirmed: values.confirmed }),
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
    return writeJson(await getDiagnostics(key), key);
  }
  if (name === "mcp") {
    parse(name, args, {});
    return runMcp();
  }
  if (name === "runner") {
    const { values, positionals: [subcommand] } = parse(name, args, runnerOptions, 1, 1);
    if (subcommand !== "start" && subcommand !== "status") {
      throw new Error(help(name));
    }
    if (subcommand === "status") {
      const config = await resolveRunnerConfig(values, process.env, { requirePublisherSecret: false });
      const status = await checkRunnerStatus({ config });
      writeJson(status, config.token);
      if (!status.cloud.reachable) process.exitCode = 1;
      return;
    }
    const config = await resolveRunnerConfig(values, process.env, { requirePublisherSecret: true });
    let pollMs: number | undefined;
    if (values["poll-ms"] !== undefined) {
      if (!/^\d+$/.test(values["poll-ms"]) || Number(values["poll-ms"]) < 200 || Number(values["poll-ms"]) > 60_000) {
        throw new Error("--poll-ms must be an integer from 200 to 60000.");
      }
      pollMs = Number(values["poll-ms"]);
    }
    return runLocalRunnerDaemon({ config, pollMs });
  }

  const key = await readApiKey();
  const api = new FreepostClient(key);
  try {
    if (name === "posts" || name === "media") return writeJson(await api.list(name, listQuery(name, args)), key);
    if (name === "upload") {
      const { values, positionals: [source] } = parse(name, args, { poster: { type: "string" } } as const, 1);
      return writeJson(await api.upload(source, values.poster), key);
    }
    const result = await callTool(api, await toolInput(api, name, args));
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

function extractFlagValue(argv: string[], flag: string): string | undefined {
  const inline = argv.find((arg) => arg.startsWith(`${flag}=`))?.slice(flag.length + 1);
  if (inline !== undefined) return inline;
  const idx = argv.indexOf(flag);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  const secrets = [
    extractFlagValue(process.argv, "--key"),
    extractFlagValue(process.argv, "--token"),
    extractFlagValue(process.argv, "--publisher-secret"),
    process.env.FREEPOST_API_KEY,
    process.env.FREEPOST_RUNNER_TOKEN,
    process.env.PUBLISHER_SERVICE_SECRET,
  ];
  let message = error instanceof Error ? error.message : "Freepost command failed.";
  for (const secret of secrets) message = redactSecret(message, secret);
  console.error(message);
  process.exitCode = 1;
}
