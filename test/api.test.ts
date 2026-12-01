import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { FreepostClient } from "../src/api.js";

it("sends large local media and its poster to REST as multipart", async () => {
  const root = await mkdtemp(join(tmpdir(), "freepost-cli-upload-"));
  try {
    const video = join(root, "clip.mp4");
    const poster = join(root, "poster.png");
    const size = 17 * 1024 ** 2;
    await writeFile(video, "");
    await truncate(video, size);
    await writeFile(poster, "poster");
    const request = vi.fn<typeof fetch>(async (_url, init) => {
      const data = init?.body as FormData;
      expect(data.get("file")).toMatchObject({ name: "clip.mp4", size });
      expect(data.get("poster")).toMatchObject({ name: "poster.png", size: 6 });
      return Response.json({ data: { id: "media" } }, { status: 201 });
    });
    vi.stubGlobal("fetch", request);
    const client = new FreepostClient("fixture-key");
    await expect(client.upload(video, poster)).resolves.toEqual({ data: { id: "media" } });
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ pathname: "/api/v1/media" }), expect.objectContaining({
      method: "POST",
      redirect: "error",
    }));
    await truncate(video, 151 * 1024 ** 2);
    await expect(client.upload(video)).rejects.toThrow(/151\.00 MiB.*limit is 150 MiB/);
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true });
  }
});
