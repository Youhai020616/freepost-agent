import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { checkConnection, FreepostClient, getDiagnostics } from "../src/api.js";
import { createMcpServer } from "../src/mcp.js";

const key = "fp_test_placeholder";
const readOnlyKey = "fp_readonly_placeholder";
const accounts: Tool = {
  name: "accounts_list",
  inputSchema: { type: "object", additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};
const publish: Tool = {
  name: "posts_publish",
  inputSchema: {
    type: "object",
    properties: { id: { type: "string" }, idempotencyKey: { type: "string" } },
    required: ["id", "idempotencyKey"],
    additionalProperties: false,
  },
  outputSchema: { type: "object", properties: { outcome: { type: "string" } }, required: ["outcome"] },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
};
const targetSettingsSchema = {
  type: "object",
  properties: {
    coverMediaId: { type: "string", pattern: "^c[a-z0-9]{24}$" },
  },
  additionalProperties: false,
};
const validate: Tool = {
  name: "posts_validate",
  description: "Validate a draft against platform rules.",
  inputSchema: {
    type: "object",
    properties: {
      platform: { type: "string" },
      content: { type: "string" },
      mediaIds: { type: "array", items: { type: "string" } },
      targetSettings: targetSettingsSchema,
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};
const create: Tool = {
  name: "posts_create",
  description: "Create a draft post.",
  inputSchema: {
    type: "object",
    properties: {
      platform: { type: "string" },
      content: { type: "string" },
      mediaIds: { type: "array", items: { type: "string" } },
      targetSettings: targetSettingsSchema,
      idempotencyKey: { type: "string" },
    },
    required: ["idempotencyKey"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};
const schedule: Tool = {
  name: "posts_schedule",
  description: "Schedule a draft post.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string" },
      scheduledAt: { type: "string" },
      idempotencyKey: { type: "string" },
    },
    required: ["id", "scheduledAt", "idempotencyKey"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
};
const warmupUpdate: Tool = {
  name: "accounts_warmupUpdate",
  description: "Configure passive warm-up.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string" },
      enabled: { type: "boolean" },
    },
    required: ["id", "enabled"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};
const warmupRunNow: Tool = {
  name: "accounts_warmupRunNow",
  description: "Queue passive warm-up now.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string" },
      timezone: { type: "string" },
    },
    required: ["id"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};
const remoteTools = [accounts, publish, validate, create, schedule, warmupUpdate, warmupRunNow];

type Rpc = {
  id?: number;
  method: string;
  params?: { protocolVersion?: string; name?: string; arguments?: Record<string, unknown>; uri?: string };
};

let base: string;
let calls: Rpc[];
let paths: string[];
let failList: boolean;
let supportsCredentialDetails: boolean;
let supportsRemotePrompts: boolean;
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
  if (req.url?.endsWith("/api/v1/me") && req.method === "GET") {
    if (!supportsCredentialDetails) return send(res, {}, 404);
    return send(res, { data: {
      scopes: auth === `Bearer ${key}` ? ["posts:write", "publish:write"] : ["posts:read"],
      plan: "team",
    } });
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
      return respond({
        protocolVersion: rpc.params?.protocolVersion,
        capabilities: supportsRemotePrompts ? { tools: {}, resources: {}, prompts: {} } : { tools: {}, resources: {} },
        serverInfo: { name: "fixture", version: "9.8.7" },
      });
    case "tools/list":
      if (failList) return send(res, { error: auth }, 429);
      return respond({ tools: remoteTools });
    case "tools/call":
      if (rpc.params?.name === accounts.name) return respond(result({ accounts: [{ id: "account-1" }] }));
      if (rpc.params?.name === validate.name) return respond(result({ problems: [] }));
      if (rpc.params?.name === create.name) {
        const args = rpc.params.arguments;
        const now = new Date(0).toISOString();
        return respond(result({
          data: {
            id: "draft-1", workspaceId: "workspace-1", content: args?.content, title: null,
            platform: args?.platform, targetAccounts: [], status: "DRAFT", compositionId: null,
            createdAt: now, updatedAt: now, scheduledAt: null, publishedAt: null, variants: null,
            targets: [], media: [],
            targetSummary: { total: 0, pending: 0, scheduled: 0, publishing: 0, published: 0, failed: 0, byPlatform: [] },
          },
          replayed: false,
          problems: [],
        }));
      }
      return respond(auth === `Bearer ${key}` && !Object.hasOwn(rpc.params?.arguments ?? {}, "confirmed")
        ? result({ outcome: "pending" })
        : { isError: true, content: [{ type: "text", text: "Missing required scope: publish:write" }] });
    case "resources/list":
      return respond({ resources: [{ uri: "freepost://platforms/twitter", name: "twitter" }] });
    case "resources/read":
      return respond({ contents: [{ uri: rpc.params?.uri, text: "Live rules" }] });
    case "prompts/list":
      if (!supportsRemotePrompts) {
        return send(res, { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Unknown method" } });
      }
      return respond({ prompts: [{ name: "remote_prompt", description: "Live prompt from server" }] });
    case "prompts/get":
      if (!supportsRemotePrompts) {
        return send(res, { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Unknown method" } });
      }
      return respond({
        description: "Live prompt from server",
        messages: [{ role: "user", content: { type: "text", text: `Live prompt ${rpc.params?.name ?? ""}` } }],
      });
    default:
      return send(res, { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Unknown method" } });
  }
}

beforeEach(async () => {
  calls = [];
  paths = [];
  failList = false;
  supportsCredentialDetails = true;
  supportsRemotePrompts = false;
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
    expect(tools.map(tool => tool.name)).toEqual(remoteTools.map(tool => tool.name));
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

  it("preserves remote annotations, including on both tools with local confirmation", async () => {
    const mcp = await connect();
    const { tools } = await mcp.listTools();
    expect(tools.map(tool => tool.annotations)).toEqual(remoteTools.map(tool => tool.annotations));
    expect(tools.find(tool => tool.name === validate.name)).toEqual(validate);
    for (const remoteTool of [publish, schedule, warmupUpdate, warmupRunNow]) {
      expect(tools.find(tool => tool.name === remoteTool.name)?.inputSchema).toMatchObject({
        required: [...remoteTool.inputSchema.required ?? [], "confirmed"],
        properties: { ...remoteTool.inputSchema.properties, confirmed: { const: true } },
      });
    }
    await expect(mcp.callTool({ name: validate.name, arguments: { platform: "twitter", content: "Test draft" } }))
      .resolves.toMatchObject({ structuredContent: { problems: [] } });
    expect(calls.at(-1)?.params?.name).toBe(validate.name);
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

  it("requires explicit confirmation before forwarding warm-up mutations and strips confirmed", async () => {
    const mcp = await connect();
    await mcp.listTools();
    const updateArgs = { id: "account-1", enabled: true };
    const runArgs = { id: "account-1", timezone: "Asia/Shanghai" };
    for (const [toolName, args] of [
      [warmupUpdate.name, updateArgs],
      [warmupRunNow.name, runArgs],
    ] as const) {
      await expect(mcp.callTool({ name: toolName, arguments: args }))
        .resolves.toMatchObject({
          isError: true,
          content: [{ text: expect.stringContaining("confirmed: true") }],
        });
    }
    expect(calls.some(call => call.method === "tools/call")).toBe(false);

    await expect(mcp.callTool({ name: warmupUpdate.name, arguments: { ...updateArgs, confirmed: true } }))
      .resolves.toMatchObject({ structuredContent: { outcome: "pending" } });
    expect(calls.at(-1)?.params).toEqual({ name: warmupUpdate.name, arguments: updateArgs });

    await expect(mcp.callTool({ name: warmupRunNow.name, arguments: { ...runArgs, confirmed: true } }))
      .resolves.toMatchObject({ structuredContent: { outcome: "pending" } });
    expect(calls.at(-1)?.params).toEqual({ name: warmupRunNow.name, arguments: runArgs });
  });

  it("discovers and forwards custom video cover IDs for validation and draft creation", async () => {
    const mcp = await connect();
    const { tools } = await mcp.listTools();
    const args = {
      platform: "xiaohongshu", content: "Draft with a cover", mediaIds: [`c${"v".repeat(24)}`],
      targetSettings: { coverMediaId: `c${"c".repeat(24)}` },
    };
    for (const tool of [validate, create]) {
      expect(tools.find(candidate => candidate.name === tool.name)?.inputSchema.properties).toMatchObject({
        targetSettings: { properties: { coverMediaId: { type: "string", pattern: "^c[a-z0-9]{24}$" } } },
      });
      const input = tool === create ? { ...args, idempotencyKey: "draft-intent" } : args;
      await expect(mcp.callTool({ name: tool.name, arguments: input })).resolves.toMatchObject({
        structuredContent: { problems: [] },
      });
      expect(calls.at(-1)?.params).toEqual({ name: tool.name, arguments: input });
    }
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
    await expect(getDiagnostics()).resolves.toMatchObject({ apiKeyValid: true, serverVersion: "9.8.7", plan: "team" });
    expect(paths).toContain("//127.0.0.2/fixture/api/mcp");
    expect(paths).toContain("//127.0.0.2/fixture/api/v1/me");
  });

  it("reports the versions, scopes and plan for the same authenticated credential", async () => {
    await expect(getDiagnostics(readOnlyKey)).resolves.toEqual({
      apiKeyValid: true, cliVersion: "0.5.0", serverVersion: "9.8.7", plan: "team", scopes: ["posts:read"],
    });
  });

  it("keeps doctor compatible with a server that predates the credential endpoint", async () => {
    supportsCredentialDetails = false;
    await expect(getDiagnostics()).resolves.toMatchObject({ apiKeyValid: true, plan: null, scopes: null });
  });

  it("uses the real REST resource path for CLI list operations", async () => {
    const api = new FreepostClient();
    await expect(api.list("posts", new URLSearchParams({ status: "draft", limit: "5" })))
      .resolves.toEqual({ data: [{ id: "recent" }] });
    expect(paths).toEqual(["/api/v1/posts?status=draft&limit=5"]);
  });

  it("serves bundled tools, resources, and prompts without an API key while keeping tool calls authenticated", async () => {
    const emptyHome = mkdtempSync(join(tmpdir(), "freepost-mcp-no-key-"));
    try {
      vi.stubEnv("FREEPOST_API_KEY", undefined);
      vi.stubEnv("HOME", emptyHome);
      const mcp = await connect();
      expect(mcp.getServerVersion()).toEqual({ name: "freepost", version: "0.5.0" });
      expect(mcp.getServerCapabilities()).toMatchObject({ tools: {}, resources: {}, prompts: {} });

      const { tools } = await mcp.listTools();
      expect(tools).toHaveLength(29);
      for (const tool of tools) {
        expect(tool.title).toBeTruthy();
        expect(tool.annotations?.title).toBe(tool.title);
      }
      for (const name of ["posts_publish", "posts_schedule", "accounts_warmupUpdate", "accounts_warmupRunNow"]) {
        expect(tools.find(tool => tool.name === name)?.inputSchema).toMatchObject({
          required: expect.arrayContaining(["confirmed"]),
          properties: { confirmed: { const: true } },
        });
      }

      const { resources } = await mcp.listResources();
      expect(resources).toHaveLength(22);
      expect(resources.map(resource => resource.uri)).toContain("freepost://platforms/xiaohongshu");

      const ruleResource = await mcp.readResource({ uri: "freepost://platforms/xiaohongshu" });
      expect(ruleResource.contents).toHaveLength(1);
      const text = "text" in ruleResource.contents[0] ? ruleResource.contents[0].text : "";
      expect(JSON.parse(text)).toMatchObject({ platform: "xiaohongshu", bodyMax: expect.any(Number) });
      await expect(mcp.readResource({ uri: "freepost://platforms/nonexistent" })).rejects.toMatchObject({ code: -32002 });
      await expect(mcp.readResource({ uri: "freepost://accounts/account-1" })).rejects.toMatchObject({ code: -32602 });

      const { prompts } = await mcp.listPrompts();
      expect(prompts.map(prompt => prompt.name)).toEqual([
        "adapt_draft_for_platforms",
        "preflight_validate_post",
        "triage_comment_inbox",
        "weekly_performance_review",
        "review_passive_warmup",
        "decorate_account_profile",
      ]);

      const rendered = await mcp.getPrompt({
        name: "preflight_validate_post",
        arguments: { platform: "xiaohongshu", content: "Save $100 with $& special tokens" },
      });
      expect(rendered.messages).toHaveLength(1);
      expect(rendered.messages[0].content).toEqual({
        type: "text",
        text: expect.stringContaining("Save $100 with $& special tokens"),
      });
      await expect(mcp.getPrompt({ name: "preflight_validate_post", arguments: { platform: "xiaohongshu" } }))
        .rejects.toMatchObject({ code: -32602 });
      await expect(mcp.getPrompt({ name: "nonexistent_prompt" }))
        .rejects.toMatchObject({ code: -32602 });

      // Discovery stays offline and never leaks unauthenticated requests; tool calls still require a key.
      expect(calls).toEqual([]);
      await expect(mcp.callTool({ name: "accounts_list", arguments: {} }))
        .rejects.toThrow(/No Freepost API key/);
      await expect(mcp.callTool({ name: "posts_publish", arguments: { id: "post-1", idempotencyKey: "k1" } }))
        .resolves.toMatchObject({ isError: true, content: [{ text: expect.stringContaining("confirmed: true") }] });
      expect(calls).toEqual([]);
    } finally {
      rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  it("falls back to bundled prompts on older servers and proxies live prompts when advertised", async () => {
    const legacy = await connect();
    const fallbackPrompts = await legacy.listPrompts();
    expect(fallbackPrompts.prompts).toHaveLength(6);
    const fallbackRendered = await legacy.getPrompt({ name: "weekly_performance_review" });
    expect(fallbackRendered.messages[0].content).toEqual({
      type: "text",
      text: expect.stringContaining("7d"),
    });
    await legacy.close();
    client = undefined;

    supportsRemotePrompts = true;
    const modern = await connect();
    await expect(modern.listPrompts()).resolves.toEqual({
      prompts: [{ name: "remote_prompt", description: "Live prompt from server" }],
    });
    await expect(modern.getPrompt({ name: "remote_prompt" })).resolves.toMatchObject({
      description: "Live prompt from server",
      messages: [{ role: "user", content: { type: "text", text: "Live prompt remote_prompt" } }],
    });
  });
});
