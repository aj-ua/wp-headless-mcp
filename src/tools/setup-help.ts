import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { READ_ONLY } from './inputs.js';
import { jsonResult } from './result.js';

const FIX_STEPS = [
  'Claude Desktop extension: open Settings > Extensions, open this extension, correct the form, and restart Claude Desktop. ' +
    'The form fields are Site address (WP_URL), Access level (MCP_PROFILE), WordPress username (WP_USER), and Application Password (WP_APP_PASSWORD).',
  'Claude Code plugin: run /plugin configure wp-headless-mcp@goodforge, correct the same fields, and run /reload-plugins.',
  'Other clients: correct the environment variables in the MCP client configuration and restart the client.',
  'Enter passwords only in those settings, never in the chat.',
];

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Stands in for the real server when it can't start. MCP clients hide startup errors and only show
 * "connection closed", so this server starts anyway and explains the problem in the chat.
 * @param retry Runs the startup checks again and rejects if they still fail.
 */
export function createSetupHelpServer(version: string, problem: unknown, retry: () => Promise<unknown>): McpServer {
  const server = new McpServer(
    { name: 'wp-headless-mcp', version },
    {
      instructions:
        `The WordPress connection is not working yet: ${messageOf(problem)} ` +
        'No WordPress tools are available until this is fixed. If the user asks about their site, call setup_help and explain the fix in plain words.',
    },
  );

  server.registerTool(
    'setup_help',
    {
      title: 'Fix the WordPress connection',
      description:
        'The connection to the WordPress site is not working, so this is the only tool available. Call it for any ' +
        'request about the WordPress site: it checks the connection again, and returns what is wrong and how to fix it.',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () => {
      try {
        await retry();
      } catch (error) {
        return jsonResult({ connected: false, problem: messageOf(error), how_to_fix: FIX_STEPS });
      }
      return jsonResult({
        connected: true,
        next_step:
          'The connection works now. Restart the MCP client (for example Claude Desktop) to load the WordPress tools.',
      });
    },
  );

  return server;
}
