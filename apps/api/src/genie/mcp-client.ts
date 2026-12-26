import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Db } from "../db/client.js";
import { createMcpServer } from "../mcp/server.js";
import type { SimConfig } from "../services/simulator.js";

/**
 * Genie uses the SAME MCP server as every external client, through the real MCP protocol (initialize, tools/list,
 * tools/call), over an in-process transport instead of the network. So Genie can only do what the published tools
 * allow, and every guardrail applies to it exactly as it does to Claude Desktop or the organisers' test agent.
 */
export async function openGenieMcp(db: Db, userId: string, sim: SimConfig) {
  const server = createMcpServer(db, { userId, source: "genie" }, sim);
  const client = new Client({ name: "genie", version: "1.0.0" });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  const { tools } = await client.listTools();
  return {
    client,
    tools,
    async close() {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    },
  };
}
export type GenieMcp = Awaited<ReturnType<typeof openGenieMcp>>;
