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

  async list(resource: "posts" | "media", query: URLSearchParams) {
    const key = await requireApiKey(this.explicitKey);
    const url = endpoint(apiUrl(), `/api/v1/${resource}`);
    url.search = query.toString();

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
      // The current service authenticates initialize but doesn't disclose
      // grants or the workspace plan in its public response.
      scopes: null,
      plan: null,
    };
  } finally {
    await api.close();
  }
}
