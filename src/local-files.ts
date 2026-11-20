import { lstat, mkdtemp, mkdir, open, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

export function fileMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export async function readFileIfPresent(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch (error) {
    if (fileMissing(error)) return undefined;
    throw error;
  }
}

export async function writeLocalFile(path: string, contents: string | Buffer, privateFile = false): Promise<void> {
  let target = path;
  let mode = 0o600;
  if (!privateFile) {
    try {
      target = await realpath(path);
      mode = (await stat(target)).mode & 0o777;
    } catch (error) {
      if (!fileMissing(error)) throw error;
      const link = await lstat(path).catch((error: unknown) => {
        if (fileMissing(error)) return undefined;
        throw error;
      });
      if (link?.isSymbolicLink()) throw new Error(`Could not update the dangling symbolic link at ${path}.`);
    }
  }

  const parent = dirname(target);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const temporary = await mkdtemp(join(parent, ".freepost-"));
  const next = join(temporary, "file");
  try {
    const file = await open(next, "wx", 0o600);
    try {
      await file.writeFile(contents);
      await file.chmod(mode);
    } finally {
      await file.close();
    }
    await rename(next, target);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
