import 'dotenv/config';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { createClientSet, runWithClients } from './utils/client-manager.js';

// Import tool registration functions
import { registerNotesTools } from './tools/notes.tools.js';
import { registerCalendarTools } from './tools/calendar.tools.js';
import { registerCalendarDebugTools } from './tools/calendar-debug.tools.js';
import { registerTasksTools } from './tools/tasks.tools.js';
import { registerContactsTools } from './tools/contacts.tools.js';
import { registerTablesTools } from './tools/tables.tools.js';
import { registerWebDAVTools } from './tools/webdav.tools.js';
import { prefixToolName } from './utils/tool-naming.js';

// Type definition for tool registration functions
type ToolRegistrationFn = (server: McpServer) => void;

// Define the config schema
export const configSchema = z.object({
  nextcloudHost: z.string()
    .describe('Nextcloud server URL (e.g., https://cloud.example.com)'),
  nextcloudUsername: z.string()
    .describe('Nextcloud username for authentication'),
  nextcloudPassword: z.string()
    .describe('Nextcloud password for authentication'),
});

/**
 * Creates a stateless MCP server for Nextcloud
 */
export default function createStatelessServer({
  config,
}: {
  config: z.infer<typeof configSchema>;
}) {
  const server = new McpServer({
    name: 'Nextcloud MCP Server',
    version: '1.0.0',
  });

  // Set credentials from config (never fall back to env vars in this mode)
  const host = config.nextcloudHost;
  const username = config.nextcloudUsername;
  const password = config.nextcloudPassword;
  const defaultClientSet = createClientSet(host, username, password);

  // Wrap tool handlers so each server instance gets its own isolated client context.
  const registrationServer = Object.create(server) as McpServer;
  const originalTool = server.tool.bind(server);
  registrationServer.tool = ((name: string, description: string, paramsSchema: any, handler: any) => {
    return originalTool(name, description, paramsSchema, async (args: unknown, extra: unknown) => {
      return runWithClients(defaultClientSet, () => Promise.resolve(handler(args, extra)));
    });
  }) as typeof server.tool;

  // Register all tool sets (skip debug tools in production)
  const toolSets: ToolRegistrationFn[] = [
    registerNotesTools,
    registerCalendarTools,
    registerTasksTools,
    registerContactsTools,
    registerTablesTools,
    registerWebDAVTools,
  ];

  if (process.env.NODE_ENV !== 'production') {
    toolSets.push(registerCalendarDebugTools);
  }

  // Register all tools
  toolSets.forEach((toolSet) => toolSet(registrationServer));

  // Register a simple hello tool for testing
  server.tool(
    prefixToolName('hello'),
    'A simple test tool to verify that the MCP server is working correctly',
    {},
    async () => {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              message: 'Hello from Nextcloud MCP!',
              timestamp: new Date().toISOString(),
              available_tools: [
                'Notes: nextcloud_notes_create_note, nextcloud_notes_update_note, nextcloud_notes_append_content, nextcloud_notes_search_notes, nextcloud_notes_delete_note',
                'Calendar: nextcloud_calendar_list_calendars, nextcloud_calendar_create_event, nextcloud_calendar_list_events, nextcloud_calendar_get_event, nextcloud_calendar_update_event, nextcloud_calendar_delete_event',
                'Tasks: nextcloud_tasks_list_task_lists, nextcloud_tasks_list_tasks, nextcloud_tasks_get_task, nextcloud_tasks_create_task, nextcloud_tasks_update_task, nextcloud_tasks_complete_task, nextcloud_tasks_delete_task',
                'Contacts: nextcloud_contacts_list_addressbooks, nextcloud_contacts_create_addressbook, nextcloud_contacts_delete_addressbook, nextcloud_contacts_list_contacts, nextcloud_contacts_create_contact, nextcloud_contacts_delete_contact',
                'Tables: nextcloud_tables_list_tables, nextcloud_tables_get_schema, nextcloud_tables_read_table, nextcloud_tables_insert_row, nextcloud_tables_update_row, nextcloud_tables_delete_row',
                'WebDAV: nextcloud_webdav_list_directory, nextcloud_webdav_read_file, nextcloud_webdav_write_file, nextcloud_webdav_create_directory, nextcloud_webdav_delete_resource, nextcloud_webdav_search_files'
              ],
              total_tools: 36,
            }, null, 2),
          },
        ],
      };
    }
  );

  return server.server;
}

// If this file is run directly, log a message
console.log('Nextcloud MCP module loaded');
