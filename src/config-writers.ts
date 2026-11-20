import { isDeepStrictEqual } from "node:util";
import { parse } from "smol-toml";

export const mcpCommand = "npx";
export const mcpArgs = ["-y", "freepost", "mcp"] as const;
const codexEnvVars = ["FREEPOST_API_KEY", "FREEPOST_API_URL", "FREEPOST_BASE_URL"];

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function installed(entry: unknown): boolean {
  if (!isRecord(entry)) return false;
  const { args, command, type, url } = entry;
  return command === mcpCommand && url === undefined
    && (type === undefined || type === "stdio")
    && Array.isArray(args) && args.length === mcpArgs.length
    && mcpArgs.every((arg, index) => args[index] === arg);
}

function hasFreepost(servers: Record<string, unknown>): boolean {
  if (!Object.hasOwn(servers, "freepost")) return false;
  if (installed(servers.freepost)) return true;
  throw new Error("A different Freepost MCP entry already exists. Move or remove that entry before running setup.");
}

export function addJsonMcpConfig(source: string, client: "claude" | "cursor"): string {
  let config: unknown;
  try {
    config = JSON.parse(source.trim() ? source : "{}") as unknown;
  } catch {
    throw new Error("Could not parse the existing JSON. Fix it before running setup.");
  }
  if (!isRecord(config)) throw new Error("Expected a JSON configuration object.");
  const servers = config.mcpServers ?? {};
  if (!isRecord(servers)) throw new Error("Expected mcpServers to be an object.");
  if (hasFreepost(servers)) return source;

  const entry = { command: mcpCommand, args: mcpArgs };
  return `${JSON.stringify({
    ...config,
    mcpServers: {
      ...servers,
      freepost: client === "claude" ? { type: "stdio", ...entry } : entry,
    },
  }, null, 2)}\n`;
}

function parseCodexConfig(source: string) {
  try {
    return parse(source, { integersAsBigInt: true });
  } catch {
    throw new Error("Could not parse the existing TOML. Fix it before running setup.");
  }
}

export function addCodexMcpConfig(source: string): string {
  const config = parseCodexConfig(source);
  const servers = config.mcp_servers ?? {};
  if (!isRecord(servers)) throw new Error("Expected mcp_servers to be a table.");
  if (hasFreepost(servers)) return source;

  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const separator = source === "" ? "" : source.endsWith(newline) ? newline : newline.repeat(2);
  const fields = [
    `command = ${JSON.stringify(mcpCommand)}`,
    `args = ${JSON.stringify(mcpArgs)}`,
    `env_vars = ${JSON.stringify(codexEnvVars)}`,
  ];
  const next = source + separator + [
    "[mcp_servers.freepost]",
    ...fields,
    "",
  ].join(newline);
  try {
    parseCodexConfig(next);
    return next;
  } catch {
    // A TOML inline table is sealed. Insert inside it only if re-parsing confirms
    // the edit added Freepost and left all existing values intact.
  }
  const opener = /^[ \t]*(?:mcp_servers|"mcp_servers"|'mcp_servers')[ \t]*=[ \t]*\{/gm;
  for (const match of source.matchAll(opener)) {
    const offset = match.index + match[0].length;
    const entry = ` freepost = { ${fields.join(", ")} }${Object.keys(servers).length ? "," : ""} `;
    const candidate = source.slice(0, offset) + entry + source.slice(offset);
    let updated: typeof config;
    try {
      updated = parseCodexConfig(candidate);
    } catch {
      continue;
    }
    if (!isRecord(updated.mcp_servers) || !installed(updated.mcp_servers.freepost)) continue;
    delete updated.mcp_servers.freepost;
    if (isDeepStrictEqual(updated, config)) return candidate;
  }
  throw new Error("Could not add the Freepost table. Use table syntax for mcp_servers before running setup.");
}
