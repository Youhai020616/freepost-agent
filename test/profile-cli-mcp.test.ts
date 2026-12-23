import { describe, expect, it, vi } from "vitest";

import type { FreepostClient } from "../src/api.js";
import { callTool } from "../src/mcp.js";

describe("accounts_profileApply MCP confirmation guard", () => {
  it("blocks mode=execute without confirmed: true", async () => {
    const mockApi = { callTool: vi.fn() } as unknown as FreepostClient;
    const res = await callTool(mockApi, {
      name: "accounts_profileApply",
      arguments: { id: "acc_1", bio: "New bio", mode: "execute" },
    });
    expect(res.isError).toBe(true);
    expect(mockApi.callTool).not.toHaveBeenCalled();
  });

  it("allows mode=review without confirmed and forwards intact arguments", async () => {
    const mockCall = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
    const mockApi = { callTool: mockCall } as unknown as FreepostClient;
    const params = {
      name: "accounts_profileApply",
      arguments: { id: "acc_1", bio: "New bio", mode: "review" },
    };
    await callTool(mockApi, params);
    expect(mockCall).toHaveBeenCalledWith(params, undefined);
  });

  it("preserves confirmed: true when forwarding mode=execute to remote MCP", async () => {
    const mockCall = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
    const mockApi = { callTool: mockCall } as unknown as FreepostClient;
    const params = {
      name: "accounts_profileApply",
      arguments: { id: "acc_1", bio: "New bio", mode: "execute", confirmed: true, ackRisk: true },
    };
    await callTool(mockApi, params);
    expect(mockCall).toHaveBeenCalledWith(params, undefined);
  });
});
