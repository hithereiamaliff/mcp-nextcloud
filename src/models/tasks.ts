/**
 * A task list: a CalDAV calendar that can store tasks (VTODO components).
 * These are the lists shown in the Nextcloud Tasks app.
 */
export interface TaskList {
  /** Identifier used as `listId` by the task tools (the calendar's URI segment). */
  id: string;
  displayName: string;
  color?: string;
  /** True when the current user cannot create, change or delete tasks in this list. */
  readOnly: boolean;
}

/** A task (VTODO) as returned by the task tools. Dates are ISO 8601 strings. */
export interface Task {
  /** Identifier used as `taskId` by the task tools (the task's .ics file name). */
  id: string;
  listId: string;
  uid: string;
  summary: string;
  description?: string;
  /** NEEDS-ACTION, IN-PROCESS, COMPLETED or CANCELLED. */
  status: string;
  completed: boolean;
  completedAt?: string;
  percentComplete?: number;
  /** 1 (highest) to 9 (lowest). Absent when the task has no priority. */
  priority?: number;
  priorityLabel?: 'high' | 'medium' | 'low';
  /** YYYY-MM-DD for all-day dates; date-times end in Z or a UTC offset, or have none when floating. */
  start?: string;
  due?: string;
  categories?: string[];
  /** UID of the parent task when this task is a subtask. */
  parentUid?: string;
  /** RRULE of a recurring task, e.g. FREQ=WEEKLY;BYDAY=MO. */
  recurrence?: string;
  location?: string;
  url?: string;
  created?: string;
  lastModified?: string;
}

/**
 * Fields that can be set when creating or updating a task. For updates, an
 * omitted field is left unchanged and an empty value removes the field.
 */
export interface TaskChanges {
  summary?: string;
  description?: string;
  start?: string;
  due?: string;
  priority?: number;
  categories?: string[];
  parentUid?: string;
}

export type TaskStatusFilter = 'open' | 'completed' | 'all';

export interface ListTasksOptions {
  listId?: string;
  status?: TaskStatusFilter;
  query?: string;
  limit?: number;
}

export interface ListTasksResult {
  /** Number of tasks returned. */
  count: number;
  /** Number of tasks that matched before `limit` was applied. */
  total: number;
  tasks: Task[];
  /** Task lists that could not be read when searching all lists. */
  errors?: { listId: string; error: string }[];
}

/** Outcome of ticking a task as done or reopening it. */
export interface CompletionResult {
  task: Task;
  /** False when the task already had the requested state and nothing was changed. */
  changed: boolean;
  /** Open subtasks that were completed along with the task. */
  completedSubtasks?: Task[];
  /** Completed parent tasks that were reopened along with the task. */
  reopenedParents?: Task[];
  /** Set when a recurring task moved on to its next occurrence instead of being closed. */
  recurrence?: {
    completedOccurrence: string;
    nextOccurrence: string;
  };
  note?: string;
}
