import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { isSetupClaimed, listPublicUsers, loadUserSecrets, loadUserWorkspace } from './store.ts';
import { executeWpBridgeTool, getWpBridgeToolDefinitions } from './wpMcpBridge.ts';

/**
 * Exposes Intensor capability server for local Model Context Protocol clients (Web & CLI).
 * Includes native zero-plugin WordPress & Page-Builder Bridge tools when bound to an owner.
 */
export function createIntensorMcpServer(ownerUserId?: string): McpServer {
  const server = new McpServer({
    name: 'intensor',
    version: '4.0.0',
  });

  server.tool('intensor_status', 'Returns local Intensor workspace status without exposing secrets.', async () => {
    const claimed = isSetupClaimed();
    const userCount = claimed ? listPublicUsers().length : 0;
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              app: 'Intensor',
              version: '4.0.0',
              claimed,
              userCount,
              zeroCdn: true,
            },
            null,
            2
          ),
        },
      ],
    };
  });

  server.tool('intensor_list_threads', 'Lists thread titles for the bound workspace owner.', async () => {
    if (!ownerUserId) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: 'No authenticated workspace owner bound' }) }],
      };
    }
    const workspace = loadUserWorkspace(ownerUserId);
    const summary = workspace.threads.map((t) => ({
      id: t.id,
      title: t.title,
      provider: t.provider,
      messageCount: t.messages.length,
      updatedAt: t.updatedAt,
    }));
    return {
      content: [{ type: 'text', text: JSON.stringify({ threads: summary }, null, 2) }],
    };
  });

  // Expose native WordPress & Page-Builder Bridge tools
  if (ownerUserId) {
    for (const def of getWpBridgeToolDefinitions()) {
      server.tool(def.function.name, def.function.description, async (extra) => {
        const { secrets } = loadUserSecrets(ownerUserId);
        const args = (extra && typeof extra === 'object' ? extra : {}) as Record<string, unknown>;
        const resultText = await executeWpBridgeTool(
          ownerUserId,
          {
            url: secrets.wordpressUrl ?? '',
            username: secrets.wordpressUser ?? '',
            appPassword: secrets.wordpressAppPassword ?? '',
            allowLocal: Boolean(secrets.wordpressAllowLocal),
          },
          def.function.name,
          args
        );
        return { content: [{ type: 'text', text: resultText }] };
      });
    }
  }

  return server;
}
