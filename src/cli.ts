#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseArgs, type ParseArgsConfig } from "node:util";

import { version } from "../package.json";
import { inlineMediaIds, uploadArticleImages } from "./article-images.js";
import { checkConnection, FreepostClient, getDiagnostics, redactSecret } from "./api.js";
import { readApiKey } from "./credentials.js";
import { callTool, runMcp } from "./mcp.js";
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
const scheduleOptions = {
  confirmed: { type: "boolean" },
  "idempotency-key": { type: "string" },
} as const;
const waitOption = { wait: { type: "boolean" } } as const;
const publishOptions = { ...scheduleOptions, ...waitOption } as const;
// The publisher keeps a browser open for at most 20 minutes; a queue comes on top.
const PUBLICATION_WAIT_MS = 30 * 60_000;
const PUBLICATION_POLL_MS = 3_000;
const contentInputOptions = {
  format: { type: "string" },
  "content-file": { type: "string" },
  "images-from": { type: "string" },
  title: { type: "string" },
  platform: { type: "string" },
  account: { type: "string" },
  media: { type: "string" },
} as const;
const draftOptions = {
  ...contentInputOptions,
  "idempotency-key": { type: "string" },
  cover: { type: "string" },
  "cover-media-id": { type: "string" },
} as const;
const updateOptions = {
  format: { type: "string" },
  "content-file": { type: "string" },
  "images-from": { type: "string" },
  title: { type: "string" },
  media: { type: "string" },
} as const;
const confirmedOption = {
  confirmed: { type: "boolean" },
} as const;
const warmupRunOptions = {
  ...confirmedOption,
  timezone: { type: "string" },
} as const;
const profileOptions = {
  fresh: { type: "boolean" },
  platform: { type: "string" },
  name: { type: "string" },
  bio: { type: "string" },
  avatar: { type: "string" },
  banner: { type: "string" },
  website: { type: "string" },
  location: { type: "string" },
  confirmed: { type: "boolean" },
  "ack-risk": { type: "boolean" },
  review: { type: "boolean" },
  "idempotency-key": { type: "string" },
  wait: { type: "boolean" },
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
  publication: "publication ID [--wait]",
  media: "media [--limit N]",
  upload: "upload FILE_OR_PUBLIC_URL [--poster FILE]",
  validate: "validate [JSON|@FILE|-] [--content-file FILE [--images-from DIR]] [--format plain|markdown|html] [--title TEXT] [--platform ID] [--account ID] [--media ID1,ID2]",
  draft: "draft [JSON|@FILE|-] [--content-file FILE [--images-from DIR]] [--format plain|markdown|html] [--title TEXT] [--platform ID] [--account ID] [--media ID1,ID2] [--idempotency-key KEY] [--cover FILE | --cover-media-id ID]",
  update: "update ID [JSON|@FILE|-] [--content-file FILE [--images-from DIR]] [--format plain|markdown|html] [--title TEXT] [--media ID1,ID2]",
  delete: "delete ID",
  publish: "publish ID --idempotency-key KEY --confirmed [--wait]",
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
  profile: "profile <rules [PLATFORM] | get ACCOUNT_ID [--fresh] | plan ACCOUNT_ID [FIELDS] | apply ACCOUNT_ID [FIELDS] (--confirmed | --review) [--ack-risk] [--idempotency-key KEY] [--wait] | status UPDATE_ID>",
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

/** `--media A --media B` means the same as `--media A,B`. */
function joinMediaFlags(args: string[]): string[] {
  const rest: string[] = [];
  const media: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--") {
      rest.push(...args.slice(index));
      break;
    }
    if (arg === "--media" && args[index + 1] !== undefined && !args[index + 1].startsWith("-")) media.push(args[(index += 1)]);
    else if (arg.startsWith("--media=")) media.push(arg.slice("--media=".length));
    else rest.push(arg);
  }
  return media.length > 0 ? [`--media=${media.join(",")}`, ...rest] : args;
}

function parse<T extends NonNullable<ParseArgsConfig["options"]>>(command: Command, args: string[], options: T, min = 0, max = min) {
  let repeated: string | undefined;
  try {
    const parsed = parseArgs({ args: joinMediaFlags(args), options, allowPositionals: true, tokens: true });
    // The parser keeps the last of a repeated flag and drops the others unsaid.
    const seen = new Set<string>();
    for (const token of parsed.tokens) {
      if (token.kind !== "option" || options[token.name]?.type !== "string") continue;
      if (seen.has(token.name)) repeated = token.name;
      seen.add(token.name);
    }
    if (!repeated && parsed.positionals.length >= min && parsed.positionals.length <= max) return parsed;
  } catch {
    // Argument parser errors may include the user's raw input.
  }
  if (repeated) throw new Error(`Use --${repeated} only once.`);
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

const VALID_CONTENT_FORMATS = new Set(["plain", "markdown", "html"]);

function inferFormatFromPath(filePath: string): "plain" | "markdown" | "html" {
  const lower = filePath.trim().toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "markdown";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "html";
  return "plain";
}

async function applyContentFlags(
  payload: Record<string, unknown>,
  values: {
    format?: string;
    "content-file"?: string;
    title?: string;
    platform?: string;
    account?: string;
    media?: string;
    "idempotency-key"?: string;
  },
): Promise<Record<string, unknown>> {
  const next = { ...payload };
  const contentFile = values["content-file"];
  if (contentFile !== undefined) {
    if (!contentFile.trim()) throw new Error("--content-file requires a file path.");
    if ("content" in next) {
      throw new Error("Supply the post body once, using --content-file or JSON content.");
    }
    try {
      next.content = await readFile(contentFile, "utf8");
    } catch {
      throw new Error(`Could not read content file: ${contentFile}`);
    }
  }
  if (values.format !== undefined) {
    const normalized = values.format.trim().toLowerCase();
    if (!VALID_CONTENT_FORMATS.has(normalized)) {
      throw new Error("--format must be one of: plain, markdown, html.");
    }
    if ("contentFormat" in next && next.contentFormat !== normalized) {
      throw new Error("Supply content format once, using --format or JSON contentFormat.");
    }
    next.contentFormat = normalized;
  } else if (contentFile !== undefined && !("contentFormat" in next)) {
    // A `.txt` file says so too: replacing a Markdown draft with it must not
    // leave its `*` and `#` to be read as formatting.
    const inferred = inferFormatFromPath(contentFile);
    if (inferred !== "plain" || /\.(?:txt|text)$/i.test(contentFile.trim())) {
      next.contentFormat = inferred;
    }
  }
  if (values.title !== undefined) {
    if ("title" in next) throw new Error("Supply the title once, using --title or JSON title.");
    next.title = values.title;
  }
  if (values.platform !== undefined) {
    if (!values.platform.trim()) throw new Error("--platform requires a platform ID.");
    if ("platform" in next) throw new Error("Supply the platform once, using --platform or JSON platform.");
    next.platform = values.platform.trim();
  }
  if (values.account !== undefined) {
    if (!values.account.trim()) throw new Error("--account requires a connected account ID.");
    if ("targetAccounts" in next) throw new Error("Supply the target account once, using --account or JSON targetAccounts.");
    next.targetAccounts = [values.account.trim()];
  }
  if (values.media !== undefined) {
    if ("mediaIds" in next) throw new Error("Supply media IDs once, using --media or JSON mediaIds.");
    const ids = values.media.split(",").map((id) => id.trim()).filter(Boolean);
    next.mediaIds = ids;
  }
  if (values["idempotency-key"] !== undefined) {
    if (!values["idempotency-key"].trim()) throw new Error("--idempotency-key requires a non-empty key.");
    if ("idempotencyKey" in next) {
      throw new Error("Supply the idempotency key once, using --idempotency-key or JSON idempotencyKey.");
    }
    next.idempotencyKey = values["idempotency-key"].trim();
  }
  return next;
}

const cuidPattern = /^c[a-z0-9]{24}$/;

async function resolveProfileImageArg(
  api: FreepostClient,
  raw: string | undefined,
  kind: "avatar" | "banner",
): Promise<string | undefined> {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(`--${kind} requires a media ID or local image path.`);
  if (cuidPattern.test(trimmed)) return trimmed;
  const label = kind === "avatar" ? "Avatar image" : "Banner image";
  const mediaId = await api.uploadImage(trimmed, label, `--${kind}`);
  console.error(`Uploaded ${kind} ${mediaId}. For retries, you can pass --${kind} ${mediaId}.`);
  return mediaId;
}

async function runProfileCommand(api: FreepostClient, args: string[], key?: string) {
  const { values, positionals } = parse("profile", args, profileOptions, 1, 2);
  const [subcommand, target] = positionals;

  if (subcommand === "rules") {
    const result = await callTool(api, {
      name: "accounts_profileRules",
      arguments: definedArgs({ platform: target ?? values.platform }),
    });
    return emitToolResult(result, key);
  }

  if (subcommand === "get") {
    if (!target) throw new Error(help("profile"));
    const result = await callTool(api, {
      name: "accounts_profileGet",
      arguments: definedArgs({ id: target, fresh: values.fresh ? true : undefined }),
    });
    return emitToolResult(result, key);
  }

  if (subcommand === "status") {
    if (!target) throw new Error(help("profile"));
    const result = await callTool(api, {
      name: "accounts_profileStatus",
      arguments: { id: target },
    });
    return emitToolResult(result, key);
  }

  if (subcommand === "plan" || subcommand === "apply") {
    if (!target) throw new Error(help("profile"));
    const mode = values.review ? "review" : "execute";
    if (subcommand === "apply" && mode === "execute" && !values.confirmed) {
      throw new Error(help("profile"));
    }

    const avatarMediaId = await resolveProfileImageArg(api, values.avatar, "avatar");
    const bannerMediaId = await resolveProfileImageArg(api, values.banner, "banner");
    const patch = definedArgs({
      displayName: values.name,
      bio: values.bio,
      avatarMediaId,
      bannerMediaId,
      website: values.website,
      location: values.location,
    });
    if (Object.keys(patch).length === 0) {
      throw new Error("Specify at least one profile field (--name, --bio, --avatar, --banner, --website, or --location).");
    }

    if (subcommand === "plan") {
      const result = await callTool(api, {
        name: "accounts_profilePlan",
        arguments: { id: target, ...patch },
      });
      return emitToolResult(result, key);
    }

    const idempotencyKey = values["idempotency-key"] ?? `cli-profile-${randomUUID()}`;
    if (!values["idempotency-key"]) {
      console.error(`Using idempotency key ${idempotencyKey}. Reuse --idempotency-key ${idempotencyKey} on retry.`);
    }
    const applyResult = await callTool(api, {
      name: "accounts_profileApply",
      arguments: definedArgs({
        id: target,
        ...patch,
        mode,
        confirmed: values.confirmed ? true : undefined,
        ackRisk: values["ack-risk"] ? true : undefined,
        idempotencyKey,
      }),
    });
    if (applyResult.isError || !values.wait) {
      return emitToolResult(applyResult, key);
    }

    let current = applyResult;
    const data = current.structuredContent?.data as { id?: string; status?: string; takeoverUrl?: string | null } | undefined;
    const updateId = data?.id;
    let status = data?.status;
    const deadline = Date.now() + 330_000;
    while (updateId && (status === "QUEUED" || status === "RUNNING") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      current = await callTool(api, { name: "accounts_profileStatus", arguments: { id: updateId } });
      if (current.isError) break;
      const nextData = current.structuredContent?.data as { status?: string; takeoverUrl?: string | null } | undefined;
      status = nextData?.status;
      if (status === "PAUSED_INTERACTION" && nextData?.takeoverUrl) {
        console.error(`Platform verification required. Complete it in your browser: ${nextData.takeoverUrl}`);
        break;
      }
    }
    return emitToolResult(current, key);
  }

  throw new Error(help("profile"));
}

function emitToolResult(
  result: Awaited<ReturnType<typeof callTool>>,
  key?: string,
) {
  if (result.isError) {
    console.error(redactSecret(result.content.map(content => content.type === "text" ? content.text : "").join("\n"), key));
    process.exitCode = 1;
    return;
  }
  writeJson(result.structuredContent ?? result.content, key);
}

type PublicationState = {
  deliveryId?: string;
  status?: string;
  outcome?: { status?: string; deliveryId?: string; verification?: { url: string; expiresAt: string } };
};

/**
 * A platform can stop a publication and ask its owner for a code. Say so as soon
 * as it is known, on stderr, and with --wait stay until the result is in.
 */
async function followPublication(
  api: FreepostClient,
  first: Awaited<ReturnType<typeof callTool>>,
  wait: boolean,
) {
  let current = first;
  let announced = "";
  const deadline = Date.now() + PUBLICATION_WAIT_MS;
  for (;;) {
    const data = current.structuredContent?.data as PublicationState | undefined;
    const outcome = data?.outcome ?? data;
    const id = outcome?.deliveryId;
    if (current.isError || outcome?.status !== "pending" || !id) return current;
    const verification = data?.outcome?.verification;
    if (verification && verification.url !== announced) {
      announced = verification.url;
      console.error(`Verification required. Open ${verification.url} before ${new Date(verification.expiresAt).toLocaleTimeString()}. The same post continues afterwards; do not publish it again.`);
    }
    if (!wait) {
      if (!verification) console.error(`Not finished yet. Run "freepost publication ${id} --wait" to follow it; it tells you if the platform asks for a verification.`);
      return current;
    }
    if (Date.now() >= deadline) return current;
    await new Promise(resolve => setTimeout(resolve, PUBLICATION_POLL_MS));
    const next = await callTool(api, { name: "publications_get", arguments: { id } });
    if (next.isError) return next;
    current = next;
  }
}

/**
 * An article file's local images travel with it: upload them, point the text at
 * them and attach them. An update keeps attachments the old text did not show.
 */
async function withArticleImages(
  api: FreepostClient,
  payload: Record<string, unknown>,
  files: { "content-file"?: string; "images-from"?: string },
  postId?: string,
): Promise<Record<string, unknown>> {
  const { "content-file": file, "images-from": imagesFrom } = files;
  if (imagesFrom !== undefined && (file === undefined || !imagesFrom.trim())) throw new Error("--images-from names a folder for the images of --content-file.");
  const { content, contentFormat: format, mediaIds } = payload;
  if (file === undefined || typeof content !== "string" || (format !== "markdown" && format !== "html")) return payload;
  if (mediaIds !== undefined && (!Array.isArray(mediaIds) || !mediaIds.every(id => typeof id === "string"))) {
    throw new Error("mediaIds must be a list of media IDs.");
  }
  const article = await uploadArticleImages(api, { content, format, file, imagesFrom });
  let attached: string[] = mediaIds ?? [];
  if (mediaIds === undefined && postId !== undefined) {
    const result = await api.callTool({ name: "posts_get", arguments: { id: postId } });
    const post = result.structuredContent?.data as { content?: string; contentFormat?: string; media?: Array<{ id: string; position: number }> } | undefined;
    if (result.isError || !Array.isArray(post?.media)) {
      const message = result.content.map(item => item.type === "text" ? item.text : "").join("\n");
      throw new Error(`Could not read the post's current attachments. ${message}`.trim());
    }
    const current = [...post.media].sort((a, b) => a.position - b.position).map(item => item.id);
    const before = post.contentFormat === "markdown" || post.contentFormat === "html"
      ? inlineMediaIds(post.content ?? "", post.contentFormat, current).ids
      : new Set<string>();
    const now = inlineMediaIds(article.content, format, current);
    attached = now.byIndex ? current : current.filter(id => !before.has(id) || now.ids.has(id));
    if (!article.mediaIds.length && attached.length === current.length) return payload;
  } else if (!article.mediaIds.length) {
    return payload;
  }
  return { ...payload, content: article.content, mediaIds: [...new Set([...attached, ...article.mediaIds])] };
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
      const { positionals: [id] } = parse(command, args, command === "publication" ? waitOption : {}, 1);
      return { name: tools[command], arguments: { id } };
    }
    case "validate": {
      const { values, positionals: [input] } = parse(command, args, contentInputOptions, 0, 1);
      if (!input && values["content-file"] === undefined) throw new Error(help(command));
      const base = input ? await jsonInput(input) : {};
      return { name: "posts_validate", arguments: await withArticleImages(api, await applyContentFlags(base, values), values) };
    }
    case "draft": {
      const { values, positionals: [input] } = parse(command, args, draftOptions, 0, 1);
      if (!input && values["content-file"] === undefined) throw new Error(help(command));
      const written = await applyContentFlags(input ? await jsonInput(input) : {}, values);
      const draft = await withArticleImages(api, written, values);
      // A cover is uploaded first, so its retry needs a key the caller already has.
      if (draft.idempotencyKey === undefined && values.cover === undefined) {
        draft.idempotencyKey = `cli-draft-${randomUUID()}`;
        console.error(`Using idempotency key ${draft.idempotencyKey}. Reuse --idempotency-key ${draft.idempotencyKey} on retry.`);
      }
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
      const { values, positionals: [id, input] } = parse(command, args, updateOptions, 1, 2);
      if (!input && values["content-file"] === undefined && values.format === undefined && values.title === undefined && values.media === undefined) {
        throw new Error(help(command));
      }
      const base = input ? await jsonInput(input) : {};
      return { name: "posts_update", arguments: { ...(await withArticleImages(api, await applyContentFlags(base, values), values, id)), id } };
    }
    case "publish":
    case "schedule": {
      const { values, positionals: [id, scheduledAt] } = parse(command, args, command === "publish" ? publishOptions : scheduleOptions, command === "publish" ? 1 : 2);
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
  // `npx freepost runner start` in an existing script picks up this version by itself.
  if (command === "runner") {
    throw new Error("The runner command was removed. Open Freepost Desktop on this computer instead: https://freepost.io/download");
  }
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

  const key = await readApiKey();
  const api = new FreepostClient(key);
  try {
    if (name === "posts" || name === "media") return writeJson(await api.list(name, listQuery(name, args)), key);
    if (name === "upload") {
      const { values, positionals: [source] } = parse(name, args, { poster: { type: "string" } } as const, 1);
      return writeJson(await api.upload(source, values.poster), key);
    }
    if (name === "profile") {
      return await runProfileCommand(api, args, key);
    }
    const result = await callTool(api, await toolInput(api, name, args));
    if (name === "publish" || name === "publication") {
      return emitToolResult(await followPublication(api, result, args.includes("--wait")), key);
    }
    emitToolResult(result, key);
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
    process.env.FREEPOST_API_KEY,
  ];
  let message = error instanceof Error ? error.message : "Freepost command failed.";
  for (const secret of secrets) message = redactSecret(message, secret);
  console.error(message);
  process.exitCode = 1;
}
