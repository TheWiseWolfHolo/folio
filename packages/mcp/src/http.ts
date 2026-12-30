import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { AuthPrincipal, FolioEngine } from '@folio/core';
import { createFolioMcpServer } from './server.js';

/**
 * Handles one stateless Streamable HTTP MCP request (`POST /mcp`) using pure Web Standard Request/Response.
 * Zero Node-only imports: runs identically on Node 24 (Hono) and Cloudflare Workers (Hono).
 */
export async function handleStatelessMcpHttpRequest(
  engine: FolioEngine,
  principal: AuthPrincipal,
  request: Request
): Promise<Response> {
  const server = createFolioMcpServer(engine, principal);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  }
}
