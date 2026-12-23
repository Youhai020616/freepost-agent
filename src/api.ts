import { createHash } from "node:crypto";
import { openAsBlob } from "node:fs";
import { basename } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, McpError, type CallToolRequest } from "@modelcontextprotocol/sdk/types.js";

import { version } from "../package.json";
import { readApiKey } from "./credentials.js";

const defaultApiUrl = "https://freepost.io";
const timeout = 60_000;

export function apiUrl(env = process.env): URL {
  let url: URL;
  try {
    url = new URL(env.FREEPOST_API_URL ?? env.FREEPOST_BASE_URL ?? defaultApiUrl);
  } catch {
    throw new Error("FREEPOST_API_URL must be a valid URL.");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
    || url.username || url.password || url.search || url.hash) {
    throw new Error("FREEPOST_API_URL must use HTTPS, or HTTP on localhost, without credentials, a query, or a fragment.");
  }
  return url;
}

function endpoint(base: URL, path: string) {
  const url = new URL(base);
  url.pathname = url.pathname.replace(/\/+$/, "") + path;
  return url;
}

export function redactSecret(text: string, secret?: string) {
  return secret ? text.replaceAll(secret, "[redacted]") : text;
}

function httpError(status?: number) {
  if (status === 401) return new Error("Freepost rejected the API key (HTTP 401). Run freepost login or set FREEPOST_API_KEY.");
  if (status === 403) return new Error("Freepost denied access (HTTP 403). Check the key's workspace and scopes.");
  if (status === 429) return new Error("Freepost rate limit reached (HTTP 429). Wait before trying again.");
  return new Error(status && status > 0
    ? `Freepost returned HTTP ${status}.`
    : "Freepost returned an unexpected MCP response.");
}

async function uploadFile(path: string, label: string, maxMiB: number) {
  const file = await openAsBlob(path).catch(() => { throw new Error(`Could not open the ${label.toLowerCase()}.`); });
  if (file.size > maxMiB * 1024 ** 2) {
    throw new Error(`${label} is ${(file.size / 1024 ** 2).toFixed(2)} MiB (${file.size} bytes); the limit is ${maxMiB} MiB.`);
  }
  return file;
}

async function requireApiKey(explicitKey?: string) {
  const key = explicitKey ?? await readApiKey();
  if (!key) throw new Error("No Freepost API key. Run freepost login or set FREEPOST_API_KEY.");
  return key;
}

export class FreepostClient {
  private remote?: Promise<Client>;
  private client?: Client;
  private key?: string;

  constructor(private readonly explicitKey?: string) {}

  async hasApiKey(): Promise<boolean> {
    const key = this.explicitKey ?? await readApiKey();
    return Boolean(key);
  }

  private async mcp(): Promise<Client> {
    this.remote ??= this.connect().catch((error: unknown) => {
      this.remote = undefined;
      throw error;
    });
    return this.remote;
  }

  private async connect(): Promise<Client> {
    const key = await requireApiKey(this.explicitKey);
    this.key = key;
    const url = endpoint(apiUrl(), "/api/mcp");
    const client = new Client({ name: "freepost-cli", version });
    this.client = client;
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${key}` }, redirect: "error" },
      fetch: (input, init) => {
        const deadline = AbortSignal.timeout(timeout);
        const signal = init?.signal && typeof AbortSignal.any === "function"
          ? AbortSignal.any([init.signal, deadline])
          : init?.signal ?? deadline;
        return fetch(input, { ...init, signal });
      },
    });
    try {
      await client.connect(transport, { timeout });
      return client;
    } catch (error) {
      await client.close();
      if (error instanceof StreamableHTTPError || error instanceof McpError) throw error;
      throw new Error("Could not connect to the Freepost MCP endpoint. Check FREEPOST_API_URL and your network.");
    }
  }

  async close() {
    await this.client?.close();
  }

  async withMcp<T>(run: (client: Client) => T | Promise<T>): Promise<T> {
    try {
      return await run(await this.mcp());
    } catch (error) {
      if (error instanceof StreamableHTTPError) throw httpError(error.code);
      if (error instanceof McpError) {
        const message = error.message.replace(`MCP error ${error.code}: `, "");
        throw new McpError(error.code, redactSecret(message, this.key));
      }
      if (error instanceof Error) throw new Error(redactSecret(error.message, this.key));
      throw new Error("Freepost MCP request failed.");
    }
  }

  async callTool(params: CallToolRequest["params"], signal?: AbortSignal) {
    // Relay structured results as received. The client on stdio validates
    // against the same schema advertised by tools/list.
    return this.withMcp(client => client.request({ method: "tools/call", params }, CallToolResultSchema, { timeout, signal }));
  }

  async upload(source: string, poster?: string) {
    const key = await requireApiKey(this.explicitKey);
    if (/^https?:\/\//i.test(source)) {
      if (poster) throw new Error("A poster requires a local media file.");
      return this.uploadMedia(key, JSON.stringify({ url: source }));
    }
    const form = new FormData();
    // The server sniffs the file and enforces the image-specific limit.
    form.set("file", await uploadFile(source, "Media file", 150), basename(source));
    if (poster) form.set("poster", await uploadFile(poster, "Video poster", 2), basename(poster));
    return this.uploadMedia(key, form);
  }

  /** The key's workspace as a name for local records, without the key itself. */
  async workspaceFingerprint(): Promise<string> {
    return createHash("sha256").update(`${apiUrl()}\n${await requireApiKey(this.explicitKey)}`).digest("hex");
  }

  async hasImage(id: string): Promise<boolean> {
    return (await this.getMediaMime(id).catch(() => "")).startsWith("image/");
  }

  async checkImage(path: string, label = "Image", flagHint = "image"): Promise<Blob> {
    const image = await uploadFile(path, label, 10);
    const header = Buffer.from(await image.slice(0, 12).arrayBuffer());
    const isImage = header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      || header.subarray(0, 3).equals(Buffer.from([255, 216, 255]))
      || ["GIF87a", "GIF89a"].includes(header.toString("ascii", 0, 6))
      || (header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WEBP");
    if (!isImage) throw new Error(`${flagHint} needs a local JPEG, PNG, GIF or WebP image.`);
    return image;
  }

  async uploadImage(path: string, label = "Image", flagHint = "image"): Promise<string> {
    const key = await requireApiKey(this.explicitKey);
    const image = await this.checkImage(path, label, flagHint);
    const form = new FormData();
    form.set("file", image, basename(path));
    const payload = await this.uploadMedia(key, form);
    const data = payload && typeof payload === "object" && "data" in payload ? payload.data : null;
    if (!data || typeof data !== "object" || !("id" in data) || typeof data.id !== "string" || !/^c[a-z0-9]{24}$/.test(data.id)
      || !("mime" in data) || typeof data.mime !== "string" || !data.mime.startsWith("image/")) {
      throw new Error(`Freepost did not return an image ID from the ${label.toLowerCase()} upload.`);
    }
    return data.id;
  }

  async uploadCover(path: string): Promise<string> {
    return this.uploadImage(path, "Video cover image", "--cover");
  }

  private async uploadMedia(key: string, body: FormData | string) {
    const headers = new Headers({ Authorization: `Bearer ${key}`, Accept: "application/json" });
    if (typeof body === "string") headers.set("Content-Type", "application/json");

    let response: Response;
    try {
      response = await fetch(endpoint(apiUrl(), "/api/v1/media"), {
        method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(10 * timeout),
      });
    } catch {
      throw new Error("Could not upload to the Freepost REST API. Check FREEPOST_API_URL and your network.");
    }
    const payload = await response.json().catch(() => undefined);
    if (!response.ok) {
      const message = payload?.error?.message;
      if (typeof message === "string") throw new Error(redactSecret(message, key));
      throw httpError(response.status);
    }
    if (!payload) throw new Error("Freepost returned an invalid JSON response.");
    return payload as unknown;
  }

  async getMediaMime(id: string): Promise<string> {
    const key = await requireApiKey(this.explicitKey);
    const url = endpoint(apiUrl(), `/api/v1/media/${encodeURIComponent(id)}/file`);
    let response: Response;
    try {
      response = await fetch(url, {
        // Get the stored type even when the video is outside the recent media list.
        headers: { Authorization: `Bearer ${key}`, Range: "bytes=0-0" },
        redirect: "error",
        signal: AbortSignal.timeout(timeout),
      });
    } catch {
      throw new Error("Could not check the attached media in the Freepost REST API.");
    }
    await response.body?.cancel();
    if (response.status === 404) throw new Error("The attached video was not found in this workspace.");
    if (!response.ok) throw httpError(response.status);
    return response.headers.get("content-type") ?? "";
  }

  async list(resource: "posts" | "media", query: URLSearchParams) {
    return this.readRest(`/api/v1/${resource}`, query);
  }

  async getCredentialDetails() {
    const result = await this.readRest("/api/v1/me", undefined, true);
    if (result === undefined) return { plan: null, scopes: null };

    const data = result && typeof result === "object" && "data" in result ? result.data : null;
    if (!data || typeof data !== "object" || !("plan" in data) || typeof data.plan !== "string"
      || !("scopes" in data) || !Array.isArray(data.scopes)
      || !data.scopes.every((scope): scope is string => typeof scope === "string")) {
      throw new Error("Freepost returned invalid credential details.");
    }
    return { plan: data.plan, scopes: data.scopes };
  }

  private async readRest(path: string, query?: URLSearchParams, allowMissing = false) {
    const key = await requireApiKey(this.explicitKey);
    const url = endpoint(apiUrl(), path);
    if (query) url.search = query.toString();

    let response: Response;
    try {
      response = await fetch(url, {
        headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(timeout),
      });
    } catch {
      throw new Error("Could not reach the Freepost REST API. Check FREEPOST_API_URL and your network.");
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (allowMissing && response.status === 404) return undefined;
      throw httpError(response.status);
    }
    try {
      return await response.json() as unknown;
    } catch {
      throw new Error("Freepost returned an invalid JSON response.");
    }
  }
}

export async function checkConnection(key?: string) {
  const api = new FreepostClient(key);
  try {
    const remoteVersion = await api.withMcp(client => client.getServerVersion()?.version);
    return {
      apiKeyValid: true,
      cliVersion: version,
      serverVersion: remoteVersion ?? null,
    };
  } finally {
    await api.close();
  }
}

export async function getDiagnostics(key?: string) {
  const credential = await requireApiKey(key);
  const connection = await checkConnection(credential);
  const details = await new FreepostClient(credential).getCredentialDetails();
  return { ...connection, ...details };
}
