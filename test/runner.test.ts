import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { RunnerAuthError } from "../src/runner/client.js";
import { readSavedRunnerConfig, resolveRunnerConfig, runnerConfigPath } from "../src/runner/config.js";
import { checkRunnerStatus, runLocalRunnerDaemon } from "../src/runner/daemon.js";
import { checkPublisherHealth, publisherModeWarning } from "../src/runner/publisher-bridge.js";

interface HttpHarness {
  url: string;
  close: () => Promise<void>;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
): Promise<HttpHarness> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err: unknown) => {
      sendJson(res, 500, { error: { message: err instanceof Error ? err.message : "error" } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Failed to bind test HTTP server");
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

const cleanupDirs: string[] = [];
const cleanupServers: HttpHarness[] = [];

afterEach(async () => {
  while (cleanupServers.length > 0) {
    await cleanupServers.pop()?.close();
  }
  while (cleanupDirs.length > 0) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Local Runner CLI daemon & publisher bridge", () => {
  const RUNNER_TOKEN = "fplr_testtoken1234567890abcdef123456";
  const PUBLISHER_SECRET = "local-publisher-secret-at-least-32-chars!!";

  it("persists 0600 runner config and validates loopback publisher URLs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "freepost-runner-cfg-"));
    cleanupDirs.push(dir);

    await expect(
      resolveRunnerConfig({
        token: "bad_token",
        "data-dir": dir,
      }, {}),
    ).rejects.toThrow(/fplr_/);

    await expect(
      resolveRunnerConfig({
        token: RUNNER_TOKEN,
        "publisher-url": "https://evil.example.com",
        "publisher-secret": PUBLISHER_SECRET,
        "data-dir": dir,
      }, {}),
    ).rejects.toThrow(/loopback/i);

    const resolved = await resolveRunnerConfig(
      {
        token: RUNNER_TOKEN,
        url: "http://127.0.0.1:3000",
        "publisher-url": "http://127.0.0.1:8090",
        "publisher-secret": PUBLISHER_SECRET,
        "data-dir": dir,
        headless: true,
      },
      {},
      { requirePublisherSecret: true },
    );
    expect(resolved.headed).toBe(false);
    expect(resolved.appUrl).toBe("http://127.0.0.1:3000");
  });

  it("executes PUBLISH (with media download + cleanup), LOGIN_SESSION (with input & ack), HEALTH_CHECK, WARMUP, DELETE_PROFILE, and stops cleanly on 401 revoke", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "freepost-runner-e2e-"));
    cleanupDirs.push(rootDir);
    const dataDir = join(rootDir, "runner-data");
    const mediaDir = join(rootDir, "media");

    const cloudEvents: Array<{ type: string; taskId?: string; body?: unknown }> = [];
    const publisherEvents: Array<{ method: string; path: string; body?: unknown; headers?: Record<string, unknown> }> = [];
    let stagedBytesSeenByPublisher: Buffer | null = null;
    let loginPollCount = 0;
    let revokedAfterTasks = false;

    const taskQueue = [
      {
        id: "cmtaskpublish000000000001",
        kind: "PUBLISH",
        platform: "instagram",
        profileRef: "prof-ig-1",
        socialAccountId: "acct-ig-1",
        loginSessionId: null,
        payload: {
          content: "Posted from home Mac!",
          idempotencyKey: "idem-publish-1",
          locale: "en-US",
          media: [{ mediaId: "cmmedia000000000000000001", type: "image", mimeType: "image/jpeg", url: "" }],
        },
        leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
        deadlineAt: new Date(Date.now() + 600_000).toISOString(),
      },
      {
        id: "cmtasklogin00000000000002",
        kind: "LOGIN_SESSION",
        platform: "tiktok",
        profileRef: "cmlogin000000000000000002",
        socialAccountId: null,
        loginSessionId: "cmlogin000000000000000002",
        payload: {
          loginId: "cmlogin000000000000000002",
          locale: "en-US",
          ttlSeconds: 1800,
          accountRef: "cmlogin000000000000000002",
        },
        leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
        deadlineAt: new Date(Date.now() + 1800_000).toISOString(),
      },
      {
        id: "cmtaskhealth0000000000003",
        kind: "HEALTH_CHECK",
        platform: "instagram",
        profileRef: "prof-ig-1",
        socialAccountId: "acct-ig-1",
        loginSessionId: null,
        payload: { locale: "en-US", accountRef: "acct-ig-1" },
        leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
        deadlineAt: new Date(Date.now() + 180_000).toISOString(),
      },
      {
        id: "cmtaskwarmup0000000000004",
        kind: "WARMUP",
        platform: "instagram",
        profileRef: "prof-ig-1",
        socialAccountId: "acct-ig-1",
        loginSessionId: null,
        payload: { runId: "cmrun00000000000000000001", durationMinutes: 3, keywords: ["coffee"], locale: "en-US" },
        leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
        deadlineAt: new Date(Date.now() + 720_000).toISOString(),
      },
      {
        id: "cmtaskfetchcomments000006",
        kind: "FETCH_COMMENTS",
        platform: "instagram",
        profileRef: "prof-ig-1",
        socialAccountId: "acct-ig-1",
        loginSessionId: null,
        payload: { posts: [{ postId: "ig-post-999" }], maxPages: 2, locale: "en-US" },
        leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
        deadlineAt: new Date(Date.now() + 600_000).toISOString(),
      },
      {
        id: "cmtaskreplycomment0000007",
        kind: "REPLY_COMMENT",
        platform: "instagram",
        profileRef: "prof-ig-1",
        socialAccountId: "acct-ig-1",
        loginSessionId: null,
        payload: {
          commentReplyId: "reply-1",
          internalCommentId: "cm-1",
          postId: "ig-post-999",
          commentId: "ig-c-1",
          content: "Thanks!",
          idempotencyKey: "reply:reply-1",
          locale: "en-US",
        },
        leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
        deadlineAt: new Date(Date.now() + 600_000).toISOString(),
      },
      {
        id: "cmtaskmetrics000000000008",
        kind: "COLLECT_METRICS",
        platform: "instagram",
        profileRef: "prof-ig-1",
        socialAccountId: "acct-ig-1",
        loginSessionId: null,
        payload: {
          runId: "cmrunmetrics0000000000001",
          targets: [{ id: "target-ig-1", externalId: "ig-post-999", externalUrl: "https://instagram.com/p/999", early: true }],
          includeFollowers: true,
          timeLimitMs: 120_000,
          locale: "en-US",
        },
        leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
        deadlineAt: new Date(Date.now() + 600_000).toISOString(),
      },
      {
        id: "cmtaskdelete0000000000005",
        kind: "DELETE_PROFILE",
        platform: "instagram",
        profileRef: "prof-ig-1",
        socialAccountId: null,
        loginSessionId: null,
        payload: {},
        leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
        deadlineAt: new Date(Date.now() + 3600_000).toISOString(),
      },
    ];

    let pendingLoginCommands = [
      { id: "cmcmd00000000000000000001", action: "input", payload: { type: "click", x: 120, y: 240 } },
      { id: "cmcmd00000000000000000002", action: "extend", payload: {} },
    ];

    const cloudServer = await startServer(async (req, res) => {
      if (req.headers.authorization !== `Bearer ${RUNNER_TOKEN}` || revokedAfterTasks) {
        return sendJson(res, 401, { error: { message: "Runner revoked" } });
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/api/runner/heartbeat") {
        const body = await readJsonBody(req);
        cloudEvents.push({ type: "heartbeat", body });
        return sendJson(res, 200, {
          data: {
            runnerNodeId: "cmrunner00000000000000001",
            name: "Studio Mac",
            lastHeartbeatAt: new Date().toISOString(),
            online: true,
            serverTime: new Date().toISOString(),
          },
        });
      }
      if (req.method === "POST" && url.pathname === "/api/runner/poll") {
        const nextTask = taskQueue.shift() ?? null;
        if (!nextTask) {
          revokedAfterTasks = true;
          return sendJson(res, 401, { error: { message: "Runner revoked after test queue drained" } });
        }
        cloudEvents.push({ type: "poll", taskId: nextTask.id });
        return sendJson(res, 200, { data: { task: nextTask } });
      }
      const mediaMatch = /^\/api\/runner\/tasks\/([^/]+)\/media\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && mediaMatch) {
        cloudEvents.push({ type: "media", taskId: mediaMatch[1] });
        const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03]);
        res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": jpeg.byteLength });
        res.end(jpeg);
        return;
      }
      const syncMatch = /^\/api\/runner\/tasks\/([^/]+)\/sync$/.exec(url.pathname);
      if (req.method === "POST" && syncMatch) {
        const body = await readJsonBody(req);
        cloudEvents.push({ type: "sync", taskId: syncMatch[1], body });
        const acked = new Set(Array.isArray(body.ackCommandIds) ? (body.ackCommandIds as string[]) : []);
        pendingLoginCommands = pendingLoginCommands.filter((c) => !acked.has(c.id));
        const commands = syncMatch[1] === "cmtasklogin00000000000002" ? [...pendingLoginCommands] : [];
        return sendJson(res, 200, {
          data: {
            cancelled: false,
            leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
            commands,
          },
        });
      }
      const completeMatch = /^\/api\/runner\/tasks\/([^/]+)\/complete$/.exec(url.pathname);
      if (req.method === "POST" && completeMatch) {
        const body = await readJsonBody(req);
        cloudEvents.push({ type: "complete", taskId: completeMatch[1], body });
        return sendJson(res, 200, { data: { id: completeMatch[1], status: "SUCCEEDED" } });
      }
      sendJson(res, 404, { error: { message: `Unhandled ${req.method} ${url.pathname}` } });
    });
    cleanupServers.push(cloudServer);

    const publisherServer = await startServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        return sendJson(res, 200, { status: "healthy", platforms: 15 });
      }
      if (req.headers.authorization !== `Bearer ${PUBLISHER_SECRET}`) {
        return sendJson(res, 401, { detail: "Invalid publisher secret" });
      }
      const body = req.method === "POST" ? await readJsonBody(req) : undefined;
      publisherEvents.push({
        method: req.method ?? "GET",
        path: url.pathname + url.search,
        body,
        headers: { "idempotency-key": req.headers["idempotency-key"] },
      });

      if (req.method === "POST" && url.pathname === "/publish") {
        const media = (body?.media as Array<{ storageKey?: string }> | undefined) ?? [];
        expect(media).toHaveLength(1);
        const key = media[0]?.storageKey ?? "";
        expect(key).toMatch(/^localrunner\/[0-9a-f-]{36}$/);
        stagedBytesSeenByPublisher = await readFile(join(mediaDir, key));
        return sendJson(res, 200, {
          success: true,
          outcome: "SUCCEEDED",
          post_id: "ig-post-999",
          url: "https://instagram.com/p/999",
        });
      }
      if (req.method === "POST" && url.pathname === "/login") {
        expect(body?.headed).toBe(true);
        return sendJson(res, 200, {
          loginId: body?.loginId,
          platform: "tiktok",
          state: "awaiting_user",
          method: "form",
          headed: true,
          frameVersion: 0,
        });
      }
      if (req.method === "GET" && url.pathname === "/login/cmlogin000000000000000002") {
        loginPollCount += 1;
        if (loginPollCount === 1) {
          return sendJson(res, 200, {
            loginId: "cmlogin000000000000000002",
            platform: "tiktok",
            state: "awaiting_user",
            method: "form",
            headed: true,
            frameVersion: 1,
          });
        }
        return sendJson(res, 200, {
          loginId: "cmlogin000000000000000002",
          platform: "tiktok",
          state: "authenticated",
          method: "form",
          headed: true,
          identity: { userId: "tt-777", username: "homecreator" },
        });
      }
      if (req.method === "POST" && url.pathname.startsWith("/login/")) {
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === "POST" && url.pathname === "/validate") {
        return sendJson(res, 200, { valid: true, userId: "ig-1", username: "studio" });
      }
      if (req.method === "POST" && url.pathname === "/warmup/run") {
        return sendJson(res, 200, { status: "SUCCEEDED", pagesVisited: 6, durationSeconds: 180 });
      }
      if (req.method === "POST" && url.pathname === "/comments/fetch") {
        return sendJson(res, 200, {
          posts: [
            {
              postId: "ig-post-999",
              complete: true,
              comments: [{ id: "ig-c-1", content: "Love this!", createdAtMs: 1_700_000_000_000, isOwn: false }],
            },
          ],
        });
      }
      if (req.method === "POST" && url.pathname === "/comments/reply") {
        expect(req.headers["idempotency-key"]).toBe("reply:reply-1");
        return sendJson(res, 200, {
          success: true,
          outcome: "SUCCEEDED",
          post_id: "ig-reply-77",
        });
      }
      if (req.method === "POST" && url.pathname === "/metrics/collect") {
        expect(body?.runId).toBe("cmrunmetrics0000000000001");
        expect(body?.posts).toEqual([
          { targetId: "target-ig-1", externalId: "ig-post-999", externalUrl: "https://instagram.com/p/999" },
        ]);
        return sendJson(res, 200, {
          status: "SUCCEEDED",
          browserExited: true,
          durationMs: 4200,
          errorCode: null,
          attemptedTargetIds: ["target-ig-1"],
          items: [
            {
              targetId: "target-ig-1",
              externalId: "ig-post-999",
              externalUrl: "https://instagram.com/p/999",
              source: "DOM",
              collectorVersion: "instagram-v1",
              views: 2500,
              impressions: null,
              reach: null,
              likes: 110,
              comments: 12,
              saves: 20,
              shares: 5,
              clicks: null,
              watchTimeSeconds: null,
              avgWatchSeconds: null,
              platformExtra: null,
              missingReasons: {},
            },
          ],
          followers: { followers: 5100, delta: 15, missingReasons: {} },
          missingReasons: {},
        });
      }
      if (req.method === "DELETE" && url.pathname === "/profiles/prof-ig-1") {
        return sendJson(res, 200, { deleted: true });
      }
      sendJson(res, 404, { detail: `Unhandled ${req.method} ${url.pathname}` });
    });
    cleanupServers.push(publisherServer);

    const config = {
      token: RUNNER_TOKEN,
      appUrl: cloudServer.url,
      publisherUrl: publisherServer.url,
      publisherSecret: PUBLISHER_SECRET,
      dataDir,
      mediaDir,
      headed: true,
    };

    // Status command check before daemon runs.
    const status = await checkRunnerStatus({ config });
    expect(status.cloud.reachable).toBe(true);
    expect(status.cloud.name).toBe("Studio Mac");
    expect(status.publisher.healthy).toBe(true);
    expect(status.publisher.platforms).toBe(15);

    // Run daemon until mock cloud revokes the runner after draining all 5 tasks.
    const logs: string[] = [];
    await expect(
      runLocalRunnerDaemon({
        config,
        pollMs: 200,
        loginPollMs: 10,
        leaseRenewMs: 60_000,
        log: (line) => logs.push(line),
      }),
    ).rejects.toThrow(RunnerAuthError);

    // Verify saved config file exists with 0600 permissions and no secret leaked in logs.
    const saved = await readSavedRunnerConfig(dataDir);
    expect(saved?.token).toBe(RUNNER_TOKEN);
    if (process.platform !== "win32") {
      const mode = (await stat(runnerConfigPath(dataDir))).mode & 0o777;
      expect(mode).toBe(0o600);
    }
    for (const line of logs) {
      expect(line).not.toContain(RUNNER_TOKEN);
      expect(line).not.toContain(PUBLISHER_SECRET);
    }

    // Verify media bytes reached local publisher and temp file was cleaned up afterwards.
    expect(stagedBytesSeenByPublisher).toEqual(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03]));
    const leftoverFiles = await readdir(join(mediaDir, "localrunner"));
    expect(leftoverFiles).toEqual([]);

    // Verify all 5 task completions reported exact domain receipts.
    const completions = new Map(
      cloudEvents
        .filter((e) => e.type === "complete")
        .map((e) => [e.taskId, e.body as Record<string, unknown>]),
    );
    expect(completions.get("cmtaskpublish000000000001")).toMatchObject({
      outcome: "SUCCEEDED",
      postId: "ig-post-999",
      url: "https://instagram.com/p/999",
    });
    expect(completions.get("cmtasklogin00000000000002")).toMatchObject({
      outcome: "SUCCEEDED",
      identity: { userId: "tt-777", username: "homecreator" },
    });
    expect(completions.get("cmtaskhealth0000000000003")).toMatchObject({
      outcome: "SUCCEEDED",
      healthOutcome: "valid",
    });
    expect(completions.get("cmtaskwarmup0000000000004")).toMatchObject({
      outcome: "SUCCEEDED",
      pagesVisited: 6,
      durationSeconds: 180,
      riskSignal: false,
    });
    expect(completions.get("cmtaskfetchcomments000006")).toMatchObject({
      outcome: "SUCCEEDED",
      commentResults: [
        expect.objectContaining({
          postId: "ig-post-999",
          complete: true,
        }),
      ],
    });
    expect(completions.get("cmtaskreplycomment0000007")).toMatchObject({
      outcome: "SUCCEEDED",
      postId: "ig-reply-77",
    });
    expect(completions.get("cmtaskmetrics000000000008")).toMatchObject({
      outcome: "SUCCEEDED",
      metricsResult: {
        status: "SUCCEEDED",
        browserExited: true,
        followers: { followers: 5100, delta: 15 },
      },
    });
    expect(completions.get("cmtaskdelete0000000000005")).toMatchObject({
      outcome: "SUCCEEDED",
    });

    // Verify login commands (input + extend) were forwarded to local publisher and acked back to cloud.
    expect(publisherEvents.some((e) => e.method === "POST" && e.path === "/login/cmlogin000000000000000002/input")).toBe(true);
    expect(publisherEvents.some((e) => e.method === "POST" && e.path === "/login/cmlogin000000000000000002/extend")).toBe(true);
    expect(publisherEvents.some((e) => e.method === "POST" && e.path === "/login/cmlogin000000000000000002/complete")).toBe(true);
    expect(pendingLoginCommands).toEqual([]);
  });

  it("reports the publisher's egress mode and warns when a runner's publisher is still in cloud mode", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "freepost-runner-mode-"));
    cleanupDirs.push(rootDir);

    let localRunner: boolean | undefined = false;
    const publisherServer = await startServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        return sendJson(res, 200, {
          status: "healthy",
          platforms: 20,
          ...(localRunner === undefined ? {} : { localRunner }),
        });
      }
      sendJson(res, 404, { detail: "unhandled" });
    });
    cleanupServers.push(publisherServer);
    // The cloud rejects the token at the first heartbeat, which ends the daemon
    // right after it has inspected the publisher.
    const cloudServer = await startServer((_req, res) => {
      sendJson(res, 401, { error: { message: "Runner token revoked" } });
    });
    cleanupServers.push(cloudServer);

    const config = {
      token: RUNNER_TOKEN,
      appUrl: cloudServer.url,
      publisherUrl: publisherServer.url,
      publisherSecret: PUBLISHER_SECRET,
      dataDir: join(rootDir, "runner-data"),
      mediaDir: join(rootDir, "media"),
      headed: true,
    };
    const startupLogs = async () => {
      const logs: string[] = [];
      await expect(
        runLocalRunnerDaemon({
          config,
          persistConfig: false,
          signal: new AbortController().signal,
          log: (line) => logs.push(line),
        }),
      ).rejects.toThrow(RunnerAuthError);
      return logs;
    };

    // Cloud mode: stated by `runner status` and warned about once at start.
    expect(await checkPublisherHealth(publisherServer.url)).toEqual({ healthy: true, platforms: 20, localRunner: false });
    expect((await checkRunnerStatus({ config })).publisher.localRunner).toBe(false);
    const cloudModeLogs = await startupLogs();
    expect(cloudModeLogs.filter((line) => line.includes("PUBLISHER_LOCAL_RUNNER=1"))).toHaveLength(1);
    expect(cloudModeLogs.join("\n")).toContain("Fake-IP");

    // Local-runner mode, and an older publisher that does not report its mode: no warning.
    for (const mode of [true, undefined]) {
      localRunner = mode;
      expect(publisherModeWarning(await checkPublisherHealth(publisherServer.url))).toBeNull();
      expect((await startupLogs()).join("\n")).not.toContain("PUBLISHER_LOCAL_RUNNER");
    }
    expect(publisherModeWarning({ healthy: false, localRunner: false, error: "down" })).toBeNull();
  });
});
