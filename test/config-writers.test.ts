import { parse } from "smol-toml";
import { describe, expect, it } from "vitest";
import { addCodexMcpConfig, addJsonMcpConfig } from "../src/config-writers.js";

const command = { command: "npx", args: ["-y", "freepost", "mcp"] };

describe("MCP config writers", () => {
  it.each(["claude", "cursor"] as const)("merges and deduplicates the %s user entry", (client) => {
    const original = {
      settings: { theme: "dark" },
      projects: { "/home/project": { trusted: true } },
      mcpServers: { other: { url: "https://example.test/mcp" } },
    };
    const updated = addJsonMcpConfig(JSON.stringify(original), client);
    expect(JSON.parse(updated)).toEqual({
      ...original,
      mcpServers: { ...original.mcpServers, freepost: client === "claude" ? { type: "stdio", ...command } : command },
    });
    expect(addJsonMcpConfig(updated, client)).toBe(updated);
  });

  it("appends a valid Codex table without changing other tables or comments", () => {
    const original = [
      "# Model configuration",
      'model = "example"',
      "",
      '[mcp_servers."my.helper"]',
      'command = "other"',
      "",
      "[mcp_servers.other.env]",
      'KEY = "unrelated-variable"',
    ].join("\r\n");
    const updated = addCodexMcpConfig(original);
    expect(updated.startsWith(original)).toBe(true);
    expect(updated).toContain("\r\n\r\n[mcp_servers.freepost]\r\n");
    expect(parse(updated)).toEqual({
      model: "example",
      mcp_servers: {
        "my.helper": { command: "other" },
        other: { env: { KEY: "unrelated-variable" } },
        freepost: { ...command, env_vars: ["FREEPOST_API_KEY", "FREEPOST_API_URL", "FREEPOST_BASE_URL"] },
      },
    });
    expect(addCodexMcpConfig(updated)).toBe(updated);
  });

  it("recognizes equivalent JSON and TOML entries without reformatting them", () => {
    const json = '{"mcpServers":{"freepost":{"command":"npx","args":["-y","freepost","mcp"],"env":{"OPTION":"1"}}}}';
    const toml = `[ "mcp_servers" . 'freepost' ] # registered manually
command = 'npx'
args = [
  '-y', 'freepost',
  'mcp',
]
[ mcp_servers.freepost.env ]
OPTION = '1'
`;
    expect(addJsonMcpConfig(json, "cursor")).toBe(json);
    expect(addCodexMcpConfig(toml)).toBe(toml);
  });

  it("preserves a conflicting remote server or invalid config", () => {
    expect(() => addJsonMcpConfig('{"mcpServers":{"freepost":{"url":"https://freepost.io/api/mcp"}}}', "claude"))
      .toThrow("A different Freepost MCP entry already exists");
    expect(() => addCodexMcpConfig('[mcp_servers.freepost]\nurl = "https://freepost.io/api/mcp"'))
      .toThrow("A different Freepost MCP entry already exists");
    expect(() => addJsonMcpConfig('{"mcpServers":[]}', "cursor")).toThrow("Expected mcpServers to be an object");
    expect(() => addJsonMcpConfig("{invalid", "cursor")).toThrow("Could not parse the existing JSON");
    expect(() => addCodexMcpConfig("[[\n")).toThrow("Could not parse the existing TOML");
  });

  it("preserves unrelated values when adding to an inline Codex table", () => {
    const original = [
      "notes = '''",
      'mcp_servers = { part_of_this_string = "keep" }',
      "'''",
      'mcp_servers = { other = { command = "example" } } # keep this comment',
    ].join("\n");
    const updated = addCodexMcpConfig(original);
    expect(updated).toContain(original.split("\n").slice(0, 3).join("\n"));
    expect(updated).toContain('other = { command = "example" } } # keep this comment');
    expect(parse(updated).mcp_servers).toEqual({
      other: { command: "example" },
      freepost: { ...command, env_vars: ["FREEPOST_API_KEY", "FREEPOST_API_URL", "FREEPOST_BASE_URL"] },
    });
    expect(addCodexMcpConfig(updated)).toBe(updated);
  });
});
