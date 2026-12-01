import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join, resolve } from "node:path";

import { userHome } from "../credentials.js";
import { fileMissing, writeLocalFile } from "../local-files.js";

export interface RunnerConfig {
  token: string;
  appUrl: string;
  publisherUrl: string;
  publisherSecret: string;
  dataDir: string;
  mediaDir: string;
  headed: boolean;
}

export interface RunnerCliFlags {
  token?: string;
  url?: string;
  "publisher-url"?: string;
  "publisher-secret"?: string;
  "data-dir"?: string;
  "media-dir"?: string;
  headed?: boolean;
  headless?: boolean;
  "poll-ms"?: string;
}

const DEFAULT_APP_URL = "https://freepost.io";
const DEFAULT_PUBLISHER_URL = "http://127.0.0.1:8090";
const MAX_CONFIG_BYTES = 16_384;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function defaultRunnerDataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.FREEPOST_RUNNER_DATA_DIR?.trim()) {
    return resolve(env.FREEPOST_RUNNER_DATA_DIR.trim());
  }
  return join(userHome(env), ".freepost-runner");
}

export function defaultRunnerMediaDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.MEDIA_STORAGE_DIR?.trim()) {
    return resolve(env.MEDIA_STORAGE_DIR.trim());
  }
  return join(userHome(env), ".freepost", "media");
}

export function runnerConfigPath(dataDir: string): string {
  return join(resolve(dataDir), "config.json");
}

export function normalizeRunnerToken(input: string): string {
  const token = input.trim();
  if (!/^fplr_[A-Za-z0-9_-]{16,128}$/.test(token)) {
    throw new Error("Runner token must begin with fplr_ (copy it from Accounts → Local runners).");
  }
  return token;
}

export function normalizeAppUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error("App URL must be a valid URL (for example https://freepost.io).");
  }
  const loopback = LOOPBACK_HOSTS.has(parsed.hostname);
  if (
    (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback))
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash
  ) {
    throw new Error("App URL must use HTTPS, or HTTP on localhost, without credentials, query, or fragment.");
  }
  return parsed.toString().replace(/\/+$/, "");
}

export function normalizePublisherUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error("Publisher URL must be a valid loopback URL (for example http://127.0.0.1:8090).");
  }
  const loopback = LOOPBACK_HOSTS.has(parsed.hostname);
  if (
    !loopback
    || (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash
  ) {
    throw new Error("Local publisher URL must stay on loopback (127.0.0.1, localhost, or ::1).");
  }
  return parsed.toString().replace(/\/+$/, "");
}

export async function readSavedRunnerConfig(dataDir: string): Promise<Partial<RunnerConfig> | undefined> {
  const path = runnerConfigPath(dataDir);
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const file = await open(path, flags).catch((error: unknown) => {
    if (fileMissing(error)) return undefined;
    throw error;
  });
  if (!file) return undefined;
  try {
    const stats = await file.stat();
    if (!stats.isFile() || stats.size > MAX_CONFIG_BYTES) {
      throw new Error(`Invalid runner config at ${path}. Pass --token to replace it.`);
    }
    if (process.platform !== "win32" && (stats.mode & 0o777) !== 0o600) {
      throw new Error(`Runner config at ${path} must have mode 0600.`);
    }
    const raw = await file.readFile("utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as Partial<RunnerConfig>;
  } finally {
    await file.close();
  }
}

export async function saveRunnerConfig(config: RunnerConfig): Promise<void> {
  const payload = JSON.stringify(
    {
      token: config.token,
      appUrl: config.appUrl,
      publisherUrl: config.publisherUrl,
      publisherSecret: config.publisherSecret,
      mediaDir: config.mediaDir,
      headed: config.headed,
    },
    null,
    2,
  );
  await writeLocalFile(runnerConfigPath(config.dataDir), `${payload}\n`, true);
}

export async function resolveRunnerConfig(
  flags: RunnerCliFlags,
  env: NodeJS.ProcessEnv = process.env,
  options: { requirePublisherSecret?: boolean } = {},
): Promise<RunnerConfig> {
  if (flags.headed && flags.headless) {
    throw new Error("Pass either --headed or --headless, not both.");
  }
  const dataDir = flags["data-dir"]?.trim()
    ? resolve(flags["data-dir"].trim())
    : defaultRunnerDataDir(env);
  const saved = await readSavedRunnerConfig(dataDir).catch(() => undefined);

  const rawToken = flags.token?.trim() || env.FREEPOST_RUNNER_TOKEN?.trim() || saved?.token;
  if (!rawToken) {
    throw new Error(
      "No local runner token configured. Pair this computer in Freepost → Accounts → Local runners and pass --token fplr_...",
    );
  }
  const token = normalizeRunnerToken(rawToken);

  const rawAppUrl =
    flags.url?.trim()
    || env.FREEPOST_API_URL?.trim()
    || env.FREEPOST_BASE_URL?.trim()
    || saved?.appUrl
    || DEFAULT_APP_URL;
  const appUrl = normalizeAppUrl(rawAppUrl);

  const rawPublisherUrl =
    flags["publisher-url"]?.trim()
    || env.PUBLISHER_SERVICE_URL?.trim()
    || saved?.publisherUrl
    || DEFAULT_PUBLISHER_URL;
  const publisherUrl = normalizePublisherUrl(rawPublisherUrl);

  const publisherSecret =
    flags["publisher-secret"]?.trim()
    || env.PUBLISHER_SERVICE_SECRET?.trim()
    || saved?.publisherSecret
    || "";
  if (options.requirePublisherSecret && !publisherSecret) {
    throw new Error(
      "Missing local publisher secret. Set PUBLISHER_SERVICE_SECRET or pass --publisher-secret matching your local services/publisher.",
    );
  }

  const mediaDir = flags["media-dir"]?.trim()
    ? resolve(flags["media-dir"].trim())
    : saved?.mediaDir
      ? resolve(saved.mediaDir)
      : defaultRunnerMediaDir(env);

  const headed = flags.headless
    ? false
    : flags.headed
      ? true
      : typeof saved?.headed === "boolean"
        ? saved.headed
        : true;

  return {
    token,
    appUrl,
    publisherUrl,
    publisherSecret,
    dataDir,
    mediaDir,
    headed,
  };
}
