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

async function runDraft(input: Record<string, unknown>, ...flags: string[]) {
  const argv = process.argv;
  const previousExitCode = process.exitCode;
  const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    process.argv = ["node", "freepost", "draft", JSON.stringify(input), ...flags];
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
