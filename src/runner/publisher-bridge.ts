import { randomUUID } from "node:crypto";
import { copyFile, link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import { redactSecret } from "../api.js";
import type { ClaimedRunnerTask, LocalRunnerClient, RunnerCompletePayload } from "./client.js";
import {
  computeFileSha256,
  guessMimeType,
  LocalFsError,
  localFindFiles,
  localInspectFile,
  localListDir,
  localReadFile,
  resolveSafePath,
  verifyStagedLocalMediaFile,
  type LocalWorkspacePolicy,
} from "./local-fs.js";

export interface PublisherBridgeOptions {
  client: LocalRunnerClient;
  publisherUrl: string;
  publisherSecret: string;
  mediaDir: string;
  headed: boolean;
  localPolicy?: LocalWorkspacePolicy;
  fetchImpl?: typeof globalThis.fetch;
  loginPollMs?: number;
  leaseRenewMs?: number;
  signal?: AbortSignal;
  log?: (message: string) => void;
}

export interface PublisherHealthSummary {
  healthy: boolean;
  platforms?: number;
  /** The publisher's own report of its egress mode; absent from older publishers. */
  localRunner?: boolean;
  error?: string;
}

const PUBLISHER_REQUEST_TIMEOUT_MS = 30_000;
const PUBLISH_EXECUTION_TIMEOUT_MS = 10 * 60_000;
const WARMUP_EXECUTION_TIMEOUT_MS = 12 * 60_000;
const TERMINAL_LOGIN_STATES = new Set(["authenticated", "failed", "expired", "cancelled"]);
const RUNNER_MEDIA_WORKSPACE_SEGMENT = "localrunner";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function checkPublisherHealth(
  publisherUrl: string,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<PublisherHealthSummary> {
  try {
    const response = await fetchImpl(`${publisherUrl.replace(/\/+$/, "")}/health`, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) {
      return { healthy: false, error: `Local publisher returned HTTP ${response.status}` };
    }
    const body = (await response.json().catch(() => null)) as {
      status?: string;
      platforms?: number;
      localRunner?: unknown;
    } | null;
    if (body?.status === "healthy") {
      return {
        healthy: true,
        platforms: typeof body.platforms === "number" ? body.platforms : undefined,
        localRunner: typeof body.localRunner === "boolean" ? body.localRunner : undefined,
      };
    }
    return { healthy: false, error: "Local publisher reported an unhealthy status" };
  } catch (error) {
    return {
      healthy: false,
      error: error instanceof Error ? error.message : "Could not reach local publisher service",
    };
  }
}

/**
 * A publisher in cloud mode keeps the cloud egress rules: on a computer whose
 * VPN runs in TUN mode with Fake-IP DNS, every public domain resolves into
 * 198.18.0.0/15 and it blocks every platform page, which surfaces only as a
 * generic validation failure. Returns the line to show, or null when the
 * publisher is in local-runner mode or does not report its mode.
 */
export function publisherModeWarning(health: PublisherHealthSummary): string | null {
  if (!health.healthy || health.localRunner !== false) return null;
  return (
    "the local publisher is not in local-runner mode. If this computer uses a VPN in TUN mode "
    + "with Fake-IP DNS (Clash, Mihomo, Surge, sing-box), it blocks every platform page. "
    + "Restart the publisher with PUBLISHER_LOCAL_RUNNER=1."
  );
}

async function publisherRequest<T>(
  options: Pick<PublisherBridgeOptions, "publisherUrl" | "publisherSecret" | "fetchImpl">,
  method: "GET" | "POST" | "DELETE",
  path: string,
  init: {
    body?: Record<string, unknown>;
    headers?: Record<string, string>;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<{ status: number; ok: boolean; data: T | null; errorText: string | null }> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeout = AbortSignal.timeout(init.timeoutMs ?? PUBLISHER_REQUEST_TIMEOUT_MS);
  const signal = init.signal && typeof AbortSignal.any === "function"
    ? AbortSignal.any([init.signal, timeout])
    : init.signal ?? timeout;

  const response = await fetchImpl(`${options.publisherUrl.replace(/\/+$/, "")}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${options.publisherSecret}`,
      Accept: "application/json",
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    redirect: "error",
    signal,
  });

  const text = await response.text();
  let parsed: T | null = null;
  if (text) {
    try {
      parsed = JSON.parse(text) as T;
    } catch {
      parsed = null;
    }
  }
  if (!response.ok) {
    const detail = isRecord(parsed) ? parsed.detail : undefined;
    const message =
      typeof detail === "string"
        ? detail
        : isRecord(detail) && typeof detail.message === "string"
          ? detail.message
          : `Local publisher returned HTTP ${response.status}`;
    return {
      status: response.status,
      ok: false,
      data: parsed,
      errorText: redactSecret(message, options.publisherSecret),
    };
  }
  return { status: response.status, ok: true, data: parsed, errorText: null };
}

function startLeaseRenewal(
  client: LocalRunnerClient,
  taskId: string,
  intervalMs: number,
  signal?: AbortSignal,
): () => void {
  const timer = setInterval(() => {
    if (signal?.aborted) return;
    void client.syncTask(taskId, {}, signal).catch(() => undefined);
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

async function handleDeleteProfile(
  task: ClaimedRunnerTask,
  options: PublisherBridgeOptions,
): Promise<void> {
  const res = await publisherRequest(
    options,
    "DELETE",
    `/profiles/${encodeURIComponent(task.profileRef)}`,
    { signal: options.signal },
  );
  if (res.ok || res.status === 404) {
    await options.client.completeTask(task.id, { outcome: "SUCCEEDED" }, options.signal);
    return;
  }
  await options.client.completeTask(
    task.id,
    {
      outcome: "FAILED",
      error: res.errorText ?? "Could not delete local browser profile",
      retryable: res.status === 409 || res.status >= 500,
    },
    options.signal,
  );
}

async function handleHealthCheck(
  task: ClaimedRunnerTask,
  options: PublisherBridgeOptions,
): Promise<void> {
  const locale = asString(task.payload.locale) ?? "en-US";
  const accountRef = asString(task.payload.accountRef) ?? task.socialAccountId ?? task.profileRef;
  const res = await publisherRequest<{
    valid?: boolean;
    unavailable?: boolean;
    error?: string;
    userId?: string;
    username?: string;
    handle?: string;
    avatar?: string;
    avatarData?: string;
    avatarMime?: string;
    legacyUserIds?: string[];
  }>(options, "POST", "/validate", {
    body: {
      platform: task.platform,
      session: {
        accountRef,
        profileRef: task.profileRef,
        locale,
      },
    },
    timeoutMs: 90_000,
    signal: options.signal,
  });

  if (!res.ok || !res.data) {
    await options.client.completeTask(
      task.id,
      {
        outcome: "FAILED",
        healthOutcome: "unavailable",
        error: res.errorText ?? "Local health check failed",
      },
      options.signal,
    );
    return;
  }

  const healthOutcome = res.data.valid
    ? "valid"
    : res.data.unavailable
      ? "unavailable"
      : "expired";
  const identity: Record<string, unknown> = {};
  if (res.data.userId) identity.userId = res.data.userId;
  if (res.data.username) identity.username = res.data.username;
  if (res.data.handle) identity.handle = res.data.handle;
  if (res.data.avatar) identity.avatar = res.data.avatar;
  if (res.data.avatarData) identity.avatarData = res.data.avatarData;
  if (res.data.avatarMime) identity.avatarMime = res.data.avatarMime;
  if (Array.isArray(res.data.legacyUserIds)) identity.legacyUserIds = res.data.legacyUserIds;

  await options.client.completeTask(
    task.id,
    {
      outcome: healthOutcome === "unavailable" ? "FAILED" : "SUCCEEDED",
      healthOutcome,
      ...(res.data.error ? { error: res.data.error } : {}),
      ...(Object.keys(identity).length > 0 ? { identity } : {}),
    },
    options.signal,
  );
}

async function handleWarmup(
  task: ClaimedRunnerTask,
  options: PublisherBridgeOptions,
): Promise<void> {
  const stopLease = startLeaseRenewal(
    options.client,
    task.id,
    options.leaseRenewMs ?? 30_000,
    options.signal,
  );
  try {
    const runId = asString(task.payload.runId) ?? task.id;
    const durationMinutes =
      typeof task.payload.durationMinutes === "number" && Number.isFinite(task.payload.durationMinutes)
        ? Math.min(10, Math.max(2, Math.round(task.payload.durationMinutes)))
        : 3;
    const keywords = Array.isArray(task.payload.keywords)
      ? task.payload.keywords.filter((item): item is string => typeof item === "string").slice(0, 5)
      : [];
    const locale = asString(task.payload.locale) ?? "en-US";

    const res = await publisherRequest<{
      status?: string;
      durationSeconds?: number;
      pagesVisited?: number;
      errorCode?: string;
      error?: string;
    }>(options, "POST", "/warmup/run", {
      body: {
        runId,
        platform: task.platform,
        session: {
          accountRef: task.socialAccountId ?? task.profileRef,
          profileRef: task.profileRef,
          locale,
        },
        mode: "PASSIVE_BROWSE",
        durationMinutes,
        keywords,
      },
      timeoutMs: WARMUP_EXECUTION_TIMEOUT_MS,
      signal: options.signal,
    });

    if (!res.ok || !res.data) {
      await options.client.completeTask(
        task.id,
        {
          outcome: "FAILED",
          error: res.errorText ?? "Local warm-up failed",
          errorCode: "LOCAL_WARMUP_FAILED",
        },
        options.signal,
      );
      return;
    }

    const status = res.data.status ?? "FAILED";
    await options.client.completeTask(
      task.id,
      {
        outcome: status === "SUCCEEDED" ? "SUCCEEDED" : "FAILED",
        pagesVisited: typeof res.data.pagesVisited === "number" ? res.data.pagesVisited : 0,
        durationSeconds: typeof res.data.durationSeconds === "number" ? res.data.durationSeconds : 0,
        riskSignal: status === "PAUSED_RISK",
        ...(res.data.errorCode ? { errorCode: res.data.errorCode } : {}),
        ...(res.data.error ? { error: res.data.error } : {}),
      },
      options.signal,
    );
  } finally {
    stopLease();
  }
}

async function handlePublish(
  task: ClaimedRunnerTask,
  options: PublisherBridgeOptions,
): Promise<void> {
  const stagedFiles: string[] = [];
  const stopLease = startLeaseRenewal(
    options.client,
    task.id,
    options.leaseRenewMs ?? 30_000,
    options.signal,
  );
  try {
    const rawMedia = Array.isArray(task.payload.media) ? task.payload.media : [];
    const publisherMedia: Array<Record<string, unknown>> = [];

    if (rawMedia.length > 0) {
      const targetDir = join(options.mediaDir, RUNNER_MEDIA_WORKSPACE_SEGMENT);
      await mkdir(targetDir, { recursive: true, mode: 0o700 });

      for (const entry of rawMedia) {
        if (!isRecord(entry)) continue;
        const type = entry.type === "video" ? "video" : "image";
        const alt = asString(entry.altText);
        const objectId = randomUUID();
        const storageKey = `${RUNNER_MEDIA_WORKSPACE_SEGMENT}/${objectId}`;
        const localPath = join(targetDir, objectId);
        const directSrc = asString(entry.localFilePath);
        const expectedSha = asString(entry.localFileSha256);

        let mimeType = asString(entry.mimeType);
        if (directSrc && expectedSha) {
          const policy: LocalWorkspacePolicy = options.localPolicy ?? {
            enabled: true,
            rootMode: "HOME",
            homeDir: homedir(),
            runnerDataDirs: [options.mediaDir],
          };
          try {
            const verifiedSrc = await verifyStagedLocalMediaFile(policy, directSrc, expectedSha);
            try {
              await link(verifiedSrc, localPath);
            } catch {
              await copyFile(verifiedSrc, localPath);
            }
            stagedFiles.push(localPath);
            mimeType = mimeType ?? guessMimeType(verifiedSrc);
          } catch (err) {
            const code = err instanceof LocalFsError ? err.code : "LOCAL_MEDIA_HASH_MISMATCH";
            const msg = err instanceof Error ? err.message : "Local media hash verification failed";
            await options.client.completeTask(
              task.id,
              {
                outcome: "FAILED",
                error: msg,
                errorCode: code,
                retryable: false,
              },
              options.signal,
            );
            return;
          }
        } else {
          const mediaId = asString(entry.mediaId);
          if (!mediaId) {
            await options.client.completeTask(
              task.id,
              {
                outcome: "FAILED",
                error: "Media attachment is missing its ID for local runner download",
                errorCode: "MEDIA_NOT_SUPPORTED",
                retryable: false,
              },
              options.signal,
            );
            return;
          }
          const downloaded = await options.client.downloadTaskMedia(task.id, mediaId, options.signal);
          await writeFile(localPath, downloaded.bytes, { mode: 0o600 });
          stagedFiles.push(localPath);
          mimeType = mimeType ?? downloaded.contentType;
        }

        publisherMedia.push({
          type,
          mimeType: mimeType ?? "application/octet-stream",
          storageKey,
          ...(alt ? { alt } : {}),
        });
      }
    }

    const content = typeof task.payload.content === "string" ? task.payload.content : "";
    const settings = isRecord(task.payload.settings) ? task.payload.settings : {};
    const locale = asString(task.payload.locale) ?? "en-US";
    const idempotencyKey = asString(task.payload.idempotencyKey);
    const facebookPageId = asString(task.payload.facebookPageId);
    const facebookPageName = asString(task.payload.facebookPageName);

    const session: Record<string, unknown> = {
      accountRef: task.socialAccountId ?? task.profileRef,
      profileRef: task.profileRef,
      locale,
      ...(facebookPageId ? { facebookPageId } : {}),
      ...(facebookPageName ? { facebookPageName } : {}),
    };

    const res = await publisherRequest<{
      success?: boolean;
      outcome?: string;
      disposition?: string | null;
      code?: string | null;
      post_id?: string | null;
      url?: string | null;
      error?: string | null;
      warnings?: unknown[];
      risk?: { kind?: string } | null;
    }>(options, "POST", "/publish", {
      body: {
        platform: task.platform,
        content,
        media: publisherMedia,
        settings,
        session,
        ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
      },
      headers: idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined,
      timeoutMs: PUBLISH_EXECUTION_TIMEOUT_MS,
      signal: options.signal,
    });

    if (!res.ok || !res.data) {
      await options.client.completeTask(
        task.id,
        {
          outcome: res.status >= 500 || res.status === 0 ? "UNKNOWN" : "FAILED",
          error: res.errorText ?? "Local publisher failed to process publish request",
          errorCode: res.status === 429 ? "RATE_LIMITED" : "PUBLISH_FAILED",
          retryable: res.status === 429 || res.status === 503,
        },
        options.signal,
      );
      return;
    }

    const outcome = res.data.outcome;
    if (outcome === "SUCCEEDED" && res.data.post_id) {
      const warnings = Array.isArray(res.data.warnings)
        ? res.data.warnings
            .map((w) => (typeof w === "string" ? w : isRecord(w) && typeof w.code === "string" ? w.code : null))
            .filter((w): w is string => Boolean(w))
        : undefined;
      await options.client.completeTask(
        task.id,
        {
          outcome: "SUCCEEDED",
          postId: res.data.post_id,
          url: res.data.url ?? null,
          ...(warnings && warnings.length > 0 ? { warnings } : {}),
        },
        options.signal,
      );
      return;
    }

    if (outcome === "FAILED") {
      const code = res.data.code ?? "PUBLISH_FAILED";
      const riskKind = res.data.risk?.kind;
      const accountStatus =
        code === "AUTH_FAILED"
          ? "NEEDS_LOGIN"
          : riskKind === "ACCOUNT_RESTRICTED"
            ? "RESTRICTED"
            : null;
      await options.client.completeTask(
        task.id,
        {
          outcome: "FAILED",
          error: res.data.error ?? "Local publish failed",
          errorCode: code,
          retryable: res.data.disposition === "RETRYABLE",
          ...(accountStatus ? { accountStatus } : {}),
        },
        options.signal,
      );
      return;
    }

    await options.client.completeTask(
      task.id,
      {
        outcome: "UNKNOWN",
        postId: res.data.post_id ?? null,
        url: res.data.url ?? null,
        error: res.data.error ?? "Local publish outcome could not be confirmed",
      },
      options.signal,
    );
  } finally {
    stopLease();
    await Promise.all(stagedFiles.map((filePath) => rm(filePath, { force: true }).catch(() => undefined)));
  }
}

async function handleLoginSession(
  task: ClaimedRunnerTask,
  options: PublisherBridgeOptions,
): Promise<void> {
  const loginId = asString(task.payload.loginId) ?? task.loginSessionId ?? task.id;
  const locale = asString(task.payload.locale) ?? "en-US";
  const accountRef = asString(task.payload.accountRef) ?? task.socialAccountId ?? task.profileRef;
  const ttlSeconds =
    typeof task.payload.ttlSeconds === "number" && Number.isFinite(task.payload.ttlSeconds)
      ? Math.max(60, Math.min(2700, Math.round(task.payload.ttlSeconds)))
      : 1800;
  const mode = task.payload.mode === "browse" ? "browse" : "login";
  const initialUrl = asString(task.payload.initialUrl);

  const started = await publisherRequest<Record<string, unknown>>(options, "POST", "/login", {
    body: {
      loginId,
      platform: task.platform,
      session: {
        accountRef,
        profileRef: task.profileRef,
        locale,
      },
      ttlSeconds,
      headed: options.headed,
      mode,
      ...(initialUrl ? { initialUrl } : {}),
    },
    signal: options.signal,
  });

  if (!started.ok || !started.data) {
    await options.client.completeTask(
      task.id,
      {
        outcome: "FAILED",
        error: started.errorText ?? "Could not start local browser sign-in",
      },
      options.signal,
    );
    return;
  }

  const pollMs = options.loginPollMs ?? 1_000;
  let ackCommandIds: string[] = [];
  let latestSnapshot: Record<string, unknown> = started.data;

  try {
    while (!options.signal?.aborted) {
      const includeFrame = latestSnapshot.headed === true ? "false" : "true";
      const stateRes = await publisherRequest<Record<string, unknown>>(
        options,
        "GET",
        `/login/${encodeURIComponent(loginId)}?include_frame=${includeFrame}`,
        { signal: options.signal },
      );

      if (stateRes.ok && stateRes.data) {
        latestSnapshot = stateRes.data;
      } else if (stateRes.status === 404) {
        await options.client.completeTask(
          task.id,
          {
            outcome: "FAILED",
            error: "Local browser sign-in session closed unexpectedly",
            snapshot: latestSnapshot,
          },
          options.signal,
        );
        return;
      }

      const sync = await options.client.syncTask(
        task.id,
        {
          snapshot: latestSnapshot,
          ...(ackCommandIds.length > 0 ? { ackCommandIds } : {}),
        },
        options.signal,
      );
      ackCommandIds = [];

      if (sync.cancelled) {
        await publisherRequest(options, "DELETE", `/login/${encodeURIComponent(loginId)}`).catch(() => undefined);
        return;
      }

      for (const cmd of sync.commands) {
        ackCommandIds.push(cmd.id);
        if (cmd.action === "cancel") {
          await publisherRequest(options, "DELETE", `/login/${encodeURIComponent(loginId)}`).catch(() => undefined);
          await options.client.syncTask(task.id, { ackCommandIds }, options.signal).catch(() => undefined);
          await options.client.completeTask(task.id, { outcome: "CANCELLED" }, options.signal).catch(() => undefined);
          return;
        }
        if (cmd.action === "complete") {
          await publisherRequest(options, "POST", `/login/${encodeURIComponent(loginId)}/complete`).catch(() => undefined);
          await options.client.syncTask(task.id, { ackCommandIds }, options.signal).catch(() => undefined);
          return;
        }
        if (cmd.action === "extend") {
          await publisherRequest(options, "POST", `/login/${encodeURIComponent(loginId)}/extend`).catch(() => undefined);
          continue;
        }
        if (cmd.action === "input" && isRecord(cmd.payload) && typeof cmd.payload.type === "string") {
          await publisherRequest(options, "POST", `/login/${encodeURIComponent(loginId)}/input`, {
            body: cmd.payload,
            signal: options.signal,
          }).catch(() => undefined);
        }
      }

      const rawState = typeof latestSnapshot.state === "string" ? latestSnapshot.state.toLowerCase() : "";
      if (TERMINAL_LOGIN_STATES.has(rawState)) {
        if (ackCommandIds.length > 0) {
          await options.client.syncTask(task.id, { ackCommandIds }, options.signal).catch(() => undefined);
        }
        const identity = isRecord(latestSnapshot.identity) ? latestSnapshot.identity : null;
        const payload: RunnerCompletePayload =
          rawState === "authenticated"
            ? {
                outcome: "SUCCEEDED",
                identity,
                snapshot: latestSnapshot,
              }
            : rawState === "cancelled"
              ? {
                  outcome: "CANCELLED",
                  snapshot: latestSnapshot,
                }
              : {
                  outcome: "FAILED",
                  error: asString(latestSnapshot.error) ?? `Local sign-in ${rawState}`,
                  snapshot: latestSnapshot,
                };
        await options.client.completeTask(task.id, payload, options.signal);
        if (rawState === "authenticated") {
          await publisherRequest(options, "POST", `/login/${encodeURIComponent(loginId)}/complete`).catch(() => undefined);
        } else {
          await publisherRequest(options, "DELETE", `/login/${encodeURIComponent(loginId)}`).catch(() => undefined);
        }
        return;
      }

      await sleep(pollMs, options.signal);
    }
  } finally {
    if (options.signal?.aborted) {
      await publisherRequest(options, "DELETE", `/login/${encodeURIComponent(loginId)}`).catch(() => undefined);
    }
  }
}

async function handleFetchComments(
  task: ClaimedRunnerTask,
  options: PublisherBridgeOptions,
): Promise<void> {
  const stopLease = startLeaseRenewal(
    options.client,
    task.id,
    options.leaseRenewMs ?? 30_000,
    options.signal,
  );
  try {
    const rawPosts = Array.isArray(task.payload.posts) ? task.payload.posts : [];
    const posts = rawPosts.filter(isRecord).slice(0, 10);
    const maxPages =
      typeof task.payload.maxPages === "number" && Number.isFinite(task.payload.maxPages)
        ? Math.min(10, Math.max(1, Math.round(task.payload.maxPages)))
        : 3;
    const locale = asString(task.payload.locale) ?? "en-US";
    const res = await publisherRequest<{ posts?: Array<Record<string, unknown>> }>(
      options,
      "POST",
      "/comments/fetch",
      {
        body: {
          platform: task.platform,
          session: {
            accountRef: task.socialAccountId ?? task.profileRef,
            profileRef: task.profileRef,
            locale,
          },
          posts,
          maxPages,
        },
        timeoutMs: 5 * 60_000,
        signal: options.signal,
      },
    );
    if (!res.ok || !Array.isArray(res.data?.posts)) {
      await options.client.completeTask(
        task.id,
        {
          outcome: "FAILED",
          error: res.errorText ?? "Local publisher could not read comments",
          errorCode: "PLATFORM_UNAVAILABLE",
          retryable: true,
        },
        options.signal,
      );
      return;
    }
    await options.client.completeTask(
      task.id,
      {
        outcome: "SUCCEEDED",
        commentResults: res.data.posts,
      },
      options.signal,
    );
  } finally {
    stopLease();
  }
}

async function handleReplyComment(
  task: ClaimedRunnerTask,
  options: PublisherBridgeOptions,
): Promise<void> {
  const stopLease = startLeaseRenewal(
    options.client,
    task.id,
    options.leaseRenewMs ?? 30_000,
    options.signal,
  );
  try {
    const postId = asString(task.payload.postId);
    const commentId = asString(task.payload.commentId);
    const content = typeof task.payload.content === "string" ? task.payload.content : "";
    const idempotencyKey = asString(task.payload.idempotencyKey) ?? `reply:${task.id}`;
    const postUrl = asString(task.payload.postUrl);
    const locale = asString(task.payload.locale) ?? "en-US";

    if (!postId || !commentId || !content.trim()) {
      await options.client.completeTask(
        task.id,
        {
          outcome: "FAILED",
          error: "Missing postId, commentId, or content for local reply task",
          errorCode: "PLATFORM_REJECTED",
          retryable: false,
        },
        options.signal,
      );
      return;
    }

    const res = await publisherRequest<{
      success?: boolean;
      outcome?: string;
      disposition?: string;
      post_id?: string | null;
      url?: string | null;
      error?: string | null;
      code?: string | null;
    }>(options, "POST", "/comments/reply", {
      headers: { "Idempotency-Key": idempotencyKey },
      body: {
        platform: task.platform,
        session: {
          accountRef: task.socialAccountId ?? task.profileRef,
          profileRef: task.profileRef,
          locale,
        },
        postId,
        ...(postUrl ? { postUrl } : {}),
        commentId,
        content,
        idempotency_key: idempotencyKey,
      },
      timeoutMs: 3 * 60_000,
      signal: options.signal,
    });

    if (!res.ok || !res.data) {
      await options.client.completeTask(
        task.id,
        {
          outcome: "UNKNOWN",
          error: res.errorText ?? "Local publisher did not confirm the reply outcome",
          errorCode: "PUBLISH_OUTCOME_UNKNOWN",
        },
        options.signal,
      );
      return;
    }

    const data = res.data;
    if (data.success && data.post_id) {
      await options.client.completeTask(
        task.id,
        {
          outcome: "SUCCEEDED",
          postId: data.post_id,
          url: data.url ?? null,
        },
        options.signal,
      );
      return;
    }
    if (data.outcome === "UNKNOWN") {
      await options.client.completeTask(
        task.id,
        {
          outcome: "UNKNOWN",
          error: data.error ?? "Reply outcome unknown on local runner",
          errorCode: data.code ?? "PUBLISH_OUTCOME_UNKNOWN",
        },
        options.signal,
      );
      return;
    }
    await options.client.completeTask(
      task.id,
      {
        outcome: "FAILED",
        error: data.error ?? "Reply failed on local runner",
        errorCode: data.code ?? "PLATFORM_UNAVAILABLE",
        retryable: data.disposition === "RETRYABLE",
      },
      options.signal,
    );
  } finally {
    stopLease();
  }
}

async function handleCollectMetrics(
  task: ClaimedRunnerTask,
  options: PublisherBridgeOptions,
): Promise<void> {
  const stopLease = startLeaseRenewal(
    options.client,
    task.id,
    options.leaseRenewMs ?? 30_000,
    options.signal,
  );
  try {
    const runId = asString(task.payload.runId) ?? task.id;
    const rawTargets = Array.isArray(task.payload.targets) ? task.payload.targets : [];
    const posts = rawTargets
      .filter(isRecord)
      .slice(0, 200)
      .flatMap((item) => {
        const id = asString(item.id) ?? asString(item.targetId);
        if (!id) return [];
        return [{
          targetId: id,
          externalId: asString(item.externalId) ?? null,
          externalUrl: asString(item.externalUrl) ?? null,
        }];
      });
    const includeFollowers = task.payload.includeFollowers !== false;
    const timeLimitMs =
      typeof task.payload.timeLimitMs === "number" && Number.isFinite(task.payload.timeLimitMs)
        ? Math.min(300_000, Math.max(1_000, Math.round(task.payload.timeLimitMs)))
        : 300_000;
    const startByEpochMs =
      typeof task.payload.startByEpochMs === "number" && Number.isFinite(task.payload.startByEpochMs) && task.payload.startByEpochMs >= 1
        ? Math.round(task.payload.startByEpochMs)
        : undefined;
    const expectedAccountId = asString(task.payload.expectedAccountId);
    const locale = asString(task.payload.locale) ?? "en-US";

    const res = await publisherRequest<Record<string, unknown>>(
      options,
      "POST",
      "/metrics/collect",
      {
        body: {
          runId,
          platform: task.platform,
          session: {
            accountRef: task.socialAccountId ?? task.profileRef,
            profileRef: task.profileRef,
            locale,
          },
          posts,
          includeFollowers,
          timeLimitMs,
          ...(startByEpochMs !== undefined ? { startByEpochMs } : {}),
          ...(expectedAccountId ? { expectedAccountId } : {}),
        },
        timeoutMs: timeLimitMs + 45_000,
        signal: options.signal,
      },
    );

    if (!res.ok || !res.data || !isRecord(res.data)) {
      await options.client.completeTask(
        task.id,
        {
          outcome: "FAILED",
          error: res.errorText ?? "Local publisher could not collect analytics",
          errorCode: "PLATFORM_UNAVAILABLE",
          retryable: true,
        },
        options.signal,
      );
      return;
    }

    const status = asString(res.data.status) ?? "FAILED";
    const outcome = status === "SUCCEEDED" || status === "PARTIAL" ? "SUCCEEDED" : "FAILED";
    await options.client.completeTask(
      task.id,
      {
        outcome,
        errorCode: asString(res.data.errorCode) ?? null,
        metricsResult: res.data,
      },
      options.signal,
    );
  } finally {
    stopLease();
  }
}

async function handleLocalWorkspaceRead(
  task: ClaimedRunnerTask,
  options: PublisherBridgeOptions,
): Promise<void> {
  const policy: LocalWorkspacePolicy = options.localPolicy ?? {
    enabled: true,
    rootMode: "HOME",
    homeDir: homedir(),
    runnerDataDirs: [options.mediaDir],
  };
  try {
    let result: Record<string, unknown>;
    if (task.kind === "LOCAL_LIST_DIR") {
      result = await localListDir(policy, task.payload);
    } else if (task.kind === "LOCAL_FIND_FILES") {
      result = await localFindFiles(policy, task.payload);
    } else if (task.kind === "LOCAL_READ_FILE") {
      result = await localReadFile(policy, task.payload);
    } else {
      result = await localInspectFile(policy, task.payload);
    }
    await options.client.completeTask(
      task.id,
      { outcome: "SUCCEEDED", workspaceResult: result },
      options.signal,
    );
  } catch (err) {
    const code = err instanceof LocalFsError ? err.code : "LOCAL_READ_FAILED";
    const msg = err instanceof Error ? err.message : "Could not read local computer path";
    await options.client.completeTask(
      task.id,
      { outcome: "FAILED", errorCode: code, error: msg, retryable: false },
      options.signal,
    );
  }
}

async function handleLocalStageMedia(
  task: ClaimedRunnerTask,
  options: PublisherBridgeOptions,
): Promise<void> {
  const policy: LocalWorkspacePolicy = options.localPolicy ?? {
    enabled: true,
    rootMode: "HOME",
    homeDir: homedir(),
    runnerDataDirs: [options.mediaDir],
  };
  const mode = task.payload.mode === "local_ref" ? "local_ref" : "cloud";
  try {
    const rawPath = asString(task.payload.path);
    const { canonical, relativePath } = await resolveSafePath(policy, rawPath);
    const inspected = await localInspectFile(policy, { path: canonical, includeSha256: true });
    const mime = typeof inspected.mime === "string" ? inspected.mime : guessMimeType(canonical);
    if (!mime.startsWith("image/") && !mime.startsWith("video/")) {
      throw new LocalFsError("LOCAL_UNSUPPORTED_MEDIA", `Unsupported media type (${mime}) for ${relativePath}`);
    }
    const { sha256, size } = await computeFileSha256(canonical);
    const name = basename(canonical);
    const width = typeof inspected.width === "number" ? inspected.width : undefined;
    const height = typeof inspected.height === "number" ? inspected.height : undefined;
    const duration = typeof inspected.durationSeconds === "number" ? inspected.durationSeconds : undefined;

    let uploaded: Record<string, unknown>;
    if (mode === "local_ref") {
      let thumbnailBase64: string | undefined;
      let thumbnailMime: string | undefined;
      if (mime.startsWith("image/") && size <= 1_500_000) {
        const bytes = await readFile(canonical);
        thumbnailBase64 = bytes.toString("base64");
        if (mime === "image/jpeg" || mime === "image/png" || mime === "image/webp") {
          thumbnailMime = mime;
        }
      }
      uploaded = await options.client.uploadStagedMediaRef(
        task.id,
        {
          mode: "local_ref",
          mime,
          localFilePath: canonical,
          localFileSha256: sha256,
          localFileSize: size,
          ...(width ? { width } : {}),
          ...(height ? { height } : {}),
          ...(duration !== undefined ? { duration } : {}),
          ...(thumbnailBase64 ? { thumbnailBase64 } : {}),
          ...(thumbnailMime ? { thumbnailMime } : {}),
        },
        options.signal,
      );
    } else {
      const bytes = new Uint8Array(await readFile(canonical));
      uploaded = await options.client.uploadStagedMediaCloud(
        task.id,
        { filename: name, mime, sha256, bytes, width, height, duration },
        options.signal,
      );
    }

    await options.client.completeTask(
      task.id,
      {
        outcome: "SUCCEEDED",
        workspaceResult: {
          ...uploaded,
          relativePath,
          name,
        },
      },
      options.signal,
    );
  } catch (err) {
    const code = err instanceof LocalFsError ? err.code : "LOCAL_STAGE_FAILED";
    const msg = err instanceof Error ? err.message : "Could not stage local media";
    await options.client.completeTask(
      task.id,
      { outcome: "FAILED", errorCode: code, error: msg, retryable: false },
      options.signal,
    );
  }
}

export async function executeRunnerTask(
  task: ClaimedRunnerTask,
  options: PublisherBridgeOptions,
): Promise<void> {
  options.log?.(`[runner] claimed ${task.kind} task=${task.id} platform=${task.platform}`);
  switch (task.kind) {
    case "DELETE_PROFILE":
      return handleDeleteProfile(task, options);
    case "HEALTH_CHECK":
      return handleHealthCheck(task, options);
    case "WARMUP":
      return handleWarmup(task, options);
    case "PUBLISH":
      return handlePublish(task, options);
    case "LOGIN_SESSION":
      return handleLoginSession(task, options);
    case "FETCH_COMMENTS":
      return handleFetchComments(task, options);
    case "REPLY_COMMENT":
      return handleReplyComment(task, options);
    case "COLLECT_METRICS":
      return handleCollectMetrics(task, options);
    case "LOCAL_LIST_DIR":
    case "LOCAL_FIND_FILES":
    case "LOCAL_READ_FILE":
    case "LOCAL_INSPECT_FILE":
      return handleLocalWorkspaceRead(task, options);
    case "LOCAL_STAGE_MEDIA":
      return handleLocalStageMedia(task, options);
  }
}
