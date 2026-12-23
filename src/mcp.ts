import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  type CallToolRequest,
  type GetPromptResult,
  type Prompt,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";

import { version } from "../package.json";
import { FreepostClient } from "./api.js";
import {
  BUNDLED_MCP_PROMPTS,
  BUNDLED_MCP_RESOURCES,
  BUNDLED_MCP_TOOLS,
  BUNDLED_PLATFORM_RULES,
} from "./mcp-catalog.generated.js";

const platformResourcePrefix = "freepost://platforms/";
const platformResourceIdPattern = /^[A-Za-z0-9_-]+$/;
const mcpResourceNotFound = -32002;

const confirmationTools = new Set([
  "posts_publish",
  "posts_schedule",
  "accounts_warmupUpdate",
  "accounts_warmupRunNow",
]);

function addConfirmation(tool: Tool): Tool {
  if (tool.name === "accounts_profileApply") {
    return {
      ...tool,
      description: `${tool.description ?? ""} Ask the user for explicit approval before calling with mode: "execute" and confirmed: true, or use mode: "review" to submit to the Web Operations Review Inbox.`.trim(),
    };
  }
  if (!confirmationTools.has(tool.name)) return tool;
  return {
    ...tool,
    description: `${tool.description ?? ""} Ask the user for explicit approval before calling this tool.`.trim(),
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...tool.inputSchema.properties,
        confirmed: { type: "boolean", const: true, description: "Set to true after the user explicitly approves." },
      },
      required: [...new Set([...(tool.inputSchema.required ?? []), "confirmed"])],
    },
  };
}

export async function callTool(api: FreepostClient, params: CallToolRequest["params"], signal?: AbortSignal) {
  if (params.name === "accounts_profileApply") {
    const rawArgs = params.arguments ?? {};
    const mode = typeof rawArgs.mode === "string" ? rawArgs.mode : "execute";
    if (mode !== "review" && rawArgs.confirmed !== true) {
      return {
        isError: true,
        content: [{
          type: "text" as const,
          text: 'Ask the user for explicit approval and pass confirmed: true before updating an account profile (or pass mode: "review" to send the change to the Web Operations Review Inbox).',
        }],
      };
    }
    // Keep confirmed in params.arguments because accounts.profileApply validates it on the server.
    return api.callTool(params, signal);
  }
  if (!confirmationTools.has(params.name)) return api.callTool(params, signal);
  const { confirmed, ...args } = params.arguments ?? {};
  if (confirmed !== true) {
    const action = params.name.startsWith("accounts_warmup")
      ? "changing or running account warm-up"
      : "publishing or scheduling";
    return {
      isError: true,
      content: [{ type: "text" as const, text: `Ask the user for approval and pass confirmed: true before ${action}.` }],
    };
  }
  // Remote MCP already enforces credential scopes and rejects unknown fields.
  return api.callTool({ ...params, arguments: args }, signal);
}

function listBundledPrompts(): Prompt[] {
  return BUNDLED_MCP_PROMPTS.map(({ name, title, description, arguments: args }) => ({
    name,
    title,
    description,
    arguments: args.map((arg) => ({ ...arg })),
  }));
}

function getBundledPrompt(name: string, args?: Record<string, string>): GetPromptResult {
  const definition = BUNDLED_MCP_PROMPTS.find((prompt) => prompt.name === name);
  if (!definition) throw new McpError(ErrorCode.InvalidParams, "Unknown Freepost prompt");

  for (const arg of definition.arguments) {
    if (arg.required && !args?.[arg.name]?.trim()) {
      throw new McpError(ErrorCode.InvalidParams, `Missing required prompt argument: ${arg.name}`);
    }
  }

  const text = definition.template.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_match, key: string) => {
    const provided = args?.[key]?.trim();
    if (provided) return provided;
    return definition.defaults[key] ?? "";
  });

  return {
    description: definition.description,
    messages: [{ role: "user", content: { type: "text", text } }],
  };
}

function readBundledPlatformResource(uri: string) {
  if (!uri.startsWith(platformResourcePrefix)) {
    throw new McpError(ErrorCode.InvalidParams, "Unknown Freepost resource");
  }
  const platform = uri.slice(platformResourcePrefix.length);
  if (!platformResourceIdPattern.test(platform)) {
    throw new McpError(ErrorCode.InvalidParams, "Unknown Freepost resource");
  }
  if (!Object.hasOwn(BUNDLED_PLATFORM_RULES, platform)) {
    throw new McpError(mcpResourceNotFound, "Unknown Freepost resource");
  }
  return {
    contents: [
      {
        uri,
        mimeType: "application/json",
        text: JSON.stringify(BUNDLED_PLATFORM_RULES[platform], null, 2),
      },
    ],
  };
}

export function createMcpServer(api = new FreepostClient()) {
  const server = new Server(
    { name: "freepost", version },
    { capabilities: { tools: {}, resources: {}, prompts: {} } },
  );
  server.onclose = () => { void api.close(); };
  server.setRequestHandler(ListToolsRequestSchema, async ({ params }, { signal }) => {
    if (!(await api.hasApiKey())) {
      return { tools: BUNDLED_MCP_TOOLS.map(addConfirmation) };
    }
    const result = await api.withMcp(client => client.listTools(params, { signal }));
    return { ...result, tools: result.tools.map(addConfirmation) };
  });
  server.setRequestHandler(CallToolRequestSchema, ({ params }, { signal }) => callTool(api, params, signal));
  server.setRequestHandler(ListResourcesRequestSchema, async ({ params }, { signal }) => {
    if (!(await api.hasApiKey())) {
      return { resources: [...BUNDLED_MCP_RESOURCES] };
    }
    return api.withMcp(client => client.listResources(params, { signal }));
  });
  server.setRequestHandler(ReadResourceRequestSchema, async ({ params }, { signal }) => {
    if (!(await api.hasApiKey())) {
      return readBundledPlatformResource(params.uri);
    }
    return api.withMcp(client => client.readResource(params, { signal }));
  });
  server.setRequestHandler(ListPromptsRequestSchema, async ({ params }, { signal }) => {
    if (!(await api.hasApiKey())) {
      return { prompts: listBundledPrompts() };
    }
    return api.withMcp(async (client) => {
      if (!client.getServerCapabilities()?.prompts) {
        return { prompts: listBundledPrompts() };
      }
      return client.listPrompts(params, { signal });
    });
  });
  server.setRequestHandler(GetPromptRequestSchema, async ({ params }, { signal }) => {
    if (!(await api.hasApiKey())) {
      return getBundledPrompt(params.name, params.arguments);
    }
    return api.withMcp(async (client) => {
      if (!client.getServerCapabilities()?.prompts) {
        return getBundledPrompt(params.name, params.arguments);
      }
      return client.getPrompt(params, { signal });
    });
  });
  return server;
}

export async function runMcp() {
  const server = createMcpServer();
  await server.connect(new StdioServerTransport());
  process.stdin.once("end", () => { void server.close(); });
}
