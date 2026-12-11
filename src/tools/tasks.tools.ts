import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { getClient } from '../utils/client-manager.js';
import { TasksClient } from '../client/tasks.js';
import { Task } from '../models/tasks.js';
import { prefixToolName } from '../utils/tool-naming.js';

const DATE_FORMAT_HELP =
  'Use YYYY-MM-DD for an all-day date, or an ISO 8601 date-time such as 2026-12-20T17:00:00+08:00. ' +
  'A date-time without an offset is saved as floating local time.';

const listIdSchema = z
  .string()
  .describe('Task list id from nextcloud_tasks_list_task_lists (also the listId of every task)');
const taskIdSchema = z
  .string()
  .describe('Task id from nextcloud_tasks_list_tasks or nextcloud_tasks_create_task (the task uid also works)');

function jsonResult(data: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function brief(task: Task) {
  return { id: task.id, uid: task.uid, summary: task.summary };
}

/**
 * Register Tasks tools (Nextcloud Tasks app, CalDAV VTODO) with the MCP server
 * @param server MCP server instance
 */
export function registerTasksTools(server: McpServer) {
  server.tool(
    prefixToolName('tasks_list_task_lists'),
    'List the task lists of the Nextcloud Tasks app (CalDAV calendars that can hold tasks). Returns each ' +
      "list's id (pass it as listId to the other task tools), name, color and whether it is read-only.",
    {},
    async () => {
      const lists = await getClient(TasksClient).listTaskLists();
      return jsonResult(lists);
    }
  );

  server.tool(
    prefixToolName('tasks_list_tasks'),
    'List tasks from Nextcloud Tasks, from all task lists or from one list. By default only open tasks are ' +
      'returned, soonest due first. Each task includes the id and listId that the other task tools need, plus ' +
      'its uid, summary, status, due and start dates, priority, categories and parentUid (set for subtasks).',
    {
      listId: z.string().optional().describe('Only return tasks from this task list. Omit to search all task lists.'),
      status: z
        .enum(['open', 'completed', 'all'])
        .default('open')
        .describe("'open': not done yet; 'completed': done or cancelled; 'all': both"),
      query: z
        .string()
        .optional()
        .describe('Only return tasks whose summary, description or categories contain all of these words (case-insensitive)'),
      limit: z.number().int().min(1).max(1000).default(100).describe('Maximum number of tasks to return'),
    },
    async ({ listId, status, query, limit }) => {
      const result = await getClient(TasksClient).listTasks({ listId, status, query, limit });
      return jsonResult(result);
    }
  );

  server.tool(
    prefixToolName('tasks_get_task'),
    'Get all details of a single task.',
    {
      listId: listIdSchema,
      taskId: taskIdSchema,
    },
    async ({ listId, taskId }) => {
      const task = await getClient(TasksClient).getTask(listId, taskId);
      return jsonResult(task);
    }
  );

  server.tool(
    prefixToolName('tasks_create_task'),
    'Create a task (to-do) in a Nextcloud task list. Pass parentUid to create it as a subtask of another task.',
    {
      listId: listIdSchema,
      summary: z.string().describe('Task title'),
      description: z.string().optional().describe('Notes / description'),
      due: z.string().optional().describe(`Due date. ${DATE_FORMAT_HELP}`),
      start: z
        .string()
        .optional()
        .describe(`Start date. ${DATE_FORMAT_HELP} If due is also set, both must be dates or both date-times.`),
      priority: z
        .number()
        .int()
        .min(0)
        .max(9)
        .optional()
        .describe('1 = highest to 9 = lowest (the Tasks app shows 1-4 as high, 5 as medium, 6-9 as low); 0 = none'),
      categories: z.array(z.string()).optional().describe('Categories / tags'),
      parentUid: z
        .string()
        .optional()
        .describe('uid (or id) of a task in the same list, to create this task as its subtask'),
    },
    async ({ listId, ...input }) => {
      const result = await getClient(TasksClient).createTask(listId, input);
      return jsonResult(result);
    }
  );

  server.tool(
    prefixToolName('tasks_update_task'),
    'Change fields of an existing task. Only the fields you pass change; everything else (including reminders ' +
      'and data from other apps) is kept. Pass "" to clear description, due, start or parentUid, 0 to clear ' +
      'priority, or [] to clear categories. To tick a task as done or reopen it, use nextcloud_tasks_complete_task.',
    {
      listId: listIdSchema,
      taskId: taskIdSchema,
      summary: z.string().optional().describe('New title'),
      description: z.string().optional().describe('New notes / description, replacing the old one ("" removes it)'),
      due: z.string().optional().describe(`New due date ("" removes it). ${DATE_FORMAT_HELP}`),
      start: z.string().optional().describe(`New start date ("" removes it). ${DATE_FORMAT_HELP}`),
      priority: z
        .number()
        .int()
        .min(0)
        .max(9)
        .optional()
        .describe('1 = highest to 9 = lowest; 0 removes the priority'),
      categories: z
        .array(z.string())
        .optional()
        .describe('Replaces all categories / tags ([] removes them)'),
      parentUid: z
        .string()
        .optional()
        .describe('uid (or id) of a task in the same list to make this task its subtask; "" makes it a top-level task'),
    },
    async ({ listId, taskId, ...changes }) => {
      const result = await getClient(TasksClient).updateTask(listId, taskId, changes);
      return jsonResult(result);
    }
  );

  server.tool(
    prefixToolName('tasks_complete_task'),
    'Tick a task as done, or reopen it with completed: false. Works like the checkbox in the Nextcloud Tasks ' +
      'app: completing a task also completes its open subtasks, and reopening a subtask also reopens its ' +
      'completed parent tasks. Completing a recurring task ticks off the current occurrence and moves the task ' +
      'to its next date.',
    {
      listId: listIdSchema,
      taskId: taskIdSchema,
      completed: z.boolean().default(true).describe('true to mark the task done, false to reopen it'),
    },
    async ({ listId, taskId, completed }) => {
      const result = await getClient(TasksClient).setTaskCompleted(listId, taskId, completed);
      return jsonResult(result);
    }
  );

  server.tool(
    prefixToolName('tasks_delete_task'),
    'Delete a task. If the task has subtasks, nothing is deleted unless deleteSubtasks is true, which deletes ' +
      'the subtasks as well (as the Nextcloud Tasks app does). Deleting a recurring task deletes all its occurrences.',
    {
      listId: listIdSchema,
      taskId: taskIdSchema,
      deleteSubtasks: z
        .boolean()
        .default(false)
        .describe("Also delete the task's subtasks. Required when the task has subtasks."),
    },
    async ({ listId, taskId, deleteSubtasks }) => {
      const { deleted, deletedSubtasks } = await getClient(TasksClient).deleteTask(listId, taskId, {
        deleteSubtasks,
      });
      const subtaskCount = deletedSubtasks?.length ?? 0;
      return jsonResult({
        message:
          `Deleted task "${deleted.summary}"` +
          (subtaskCount > 0 ? ` and ${subtaskCount} subtask${subtaskCount === 1 ? '' : 's'}` : '') +
          '.',
        deleted: brief(deleted),
        ...(deletedSubtasks ? { deletedSubtasks: deletedSubtasks.map(brief) } : {}),
      });
    }
  );
}
