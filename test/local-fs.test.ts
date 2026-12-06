import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  computeFileSha256,
  LocalFsError,
  localFindFiles,
  localInspectFile,
  localListDir,
  localReadFile,
  resolveSafePath,
  verifyStagedLocalMediaFile,
  type LocalWorkspacePolicy,
} from "../src/runner/local-fs.js";
import { executeRunnerTask } from "../src/runner/publisher-bridge.js";
import type { LocalRunnerClient, RunnerCompletePayload } from "../src/runner/client.js";

describe("local-fs read-only sandbox (Step 4 CLI parity)", () => {
  let root: string;
  let fakeHome: string;
  let outsideDir: string;
  let runnerDataDir: string;
  let policy: LocalWorkspacePolicy;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "freepost-local-fs-"));
    fakeHome = join(root, "home");
    outsideDir = join(root, "outside");
    runnerDataDir = join(fakeHome, ".freepost-custom-runner");
    await mkdir(join(fakeHome, "Desktop", "clips"), { recursive: true });
    await mkdir(join(fakeHome, ".ssh"), { recursive: true });
    await mkdir(join(fakeHome, "Library", "Keychains"), { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await mkdir(runnerDataDir, { recursive: true });

    await writeFile(join(fakeHome, "Desktop", "brief.md"), "# Launch brief\nHello world!\n");
    await writeFile(join(fakeHome, "Desktop", ".env"), "SECRET_KEY=123\n");
    await writeFile(join(fakeHome, "Desktop", ".env.example"), "API_URL=https://example.com\n");
    await writeFile(join(fakeHome, "Desktop", "my_token_prod.txt"), "tok_live_abc\n");
    await writeFile(join(fakeHome, "Desktop", "cert.pem"), "-----BEGIN KEY-----\n");
    await writeFile(join(fakeHome, "Desktop", "clips", "demo.mp4"), Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]));
    await writeFile(join(fakeHome, ".ssh", "id_rsa"), "PRIVATE KEY");
    await writeFile(join(fakeHome, "Library", "Keychains", "login.keychain-db"), "KEYCHAIN");
    await writeFile(join(runnerDataDir, "config.json"), '{"token":"fplr_secret"}');
    await writeFile(join(outsideDir, "secret.txt"), "outside");
    await symlink(join(outsideDir, "secret.txt"), join(fakeHome, "Desktop", "escape-link.txt"));

    policy = {
      enabled: true,
      rootMode: "HOME",
      homeDir: fakeHome,
      runnerDataDirs: [runnerDataDir],
    };
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("blocks traversal, symlink escape, disabled toggle, and hard-denied credential paths", async () => {
    await expect(resolveSafePath({ ...policy, enabled: false }, "~/Desktop/brief.md"))
      .rejects.toMatchObject({ code: "LOCAL_WORKSPACE_DISABLED" });

    await expect(resolveSafePath(policy, "../outside/secret.txt"))
      .rejects.toMatchObject({ code: "LOCAL_PATH_OUTSIDE_ROOT" });

    await expect(resolveSafePath(policy, "~/Desktop/escape-link.txt"))
      .rejects.toMatchObject({ code: "LOCAL_PATH_OUTSIDE_ROOT" });

    for (const denied of [
      "~/.ssh/id_rsa",
      "~/Library/Keychains/login.keychain-db",
      "~/Desktop/.env",
      "~/Desktop/my_token_prod.txt",
      "~/Desktop/cert.pem",
      "~/.freepost-custom-runner/config.json",
    ]) {
      await expect(resolveSafePath(policy, denied)).rejects.toBeInstanceOf(LocalFsError);
      await expect(resolveSafePath(policy, denied)).rejects.toMatchObject({ code: "LOCAL_PATH_DENIED" });
    }

    // .env.example template is allowed
    const allowed = await resolveSafePath(policy, "~/Desktop/.env.example");
    expect(allowed.relativePath).toBe("~/Desktop/.env.example");
  });

  it("lists, finds, reads text with truncation, rejects binary reads, and inspects with SHA-256", async () => {
    const listing = await localListDir(policy, { path: "~/Desktop", includeHidden: true });
    const names = (listing.entries as Array<{ name: string }>).map((e) => e.name);
    expect(names).toContain("brief.md");
    expect(names).toContain(".env.example");
    expect(names).not.toContain(".env");
    expect(names).not.toContain("my_token_prod.txt");
    expect(names).not.toContain("cert.pem");
    expect(names).not.toContain("escape-link.txt");

    const found = await localFindFiles(policy, { root: "~", extensions: ["mp4"] });
    expect(found.count).toBe(1);
    expect((found.matches as Array<{ relativePath: string }>)[0]?.relativePath).toBe("~/Desktop/clips/demo.mp4");

    const readRes = await localReadFile(policy, { path: "~/Desktop/brief.md" });
    expect(readRes.content).toContain("# Launch brief");
    expect(readRes.truncated).toBe(false);

    await expect(localReadFile(policy, { path: "~/Desktop/clips/demo.mp4" }))
      .rejects.toMatchObject({ code: "LOCAL_BINARY_FILE" });

    const inspected = await localInspectFile(policy, { path: "~/Desktop/clips/demo.mp4" });
    const directHash = await computeFileSha256(join(fakeHome, "Desktop", "clips", "demo.mp4"));
    expect(inspected.mime).toBe("video/mp4");
    expect(inspected.sha256).toBe(directHash.sha256);
    expect(inspected.size).toBe(directHash.size);
  });

  it("publishes local_ref media with zero cloud downloads when SHA-256 matches, and blocks BEFORE publish on hash mismatch", async () => {
    const videoPath = join(fakeHome, "Desktop", "clips", "demo.mp4");
    const { sha256 } = await computeFileSha256(videoPath);

    // Direct verify succeeds
    expect(await verifyStagedLocalMediaFile(policy, videoPath, sha256)).toBeTruthy();

    let downloadCalls = 0;
    let publishCalls = 0;
    const completedPayloads: RunnerCompletePayload[] = [];
    const fakeClient = {
      syncTask: async () => ({ cancelled: false, leaseExpiresAt: null, commands: [] }),
      downloadTaskMedia: async () => {
        downloadCalls += 1;
        throw new Error("should not download local_ref media from cloud");
      },
      completeTask: async (_taskId: string, body: RunnerCompletePayload) => {
        completedPayloads.push(body);
        return { id: "t1", status: body.outcome };
      },
    } as unknown as LocalRunnerClient;

    const fakeFetch: typeof fetch = async (input) => {
      if (String(input).endsWith("/publish")) {
        publishCalls += 1;
        return new Response(JSON.stringify({ outcome: "SUCCEEDED", post_id: "ext_99", url: "https://example.com/99" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch ${String(input)}`);
    };

    const mediaDir = join(root, "staging-media");
    await executeRunnerTask(
      {
        id: "task-direct-ok",
        kind: "PUBLISH",
        platform: "xiaohongshu",
        profileRef: "prof-1",
        socialAccountId: "acc-1",
        loginSessionId: null,
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        deadlineAt: new Date(Date.now() + 60_000).toISOString(),
        payload: {
          content: "Direct zero-bounce publish",
          media: [
            {
              mediaId: "med-local-1",
              type: "video",
              mimeType: "video/mp4",
              localRefDirect: true,
              localFilePath: videoPath,
              localFileSha256: sha256,
            },
          ],
        },
      },
      {
        client: fakeClient,
        publisherUrl: "http://127.0.0.1:8099",
        publisherSecret: "test-secret",
        mediaDir,
        headed: true,
        localPolicy: policy,
        fetchImpl: fakeFetch,
      },
    );

    expect(downloadCalls).toBe(0);
    expect(publishCalls).toBe(1);
    expect(completedPayloads.at(-1)?.outcome).toBe("SUCCEEDED");

    // Mutate file on disk -> hash mismatch MUST fail BEFORE calling /publish
    await writeFile(videoPath, Buffer.from("modified-video-content"));
    await executeRunnerTask(
      {
        id: "task-direct-mismatch",
        kind: "PUBLISH",
        platform: "xiaohongshu",
        profileRef: "prof-1",
        socialAccountId: "acc-1",
        loginSessionId: null,
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        deadlineAt: new Date(Date.now() + 60_000).toISOString(),
        payload: {
          content: "Should not publish wrong file",
          media: [
            {
              mediaId: "med-local-1",
              type: "video",
              mimeType: "video/mp4",
              localRefDirect: true,
              localFilePath: videoPath,
              localFileSha256: sha256,
            },
          ],
        },
      },
      {
        client: fakeClient,
        publisherUrl: "http://127.0.0.1:8099",
        publisherSecret: "test-secret",
        mediaDir,
        headed: true,
        localPolicy: policy,
        fetchImpl: fakeFetch,
      },
    );

    expect(downloadCalls).toBe(0);
    expect(publishCalls).toBe(1); // STILL 1 — never called /publish on mismatch!
    expect(completedPayloads.at(-1)).toMatchObject({
      outcome: "FAILED",
      errorCode: "LOCAL_MEDIA_HASH_MISMATCH",
      retryable: false,
    });
  });
});
