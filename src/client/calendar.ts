import type { AxiosRequestConfig, AxiosResponse } from 'axios';
import {
  CalendarError,
  EventObject,
  applyEventChanges,
  etagFrom,
  parseEventChanges,
  parseEventObject,
  readEvent,
  readEventFromIcs,
  requestFailed,
} from './calendar-event.js';
import { BaseNextcloudClient } from './base.js';
import { Calendar, Event } from '../models/calendar.js';
import { XMLParser } from 'fast-xml-parser';
import { assertSafeId, davSegment, lastPathSegment } from '../utils/dav-path.js';

const REQUEST_TIMEOUT_MS = 60_000;

export class CalendarClient extends BaseNextcloudClient {
  private xmlParser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    allowBooleanAttributes: true,
  });

  // Every URL is built here, so that ids from the model are validated and encoded and can
  // never address anything outside the user's calendars.
  private calendarHomePath(): string {
    return `/remote.php/dav/calendars/${encodeURIComponent(this.username)}/`;
  }

  private calendarPath(calendarId: string): string {
    return `${this.calendarHomePath()}${davSegment(calendarId, 'calendarId')}/`;
  }

  private eventPath(calendarId: string, eventId: string): string {
    return `${this.calendarPath(calendarId)}${davSegment(eventId, 'eventId')}`;
  }

  public async listCalendars(): Promise<Calendar[]> {
    const propfindXml = `<?xml version="1.0" encoding="utf-8" ?>
<d:propfind xmlns:d="DAV:" xmlns:cs="http://calendarserver.org/ns/" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:displayname />
    <d:resourcetype />
    <c:calendar-description />
    <cs:getctag />
    <c:calendar-color />
    <c:calendar-order />
  </d:prop>
</d:propfind>`;

    // First try the standard discovery. Failures (wrong password, server down) are reported
    // as errors, not as an empty list.
    const response = await this.makeWebDAVRequest({
      method: 'PROPFIND',
      url: this.calendarHomePath(),
      data: propfindXml,
      headers: {
        'Depth': '1',
      },
    }, 'list calendars');

    const calendars = this.parseCalendarsResponse(response);

    // If no calendars found, try to check for default "personal" calendar
    if (calendars.length === 0) {
      try {
        const defaultResponse = await this.makeWebDAVRequest({
          method: 'PROPFIND',
          url: this.calendarPath('personal'),
          data: propfindXml,
          headers: {
            'Depth': '0',
          },
        }, 'look up the default calendar "personal"');

        const defaultCalendars = this.parseCalendarsResponse(defaultResponse);
        if (defaultCalendars.length > 0) {
          return [{
            id: 'personal',
            displayName: 'Personal',
            description: 'Default calendar',
            ctag: '',
          }];
        }
      } catch (error) {
        // No default personal calendar found
      }
    }

    return calendars;
  }

  public async createEvent(
    calendarId: string,
    event: Partial<Event>
  ): Promise<Event> {
    const calendar = assertSafeId(calendarId, 'calendarId');

    // Generate a unique event ID
    const eventId = `event-${Date.now()}.ics`;

    // Create iCalendar content
    const icalendar = this.createICalendar(event);

    await this.makeWebDAVRequest({
      method: 'PUT',
      url: this.eventPath(calendar, eventId),
      data: icalendar,
      headers: {
        'Content-Type': 'text/calendar; charset=utf-8',
      },
    }, `create an event in calendar "${calendar}"`);

    return {
      id: eventId,
      calendarId: calendar,
      ...event,
    };
  }

  public async listEvents(
    calendarId: string,
    start?: string,
    end?: string
  ): Promise<Event[]> {
    const reportXml = `<?xml version="1.0" encoding="utf-8" ?>
<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop>
    <D:getetag />
    <C:calendar-data />
  </D:prop>
  <C:filter>
    <C:comp-filter name="VCALENDAR">
      <C:comp-filter name="VEVENT">
      ${start || end ? `<C:time-range ${start ? `start="${this.convertToICalDateTime(start)}"` : ''} ${end ? `end="${this.convertToICalDateTime(end)}"` : ''}/>` : ''}
      </C:comp-filter>
    </C:comp-filter>
  </C:filter>
</C:calendar-query>`;

    const calendar = assertSafeId(calendarId, 'calendarId');
    const response = await this.makeWebDAVRequest({
      method: 'REPORT',
      url: this.calendarPath(calendar),
      data: reportXml,
    }, `list events of calendar "${calendar}"`);

    return this.parseEventsResponse(response);
  }

  public async getEvent(
    calendarId: string,
    eventId: string
  ): Promise<Event> {
    const calendar = assertSafeId(calendarId, 'calendarId');
    const id = assertSafeId(eventId, 'eventId');
    const { object, etag } = await this.fetchEvent(calendar, id);
    return { id, calendarId: calendar, ...(etag ? { etag } : {}), ...readEvent(object) };
  }

  /**
   * Changes the given fields of an event and keeps everything else. The event is read from the
   * server, changed in place and written back with If-Match, so a change made by someone else
   * in the meantime makes the update fail instead of being overwritten.
   */
  public async updateEvent(
    calendarId: string,
    eventId: string,
    event: Partial<Event>
  ): Promise<Event> {
    const calendar = assertSafeId(calendarId, 'calendarId');
    const id = assertSafeId(eventId, 'eventId');
    const changes = parseEventChanges(event);

    const stored = await this.fetchEvent(calendar, id);
    let etag = stored.etag;
    if (applyEventChanges(stored.object, changes, `event "${id}" in calendar "${calendar}"`)) {
      etag = await this.saveEvent(calendar, id, stored.object, stored.etag);
    }
    return { id, calendarId: calendar, ...(etag ? { etag } : {}), ...readEvent(stored.object) };
  }

  public async deleteEvent(
    calendarId: string,
    eventId: string
  ): Promise<void> {
    const calendar = assertSafeId(calendarId, 'calendarId');
    const id = assertSafeId(eventId, 'eventId');
    await this.makeWebDAVRequest({
      method: 'DELETE',
      url: this.eventPath(calendar, id),
    }, `delete event "${id}" from calendar "${calendar}"`);
  }

  /** Reads a calendar object together with its ETag. */
  private async fetchEvent(calendar: string, id: string): Promise<{ object: EventObject; etag?: string }> {
    const response = await this.davRequest(
      `read event "${id}" from calendar "${calendar}"`,
      {
        method: 'GET',
        url: this.eventPath(calendar, id),
        // Uncompressed, so that no proxy turns the ETag into a weak one that If-Match cannot use.
        headers: { Accept: 'text/calendar', 'Accept-Encoding': 'identity' },
      },
      {
        404:
          `Event "${id}" in calendar "${calendar}" was not found (404). Use the ids exactly as ` +
          'nextcloud_calendar_list_calendars and nextcloud_calendar_list_events return them.',
      }
    );
    return {
      object: parseEventObject(response.data, `event "${id}" in calendar "${calendar}"`),
      etag: etagFrom(response.headers.etag),
    };
  }

  /** Writes a changed calendar object back, only if it is still the version with `etag`. Returns the new ETag. */
  private async saveEvent(calendar: string, id: string, object: EventObject, etag?: string): Promise<string | undefined> {
    const headers: Record<string, string> = { 'Content-Type': 'text/calendar; charset=utf-8' };
    if (etag) headers['If-Match'] = etag;

    const response = await this.davRequest(
      `save event "${id}" in calendar "${calendar}"`,
      { method: 'PUT', url: this.eventPath(calendar, id), headers, data: `${object.calendar.toString()}\r\n` },
      {
        412:
          `Event "${id}" in calendar "${calendar}" was changed on the server (by someone else or another app) ` +
          'while it was being updated, so nothing was saved (412 Precondition Failed). Get the event again and ' +
          'retry the update.',
        403: `Nextcloud did not let this account change event "${id}" (403 Forbidden): calendar "${calendar}" is read-only for it.`,
        // Nextcloud answers changes to a calendar that is shared read-only with 404.
        404:
          `Nextcloud did not let this account change event "${id}" (404 Not Found): calendar "${calendar}" is ` +
          'probably shared with it read-only.',
        400: `Nextcloud rejected the updated event "${id}" (400 Bad Request).`,
        415: `Nextcloud rejected the updated event "${id}" as invalid iCalendar data (415 Unsupported Media Type).`,
      }
    );
    return etagFrom(response.headers.etag);
  }

  /** Sends a CalDAV request and returns the whole response; anything but 2xx throws a CalendarError. */
  private async davRequest(
    action: string,
    config: AxiosRequestConfig,
    messages?: Partial<Record<number, string>>
  ): Promise<AxiosResponse<string>> {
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
      throw new CalendarError(`Could not reach Nextcloud to ${action}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (response.status >= 200 && response.status < 300) return response;
    throw requestFailed(action, response, messages);
  }

  private parseCalendarsResponse(xmlResponse: string): Calendar[] {
    try {
      const parsed = this.xmlParser.parse(xmlResponse);
      const calendars: Calendar[] = [];

      // Try different namespace variations for multistatus
      const multistatus = parsed['d:multistatus'] ||
                         parsed['D:multistatus'] ||
                         parsed.multistatus;
      
      if (!multistatus) {
        return [];
      }

      const responses = multistatus['d:response'] ||
                       multistatus['D:response'] ||
                       multistatus.response;

      if (!responses) {
        return [];
      }

      const responseArray = Array.isArray(responses) ? responses : [responses];

      for (const response of responseArray) {
        const href = response['d:href'] ||
                    response['D:href'] ||
                    response.href || '';
        
        let propstats = response['d:propstat'] ||
                       response['D:propstat'] ||
                       response.propstat;
        
        if (!propstats) {
          continue;
        }

        // Handle propstat array - look for the one with 200 OK status
        if (!Array.isArray(propstats)) {
          propstats = [propstats];
        }

        let prop = null;
        for (const propstat of propstats) {
          const status = propstat['d:status'] || propstat.status || '';
          if (status.includes('200 OK')) {
            prop = propstat['d:prop'] ||
                  propstat['D:prop'] ||
                  propstat.prop;
            break;
          }
        }
                    
        if (!prop) {
          continue;
        }

        const resourcetype = prop['d:resourcetype'] || prop.resourcetype;

        // Check if this is a calendar - try different namespace variations
        const isCalendar = resourcetype && (
          resourcetype['c:calendar'] !== undefined ||
          resourcetype['cal:calendar'] !== undefined ||
          resourcetype.calendar !== undefined
        );
        
        if (isCalendar) {
          const displayname = prop['d:displayname'] || '';
          const description = prop['c:calendar-description'] ||
                             prop['cal:calendar-description'] || '';
          const ctag = prop['cs:getctag'] ||
                      prop['x1:getctag'] ||
                      prop.getctag || '';
          const color = prop['c:calendar-color'] ||
                       prop['cal:calendar-color'] || '';
          const order = parseInt(prop['c:calendar-order'] ||
                               prop['cal:calendar-order'] || '0');

          // Extract calendar ID from href (decoded, so it can be passed back as calendarId)
          const id = lastPathSegment(href);

          if (id && id !== 'calendars' && id !== this.username) {
            calendars.push({
              id,
              displayName: displayname,
              description,
              ctag,
              color,
              order,
              uri: href,
            });
          }
        }
      }

      return calendars;
    } catch (error) {
      return [];
    }
  }

  private parseEventsResponse(xmlResponse: string): Event[] {
    try {
      const parsed = this.xmlParser.parse(xmlResponse);
      const events: Event[] = [];

      const multistatus = parsed['d:multistatus'] || parsed.multistatus;
      if (!multistatus || !multistatus['d:response']) {
        return [];
      }

      const responses = Array.isArray(multistatus['d:response'])
        ? multistatus['d:response']
        : [multistatus['d:response']];

      for (const response of responses) {
        const href = response['d:href'] || '';
        const propstat = response['d:propstat'];
        
        if (!propstat || !propstat['d:prop']) continue;

        const prop = propstat['d:prop'];
        const calendarData = prop['c:calendar-data'] ||
                            prop['C:calendar-data'] ||
                            prop['cal:calendar-data'] ||
                            prop['calendar-data'];

        if (calendarData && href.endsWith('.ics')) {
          // Decode HTML entities
          const decodedIcal = this.decodeHtmlEntities(calendarData);
          const event = this.parseICalendar(decodedIcal);
          // Decoded, so it can be passed back as eventId
          const id = lastPathSegment(href);
          const etag = prop['d:getetag'] ||
                      prop['D:getetag'] ||
                      prop.getetag || '';
          events.push({
            id,
            etag,
            uri: href,
            ...event
          });
        }
      }

      return events;
    } catch (error) {
      return [];
    }
  }

  /** Reads the event fields with ical.js, which unfolds long lines and unescapes text. */
  private parseICalendar(icalData: string): Partial<Event> {
    return readEventFromIcs(icalData);
  }

  private createICalendar(event: Partial<Event>): string {
    const now = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    
    let icalendar = 'BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:-//Nextcloud MCP//EN\nBEGIN:VEVENT\n';
    
    icalendar += `UID:${event.id || `event-${Date.now()}`}\n`;
    icalendar += `DTSTAMP:${now}\n`;

    if (event.summary) {
      icalendar += `SUMMARY:${this.escapeICalProperty(event.summary)}\n`;
    }

    if (event.description) {
      icalendar += `DESCRIPTION:${this.escapeICalProperty(event.description)}\n`;
    }

    if (event.dtstart) {
      icalendar += `DTSTART:${this.convertToICalDateTime(event.dtstart)}\n`;
    }

    if (event.dtend) {
      icalendar += `DTEND:${this.convertToICalDateTime(event.dtend)}\n`;
    }

    if (event.location) {
      icalendar += `LOCATION:${this.escapeICalProperty(event.location)}\n`;
    }

    if (event.status) {
      icalendar += `STATUS:${event.status}\n`;
    }

    if (event.priority) {
      icalendar += `PRIORITY:${event.priority}\n`;
    }

    icalendar += 'END:VEVENT\nEND:VCALENDAR';
    return icalendar;
  }

  /**
   * Convert ISO 8601 datetime to iCalendar format
   */
  private convertToICalDateTime(dateTimeStr: string): string {
    try {
      // If it's already in iCalendar format (YYYYMMDDTHHMMSSZ), return as-is
      if (/^\d{8}T\d{6}Z?$/.test(dateTimeStr)) {
        return dateTimeStr;
      }

      // Parse the ISO 8601 datetime
      const date = new Date(dateTimeStr);
      
      if (isNaN(date.getTime())) {
        console.warn(`Invalid date format: ${dateTimeStr}, using raw value`);
        return dateTimeStr;
      }

      // Convert to UTC and format as iCalendar datetime
      const utcYear = date.getUTCFullYear();
      const utcMonth = String(date.getUTCMonth() + 1).padStart(2, '0');
      const utcDay = String(date.getUTCDate()).padStart(2, '0');
      const utcHours = String(date.getUTCHours()).padStart(2, '0');
      const utcMinutes = String(date.getUTCMinutes()).padStart(2, '0');
      const utcSeconds = String(date.getUTCSeconds()).padStart(2, '0');

      return `${utcYear}${utcMonth}${utcDay}T${utcHours}${utcMinutes}${utcSeconds}Z`;
    } catch (error) {
      console.warn(`Error converting datetime ${dateTimeStr}:`, error);
      return dateTimeStr;
    }
  }

  /**
   * Escape special characters in iCalendar properties
   */
  private escapeICalProperty(value: string): string {
    return value
      .replace(/\\/g, '\\\\')  // Escape backslashes first
      .replace(/;/g, '\\;')    // Escape semicolons
      .replace(/,/g, '\\,')    // Escape commas
      .replace(/\n/g, '\\n')   // Escape newlines
      .replace(/\r/g, '');     // Remove carriage returns
  }

  private decodeHtmlEntities(str: string): string {
    return str
      .replace(/&#13;/g, '\r')
      .replace(/&#10;/g, '\n')
      .replace(/&#9;/g, '\t')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&'); // This should be last
  }
}