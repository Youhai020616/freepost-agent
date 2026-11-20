import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { checkConnection, FreepostClient } from "../src/api.js";
import { createMcpServer } from "../src/mcp.js";

const key = "fp_test_placeholder";
const readOnlyKey = "fp_readonly_placeholder";
const accounts: Tool = { name: "accounts_list", inputSchema: { type: "object", additionalProperties: false } };
const publish: Tool = {
  name: "posts_publish",
  inputSchema: {
    type: "object",
    properties: { id: { type: "string" }, idempotencyKey: { type: "string" } },
    required: ["id", "idempotencyKey"],
    additionalProperties: false,
  },
  outputSchema: { type: "object", properties: { outcome: { type: "string" } }, required: ["outcome"] },
};

type Rpc = {
  id?: number;
  method: string;
  params?: { protocolVersion?: string; name?: string; arguments?: Record<string, unknown>; uri?: string };
};

let base: string;
let calls: Rpc[];
let paths: string[];
let failList: boolean;
let remote: ReturnType<typeof createServer>;
let client: Client | undefined;
let server: ReturnType<typeof createMcpServer> | undefined;

function result(payload: Record<string, unknown>) {
  return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
}

function send(res: ServerResponse, value: unknown, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  paths.push(req.url ?? "");
  const auth = req.headers.authorization;
  if (auth !== `Bearer ${key}` && auth !== `Bearer ${readOnlyKey}`) {
    send(res, { error: req.headers.authorization }, 401);
    return;
  }
  if (req.url?.startsWith("/api/v1/posts?") && req.method === "GET") {
    send(res, { data: [{ id: "recent" }] });
    return;
  }
  if (!req.url?.endsWith("/api/mcp") || req.method !== "POST") {
    res.writeHead(405).end();
    return;
  }

  // The live handler requires both advertised MCP response types.
  if (!req.headers.accept?.includes("application/json") || !req.headers.accept.includes("text/event-stream")) {
    res.writeHead(406).end();
    return;
  }
  req.setEncoding("utf8");
  let body = "";
  for await (const chunk of req) body += chunk;
  const rpc: Rpc = JSON.parse(body);
  calls.push(rpc);
  if (rpc.id === undefined) {
    res.writeHead(202).end();
    return;
  }
  const respond = (value: unknown) => send(res, { jsonrpc: "2.0", id: rpc.id, result: value });
  switch (rpc.method) {
    case "initialize":
      return respond({ protocolVersion: rpc.params?.protocolVersion, capabilities: { tools: {}, resources: {} }, serverInfo: { name: "fixture", version: "9.8.7" } });
    case "tools/list":
      if (failList) return send(res, { error: auth }, 429);
      return respond({ tools: [accounts, publish] });
    case "tools/call":
      if (rpc.params?.name === accounts.name) return respond(result({ accounts: [{ id: "account-1" }] }));
      return respond(auth === `Bearer ${key}` && !Object.hasOwn(rpc.params?.arguments ?? {}, "confirmed")
        ? result({ outcome: "pending" })
        : { isError: true, content: [{ type: "text", text: "Missing required scope: publish:write" }] });
    case "resources/list":
      return respond({ resources: [{ uri: "freepost://platforms/twitter", name: "twitter" }] });
    case "resources/read":
      return respond({ contents: [{ uri: rpc.params?.uri, text: "Live rules" }] });
    default:
      return send(res, { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Unknown method" } });
  }
}

beforeEach(async () => {
  calls = [];
  paths = [];
  failList = false;
  remote = createServer((req, res) => { void handle(req, res).catch(() => res.destroy()); });
  await new Promise<void>(resolve => remote.listen(0, "127.0.0.1", resolve));
  const address = remote.address();
  if (!address || typeof address === "string") throw new Error("Expected the fixture's HTTP address.");
  base = `http://127.0.0.1:${address.port}`;
  vi.stubEnv("FREEPOST_API_URL", base);
  vi.stubEnv("FREEPOST_API_KEY", key);
});

afterEach(async () => {
  await client?.close();
  await server?.close();
  client = undefined;
  server = undefined;
  remote.closeAllConnections();
  await new Promise<void>((resolve, reject) => remote.close(error => error ? reject(error) : resolve()));
  vi.unstubAllEnvs();
});

async function connect(explicitKey?: string) {
  const [local, peer] = InMemoryTransport.createLinkedPair();
  server = createMcpServer(new FreepostClient(explicitKey));
  await server.connect(local);
  client = new Client({ name: "stdio-test-client", version: "1.0.0" });
  await client.connect(peer);
  return client;
}

describe("stdio MCP proxy", () => {
  it("initializes locally and discovers only the live server's tools and resources", async () => {
    const mcp = await connect();
    expect(mcp.getServerVersion()?.name).toBe("freepost");
    expect(calls).toEqual([]);
    const { tools } = await mcp.listTools();
    expect(calls.map(call => call.method)).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    expect(tools.map(tool => tool.name)).toEqual([accounts.name, publish.name]);
    expect(tools[0]).toMatchObject(accounts);
    expect(tools[1].inputSchema).toMatchObject({
      required: ["id", "idempotencyKey", "confirmed"],
      properties: { confirmed: { const: true } },
    });
    await expect(mcp.callTool({ name: accounts.name })).resolves.toMatchObject({
      structuredContent: { accounts: [{ id: "account-1" }] },
    });
    const uri = "freepost://platforms/twitter";
    await expect(mcp.listResources()).resolves.toMatchObject({ resources: [{ uri }] });
    await expect(mcp.readResource({ uri })).resolves.toMatchObject({ contents: [{ uri, text: "Live rules" }] });
  });

  it("requires explicit confirmation before forwarding publish, and preserves idempotency", async () => {
    const mcp = await connect();
    await mcp.listTools();
    const args = { id: "post-1", idempotencyKey: "same-intent" };
    for (const confirmation of [{}, { confirmed: false }, { confirmed: "true" }]) {
      await expect(mcp.callTool({ name: publish.name, arguments: { ...args, ...confirmation } }))
        .resolves.toMatchObject({ isError: true, content: [{ text: expect.stringContaining("confirmed: true") }] });
    }
    await expect(mcp.callTool({ name: "posts_schedule", arguments: args })).resolves.toMatchObject({ isError: true });
    expect(calls.some(call => call.method === "tools/call")).toBe(false);
    await expect(mcp.callTool({ name: publish.name, arguments: { ...args, confirmed: true } }))
      .resolves.toMatchObject({ structuredContent: { outcome: "pending" } });
    expect(calls.at(-1)?.params?.arguments).toEqual(args);
  });

  it("preserves a server-side publish scope denial after confirmation", async () => {
    const mcp = await connect(readOnlyKey);
    await mcp.listTools();
    await expect(mcp.callTool({ name: publish.name, arguments: { id: "post-1", idempotencyKey: "one", confirmed: true } }))
      .resolves.toMatchObject({ isError: true, content: [{ text: expect.stringContaining("publish:write") }] });
  });

  it("reports authentication and rate errors without echoing HTTP response bodies", async () => {
    await expect(checkConnection("fp_invalid_placeholder")).rejects.toThrow(/rejected the API key \(HTTP 401\)/);
    const mcp = await connect();
    failList = true;
    await expect(mcp.listTools()).rejects.toThrow(/rate limit reached \(HTTP 429\)/);
    await expect(mcp.listTools()).rejects.not.toThrow(key);
  });

  it("honors an override without letting its path change the credential's destination", async () => {
    vi.stubEnv("FREEPOST_API_URL", undefined);
    vi.stubEnv("FREEPOST_BASE_URL", `${base}//127.0.0.2/fixture`);
    await expect(checkConnection()).resolves.toMatchObject({ apiKeyValid: true, serverVersion: "9.8.7", scopes: null });
    expect(paths).toContain("//127.0.0.2/fixture/api/mcp");
  });

  it("uses the real REST resource path for CLI list operations", async () => {
    const api = new FreepostClient();
    await expect(api.list("posts", new URLSearchParams({ status: "draft", limit: "5" })))
      .resolves.toEqual({ data: [{ id: "recent" }] });
    expect(paths).toEqual(["/api/v1/posts?status=draft&limit=5"]);
  });
});
