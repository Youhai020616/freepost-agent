import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { FreepostClient } from "./api.js";
import { credentialsPath } from "./credentials.js";
import { readFileIfPresent, writeLocalFile } from "./local-files.js";

type Rewrite = (source: string) => string | undefined;

// A target in angle brackets, or one that may hold spaces and pairs of brackets: `image (1).png`.
const MARKDOWN_IMAGE = /(!\[[^\]\n]*\]\(\s*)(<[^>\n]*>|(?:[^()\n]|\([^()\n]*\))*?)((?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\))/g;
const REFERENCE_IMAGE = /!\[([^\]\n]*)\](?:\[([^\]\n]*)\])?(?!\()/g;
const REFERENCE = /^( {0,3}\[([^\]^\n][^\]\n]*)\]:\s*)(<[^>\n]*>|\S+)/;
const HTML_IMAGE = /(<img\b[^>]*?\ssrc\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+)/gi;

/** Change the text around fenced and inline code, one line at a time. */
function mapText(markdown: string, change: (text: string, wholeLine: boolean) => string): string {
  let fence: string | undefined;
  return markdown.split("\n").map(line => {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark && (!fence || (mark[0] === fence[0] && mark.length >= fence.length))) {
      fence = fence ? undefined : mark;
      return line;
    }
    if (fence) return line;
    const parts = line.split(/(`+[^`]*?`+)/g);
    return parts.map((part, index) => index % 2 ? part : change(part, parts.length === 1)).join("");
  }).join("\n");
}

/** Rewrite where the article's images point. `undefined` leaves one as it is. */
export function rewriteImages(content: string, format: "markdown" | "html", rewrite: Rewrite): string {
  const inHtml = (text: string) => text.replace(HTML_IMAGE, (match, before: string, value: string) => {
    const next = rewrite(value.replace(/^(["'])(.*)\1$/, "$2").replace(/&amp;/g, "&"));
    return next === undefined ? match : `${before}"${next}"`;
  });
  if (format === "html") return inHtml(content);

  const labels = new Set<string>();
  mapText(content, text => {
    for (const [, alt, label] of text.matchAll(REFERENCE_IMAGE)) labels.add((label || alt).trim().toLowerCase());
    return text;
  });
  const target = (value: string) => rewrite(value.replace(/^<(.*)>$/, "$1").trim());
  return mapText(content, (text, wholeLine) => {
    const reference = wholeLine ? REFERENCE.exec(text) : null;
    if (reference) {
      const next = labels.has(reference[2].trim().toLowerCase()) ? target(reference[3]) : undefined;
      return next === undefined ? text : `${reference[1]}${next}${text.slice(reference[0].length)}`;
    }
    return inHtml(text.replace(MARKDOWN_IMAGE, (match, before: string, value: string, after: string) => {
      const next = target(value);
      return next === undefined ? match : `${before}${next}${after}`;
    }));
  });
}

/** Whether an image points at this computer. `C:\pic.png` does; `https:` and `media:0` do not. */
function isLocal(source: string): boolean {
  return Boolean(source) && !/^(?:(?!file:)[a-z][a-z0-9+.-]+:|\/\/|#)/i.test(source);
}

async function findFile(source: string, folder: string): Promise<string | undefined> {
  const candidates = [source];
  try {
    if (/^file:/i.test(source)) candidates.push(fileURLToPath(source));
    else candidates.push(decodeURIComponent(source));
  } catch { /* a stray `%` is part of the name */ }
  for (const candidate of candidates) {
    const path = resolve(folder, candidate);
    if ((await stat(path).catch(() => undefined))?.isFile()) return path;
  }
  return undefined;
}

/** Whether a file really lies in a folder, wherever links on the way lead. */
async function isInside(path: string, folder: string): Promise<boolean> {
  const way = relative(await realpath(folder), await realpath(path));
  return way !== "" && way !== ".." && !way.startsWith("../") && !way.startsWith("..\\") && !isAbsolute(way);
}

/**
 * Images already uploaded, by their contents. Checking an article and then
 * saving it, or repeating a request that failed, must not store them twice.
 */
class UploadedImages {
  private readonly path = join(dirname(credentialsPath()), "uploaded-images.json");

  constructor(private readonly api: FreepostClient, private readonly workspace: string) {}

  private async read(): Promise<Record<string, string>> {
    try {
      const saved: unknown = JSON.parse((await readFileIfPresent(this.path))?.toString("utf8") ?? "{}");
      return saved && typeof saved === "object" && !Array.isArray(saved) ? saved as Record<string, string> : {};
    } catch {
      return {};
    }
  }

  async upload(path: string): Promise<{ id: string; uploaded: boolean }> {
    const name = createHash("sha256").update(this.workspace).update("\0").update(await readFile(path)).digest("hex");
    const known = (await this.read())[name];
    if (known && await this.api.hasImage(known)) return { id: known, uploaded: false };
    const id = await this.api.uploadImage(path, "Article image", basename(path));
    const entries = Object.entries({ ...(await this.read()), [name]: id }).slice(-2000);
    // Only a shortcut: without it the next run uploads again.
    await writeLocalFile(this.path, JSON.stringify(Object.fromEntries(entries)), true).catch(() => undefined);
    return { id, uploaded: true };
  }
}

/** Upload the local images an article file uses, and point the article at them. */
export async function uploadArticleImages(
  api: FreepostClient,
  article: { content: string; format: "markdown" | "html"; file: string; imagesFrom?: string },
): Promise<{ content: string; mediaIds: string[] }> {
  const sources = new Set<string>();
  rewriteImages(article.content, article.format, source => {
    if (isLocal(source)) sources.add(source);
    return undefined;
  });
  if (!sources.size) return { content: article.content, mediaIds: [] };

  // Everything is checked before the first upload.
  const folder = dirname(resolve(article.file));
  const files = new Map<string, string>();
  const missing: string[] = [];
  for (const source of sources) {
    const path = await findFile(source, folder);
    if (path) files.set(source, path);
    else missing.push(source);
  }
  if (missing.length) {
    throw new Error(`Could not find ${missing.length === 1 ? "an image" : `${missing.length} images`} used in ${basename(article.file)}: ${missing.join(", ")}. Image paths start from the article's own folder.`);
  }
  // An article can come from someone else, or from a model that read their text.
  // It may not pick up pictures from the rest of this computer.
  const allowed = article.imagesFrom === undefined ? folder : resolve(article.imagesFrom);
  if (!(await stat(allowed).catch(() => undefined))?.isDirectory()) throw new Error(`--images-from needs a folder: ${article.imagesFrom}`);
  const outside: string[] = [];
  for (const [source, path] of files) if (!(await isInside(path, allowed))) outside.push(source);
  if (outside.length) {
    throw new Error(`Nothing was uploaded: ${outside.length === 1 ? "an image is" : `${outside.length} images are`} outside ${article.imagesFrom === undefined ? "the article's folder" : article.imagesFrom}: ${outside.join(", ")}. If you want to publish ${outside.length === 1 ? "it" : "them"}, name the folder that holds the article's images with --images-from.`);
  }
  for (const path of new Set(files.values())) await api.checkImage(path, "Article image", basename(path));

  const uploads = new UploadedImages(api, await api.workspaceFingerprint());
  const ids = new Map<string, string>();
  for (const path of new Set(files.values())) {
    const { id, uploaded } = await uploads.upload(path);
    ids.set(path, id);
    if (uploaded) console.error(`Uploaded ${basename(path)} as ${id}.`);
  }
  return {
    content: rewriteImages(article.content, article.format, source => {
      const path = files.get(source);
      return path && `freepost-media://${ids.get(path)}`;
    }),
    mediaIds: [...new Set(ids.values())],
  };
}

/** Media IDs an article shows inline, given the attachments `media:<index>` counts through. */
export function inlineMediaIds(content: string, format: "markdown" | "html", attached: readonly string[]): { ids: Set<string>; byIndex: boolean } {
  const ids = new Set<string>();
  let byIndex = false;
  rewriteImages(content, format, source => {
    const id = /^freepost-media:\/\/([\w-]+)$/.exec(source)?.[1];
    const index = /^media:(\d+)$/.exec(source)?.[1];
    if (id) ids.add(id);
    if (index !== undefined) {
      byIndex = true;
      if (attached[Number(index)]) ids.add(attached[Number(index)]);
    }
    return undefined;
  });
  return { ids, byIndex };
}
