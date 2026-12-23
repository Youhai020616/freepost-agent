import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { inlineMediaIds, rewriteImages } from "../src/article-images.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aNHsAAAAASUVORK5CYII=", "base64");
const mediaId = (n: number) => `c${String(n).padStart(24, "0")}`;
let home: string;
let folder: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "freepost-article-"));
  folder = join(home, "notes");
  await mkdir(join(folder, "img"), { recursive: true });
  vi.stubEnv("HOME", home);
  vi.stubEnv("FREEPOST_API_URL", "https://freepost.test");
  vi.stubEnv("FREEPOST_API_KEY", "fp_fixture_key");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(home, { recursive: true, force: true });
});

function server(post?: Record<string, unknown>) {
  const uploads: string[] = [];
  const stored = new Set<string>();
  const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(String(input));
    const file = /^\/api\/v1\/media\/(\w+)\/file$/.exec(url.pathname)?.[1];
    if (file) return new Response(null, stored.has(file) ? { status: 206, headers: { "Content-Type": "image/png" } } : { status: 404 });
    if (url.pathname === "/api/v1/media") {
      uploads.push(((init?.body as FormData).get("file") as File).name);
      stored.add(mediaId(uploads.length));
      return Response.json({ data: { id: mediaId(uploads.length), mime: "image/png" } }, { status: 201 });
    }
    const rpc = JSON.parse(String(init?.body));
    const respond = (result: unknown) => Response.json({ jsonrpc: "2.0", id: rpc.id, result });
    if (rpc.method === "initialize") return respond({ protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1.0.0" } });
    if (rpc.method !== "tools/call") return new Response(null, { status: 202 });
    calls.push(rpc.params);
    return respond({ content: [], structuredContent: { data: rpc.params.name === "posts_get" ? post : { id: "post" } } });
  }));
  return { uploads, stored, calls };
}

async function cli(...args: string[]) {
  const { argv, exitCode } = process;
  vi.spyOn(console, "log").mockImplementation(() => {});
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    process.argv = ["node", "freepost", ...args];
    process.exitCode = undefined;
    vi.resetModules();
    await import("../src/cli.js");
    return { exitCode: process.exitCode, stderr: stderr.mock.calls.flat().join("\n") };
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
    vi.restoreAllMocks();
  }
}

it("finds every way an article points at an image, and nothing inside code", () => {
  const source = [
    "![a](./a.png) ![b](<my pic.png> \"title\") ![c](image (1).png)",
    "![d][ref] and [a link][doc]", "", "[ref]: img/d.png", "[doc]: guide.pdf",
    "<img alt=\"e\" src=\"e.png\"> `![no](no.png)`", "```md", "![no](no.png)", "[ref]: no.png", "```",
    "![web](https://example.com/x.png) ![own](media:0)",
  ].join("\n");
  const seen: string[] = [];
  expect(rewriteImages(source, "markdown", value => { seen.push(value); return undefined; })).toBe(source);
  expect(seen).toEqual(["./a.png", "my pic.png", "image (1).png", "img/d.png", "e.png", "https://example.com/x.png", "media:0"]);
  const changed = rewriteImages(source, "markdown", value => /^(https|media)/.test(value) ? undefined : "X");
  expect(changed.split("\n").slice(0, 6)).toEqual([
    "![a](X) ![b](X \"title\") ![c](X)", "![d][ref] and [a link][doc]", "", "[ref]: X", "[doc]: guide.pdf",
    "<img alt=\"e\" src=\"X\"> `![no](no.png)`",
  ]);
  expect(changed).toContain("![no](no.png)\n[ref]: no.png");
  expect(rewriteImages("<p><img src='a.png'/></p>", "html", () => "X")).toBe("<p><img src=\"X\"/></p>");
  expect(inlineMediaIds("![](media:1) ![](freepost-media://c9)", "markdown", ["c1", "c2"])).toEqual({ ids: new Set(["c2", "c9"]), byIndex: true });
});

it("uploads an article's local images once and attaches them in order", async () => {
  await writeFile(join(folder, "img", "图 1.png"), PNG);
  await writeFile(join(folder, "b.png"), Buffer.concat([PNG, Buffer.from("b")]));
  const path = join(folder, "article.md");
  await writeFile(path, "# 标题\n\n![一](img/%E5%9B%BE%201.png)\n\n![二](b.png)\n\n![又一](<./img/图 1.png>)\n");
  const { uploads, stored, calls } = server();

  const checked = await cli("validate", "--content-file", path, "--platform", "zhihu");
  expect(checked.exitCode, checked.stderr).toBeUndefined();
  expect(uploads).toEqual(["图 1.png", "b.png"]);
  const content = `# 标题\n\n![一](freepost-media://${mediaId(1)})\n\n![二](freepost-media://${mediaId(2)})\n\n![又一](freepost-media://${mediaId(1)})\n`;
  expect(calls.at(-1)?.arguments).toMatchObject({ content, mediaIds: [mediaId(1), mediaId(2)] });

  // Saving what was just checked sends the same request and stores nothing twice.
  const saved = await cli("draft", "--content-file", path, "--media", mediaId(9), "--idempotency-key", "k");
  expect(saved.stderr).not.toContain("Uploaded");
  expect(calls.at(-1)?.arguments).toMatchObject({ content, mediaIds: [mediaId(9), mediaId(1), mediaId(2)] });
  expect(uploads).toHaveLength(2);
  expect(await readFile(join(home, ".config", "freepost", "uploaded-images.json"), "utf8")).not.toContain("fp_fixture_key");

  // An image deleted from Freepost since is uploaded again.
  stored.delete(mediaId(2));
  await cli("draft", "--content-file", path, "--idempotency-key", "k2");
  expect(uploads).toEqual(["图 1.png", "b.png", "b.png"]);
  expect(calls.at(-1)?.arguments.mediaIds).toEqual([mediaId(1), mediaId(3)]);
});

it("checks every image before uploading any", async () => {
  await writeFile(join(folder, "a.png"), PNG);
  await writeFile(join(folder, "notes.png"), "a secret, not a picture");
  const path = join(folder, "article.md");
  const { uploads, calls } = server();
  await writeFile(path, "![a](a.png) ![b](gone.png) ![c](also-gone.png)");
  expect(await cli("draft", "--content-file", path)).toMatchObject({
    exitCode: 1, stderr: expect.stringContaining("Could not find 2 images used in article.md: gone.png, also-gone.png."),
  });
  await writeFile(path, "![a](a.png) ![b](notes.png)");
  expect(await cli("draft", "--content-file", path)).toMatchObject({
    exitCode: 1, stderr: expect.stringContaining("notes.png needs a local JPEG, PNG, GIF or WebP image."),
  });
  expect(uploads).toEqual([]);
  expect(calls).toEqual([]);
});

it("replaces an updated article's old images and keeps its other attachments", async () => {
  await writeFile(join(folder, "new.png"), PNG);
  const path = join(folder, "article.md");
  await writeFile(path, `![新](new.png) ![留](freepost-media://${mediaId(52)})`);
  const { calls } = server({
    content: `![旧](freepost-media://${mediaId(51)}) ![留](freepost-media://${mediaId(52)})`,
    contentFormat: "markdown",
    media: [{ id: mediaId(53), position: 2 }, { id: mediaId(51), position: 0 }, { id: mediaId(52), position: 1 }],
  });
  const result = await cli("update", "post", "--content-file", path);
  expect(result.exitCode, result.stderr).toBeUndefined();
  expect(calls.map(call => call.name)).toEqual(["posts_get", "posts_update"]);
  expect(calls[1].arguments).toMatchObject({ id: "post", mediaIds: [mediaId(52), mediaId(53), mediaId(1)] });
});

it("does not pick up pictures from the rest of the computer", async () => {
  await writeFile(join(home, "private.png"), PNG);
  await writeFile(join(folder, "own.png"), PNG);
  await symlink(join(home, "private.png"), join(folder, "link.png"));
  const path = join(folder, "article.md");
  for (const source of ["../private.png", join(home, "private.png"), pathToFileURL(join(home, "private.png")).href, "link.png", "img/../../private.png"]) {
    await writeFile(path, `![mine](own.png)\n\n![theirs](<${source}>)\n`);
    const { uploads, calls } = server();
    const refused = await cli("draft", "--content-file", path, "--idempotency-key", "k");
    expect(refused.exitCode, source).toBe(1);
    expect(refused.stderr).toContain("outside the article's folder");
    expect(refused.stderr).toContain("--images-from");
    expect(uploads).toEqual([]);
    expect(calls).toEqual([]);
  }
});

it("takes pictures from the folder the user names", async () => {
  await mkdir(join(home, "assets"));
  await writeFile(join(home, "assets", "a.png"), PNG);
  const path = join(folder, "article.md");
  await writeFile(path, "![a](../assets/a.png)\n");
  const { uploads } = server();
  const other = await cli("validate", "--content-file", path, "--images-from", join(folder, "img"), "--platform", "zhihu");
  expect(other.stderr).toContain("outside");
  expect(uploads).toEqual([]);
  const allowed = await cli("validate", "--content-file", path, "--images-from", home, "--platform", "zhihu");
  expect(allowed.exitCode, allowed.stderr).toBeUndefined();
  expect(uploads).toEqual(["a.png"]);
  expect((await cli("validate", "--content-file", path, "--images-from", join(home, "missing"), "--platform", "zhihu")).stderr).toContain("needs a folder");
});
