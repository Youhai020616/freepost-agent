import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { fileMissing, writeLocalFile } from "./local-files.js";

const maxCredentialBytes = 4096;

export function userHome(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.HOME || homedir());
}

export function credentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(userHome(env), ".config", "freepost", "credentials");
}

export function normalizeApiKey(input: string): string {
  const key = input.trim();
  if (key.length >= maxCredentialBytes || !/^fp_[A-Za-z0-9_-]+$/.test(key)) {
    throw new Error("Enter a Freepost workspace API key beginning with fp_.");
  }
  return key;
}

async function readStoredKey(env: NodeJS.ProcessEnv, forReplacement = false): Promise<string | undefined> {
  const path = credentialsPath(env);
  if (process.platform === "win32") {
    const stats = await lstat(path).catch((error: unknown) => {
      if (fileMissing(error)) return undefined;
      throw error;
    });
    if (!stats) return undefined;
    if (!stats.isFile()) throw new Error("Freepost credentials must be a regular file.");
  }
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const file = await open(path, flags).catch((error: unknown) => {
    if (fileMissing(error)) return undefined;
    throw error;
  });
  if (!file) return undefined;
  try {
    const stats = await file.stat();
    if (!stats.isFile()) throw new Error("Freepost credentials must be a regular file.");
    if (stats.size > maxCredentialBytes) {
      if (forReplacement) return undefined;
      throw new Error("Invalid Freepost credentials file. Run freepost login to replace the key.");
    }
    if (process.platform !== "win32" && (stats.mode & 0o777) !== 0o600) {
      if (forReplacement) return undefined;
      throw new Error("Freepost credentials must have mode 0600. Run freepost login to replace the key.");
    }
    const value = await file.readFile("utf8");
    try {
      return normalizeApiKey(value);
    } catch (error) {
      if (forReplacement) return undefined;
      throw error;
    }
  } finally {
    await file.close();
  }
}

export async function readApiKey(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  if (env.FREEPOST_API_KEY?.trim()) return normalizeApiKey(env.FREEPOST_API_KEY);
  return readStoredKey(env);
}

export async function pendingKeySave(key: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  return (await readStoredKey(env, true)) !== key;
}

export async function saveApiKey(key: string, env: NodeJS.ProcessEnv): Promise<void> {
  await writeLocalFile(credentialsPath(env), `${normalizeApiKey(key)}\n`, true);
}

export async function promptApiKey(): Promise<string> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw new Error("Set FREEPOST_API_KEY or supply --key to continue without a terminal.");
  }

  const hiddenOutput = new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });
  const terminal = createInterface({
    input: process.stdin,
    output: hiddenOutput,
    terminal: true,
    historySize: 0,
  });
  const abort = new AbortController();
  terminal.once("SIGINT", () => abort.abort());
  terminal.once("close", () => abort.abort());
  process.stderr.write("Create a workspace key in Freepost → Settings → API Keys.\nFreepost API key (hidden): ");
  try {
    return normalizeApiKey(await terminal.question("", { signal: abort.signal }));
  } finally {
    terminal.close();
    process.stderr.write("\n");
  }
}
