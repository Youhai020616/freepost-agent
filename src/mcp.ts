import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  type CallToolRequest,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";

import { version } from "../package.json";
import { FreepostClient } from "./api.js";

const confirmationTools = new Set(["posts_publish", "posts_schedule"]);

function addConfirmation(tool: Tool): Tool {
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
  if (!confirmationTools.has(params.name)) return api.callTool(params, signal);
  const { confirmed, ...args } = params.arguments ?? {};
  if (confirmed !== true) {
    return {
      isError: true,
      content: [{ type: "text" as const, text: "Ask the user for approval and pass confirmed: true before publishing or scheduling." }],
    };
  }
  // Remote MCP already enforces credential scopes and rejects unknown fields.
  return api.callTool({ ...params, arguments: args }, signal);
}

export function createMcpServer(api = new FreepostClient()) {
  const server = new Server({ name: "freepost", version }, { capabilities: { tools: {}, resources: {} } });
  server.onclose = () => { void api.close(); };
  server.setRequestHandler(ListToolsRequestSchema, async ({ params }, { signal }) => {
    const result = await api.withMcp(client => client.listTools(params, { signal }));
    return { ...result, tools: result.tools.map(addConfirmation) };
  });
  server.setRequestHandler(CallToolRequestSchema, ({ params }, { signal }) => callTool(api, params, signal));
  server.setRequestHandler(ListResourcesRequestSchema, async ({ params }, { signal }) =>
    api.withMcp(client => client.listResources(params, { signal })));
  server.setRequestHandler(ReadResourceRequestSchema, async ({ params }, { signal }) =>
    api.withMcp(client => client.readResource(params, { signal })));
  return server;
}

export async function runMcp() {
  const server = createMcpServer();
  await server.connect(new StdioServerTransport());
  process.stdin.once("end", () => { void server.close(); });
}
