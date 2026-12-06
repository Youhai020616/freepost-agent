import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const videoId = `c${"v".repeat(24)}`;
const coverId = `c${"c".repeat(24)}`;
const key = "fp_fixture_key";
const draft = {
  platform: "xiaohongshu",
  content: "One video",
  mediaIds: [videoId],
  idempotencyKey: "draft-intent",
};

beforeEach(() => {
  vi.stubEnv("FREEPOST_API_URL", "https://freepost.test");
  vi.stubEnv("FREEPOST_API_KEY", key);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function mockFetch({ mime = "video/mp4", platform = draft.platform } = {}) {
  const tools: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://freepost.test");
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${key}`);
    if (url.pathname === `/api/v1/media/${videoId}/file`) {
      expect(new Headers(init?.headers).get("Range")).toBe("bytes=0-0");
      return new Response(null, { status: 206, headers: { "Content-Type": mime } });
    }
    if (url.pathname === "/api/v1/media") {
      expect(init?.method).toBe("POST");
      expect((init?.body as FormData).get("file")).toMatchObject({ name: "cover.png" });
      expect((init?.body as FormData).get("poster")).toBeNull();
      return Response.json({ data: { id: coverId, mime: "image/png" } }, { status: 201 });
    }
    expect(url.pathname).toBe("/api/mcp");
    expect(init?.method).toBe("POST");
    const rpc = JSON.parse(String(init?.body));
    const respond = (result: unknown) => Response.json({ jsonrpc: "2.0", id: rpc.id, result });
    switch (rpc.method) {
      case "initialize":
        return respond({ protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1.0.0" } });
      case "notifications/initialized":
        return new Response(null, { status: 202 });
      case "tools/call":
        tools.push(rpc.params);
        return respond({
          content: [],
          structuredContent: rpc.params.name === "platforms_rules" ? { data: [{ platform }] } : { data: { id: "draft" } },
        });
      default:
        throw new Error(`Unexpected MCP method ${rpc.method}`);
    }
  });
  vi.stubGlobal("fetch", fetch);
  return { fetch, tools };
}

async function runCli(...argvArgs: string[]) {
  const argv = process.argv;
  const previousExitCode = process.exitCode;
  const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    process.argv = ["node", "freepost", ...argvArgs];
    process.exitCode = undefined;
    vi.resetModules();
    await import("../src/cli.js");
    return { exitCode: process.exitCode, stdout: stdout.mock.calls.flat().join("\n"), stderr: stderr.mock.calls.flat().join("\n") };
  } finally {
    process.argv = argv;
    process.exitCode = previousExitCode;
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

async function runDraft(input: Record<string, unknown>, ...flags: string[]) {
  return runCli("draft", JSON.stringify(input), ...flags);
}

it("uploads the cover for a selected account and reuses the same cover ID in a create retry", async () => {
  const root = await mkdtemp(join(tmpdir(), "freepost-cli-cover-"));
  try {
    const path = join(root, "cover.png");
    await writeFile(path, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aNHsAAAAASUVORK5CYII=", "base64"));
    const { fetch, tools } = mockFetch({ platform: "tencent" });
    const input = { content: draft.content, mediaIds: draft.mediaIds, idempotencyKey: draft.idempotencyKey, targetAccounts: ["account-id"] };
    const result = await runDraft(input, "--cover", path);
    expect(result.exitCode, result.stderr).toBeUndefined();
    expect(JSON.parse(result.stdout)).toEqual({ data: { id: "draft" } });
    expect(result.stderr).toContain(`--cover-media-id ${coverId}`);
    const create = {
      name: "posts_create", arguments: { ...input, targetSettings: { coverMediaId: coverId } },
    };
    expect(tools).toEqual([{ name: "platforms_rules", arguments: { accountId: "account-id" } }, create]);
    await expect(runDraft(input, "--cover-media-id", coverId)).resolves.toMatchObject({ stderr: "" });
    expect(tools).toEqual([{ name: "platforms_rules", arguments: { accountId: "account-id" } }, create, create]);
    expect(fetch.mock.calls.filter(([url]) => new URL(String(url)).pathname === "/api/v1/media")).toHaveLength(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("passes through the cover ID from draft JSON", async () => {
  const { tools } = mockFetch();
  const input = { ...draft, targetSettings: { coverMediaId: coverId } };
  expect((await runDraft(input)).exitCode).toBeUndefined();
  expect(tools).toEqual([{ name: "posts_create", arguments: input }]);
});

it.each([
  { input: { ...draft, platform: "kuaishou" }, error: "requires a target that supports custom video covers" },
  { input: { ...draft, platform: undefined }, error: "requires a target that supports custom video covers" },
  { input: { ...draft, mediaIds: [] }, error: "requires exactly one video attachment" },
  { input: { ...draft, mediaIds: [videoId, "another-id"] }, error: "requires exactly one video attachment" },
  { input: { ...draft, idempotencyKey: undefined }, error: "requires a valid idempotencyKey" },
  { input: { ...draft, targetSettings: { coverMediaId: coverId } }, error: "Supply the cover once" },
])("refuses invalid --cover input before any requests ($error)", async ({ input, error }) => {
  const { fetch } = mockFetch();
  expect(await runDraft(input, "--cover", "cover.png")).toMatchObject({ exitCode: 1, stderr: expect.stringContaining(error) });
  expect(fetch).not.toHaveBeenCalled();
});

it("checks that a single attachment is a video before uploading the cover", async () => {
  const { fetch, tools } = mockFetch({ mime: "image/png" });
  expect(await runDraft(draft, "--cover", "cover.png")).toMatchObject({
    exitCode: 1, stderr: expect.stringContaining("requires exactly one video attachment"),
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(tools).toEqual([]);
});

it("forwards comments, analytics, and warm-up CLI subcommands to their MCP tools", async () => {
  const { tools } = mockFetch();
  const cases: Array<{ argv: string[]; expected: { name: string; arguments: Record<string, unknown> } }> = [
    {
      argv: ["comments", "--view", "escalated", "--platform", "xiaohongshu", "--account", "acc-1", "--cursor", "cur-1", "--limit", "15"],
      expected: { name: "comments_list", arguments: { view: "escalated", platform: "xiaohongshu", socialAccountId: "acc-1", cursor: "cur-1", limit: 15 } },
    },
    {
      argv: ["comments-refresh", "--account", "acc-1"],
      expected: { name: "comments_refresh", arguments: { socialAccountId: "acc-1" } },
    },
    {
      argv: ["comment-triage", "comment-1", "ESCALATED"],
      expected: { name: "comments_triage", arguments: { id: "comment-1", triage: "ESCALATED" } },
    },
    {
      argv: ["reply-draft", "comment-1", "@alice Thanks for asking!"],
      expected: { name: "comments_draftReply", arguments: { id: "comment-1", content: "@alice Thanks for asking!" } },
    },
    {
      argv: ["analytics", "--period", "30d", "--platform", "twitter", "--account", "acc-1", "--content-type", "video", "--view", "posts", "--page", "2"],
      expected: { name: "analytics_performance", arguments: { period: "30d", platform: "twitter", accountId: "acc-1", contentType: "video", view: "posts", page: 2 } },
    },
    {
      argv: ["post-analytics", "target-1", "--period", "7d"],
      expected: { name: "analytics_postPerformance", arguments: { targetId: "target-1", period: "7d" } },
    },
    {
      argv: ["analytics-refresh", "acc-1"],
      expected: { name: "analytics_refresh", arguments: { accountId: "acc-1" } },
    },
    {
      argv: ["reports", "--period", "custom", "--start", "2026-11-01", "--end", "2026-11-30", "--account", "acc-1"],
      expected: { name: "analytics_reports", arguments: { period: "custom", start: "2026-11-01", end: "2026-11-30", accountId: "acc-1" } },
    },
    {
      argv: ["warmup", "acc-1"],
      expected: { name: "accounts_warmupGet", arguments: { id: "acc-1" } },
    },
    {
      argv: ["warmup-update", "acc-1", JSON.stringify({ enabled: true, preset: "GENTLE_7D" }), "--confirmed"],
      expected: { name: "accounts_warmupUpdate", arguments: { id: "acc-1", enabled: true, preset: "GENTLE_7D" } },
    },
    {
      argv: ["warmup-run", "acc-1", "--timezone", "Asia/Shanghai", "--confirmed"],
      expected: { name: "accounts_warmupRunNow", arguments: { id: "acc-1", timezone: "Asia/Shanghai" } },
    },
  ];

  for (const { argv, expected } of cases) {
    const result = await runCli(...argv);
    expect(result.exitCode, `${argv.join(" ")}: ${result.stderr}`).toBeUndefined();
    expect(tools.at(-1)).toEqual(expected);
  }
});

it("refuses warmup-update and warmup-run without --confirmed before making network calls", async () => {
  const { fetch, tools } = mockFetch();
  expect(await runCli("warmup-update", "acc-1", JSON.stringify({ enabled: true }))).toMatchObject({
    exitCode: 1,
    stderr: expect.stringContaining("Usage: freepost warmup-update"),
  });
  expect(await runCli("warmup-run", "acc-1")).toMatchObject({
    exitCode: 1,
    stderr: expect.stringContaining("Usage: freepost warmup-run"),
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(tools).toEqual([]);
});
