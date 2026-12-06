import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type LocalWorkspaceRootMode = "HOME" | "CUSTOM";

export interface LocalWorkspacePolicy {
  enabled: boolean;
  rootMode: LocalWorkspaceRootMode;
  homeDir: string;
  customRoots?: string[];
  runnerDataDirs?: string[];
}

export class LocalFsError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "LocalFsError";
    this.code = code;
  }
}

const MAX_LIST_ENTRIES = 200;
const MAX_FIND_RESULTS = 100;
const MAX_FIND_SCAN = 4_000;
const DEFAULT_READ_BYTES = 64 * 1024;
const MAX_READ_BYTES = 128 * 1024;
const MAX_HASH_BYTES = 500 * 1024 * 1024;

const DENIED_DIR_SEGMENTS = new Set([
  ".ssh",
  ".aws",
  ".gnupg",
  ".gpg",
  ".kube",
  ".docker",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".password-store",
  ".1password",
  "1password",
  "keychains",
  "freepostrunner",
  ".freepost-runner",
  ".freepost-local-dev-runner",
]);

const DENIED_RELATIVE_SUBPATHS: ReadonlyArray<ReadonlyArray<string>> = [
  ["library", "keychains"],
  ["library", "cookies"],
  ["library", "application support", "freepostrunner"],
  ["library", "application support", "google", "chrome"],
  ["library", "application support", "chromium"],
  ["library", "application support", "braveSoftware"],
  ["library", "application support", "firefox"],
  ["library", "application support", "microsoft edge"],
  ["library", "application support", "arc"],
  ["library", "safari"],
  ["appdata", "local", "freepostrunner"],
  ["appdata", "roaming", "freepostrunner"],
  ["appdata", "local", "google", "chrome"],
  ["appdata", "roaming", "mozilla", "firefox"],
  [".config", "google-chrome"],
  [".config", "chromium"],
  [".mozilla", "firefox"],
];

const DENIED_FILENAMES = new Set([
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "known_hosts",
  "authorized_keys",
  "cookies.sqlite",
  "login data",
  "web data",
  "key4.db",
  "logins.json",
  "credentials",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  "keystore",
  "master.key",
]);

const DENIED_EXTENSIONS = new Set([
  "pem",
  "key",
  "p12",
  "pfx",
  "kdbx",
  "jks",
  "keystore",
  "ppk",
  "ovpn",
]);

const DENIED_SUBSTRINGS = [
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "secret",
  "token",
  "credential",
  "password",
  "private_key",
  "privatekey",
  "keychain",
];

const DEFAULT_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  "target",
  "dist",
  "build",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
  ".trash",
  "library",
  "applications",
]);

function isAllowedEnvTemplate(lower: string): boolean {
  return (
    lower === ".env.example"
    || lower === ".env.sample"
    || lower === ".env.template"
    || lower.endsWith(".example")
    || lower.endsWith(".sample")
    || lower.endsWith(".template")
  );
}

function isWithin(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isDeniedCanonicalPath(
  canonicalPath: string,
  canonicalHome: string,
  canonicalRunnerDirs: string[],
): boolean {
  for (const runnerDir of canonicalRunnerDirs) {
    if (isWithin(canonicalPath, runnerDir)) return true;
  }

  const segments = canonicalPath
    .split(sep)
    .filter(Boolean)
    .map((seg) => seg.toLowerCase());
  for (const seg of segments) {
    if (DENIED_DIR_SEGMENTS.has(seg)) return true;
  }

  if (isWithin(canonicalPath, canonicalHome)) {
    const relSegs = relative(canonicalHome, canonicalPath)
      .split(sep)
      .filter(Boolean)
      .map((s) => s.toLowerCase());
    for (const prefix of DENIED_RELATIVE_SUBPATHS) {
      if (relSegs.length >= prefix.length && prefix.every((part, idx) => relSegs[idx] === part.toLowerCase())) {
        return true;
      }
    }
  }

  const name = basename(canonicalPath).toLowerCase();
  if (name === ".env" || (name.startsWith(".env.") && !isAllowedEnvTemplate(name))) {
    return true;
  }
  if (DENIED_FILENAMES.has(name)) return true;
  const ext = extname(name).replace(/^\./, "");
  if (ext && DENIED_EXTENSIONS.has(ext)) return true;
  if (!isAllowedEnvTemplate(name) && DENIED_SUBSTRINGS.some((needle) => name.includes(needle))) {
    return true;
  }

  return false;
}

async function resolveAllowedRoots(policy: LocalWorkspacePolicy): Promise<{
  canonicalHome: string;
  roots: string[];
  runnerDirs: string[];
}> {
  const canonicalHome = await realpath(policy.homeDir || homedir()).catch(() => resolve(policy.homeDir || homedir()));
  const runnerDirs: string[] = [];
  for (const dir of policy.runnerDataDirs ?? []) {
    if (!dir) continue;
    const c = await realpath(dir).catch(() => resolve(dir));
    runnerDirs.push(c);
  }
  if (policy.rootMode === "HOME") {
    return { canonicalHome, roots: [canonicalHome], runnerDirs };
  }
  const roots: string[] = [];
  for (const raw of policy.customRoots ?? []) {
    if (!raw?.trim()) continue;
    const expanded = raw.trim().startsWith("~/") ? join(canonicalHome, raw.trim().slice(2)) : raw.trim();
    const c = await realpath(expanded).catch(() => null);
    if (c && !isDeniedCanonicalPath(c, canonicalHome, runnerDirs)) {
      roots.push(c);
    }
  }
  return { canonicalHome, roots, runnerDirs };
}

export function displayRelativePath(canonical: string, canonicalHome: string): string {
  if (isWithin(canonical, canonicalHome)) {
    const rel = relative(canonicalHome, canonical);
    if (!rel) return "~";
    return `~/${rel.split(sep).join("/")}`;
  }
  return canonical.split(sep).join("/");
}

export async function resolveSafePath(
  policy: LocalWorkspacePolicy,
  rawPath?: string | null,
): Promise<{ canonical: string; canonicalHome: string; relativePath: string }> {
  if (!policy.enabled) {
    throw new LocalFsError(
      "LOCAL_WORKSPACE_DISABLED",
      "Local computer read-only access is disabled on this computer.",
    );
  }
  const { canonicalHome, roots, runnerDirs } = await resolveAllowedRoots(policy);
  if (roots.length === 0) {
    throw new LocalFsError(
      "LOCAL_ROOTS_EMPTY",
      "No readable local workspace directories are configured on this computer.",
    );
  }

  const trimmed = (rawPath ?? "").trim();
  let candidate: string;
  if (!trimmed || trimmed === "~" || trimmed === "." || trimmed === "./") {
    candidate = roots[0];
  } else if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    candidate = join(canonicalHome, trimmed.slice(2));
  } else if (isAbsolute(trimmed)) {
    candidate = trimmed;
  } else {
    candidate = join(roots[0], trimmed);
  }

  let canonical: string;
  try {
    canonical = await realpath(candidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    throw new LocalFsError(
      code === "ENOENT" ? "LOCAL_PATH_NOT_FOUND" : "LOCAL_PATH_UNREADABLE",
      `Could not access local path "${trimmed || "~"}": ${code ?? "unavailable"}`,
    );
  }

  if (!roots.some((root) => isWithin(canonical, root))) {
    throw new LocalFsError(
      "LOCAL_PATH_OUTSIDE_ROOT",
      "Requested path is outside the allowed local workspace root.",
    );
  }
  if (isDeniedCanonicalPath(canonical, canonicalHome, runnerDirs)) {
    throw new LocalFsError(
      "LOCAL_PATH_DENIED",
      "Access to sensitive credential, key, or browser profile files is always blocked.",
    );
  }
  return {
    canonical,
    canonicalHome,
    relativePath: displayRelativePath(canonical, canonicalHome),
  };
}

export function guessMimeType(filePath: string): string {
  const ext = extname(filePath).replace(/^\./, "").toLowerCase();
  const map: Record<string, string> = {
    mp4: "video/mp4",
    mov: "video/quicktime",
    webm: "video/webm",
    m4v: "video/x-m4v",
    mkv: "video/x-matroska",
    avi: "video/x-msvideo",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    webp: "image/webp",
    gif: "image/gif",
    heic: "image/heic",
    svg: "image/svg+xml",
    md: "text/markdown",
    txt: "text/plain",
    json: "application/json",
    yaml: "text/yaml",
    yml: "text/yaml",
    csv: "text/csv",
    pdf: "application/pdf",
    html: "text/html",
  };
  return map[ext] ?? "application/octet-stream";
}

export function isProbablyTextFile(filePath: string, sample: Buffer): boolean {
  if (sample.includes(0)) return false;
  const mime = guessMimeType(filePath);
  if (mime.startsWith("image/") || mime.startsWith("video/") || mime === "application/pdf") {
    return false;
  }
  return true;
}

export async function computeFileSha256(filePath: string): Promise<{ sha256: string; size: number }> {
  const st = await lstat(filePath);
  if (!st.isFile()) {
    throw new LocalFsError("LOCAL_NOT_A_FILE", "Target path is not a regular file.");
  }
  if (st.size > MAX_HASH_BYTES) {
    throw new LocalFsError("LOCAL_FILE_TOO_LARGE", "File exceeds maximum hash limit (500 MB).");
  }
  return new Promise((resolvePromise, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", (err) => reject(new LocalFsError("LOCAL_READ_FAILED", err.message)));
    stream.on("end", () => resolvePromise({ sha256: hash.digest("hex"), size: st.size }));
  });
}

let cachedFfprobeAvailable: boolean | null = null;
export async function hasFfprobe(): Promise<boolean> {
  if (cachedFfprobeAvailable !== null) return cachedFfprobeAvailable;
  try {
    await execFileAsync("ffprobe", ["-version"], { timeout: 3_000 });
    cachedFfprobeAvailable = true;
  } catch {
    cachedFfprobeAvailable = false;
  }
  return cachedFfprobeAvailable;
}

async function probeMediaMetadata(filePath: string): Promise<{
  width?: number;
  height?: number;
  durationSeconds?: number;
} | null> {
  if (!(await hasFfprobe())) return null;
  try {
    const { stdout } = await execFileAsync(
      "ffprobe",
      ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", filePath],
      { timeout: 10_000, maxBuffer: 512 * 1024 },
    );
    const parsed = JSON.parse(stdout) as {
      streams?: Array<{ codec_type?: string; width?: number; height?: number }>;
      format?: { duration?: string };
    };
    const video = parsed.streams?.find((s) => s.codec_type === "video") ?? parsed.streams?.[0];
    const width = typeof video?.width === "number" && video.width > 0 ? Math.round(video.width) : undefined;
    const height = typeof video?.height === "number" && video.height > 0 ? Math.round(video.height) : undefined;
    const durNum = parsed.format?.duration ? Number.parseFloat(parsed.format.duration) : Number.NaN;
    const durationSeconds = Number.isFinite(durNum) && durNum >= 0 ? Math.round(durNum) : undefined;
    return { width, height, durationSeconds };
  } catch {
    return null;
  }
}

export async function verifyStagedLocalMediaFile(
  policy: LocalWorkspacePolicy,
  rawPath: string,
  expectedSha256: string,
): Promise<string> {
  const canonicalHome = await realpath(policy.homeDir || homedir()).catch(() => resolve(policy.homeDir || homedir()));
  const runnerDirs: string[] = [];
  for (const dir of policy.runnerDataDirs ?? []) {
    if (!dir) continue;
    runnerDirs.push(await realpath(dir).catch(() => resolve(dir)));
  }
  let canonical: string;
  try {
    canonical = await realpath(rawPath);
  } catch {
    throw new LocalFsError(
      "LOCAL_MEDIA_NOT_FOUND",
      "The local media file could not be found. It may have been moved or deleted since staging; re-select the file before publishing.",
    );
  }
  if (isDeniedCanonicalPath(canonical, canonicalHome, runnerDirs)) {
    throw new LocalFsError(
      "LOCAL_PATH_DENIED",
      "Access to sensitive credential, key, or browser profile files is always blocked.",
    );
  }
  const st = await lstat(canonical).catch(() => null);
  if (!st || !st.isFile()) {
    throw new LocalFsError("LOCAL_MEDIA_NOT_FOUND", "The referenced local media path is no longer a regular file.");
  }
  const { sha256 } = await computeFileSha256(canonical);
  if (sha256.toLowerCase() !== expectedSha256.trim().toLowerCase()) {
    throw new LocalFsError(
      "LOCAL_MEDIA_HASH_MISMATCH",
      "The local media file was modified since it was attached (SHA-256 mismatch). Re-select or re-stage the file before publishing so the wrong asset is never posted.",
    );
  }
  return canonical;
}

export async function localListDir(
  policy: LocalWorkspacePolicy,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { canonical, canonicalHome, relativePath } = await resolveSafePath(
    policy,
    typeof payload.path === "string" ? payload.path : undefined,
  );
  const { roots, runnerDirs } = await resolveAllowedRoots(policy);
  const includeHidden = payload.includeHidden === true;
  const limit = typeof payload.limit === "number" && Number.isFinite(payload.limit)
    ? Math.max(1, Math.min(MAX_LIST_ENTRIES, Math.round(payload.limit)))
    : 100;

  const dirEntries = await readdir(canonical, { withFileTypes: true }).catch(() => {
    throw new LocalFsError("LOCAL_NOT_A_DIRECTORY", `Path "${relativePath}" is not a readable directory.`);
  });

  const entries: Array<Record<string, unknown>> = [];
  let truncated = false;
  for (const dirent of dirEntries) {
    if (!includeHidden && dirent.name.startsWith(".")) continue;
    const full = join(canonical, dirent.name);
    const resolved = await realpath(full).catch(() => null);
    if (!resolved) continue;
    if (!roots.some((r) => isWithin(resolved, r)) || isDeniedCanonicalPath(resolved, canonicalHome, runnerDirs)) {
      continue;
    }
    if (entries.length >= limit) {
      truncated = true;
      break;
    }
    const st = await lstat(resolved).catch(() => null);
    if (!st) continue;
    entries.push({
      name: dirent.name,
      relativePath: displayRelativePath(resolved, canonicalHome),
      kind: st.isDirectory() ? "dir" : st.isFile() ? "file" : "other",
      size: st.isFile() ? st.size : null,
      modifiedAt: st.mtime.toISOString(),
    });
  }
  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    return String(a.name).localeCompare(String(b.name));
  });

  return {
    path: relativePath,
    entries,
    count: entries.length,
    truncated,
  };
}

export async function localFindFiles(
  policy: LocalWorkspacePolicy,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { canonical, canonicalHome, relativePath } = await resolveSafePath(
    policy,
    typeof payload.root === "string" ? payload.root : typeof payload.path === "string" ? payload.path : undefined,
  );
  const { roots, runnerDirs } = await resolveAllowedRoots(policy);
  const query = typeof payload.query === "string" && payload.query.trim()
    ? payload.query.trim().toLowerCase()
    : null;
  const extensions = Array.isArray(payload.extensions)
    ? payload.extensions
        .filter((e): e is string => typeof e === "string" && e.trim().length > 0)
        .map((e) => e.trim().replace(/^\./, "").toLowerCase())
    : [];
  const maxDepth = typeof payload.maxDepth === "number" && Number.isFinite(payload.maxDepth)
    ? Math.max(1, Math.min(8, Math.round(payload.maxDepth)))
    : 4;
  const limit = typeof payload.limit === "number" && Number.isFinite(payload.limit)
    ? Math.max(1, Math.min(MAX_FIND_RESULTS, Math.round(payload.limit)))
    : 40;
  const modifiedWithinDays =
    typeof payload.modifiedWithinDays === "number" && Number.isFinite(payload.modifiedWithinDays) && payload.modifiedWithinDays > 0
      ? payload.modifiedWithinDays
      : null;
  const minModifiedMs = modifiedWithinDays !== null ? Date.now() - modifiedWithinDays * 86_400_000 : null;

  const queue: Array<{ dir: string; depth: number }> = [{ dir: canonical, depth: 0 }];
  const matches: Array<Record<string, unknown>> = [];
  let scanned = 0;
  let truncated = false;

  while (queue.length > 0) {
    const current = queue.shift()!;
    const dirEntries = await readdir(current.dir, { withFileTypes: true }).catch(() => null);
    if (!dirEntries) continue;

    for (const dirent of dirEntries) {
      if (scanned >= MAX_FIND_SCAN || matches.length >= limit) {
        truncated = true;
        break;
      }
      scanned += 1;
      if (dirent.name.startsWith(".")) continue;
      const full = join(current.dir, dirent.name);
      if (dirent.isSymbolicLink()) continue;
      if (dirent.isDirectory()) {
        if (DEFAULT_SKIP_DIRS.has(dirent.name.toLowerCase())) continue;
        if (current.depth < maxDepth) {
          const canonDir = await realpath(full).catch(() => null);
          if (canonDir && roots.some((r) => isWithin(canonDir, r)) && !isDeniedCanonicalPath(canonDir, canonicalHome, runnerDirs)) {
            queue.push({ dir: canonDir, depth: current.depth + 1 });
          }
        }
        continue;
      }
      if (!dirent.isFile()) continue;

      const canonFile = await realpath(full).catch(() => null);
      if (!canonFile || !roots.some((r) => isWithin(canonFile, r)) || isDeniedCanonicalPath(canonFile, canonicalHome, runnerDirs)) {
        continue;
      }
      const ext = extname(canonFile).replace(/^\./, "").toLowerCase();
      if (extensions.length > 0 && !extensions.includes(ext)) continue;

      const relDisp = displayRelativePath(canonFile, canonicalHome);
      if (query && !relDisp.toLowerCase().includes(query) && !dirent.name.toLowerCase().includes(query)) {
        continue;
      }
      const st = await lstat(canonFile).catch(() => null);
      if (!st) continue;
      if (minModifiedMs !== null && st.mtimeMs < minModifiedMs) continue;

      matches.push({
        name: dirent.name,
        relativePath: relDisp,
        size: st.size,
        mime: guessMimeType(canonFile),
        modifiedAt: st.mtime.toISOString(),
      });
    }
    if (truncated) break;
  }

  matches.sort((a, b) => String(b.modifiedAt).localeCompare(String(a.modifiedAt)));

  return {
    root: relativePath,
    matches,
    count: matches.length,
    scanned,
    truncated,
  };
}

export async function localReadFile(
  policy: LocalWorkspacePolicy,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { canonical, relativePath } = await resolveSafePath(
    policy,
    typeof payload.path === "string" ? payload.path : undefined,
  );
  const st = await lstat(canonical);
  if (!st.isFile()) {
    throw new LocalFsError("LOCAL_NOT_A_FILE", `Path "${relativePath}" is not a regular file.`);
  }
  const offset = typeof payload.offset === "number" && Number.isFinite(payload.offset) && payload.offset >= 0
    ? Math.min(st.size, Math.round(payload.offset))
    : 0;
  const maxBytes = typeof payload.maxBytes === "number" && Number.isFinite(payload.maxBytes)
    ? Math.max(256, Math.min(MAX_READ_BYTES, Math.round(payload.maxBytes)))
    : DEFAULT_READ_BYTES;

  const toRead = Math.max(0, Math.min(maxBytes, st.size - offset));
  const fh = await open(canonical, "r");
  try {
    const buf = Buffer.alloc(toRead);
    const { bytesRead } = await fh.read(buf, 0, toRead, offset);
    const slice = buf.subarray(0, bytesRead);
    if (!isProbablyTextFile(canonical, slice)) {
      throw new LocalFsError(
        "LOCAL_BINARY_FILE",
        `File "${relativePath}" appears to be binary (${guessMimeType(canonical)}). Use local_inspect_file or local_stage_media instead.`,
      );
    }
    return {
      path: relativePath,
      name: basename(canonical),
      mime: guessMimeType(canonical),
      size: st.size,
      offset,
      bytesRead,
      truncated: offset + bytesRead < st.size,
      content: slice.toString("utf8"),
    };
  } finally {
    await fh.close();
  }
}

export async function localInspectFile(
  policy: LocalWorkspacePolicy,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { canonical, relativePath } = await resolveSafePath(
    policy,
    typeof payload.path === "string" ? payload.path : undefined,
  );
  const st = await lstat(canonical);
  if (!st.isFile()) {
    throw new LocalFsError("LOCAL_NOT_A_FILE", `Path "${relativePath}" is not a regular file.`);
  }
  const mime = guessMimeType(canonical);
  const computeHash = payload.includeSha256 !== false && st.size <= MAX_HASH_BYTES;
  const sha256 = computeHash ? (await computeFileSha256(canonical)).sha256 : null;
  const mediaMeta = (mime.startsWith("video/") || mime.startsWith("image/"))
    ? await probeMediaMetadata(canonical)
    : null;

  return {
    path: relativePath,
    name: basename(canonical),
    mime,
    size: st.size,
    modifiedAt: st.mtime.toISOString(),
    ...(sha256 ? { sha256 } : {}),
    ...(mediaMeta?.width ? { width: mediaMeta.width } : {}),
    ...(mediaMeta?.height ? { height: mediaMeta.height } : {}),
    ...(mediaMeta?.durationSeconds !== undefined ? { durationSeconds: mediaMeta.durationSeconds } : {}),
  };
}
