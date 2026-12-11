import { randomUUID } from 'crypto';
import axios, { AxiosRequestConfig, AxiosResponse } from 'axios';
import { XMLParser } from 'fast-xml-parser';
import ICAL from 'ical.js';
import { BaseNextcloudClient } from './base.js';
import {
  CompletionResult,
  ListTasksOptions,
  ListTasksResult,
  Task,
  TaskChanges,
  TaskList,
  TaskStatusFilter,
} from '../models/tasks.js';

const PRODID = '-//Nextcloud MCP//Tasks//EN';
const XML_CONTENT_TYPE = 'application/xml; charset=utf-8';
const REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 1000;
/** Upper bound when walking parent/subtask chains, to stay safe on cyclic data. */
const MAX_HIERARCHY_DEPTH = 50;
/** How often a save is retried when the task changed on the server in the meantime. */
const MAX_SAVE_ATTEMPTS = 3;
/** Upper bound on recurrence rule evaluation steps, so malformed rules cannot hang the server. */
const MAX_RECURRENCE_STEPS = 50_000;

const PROPFIND_TASK_LISTS = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:ic="http://apple.com/ns/ical/">
  <d:prop>
    <d:resourcetype/>
    <d:displayname/>
    <c:supported-calendar-component-set/>
    <ic:calendar-color/>
    <d:current-user-privilege-set/>
  </d:prop>
</d:propfind>`;

const PROPFIND_LIST_ACCESS = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:current-user-privilege-set/>
    <c:supported-calendar-component-set/>
  </d:prop>
</d:propfind>`;

/** Server-side pre-filter for open tasks; the exact status check happens client-side. */
const OPEN_TASKS_FILTER = '<c:prop-filter name="COMPLETED"><c:is-not-defined/></c:prop-filter>';

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  // Servers use different namespace prefixes (d:, D:, cal:, x1: ...), so match on local names only.
  removeNSPrefix: true,
  // Keep all values as strings: a list named "2024" must not become a number.
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  // Decodes numeric character references such as &#13; in calendar data.
  htmlEntities: true,
  isArray: (name: string) => ['response', 'propstat', 'comp', 'privilege'].includes(name),
});

/** Error raised by the tasks client. Its message is meant to be shown to the user. */
export class TasksError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'TasksError';
  }
}

/** The list exists but holds no task with the given id or UID. */
class TaskNotFoundError extends TasksError {}

/** A task as stored on the server: the parsed calendar object plus the data needed to write it back. */
interface StoredTask {
  listId: string;
  /** File name of the calendar object within the list. */
  id: string;
  etag?: string;
  calendar: ICAL.Component;
  /** The master VTODO (the one without RECURRENCE-ID). */
  vtodo: ICAL.Component;
}

interface DavResponse {
  href: string;
  prop?: Record<string, unknown>;
}

interface RecurrenceStep {
  completedOccurrence: string;
  nextOccurrence: string;
}

/**
 * Client for Nextcloud tasks, which are stored as VTODO components in CalDAV calendars.
 * Mirrors the behaviour of the Nextcloud Tasks app where it matters: completing a task
 * completes its open subtasks, reopening a subtask reopens its completed parents, and
 * completing a recurring task moves it to its next occurrence.
 */
export class TasksClient extends BaseNextcloudClient {
  public async listTaskLists(): Promise<TaskList[]> {
    const response = await this.dav('list the task lists', {
      method: 'PROPFIND',
      url: this.homePath(),
      headers: { Depth: '1', 'Content-Type': XML_CONTENT_TYPE },
      data: PROPFIND_TASK_LISTS,
    });

    const lists: TaskList[] = [];
    for (const { href, prop } of parseMultistatus(response.data)) {
      if (!prop || !hasKey(prop.resourcetype, 'calendar')) continue;
      if (!supportsTasks(prop['supported-calendar-component-set'])) continue;

      const id = lastPathSegment(href);
      if (!id) continue;

      const color = text(prop['calendar-color']).trim();
      lists.push({
        id,
        displayName: text(prop.displayname).trim() || id,
        ...(color ? { color } : {}),
        readOnly: !canWrite(prop['current-user-privilege-set']),
      });
    }
    return lists;
  }

  public async listTasks(options: ListTasksOptions = {}): Promise<ListTasksResult> {
    const status: TaskStatusFilter = options.status ?? 'open';
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? DEFAULT_LIST_LIMIT), 1), MAX_LIST_LIMIT);
    const singleList = options.listId !== undefined;
    const listIds = singleList
      ? [assertSafeId(options.listId as string, 'listId')]
      : (await this.listTaskLists()).map((list) => list.id);

    const filter = status === 'open' ? OPEN_TASKS_FILTER : '';
    const results = await Promise.allSettled(listIds.map((listId) => this.queryTasks(listId, filter)));

    const stored: StoredTask[] = [];
    const errors: { listId: string; error: string }[] = [];
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        stored.push(...result.value);
      } else if (singleList) {
        throw result.reason;
      } else {
        errors.push({ listId: listIds[index], error: errorMessage(result.reason) });
      }
    });

    const terms = (options.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const matches = stored
      .filter((task) => matchesStatus(task.vtodo, status) && matchesQuery(task.vtodo, terms))
      .sort(compareTasks);

    const tasks = matches.slice(0, limit).map((task) => this.toTask(task));
    return {
      count: tasks.length,
      total: matches.length,
      tasks,
      ...(errors.length > 0 ? { errors } : {}),
    };
  }

  public async getTask(listId: string, taskId: string): Promise<Task> {
    return this.toTask(await this.loadTask(listId, taskId));
  }

  public async createTask(
    listId: string,
    input: TaskChanges & { summary: string }
  ): Promise<{ task: Task; reopenedParents?: Task[] }> {
    const list = assertSafeId(listId, 'listId');
    if (!input.summary || !input.summary.trim()) {
      throw new TasksError('A task needs a summary (its title).');
    }

    const parentRef = input.parentUid?.trim();
    const parent = parentRef ? await this.findParent(list, parentRef) : undefined;

    const uid = randomUUID();
    const calendar = new ICAL.Component(['vcalendar', [], []]);
    calendar.updatePropertyWithValue('prodid', PRODID);
    calendar.updatePropertyWithValue('version', '2.0');
    const vtodo = new ICAL.Component('vtodo');
    calendar.addSubcomponent(vtodo);
    vtodo.updatePropertyWithValue('uid', uid);
    vtodo.updatePropertyWithValue('created', nowUtc());

    const stored: StoredTask = { listId: list, id: `${uid}.ics`, calendar, vtodo };
    applyChanges(stored, { ...input, parentUid: parent ? uidOf(parent) : undefined });
    touch(vtodo);
    await this.putTask(stored, 'create');

    // Like the Tasks app: adding an open subtask to a completed task reopens it.
    const reopenedParents = parent && isClosed(parent.vtodo) ? await this.reopenAncestors(stored) : [];
    return {
      task: this.toTask(stored),
      ...(reopenedParents.length > 0 ? { reopenedParents } : {}),
    };
  }

  public async updateTask(
    listId: string,
    taskId: string,
    changes: TaskChanges
  ): Promise<{ task: Task; reopenedParents?: Task[] }> {
    if (Object.values(changes).every((value) => value === undefined)) {
      throw new TasksError('Nothing to update: pass at least one field to change.');
    }

    const target = await this.loadTask(listId, taskId);
    const parentRef = changes.parentUid?.trim();
    const newParent = parentRef ? await this.checkNewParent(target, parentRef) : undefined;
    const resolvedChanges: TaskChanges = newParent ? { ...changes, parentUid: uidOf(newParent) } : changes;

    const { stored } = await this.saveChange(target, (task) => {
      applyChanges(task, resolvedChanges);
      return true;
    });

    const reopenedParents =
      newParent && isClosed(newParent.vtodo) && !isClosed(stored.vtodo)
        ? await this.reopenAncestors(stored)
        : [];
    return {
      task: this.toTask(stored),
      ...(reopenedParents.length > 0 ? { reopenedParents } : {}),
    };
  }

  /** Ticks a task as done (`completed: true`) or reopens it (`completed: false`). */
  public async setTaskCompleted(listId: string, taskId: string, completed: boolean): Promise<CompletionResult> {
    const target = await this.loadTask(listId, taskId);
    return completed ? this.completeTask(target) : this.reopenTask(target);
  }

  /**
   * Deletes a task. A task with subtasks is only deleted when `deleteSubtasks` is true,
   * in which case its subtasks are deleted as well (as the Tasks app does).
   */
  public async deleteTask(
    listId: string,
    taskId: string,
    options: { deleteSubtasks?: boolean } = {}
  ): Promise<{ deleted: Task; deletedSubtasks?: Task[] }> {
    const target = await this.loadTask(listId, taskId);
    const subtasks = await this.findSubtasks(target, { openOnly: false });

    if (subtasks.length > 0 && !options.deleteSubtasks) {
      const names = subtasks.slice(0, 10).map((task) => `"${summaryOf(task)}"`).join(', ');
      const more = subtasks.length > 10 ? ', ...' : '';
      throw new TasksError(
        `Nothing was deleted: task "${summaryOf(target)}" has ${subtasks.length} subtask(s) (${names}${more}). ` +
          'To delete them too, call again with deleteSubtasks: true. To keep them, first turn them into ' +
          'top-level tasks with nextcloud_tasks_update_task (parentUid: "").'
      );
    }

    // Delete the deepest subtasks first, the task itself last.
    for (const subtask of [...subtasks].reverse()) {
      await this.removeTask(subtask);
    }
    await this.removeTask(target);

    return {
      deleted: this.toTask(target),
      ...(subtasks.length > 0 ? { deletedSubtasks: subtasks.map((task) => this.toTask(task)) } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Completion
  // ---------------------------------------------------------------------------

  private async completeTask(target: StoredTask): Promise<CompletionResult> {
    if (isCompleted(target.vtodo)) {
      return { task: this.toTask(target), changed: false, note: 'The task was already completed.' };
    }

    // Like the Tasks app: completing a task also completes its open subtasks.
    const subtasks = await this.findSubtasks(target, { openOnly: true });
    const completedSubtasks: Task[] = [];
    for (const subtask of [...subtasks].reverse()) {
      const { stored, changed } = await this.saveChange(subtask, (task) => {
        if (isClosed(task.vtodo)) return false;
        markDone(task);
        return true;
      });
      if (changed) completedSubtasks.push(this.toTask(stored));
    }

    let recurrence: RecurrenceStep | undefined;
    const { stored, changed } = await this.saveChange(target, (task) => {
      if (isCompleted(task.vtodo)) return false;
      recurrence = markDone(task);
      return true;
    });

    return {
      task: this.toTask(stored),
      changed,
      ...(completedSubtasks.length > 0 ? { completedSubtasks } : {}),
      ...(recurrence
        ? {
            recurrence,
            note:
              'This is a recurring task: the current occurrence was ticked off and the task moved on to its ' +
              'next occurrence, so it stays open.',
          }
        : {}),
    };
  }

  private async reopenTask(target: StoredTask): Promise<CompletionResult> {
    if (!isClosed(target.vtodo)) {
      return { task: this.toTask(target), changed: false, note: 'The task was already open.' };
    }

    const { stored, changed } = await this.saveChange(target, (task) => {
      if (!isClosed(task.vtodo)) return false;
      markOpen(task);
      return true;
    });

    // Like the Tasks app: reopening a subtask also reopens its completed parent tasks.
    const reopenedParents = await this.reopenAncestors(stored);
    return {
      task: this.toTask(stored),
      changed,
      ...(reopenedParents.length > 0 ? { reopenedParents } : {}),
    };
  }

  /** Reopens the closed parent, grandparent, ... of a task, stopping at the first open one. */
  private async reopenAncestors(task: StoredTask): Promise<Task[]> {
    const reopened: Task[] = [];
    const seen = new Set<string>([uidOf(task)]);
    let parentUid = parentUidOf(task.vtodo);

    for (let depth = 0; parentUid && !seen.has(parentUid) && depth < MAX_HIERARCHY_DEPTH; depth++) {
      seen.add(parentUid);
      const parent = await this.findTaskByUid(task.listId, parentUid);
      if (!parent || !isClosed(parent.vtodo)) break;

      const { stored, changed } = await this.saveChange(parent, (candidate) => {
        if (!isClosed(candidate.vtodo)) return false;
        markOpen(candidate);
        return true;
      });
      if (changed) reopened.push(this.toTask(stored));
      parentUid = parentUidOf(stored.vtodo);
    }
    return reopened;
  }

  // ---------------------------------------------------------------------------
  // Subtasks
  // ---------------------------------------------------------------------------

  /**
   * Returns all subtasks of a task (children, grandchildren, ...), parents before children.
   * With `openOnly`, closed subtasks and everything below them are skipped.
   */
  private async findSubtasks(root: StoredTask, { openOnly }: { openOnly: boolean }): Promise<StoredTask[]> {
    const rootUid = uidOf(root);
    const directChildren = await this.findChildren(root.listId, rootUid);
    if (directChildren.length === 0) return [];

    // There are subtasks: read the whole list once and walk the hierarchy in memory.
    const childrenByParent = new Map<string, StoredTask[]>();
    for (const task of await this.queryTasks(root.listId)) {
      const parentUid = parentUidOf(task.vtodo);
      if (!parentUid) continue;
      const siblings = childrenByParent.get(parentUid) ?? [];
      siblings.push(task);
      childrenByParent.set(parentUid, siblings);
    }

    const result: StoredTask[] = [];
    const seen = new Set<string>([rootUid]);
    const queue = [rootUid];
    while (queue.length > 0) {
      const parentUid = queue.shift() as string;
      for (const child of childrenByParent.get(parentUid) ?? []) {
        const childUid = uidOf(child);
        if (seen.has(childUid) || (openOnly && isClosed(child.vtodo))) continue;
        seen.add(childUid);
        result.push(child);
        queue.push(childUid);
      }
    }
    return result;
  }

  private async findChildren(listId: string, parentUid: string): Promise<StoredTask[]> {
    const candidates = await this.queryTasks(
      listId,
      `<c:prop-filter name="RELATED-TO"><c:text-match collation="i;octet">${xmlEscape(parentUid)}</c:text-match></c:prop-filter>`
    );
    return candidates.filter((task) => parentUidOf(task.vtodo) === parentUid);
  }

  /** Looks up a parent task by its UID or id. Subtasks must be in the same list as their parent. */
  private async findParent(listId: string, parentRef: string): Promise<StoredTask> {
    try {
      return await this.loadTask(listId, parentRef);
    } catch (error) {
      if (!(error instanceof TaskNotFoundError)) throw error;
      throw new TasksError(
        `Parent task "${parentRef}" was not found in list "${listId}". A subtask must be in the same list as ` +
          'its parent.'
      );
    }
  }

  /** Validates a new parent for `target`: it must exist in the same list and must not be one of its subtasks. */
  private async checkNewParent(target: StoredTask, parentRef: string): Promise<StoredTask> {
    const targetUid = uidOf(target);
    const parent = await this.findParent(target.listId, parentRef);
    const parentUid = uidOf(parent);
    if (parentUid === targetUid) {
      throw new TasksError('A task cannot be its own parent.');
    }

    const seen = new Set<string>([parentUid]);
    let ancestorUid = parentUidOf(parent.vtodo);
    for (let depth = 0; ancestorUid && !seen.has(ancestorUid) && depth < MAX_HIERARCHY_DEPTH; depth++) {
      if (ancestorUid === targetUid) {
        throw new TasksError(
          `Task "${summaryOf(parent)}" is a subtask of "${summaryOf(target)}", so it cannot also be its parent.`
        );
      }
      seen.add(ancestorUid);
      const ancestor = await this.findTaskByUid(target.listId, ancestorUid);
      ancestorUid = ancestor ? parentUidOf(ancestor.vtodo) : undefined;
    }
    return parent;
  }

  // ---------------------------------------------------------------------------
  // Loading and saving
  // ---------------------------------------------------------------------------

  /** Loads a task by its id (file name). Also accepts the file name without ".ics", or the task's UID. */
  private async loadTask(listId: string, taskId: string): Promise<StoredTask> {
    const list = assertSafeId(listId, 'listId');
    const id = assertSafeId(taskId, 'taskId');

    const fileNames = id.toLowerCase().endsWith('.ics') ? [id] : [id, `${id}.ics`];
    for (const fileName of fileNames) {
      try {
        return await this.fetchTask(list, fileName);
      } catch (error) {
        if (!hasStatus(error, 404)) throw error;
      }
    }

    // Not a file name: look the task up by UID. This also reports a missing list.
    const uid = id.replace(/\.ics$/i, '');
    const candidates = await this.queryTasks(
      list,
      `<c:prop-filter name="UID"><c:text-match collation="i;octet">${xmlEscape(uid)}</c:text-match></c:prop-filter>`
    );
    const found =
      candidates.find((task) => uidOf(task) === id) ?? candidates.find((task) => uidOf(task) === uid);
    if (found) return found;

    throw new TaskNotFoundError(
      `Task "${taskId}" was not found in list "${list}". Use nextcloud_tasks_list_tasks to look up task ids.`,
      404
    );
  }

  private async fetchTask(listId: string, id: string): Promise<StoredTask> {
    const response = await this.dav(`read task "${id}"`, {
      method: 'GET',
      url: this.taskPath(listId, id),
      headers: { Accept: 'text/calendar' },
    });
    const stored = parseStoredTask(listId, id, response.data, headerValue(response.headers.etag));
    if (!stored) {
      throw new TasksError(`"${id}" in list "${listId}" is not a task (it contains no VTODO).`);
    }
    return stored;
  }

  private async findTaskByUid(listId: string, uid: string): Promise<StoredTask | undefined> {
    const candidates = await this.queryTasks(
      listId,
      `<c:prop-filter name="UID"><c:text-match collation="i;octet">${xmlEscape(uid)}</c:text-match></c:prop-filter>`
    );
    return candidates.find((task) => uidOf(task) === uid);
  }

  /** Runs a calendar-query REPORT for the tasks of a list, with an optional extra VTODO filter. */
  private async queryTasks(listId: string, vtodoFilter = ''): Promise<StoredTask[]> {
    const body = `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:getetag/>
    <c:calendar-data/>
  </d:prop>
  <c:filter>
    <c:comp-filter name="VCALENDAR">
      <c:comp-filter name="VTODO">${vtodoFilter}</c:comp-filter>
    </c:comp-filter>
  </c:filter>
</c:calendar-query>`;

    let response: AxiosResponse<string>;
    try {
      response = await this.dav(`read the tasks of list "${listId}"`, {
        method: 'REPORT',
        url: this.listPath(listId),
        headers: { Depth: '1', 'Content-Type': XML_CONTENT_TYPE },
        data: body,
      });
    } catch (error) {
      throw listNotFound(error, listId);
    }

    const tasks: StoredTask[] = [];
    for (const { href, prop } of parseMultistatus(response.data)) {
      const data = prop ? text(prop['calendar-data']) : '';
      if (!data) continue;
      // Skip entries that cannot be parsed instead of failing the whole list.
      const stored = parseStoredTask(listId, lastPathSegment(href), data, text(prop?.getetag).trim());
      if (stored) tasks.push(stored);
    }
    return tasks;
  }

  /**
   * Applies `mutate` to a task and saves it. If the task changed on the server in the meantime,
   * the latest version is fetched and the change is applied again. `mutate` returns false when
   * there is nothing to change.
   */
  private async saveChange(
    initial: StoredTask,
    mutate: (task: StoredTask) => boolean
  ): Promise<{ stored: StoredTask; changed: boolean }> {
    let stored = initial;
    for (let attempt = 1; ; attempt++) {
      if (!mutate(stored)) return { stored, changed: false };
      touch(stored.vtodo);
      try {
        await this.putTask(stored, 'update');
        return { stored, changed: true };
      } catch (error) {
        if (!hasStatus(error, 412) || attempt >= MAX_SAVE_ATTEMPTS) throw error;
        stored = await this.fetchTask(stored.listId, stored.id);
      }
    }
  }

  private async putTask(stored: StoredTask, mode: 'create' | 'update'): Promise<void> {
    const headers: Record<string, string> = { 'Content-Type': 'text/calendar; charset=utf-8' };
    if (mode === 'create') {
      headers['If-None-Match'] = '*';
    } else if (stored.etag) {
      headers['If-Match'] = stored.etag;
    }

    const action =
      mode === 'create' ? `create the task in list "${stored.listId}"` : `save task "${summaryOf(stored)}"`;
    let response: AxiosResponse<string>;
    try {
      response = await this.dav(action, {
        method: 'PUT',
        url: this.taskPath(stored.listId, stored.id),
        headers,
        data: `${stored.calendar.toString()}\r\n`,
      });
    } catch (error) {
      throw await this.explainWriteFailure(error, stored.listId);
    }
    stored.etag = headerValue(response.headers.etag);
  }

  private async removeTask(stored: StoredTask): Promise<void> {
    try {
      await this.dav(`delete task "${summaryOf(stored)}"`, {
        method: 'DELETE',
        url: this.taskPath(stored.listId, stored.id),
      });
    } catch (error) {
      const explained = await this.explainWriteFailure(error, stored.listId);
      // A 404 from a writable list means the task is already gone, which is fine.
      if (explained === error && hasStatus(error, 404)) return;
      throw explained;
    }
  }

  /**
   * Nextcloud answers writes to a list shared read-only with 404 (older versions: 403), and a 404 may
   * also mean the list itself is gone. Checks the list to report what actually went wrong.
   */
  private async explainWriteFailure(error: unknown, listId: string): Promise<unknown> {
    if (!hasStatus(error, 403) && !hasStatus(error, 404)) return error;

    let response: AxiosResponse<string>;
    try {
      response = await this.dav(`check access to list "${listId}"`, {
        method: 'PROPFIND',
        url: this.listPath(listId),
        headers: { Depth: '0', 'Content-Type': XML_CONTENT_TYPE },
        data: PROPFIND_LIST_ACCESS,
      });
    } catch (checkError) {
      return hasStatus(checkError, 404) ? listNotFound(checkError, listId) : error;
    }

    const prop = parseMultistatus(response.data)[0]?.prop;
    if (!prop) return error;
    if (!canWrite(prop['current-user-privilege-set'])) {
      return new TasksError(
        `Task list "${listId}" is read-only for this account (for example, it is shared with you without edit ` +
          'rights), so its tasks cannot be created, changed or deleted.',
        403
      );
    }
    if (!supportsTasks(prop['supported-calendar-component-set'])) {
      return new TasksError(
        `"${listId}" is a calendar for events and cannot hold tasks. Use nextcloud_tasks_list_task_lists to ` +
          'find a task list.',
        403
      );
    }
    return error;
  }

  // ---------------------------------------------------------------------------
  // HTTP
  // ---------------------------------------------------------------------------

  private homePath(): string {
    return `/remote.php/dav/calendars/${encodeURIComponent(this.username)}/`;
  }

  private listPath(listId: string): string {
    return `${this.homePath()}${encodeURIComponent(assertSafeId(listId, 'listId'))}/`;
  }

  private taskPath(listId: string, taskId: string): string {
    return `${this.listPath(listId)}${encodeURIComponent(assertSafeId(taskId, 'taskId'))}`;
  }

  /** Sends a WebDAV request and throws a TasksError for any non-2xx response. */
  private async dav(action: string, config: AxiosRequestConfig): Promise<AxiosResponse<string>> {
    let response: AxiosResponse<string>;
    try {
      response = await this.client.request<string>({
        timeout: REQUEST_TIMEOUT_MS,
        ...config,
        responseType: 'text',
        transformResponse: [(data: unknown) => data],
        validateStatus: () => true,
      });
    } catch (error) {
      const reason = axios.isAxiosError(error) ? error.message : String(error);
      throw new TasksError(`Could not reach Nextcloud to ${action}: ${reason}`);
    }

    if (response.status >= 200 && response.status < 300) {
      return response;
    }
    throw httpError(action, response);
  }

  // ---------------------------------------------------------------------------
  // Conversion
  // ---------------------------------------------------------------------------

  private toTask(stored: StoredTask): Task {
    const vtodo = stored.vtodo;
    const status = stringProp(vtodo, 'status')?.toUpperCase();
    const completed = isCompleted(vtodo);

    const task: Task = {
      id: stored.id,
      listId: stored.listId,
      uid: uidOf(stored),
      summary: stringProp(vtodo, 'summary') ?? '',
      status: status || (completed ? 'COMPLETED' : 'NEEDS-ACTION'),
      completed,
    };

    const description = stringProp(vtodo, 'description');
    if (description) task.description = description;
    const completedAt = formatTime(vtodo.getFirstProperty('completed'));
    if (completedAt) task.completedAt = completedAt;
    const percentComplete = numberProp(vtodo, 'percent-complete');
    if (percentComplete !== undefined) task.percentComplete = percentComplete;
    const priority = numberProp(vtodo, 'priority');
    if (priority !== undefined && priority > 0) {
      task.priority = priority;
      task.priorityLabel = priority < 5 ? 'high' : priority === 5 ? 'medium' : 'low';
    }
    const start = formatTime(vtodo.getFirstProperty('dtstart'));
    if (start) task.start = start;
    const due = formatTime(vtodo.getFirstProperty('due'));
    if (due) task.due = due;
    const categories = categoriesOf(vtodo);
    if (categories.length > 0) task.categories = categories;
    const parentUid = parentUidOf(vtodo);
    if (parentUid) task.parentUid = parentUid;
    const rrule = vtodo.getFirstPropertyValue('rrule');
    if (rrule) task.recurrence = rrule.toString();
    const location = stringProp(vtodo, 'location');
    if (location) task.location = location;
    const url = stringProp(vtodo, 'url');
    if (url) task.url = url;
    const created = formatTime(vtodo.getFirstProperty('created'));
    if (created) task.created = created;
    const lastModified = formatTime(vtodo.getFirstProperty('last-modified'));
    if (lastModified) task.lastModified = lastModified;

    return task;
  }
}

// -----------------------------------------------------------------------------
// Editing VTODOs
// -----------------------------------------------------------------------------

function applyChanges(stored: StoredTask, changes: TaskChanges): void {
  const vtodo = stored.vtodo;

  if (changes.summary !== undefined) {
    const summary = changes.summary.trim();
    if (!summary) throw new TasksError('The summary (title) cannot be empty.');
    vtodo.updatePropertyWithValue('summary', summary);
  }

  if (changes.description !== undefined) {
    // Also drop the HTML variant so other apps do not keep showing the old text (the Tasks app does the same).
    vtodo.removeAllProperties('x-alt-desc');
    vtodo.removeAllProperties('description');
    if (changes.description.trim() !== '') {
      vtodo.addPropertyWithValue('description', changes.description);
    }
  }

  if (changes.start !== undefined) {
    setDate(vtodo, 'dtstart', changes.start);
  }

  if (changes.due !== undefined) {
    // DUE and DURATION are mutually exclusive.
    vtodo.removeAllProperties('duration');
    setDate(vtodo, 'due', changes.due);
  }

  if (changes.priority !== undefined) {
    const priority = changes.priority;
    if (!Number.isInteger(priority) || priority < 0 || priority > 9) {
      throw new TasksError('Priority must be a whole number from 0 (none) to 9.');
    }
    vtodo.removeAllProperties('priority');
    if (priority > 0) vtodo.addPropertyWithValue('priority', priority);
  }

  if (changes.categories !== undefined) {
    vtodo.removeAllProperties('categories');
    const categories = [...new Set(changes.categories.map((category) => category.trim()).filter(Boolean))];
    if (categories.length > 0) {
      const property = new ICAL.Property('categories', vtodo);
      property.setValues(categories);
      vtodo.addProperty(property);
    }
  }

  if (changes.parentUid !== undefined) {
    for (const relation of parentRelations(vtodo)) {
      vtodo.removeProperty(relation);
    }
    const parentUid = changes.parentUid.trim();
    if (parentUid) {
      // No RELTYPE parameter: PARENT is the default, and this is what the Tasks app writes.
      vtodo.addPropertyWithValue('related-to', parentUid);
    }
  }

  assertValidDates(vtodo);
}

function setDate(vtodo: ICAL.Component, name: 'dtstart' | 'due', input: string): void {
  vtodo.removeAllProperties(name);
  if (input.trim() === '') return;
  vtodo.addPropertyWithValue(name, parseDateInput(input, name === 'due' ? 'due date' : 'start date'));
}

/** Nextcloud rejects tasks whose DUE and DTSTART differ in type or are out of order; explain that up front. */
function assertValidDates(vtodo: ICAL.Component): void {
  const startProp = vtodo.getFirstProperty('dtstart');
  const dueProp = vtodo.getFirstProperty('due');
  const start = startProp?.getFirstValue();
  const due = dueProp?.getFirstValue();
  if (!(start instanceof ICAL.Time) || !(due instanceof ICAL.Time)) return;

  if (start.isDate !== due.isDate) {
    throw new TasksError(
      `The start (${formatTime(startProp)}) and due (${formatTime(dueProp)}) must either both be all-day dates ` +
        '(YYYY-MM-DD) or both include a time. Change or clear the other one in the same call.'
    );
  }
  if (due.compare(start) < 0) {
    throw new TasksError(
      `The due date (${formatTime(dueProp)}) cannot be before the start date (${formatTime(startProp)}).`
    );
  }
}

function markDone(stored: StoredTask): RecurrenceStep | undefined {
  const step = advanceRecurrence(stored);
  if (step) return step;

  const vtodo = stored.vtodo;
  vtodo.updatePropertyWithValue('percent-complete', 100);
  vtodo.updatePropertyWithValue('completed', nowUtc());
  vtodo.updatePropertyWithValue('status', 'COMPLETED');
  return undefined;
}

function markOpen(stored: StoredTask): void {
  const vtodo = stored.vtodo;
  vtodo.removeAllProperties('completed');
  vtodo.removeAllProperties('percent-complete');
  vtodo.updatePropertyWithValue('status', 'NEEDS-ACTION');
}

/**
 * For a recurring task, ticks off the current occurrence by moving the due (and start) date to the
 * next occurrence, as the Tasks app does. Returns undefined when the task should simply be completed:
 * it does not recur, has no date to recur from, or this was its last occurrence.
 */
function advanceRecurrence(stored: StoredTask): RecurrenceStep | undefined {
  const vtodo = stored.vtodo;
  const rruleProp = vtodo.getFirstProperty('rrule');
  const rule = rruleProp?.getFirstValue();
  if (!rruleProp || !(rule instanceof ICAL.Recur)) return undefined;

  const dueProp = vtodo.getFirstProperty('due');
  const startProp = vtodo.getFirstProperty('dtstart');
  const anchorProp = dueProp ?? startProp;
  const anchor = anchorProp?.getFirstValue();
  if (!anchorProp || !(anchor instanceof ICAL.Time)) return undefined;
  if (typeof rule.count === 'number' && rule.count <= 1) return undefined;

  const next = nextOccurrence(rule, anchor, summaryOf(stored));
  if (!next) return undefined;

  const completedOccurrence = formatTime(anchorProp) ?? '';
  const start = startProp?.getFirstValue();
  // Keep the distance between start and due when both are set.
  const startOffset = dueProp && start instanceof ICAL.Time ? start.subtractDate(anchor) : undefined;

  const nextAnchor = anchor.clone();
  nextAnchor.year = next.year;
  nextAnchor.month = next.month;
  nextAnchor.day = next.day;
  nextAnchor.hour = next.hour;
  nextAnchor.minute = next.minute;
  nextAnchor.second = next.second;
  anchorProp.setValue(nextAnchor);

  if (startProp && startOffset) {
    const nextStart = nextAnchor.clone();
    nextStart.addDuration(startOffset);
    startProp.setValue(nextStart);
  }

  if (typeof rule.count === 'number') {
    const remaining = rule.clone();
    remaining.count = rule.count - 1;
    rruleProp.setValue(remaining);
  }

  vtodo.removeAllProperties('completed');
  vtodo.removeAllProperties('percent-complete');
  vtodo.removeAllProperties('status');

  return { completedOccurrence, nextOccurrence: formatTime(anchorProp) ?? '' };
}

/** Finds the first occurrence of `rule` after `anchor`, evaluated in floating time like the Tasks app does. */
function nextOccurrence(rule: ICAL.Recur, anchor: ICAL.Time, summary: string): ICAL.Time | null {
  const start = ICAL.Time.fromData({
    year: anchor.year,
    month: anchor.month,
    day: anchor.day,
    hour: anchor.hour,
    minute: anchor.minute,
    second: anchor.second,
    isDate: anchor.isDate,
  });

  try {
    const iterator = rule.iterator(start);
    // ical.js loops without limit on rules that can never match; cap the work instead of hanging.
    const checkRules = iterator.check_contracting_rules.bind(iterator);
    let steps = 0;
    iterator.check_contracting_rules = () => {
      if (++steps > MAX_RECURRENCE_STEPS) throw new Error('the rule never produces a next date');
      return checkRules();
    };

    for (let candidate = iterator.next(); candidate; candidate = iterator.next()) {
      if (candidate.compare(start) > 0) return candidate;
      if (steps > MAX_RECURRENCE_STEPS) break;
    }
    return null;
  } catch (error) {
    throw new TasksError(
      `Could not work out the next occurrence of recurring task "${summary}" (RRULE ${rule.toString()}): ` +
        `${errorMessage(error)}. Nothing was changed; tick it off in the Nextcloud Tasks app instead.`
    );
  }
}

function touch(vtodo: ICAL.Component): void {
  const now = nowUtc();
  vtodo.updatePropertyWithValue('dtstamp', now);
  vtodo.updatePropertyWithValue('last-modified', now);
}

function nowUtc(): ICAL.Time {
  return ICAL.Time.fromJSDate(new Date(), true);
}

// -----------------------------------------------------------------------------
// Reading VTODOs
// -----------------------------------------------------------------------------

function parseStoredTask(listId: string, id: string, ics: string, etag?: string): StoredTask | undefined {
  let calendar: ICAL.Component;
  try {
    const jcal = ICAL.parse(ics.trim());
    calendar = new ICAL.Component(Array.isArray(jcal[0]) ? jcal[0] : jcal);
  } catch {
    return undefined;
  }

  const todos = calendar.getAllSubcomponents('vtodo');
  if (todos.length === 0) return undefined;
  const vtodo = todos.find((todo) => !todo.hasProperty('recurrence-id')) ?? todos[0];
  return { listId, id, etag: etag || undefined, calendar, vtodo };
}

function uidOf(stored: StoredTask): string {
  return stringProp(stored.vtodo, 'uid') ?? '';
}

function summaryOf(stored: StoredTask): string {
  return stringProp(stored.vtodo, 'summary') || uidOf(stored);
}

function stringProp(component: ICAL.Component, name: string): string | undefined {
  const value = component.getFirstPropertyValue(name);
  if (value === null || value === undefined) return undefined;
  return typeof value === 'string' ? value : value.toString();
}

function numberProp(component: ICAL.Component, name: string): number | undefined {
  const value = component.getFirstPropertyValue(name);
  const number = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(number) ? number : undefined;
}

function categoriesOf(vtodo: ICAL.Component): string[] {
  return vtodo
    .getAllProperties('categories')
    .flatMap((property) => property.getValues())
    .map((value) => String(value).trim())
    .filter(Boolean);
}

/** RELATED-TO properties that point at the parent task (RELTYPE=PARENT, which is also the default). */
function parentRelations(vtodo: ICAL.Component): ICAL.Property[] {
  return vtodo.getAllProperties('related-to').filter((property) => {
    const relType = property.getParameter('reltype');
    return !relType || String(relType).toUpperCase() === 'PARENT';
  });
}

function parentUidOf(vtodo: ICAL.Component): string | undefined {
  const relation = parentRelations(vtodo)[0];
  const value = relation?.getFirstValue();
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function isCompleted(vtodo: ICAL.Component): boolean {
  return vtodo.hasProperty('completed') || stringProp(vtodo, 'status')?.toUpperCase() === 'COMPLETED';
}

/** Closed means done or cancelled, as in the Tasks app. */
function isClosed(vtodo: ICAL.Component): boolean {
  return isCompleted(vtodo) || stringProp(vtodo, 'status')?.toUpperCase() === 'CANCELLED';
}

function matchesStatus(vtodo: ICAL.Component, status: TaskStatusFilter): boolean {
  if (status === 'all') return true;
  return status === 'completed' ? isClosed(vtodo) : !isClosed(vtodo);
}

function matchesQuery(vtodo: ICAL.Component, terms: string[]): boolean {
  if (terms.length === 0) return true;
  const haystack = [stringProp(vtodo, 'summary'), stringProp(vtodo, 'description'), ...categoriesOf(vtodo)]
    .filter(Boolean)
    .join('\n')
    .toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

/** Open tasks first, by due date then priority; then closed tasks, most recently completed first. */
function compareTasks(a: StoredTask, b: StoredTask): number {
  const aClosed = isClosed(a.vtodo);
  const bClosed = isClosed(b.vtodo);
  if (aClosed !== bClosed) return aClosed ? 1 : -1;

  if (!aClosed) {
    const byDue = compareOptional(timeKey(a.vtodo, 'due'), timeKey(b.vtodo, 'due'));
    if (byDue !== 0) return byDue;
    const byPriority = compareOptional(priorityKey(a.vtodo), priorityKey(b.vtodo));
    if (byPriority !== 0) return byPriority;
  } else {
    const byCompleted = compareOptional(timeKey(b.vtodo, 'completed'), timeKey(a.vtodo, 'completed'));
    if (byCompleted !== 0) return byCompleted;
  }
  return summaryOf(a).localeCompare(summaryOf(b));
}

/** Compares numbers, sorting missing values last. */
function compareOptional(a: number | undefined, b: number | undefined): number {
  if (a === undefined || b === undefined) return a === b ? 0 : a === undefined ? 1 : -1;
  return a - b;
}

function timeKey(vtodo: ICAL.Component, name: string): number | undefined {
  const value = vtodo.getFirstPropertyValue(name);
  return value instanceof ICAL.Time ? value.toUnixTime() : undefined;
}

function priorityKey(vtodo: ICAL.Component): number | undefined {
  const priority = numberProp(vtodo, 'priority');
  return priority !== undefined && priority > 0 ? priority : undefined;
}

// -----------------------------------------------------------------------------
// Dates
// -----------------------------------------------------------------------------

/**
 * Formats a DATE or DATE-TIME property for output: YYYY-MM-DD for dates; date-times end in Z (UTC),
 * a UTC offset (time zone known), " (TZID)" (time zone unknown) or nothing (floating time).
 */
function formatTime(property: ICAL.Property | null | undefined): string | undefined {
  const value = property?.getFirstValue();
  if (!property || !(value instanceof ICAL.Time)) return undefined;

  const date = `${pad(value.year, 4)}-${pad(value.month)}-${pad(value.day)}`;
  if (value.isDate) return date;

  const local = `${date}T${pad(value.hour)}:${pad(value.minute)}:${pad(value.second)}`;
  const tzid = property.getParameter('tzid');
  if (value.zone === ICAL.Timezone.utcTimezone || /^(etc\/)?(utc|gmt)$/i.test(String(tzid ?? ''))) {
    return `${local}Z`;
  }
  if (!tzid) return local;

  const zone = value.zone;
  if (zone instanceof ICAL.Timezone && zone.component) {
    try {
      return `${local}${formatOffset(value.utcOffset())}`;
    } catch {
      // Fall through to the time zone name.
    }
  }
  return `${local} (${tzid})`;
}

function formatOffset(seconds: number): string {
  const sign = seconds < 0 ? '-' : '+';
  const minutes = Math.round(Math.abs(seconds) / 60);
  return `${sign}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

/**
 * Parses a user-supplied date: YYYY-MM-DD becomes an all-day date, a date-time with Z or an offset
 * is stored in UTC, and a date-time without an offset is stored as floating (local) time.
 */
function parseDateInput(input: string, label: string): ICAL.Time {
  const value = input.trim();
  const invalid = () =>
    new TasksError(
      `Invalid ${label} "${input}". Use YYYY-MM-DD for an all-day date, or an ISO 8601 date-time such as ` +
        '2026-12-20T17:00:00+08:00 (without an offset the time is kept as local, floating time).'
    );

  const dateOnly = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(value);
  if (dateOnly) {
    const [year, month, day] = dateOnly.slice(1).map(Number);
    if (!isValidDate(year, month, day)) throw invalid();
    return ICAL.Time.fromData({ year, month, day, isDate: true });
  }

  const dateTime =
    /^(\d{4})-?(\d{2})-?(\d{2})[T ](\d{2}):?(\d{2})(?::?(\d{2})(?:[.,]\d+)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i.exec(
      value
    );
  if (!dateTime) throw invalid();

  const [year, month, day, hour, minute] = dateTime.slice(1, 6).map(Number);
  const second = Number(dateTime[6] ?? 0);
  const zone = dateTime[7];
  if (!isValidDate(year, month, day) || hour > 23 || minute > 59 || second > 59) throw invalid();

  if (!zone) {
    return ICAL.Time.fromData({ year, month, day, hour, minute, second, isDate: false });
  }

  let offsetMinutes = 0;
  if (zone.toUpperCase() !== 'Z') {
    const digits = zone.replace(':', '');
    const sign = digits.startsWith('-') ? -1 : 1;
    const hours = Number(digits.slice(1, 3));
    const minutes = Number(digits.slice(3, 5) || 0);
    if (hours > 14 || minutes > 59) throw invalid();
    offsetMinutes = sign * (hours * 60 + minutes);
  }
  const utcMillis = Date.UTC(year, month - 1, day, hour, minute, second) - offsetMinutes * 60_000;
  return ICAL.Time.fromJSDate(new Date(utcMillis), true);
}

function isValidDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  return day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

// -----------------------------------------------------------------------------
// WebDAV helpers
// -----------------------------------------------------------------------------

/**
 * Rejects ids that could escape the task list in a URL ("..", slashes, percent signs).
 * Ids come from the model, so they must never be able to address other Nextcloud resources.
 */
function assertSafeId(value: string, name: string): string {
  const id = (value ?? '').trim();
  if (!id || id === '.' || id === '..' || /[/\\%\u0000-\u001f\u007f]/.test(id)) {
    throw new TasksError(`Invalid ${name} "${value}".`);
  }
  return id;
}

function parseMultistatus(xml: string): DavResponse[] {
  let document: Record<string, any>;
  try {
    document = xmlParser.parse(xml);
  } catch {
    throw new TasksError('Nextcloud returned a WebDAV response that could not be read.');
  }

  const responses = document?.multistatus?.response;
  if (!Array.isArray(responses)) return [];

  return responses.map((response: Record<string, any>) => {
    const propstats: Record<string, any>[] = Array.isArray(response.propstat) ? response.propstat : [];
    const ok = propstats.find((propstat) => /\s2\d\d\s/.test(` ${text(propstat.status)} `));
    const prop = ok?.prop;
    return {
      href: text(response.href).trim(),
      prop: prop && typeof prop === 'object' ? (prop as Record<string, unknown>) : undefined,
    };
  });
}

function text(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'object' && '#text' in value) return text((value as Record<string, unknown>)['#text']);
  return '';
}

function hasKey(value: unknown, key: string): boolean {
  return typeof value === 'object' && value !== null && key in value;
}

function supportsTasks(componentSet: unknown): boolean {
  // Without the property, a calendar accepts every component type (RFC 4791).
  if (!hasKey(componentSet, 'comp')) return componentSet === undefined;
  const comps = (componentSet as { comp: unknown }).comp;
  return (Array.isArray(comps) ? comps : [comps]).some(
    (comp) => text((comp as Record<string, unknown>)?.['@_name']).toUpperCase() === 'VTODO'
  );
}

function canWrite(privilegeSet: unknown): boolean {
  if (!hasKey(privilegeSet, 'privilege')) return true;
  const privileges = (privilegeSet as { privilege: unknown }).privilege;
  return (Array.isArray(privileges) ? privileges : [privileges]).some((privilege) =>
    ['all', 'write', 'write-content'].some((name) => hasKey(privilege, name))
  );
}

function lastPathSegment(href: string): string {
  const segments = href.split('/').filter(Boolean);
  const last = segments[segments.length - 1] ?? '';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function headerValue(value: unknown): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' && first ? first : undefined;
}

function hasStatus(error: unknown, status: number): boolean {
  return error instanceof TasksError && error.status === status;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function serverMessage(body: unknown): string {
  if (typeof body !== 'string' || !body.includes('<')) return '';
  try {
    return text(xmlParser.parse(body)?.error?.message).trim();
  } catch {
    return '';
  }
}

function httpError(action: string, response: AxiosResponse<string>): TasksError {
  const status = response.status;
  const detail = serverMessage(response.data);
  switch (status) {
    case 401:
      return new TasksError(
        `Nextcloud rejected the login (401) when trying to ${action}. Check the username and app password.`,
        status
      );
    case 403:
      return new TasksError(
        `Nextcloud refused to ${action} (403 Forbidden)` +
          (detail ? `: ${detail}` : '') +
          (!detail || /privilege/i.test(detail) ? '. The task list is probably read-only for this account.' : ''),
        status
      );
    case 404:
      return new TasksError(`Not found (404) when trying to ${action}.`, status);
    case 412:
      return new TasksError(
        `The task changed on the server while trying to ${action} (412 Precondition Failed). Please try again.`,
        status
      );
    default:
      return new TasksError(
        `Nextcloud returned ${status}${response.statusText ? ` ${response.statusText}` : ''} when trying to ` +
          `${action}${detail ? `: ${detail}` : '.'}`,
        status
      );
  }
}

function listNotFound(error: unknown, listId: string): unknown {
  if (!hasStatus(error, 404)) return error;
  return new TasksError(
    `Task list "${listId}" was not found. Use nextcloud_tasks_list_task_lists to see the available lists.`,
    404
  );
}
