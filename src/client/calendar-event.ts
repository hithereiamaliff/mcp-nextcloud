/**
 * Reading and changing calendar events (VEVENT components) with ical.js.
 *
 * An update edits the calendar object as it is stored on the server instead of rebuilding it,
 * so that everything the calendar tools do not know about survives: the UID, time zones,
 * recurrence rules and their exceptions, alarms, attendees, categories and other clients'
 * X- properties.
 */
import type { AxiosResponse } from 'axios';
import { XMLParser } from 'fast-xml-parser';
import ICAL from 'ical.js';
import { Event } from '../models/calendar.js';

/** An error whose message is meant for the user. */
export class CalendarError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'CalendarError';
  }
}

/** A calendar object resource as stored on the server, with the event the tools read and change. */
export interface EventObject {
  calendar: ICAL.Component;
  /** The master VEVENT (the one without RECURRENCE-ID), or the first VEVENT if there is none. */
  vevent: ICAL.Component;
}

/** The event fields that nextcloud_calendar_update_event can change. */
export type EventChanges = Pick<Partial<Event>, 'summary' | 'description' | 'dtstart' | 'dtend' | 'location'>;

/** Validated changes. For description and location, null removes the property. */
export interface ParsedEventChanges {
  summary?: string;
  description?: string | null;
  location?: string | null;
  start?: DateInput;
  end?: DateInput;
}

interface TimeFields {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

type DateInput =
  /** YYYY-MM-DD: an all-day date. */
  | { kind: 'date'; year: number; month: number; day: number }
  /** A date-time without UTC offset: a wall-clock time, read in the event's own time zone. */
  | ({ kind: 'local' } & TimeFields)
  /** A date-time with Z or a UTC offset: an exact instant. */
  | { kind: 'instant'; millis: number };

/** How a DATE-TIME value is anchored in time. */
type Zone =
  | { kind: 'utc' }
  | { kind: 'floating' }
  /** TZID defined by a VTIMEZONE in the calendar object. */
  | { kind: 'defined'; tzid: string; timezone: ICAL.Timezone }
  /** TZID without VTIMEZONE, but a time zone name that Node knows (IANA). */
  | { kind: 'iana'; tzid: string }
  | { kind: 'unknown'; tzid: string };

interface ResolvedTime {
  time: ICAL.Time;
  tzid?: string;
}

const UTC_TZID = /^(etc\/)?(utc|gmt|zulu)$/i;

// -----------------------------------------------------------------------------
// Reading
// -----------------------------------------------------------------------------

/** Parses a calendar object. `label` names it in error messages, e.g. 'event "a.ics" in calendar "personal"'. */
export function parseEventObject(ics: string, label: string): EventObject {
  let calendar: ICAL.Component;
  try {
    const jcal = ICAL.parse(ics.replace(/^\uFEFF/, '').trim());
    calendar = new ICAL.Component(Array.isArray(jcal[0]) ? jcal[0] : jcal);
  } catch (error) {
    throw new CalendarError(`${capitalize(label)} could not be read: it is not valid iCalendar data (${errorMessage(error)}).`);
  }
  if (calendar.name !== 'vcalendar') {
    throw new CalendarError(`${capitalize(label)} could not be read: it is not an iCalendar (VCALENDAR) object.`);
  }

  const vevents = calendar.getAllSubcomponents('vevent');
  if (vevents.length === 0) {
    throw new CalendarError(`${capitalize(label)} is not an event: it contains no VEVENT component.`);
  }
  const vevent = vevents.find((candidate) => !candidate.hasProperty('recurrence-id')) ?? vevents[0];
  return { calendar, vevent };
}

/** The event fields shown by the calendar tools. Dates are ISO 8601 (see formatTime). */
export function readEvent({ vevent }: EventObject): Partial<Event> {
  const event: Partial<Event> = {};

  const uid = textValue(vevent, 'uid');
  if (uid) event.uid = uid;
  const summary = textValue(vevent, 'summary');
  if (summary) event.summary = summary;
  const description = textValue(vevent, 'description');
  if (description) event.description = description;

  const startProp = vevent.getFirstProperty('dtstart');
  const start = timeValue(startProp);
  if (startProp && start) event.dtstart = formatTime(start, startProp);
  const end = endOf(vevent);
  if (end) event.dtend = formatTime(end.time, end.zoneRef);
  if (start?.isDate) event.allDay = true;

  const location = textValue(vevent, 'location');
  if (location) event.location = location;
  const rrule = safe(() => vevent.getFirstPropertyValue('rrule'));
  if (rrule instanceof ICAL.Recur) event.recurrenceRule = rrule.toString();
  const status = textValue(vevent, 'status');
  if (status) event.status = status;
  const priority = integerValue(vevent, 'priority');
  if (priority !== undefined) event.priority = priority;

  return event;
}

/** Like readEvent, for listings: data that cannot be parsed gives no fields instead of an error. */
export function readEventFromIcs(ics: string): Partial<Event> {
  try {
    return readEvent(parseEventObject(ics, 'event'));
  } catch {
    return {};
  }
}

/** The end of an event: DTEND, or DTSTART plus DURATION. */
function endOf(vevent: ICAL.Component): { time: ICAL.Time; zoneRef: ICAL.Property } | undefined {
  const endProp = vevent.getFirstProperty('dtend');
  const end = timeValue(endProp);
  if (endProp && end) return { time: end, zoneRef: endProp };

  const startProp = vevent.getFirstProperty('dtstart');
  const start = timeValue(startProp);
  const duration = safe(() => vevent.getFirstPropertyValue('duration'));
  if (!startProp || !start || !(duration instanceof ICAL.Duration)) return undefined;
  const time = start.clone();
  time.addDuration(duration);
  return { time, zoneRef: startProp };
}

// -----------------------------------------------------------------------------
// Changing
// -----------------------------------------------------------------------------

/** Validates the requested changes before anything is read from or sent to the server. */
export function parseEventChanges(changes: EventChanges): ParsedEventChanges {
  const parsed: ParsedEventChanges = {};

  if (typeof changes.summary === 'string') {
    const summary = cleanText(changes.summary).trim();
    if (!summary) {
      throw new CalendarError('The summary (title) cannot be empty. Leave summary out to keep the current title.');
    }
    parsed.summary = summary;
  }
  if (typeof changes.description === 'string') parsed.description = optionalText(changes.description);
  if (typeof changes.location === 'string') parsed.location = optionalText(changes.location);
  if (typeof changes.dtstart === 'string') parsed.start = parseDateInput(changes.dtstart, 'dtstart');
  if (typeof changes.dtend === 'string') parsed.end = parseDateInput(changes.dtend, 'dtend');

  if (Object.keys(parsed).length === 0) {
    throw new CalendarError('Nothing to update: pass at least one of summary, description, dtstart, dtend or location.');
  }
  return parsed;
}

/**
 * Applies `changes` to the event in place, leaving everything else as it is. Returns false when
 * the event already had all the requested values, so there is nothing to save.
 */
export function applyEventChanges(object: EventObject, changes: ParsedEventChanges, label: string): boolean {
  const { calendar, vevent } = object;
  if (vevent.hasProperty('recurrence-id') && calendar.getAllSubcomponents('vevent').length > 1) {
    throw new CalendarError(
      `${capitalize(label)} only holds individual occurrences of a recurring event (it has no series master), ` +
        'so it cannot be updated as a whole. Nothing was changed; change it in the Nextcloud Calendar app.'
    );
  }

  const before = JSON.stringify(vevent.toJSON());
  const timesBefore = timeSignature(vevent);

  if (changes.summary !== undefined) {
    setText(vevent, 'summary', changes.summary);
  }
  if (changes.description !== undefined && setText(vevent, 'description', changes.description)) {
    // Outlook and others keep an HTML copy of the description; drop it so they do not show the old text.
    vevent.removeAllProperties('x-alt-desc');
  }
  if (changes.location !== undefined && setText(vevent, 'location', changes.location)) {
    // Apple Calendar keeps a geocoded copy of the location; drop it so it does not show the old place.
    vevent.removeAllProperties('x-apple-structured-location');
  }
  if (changes.start || changes.end) {
    changeTimes(object, changes, label);
  }

  if (JSON.stringify(vevent.toJSON()) === before) return false;

  const now = ICAL.Time.fromJSDate(new Date(), true);
  if (timeSignature(vevent) !== timesBefore) {
    // RFC 5545 3.8.7.4: the sequence number goes up whenever the time of the event changes.
    vevent.updatePropertyWithValue('sequence', (integerValue(vevent, 'sequence') ?? 0) + 1);
  }
  vevent.updatePropertyWithValue('dtstamp', now);
  vevent.updatePropertyWithValue('last-modified', now);
  return true;
}

/** Sets (or, for null, removes) a text property. Returns false when it already had that value. */
function setText(component: ICAL.Component, name: string, value: string | null): boolean {
  const properties = component.getAllProperties(name);
  if (value === null) {
    return component.removeAllProperties(name);
  }

  const [first, ...extra] = properties;
  if (first && extra.length === 0 && safe(() => first.getFirstValue()) === value) return false;
  for (const property of extra) component.removeProperty(property);
  if (!first) {
    component.addPropertyWithValue(name, value);
    return true;
  }
  // Parameters such as ALTREP (Thunderbird's HTML copy of the description) belong to the old text.
  for (const parameter of Object.keys(first.toJSON()[1] ?? {})) first.removeParameter(parameter);
  first.setValue(value);
  return true;
}

function changeTimes({ calendar, vevent }: EventObject, changes: ParsedEventChanges, label: string): void {
  const startProp = vevent.getFirstProperty('dtstart');
  const oldStart = timeValue(startProp);
  if (!startProp || !oldStart) {
    throw new CalendarError(`${capitalize(label)} has no valid start (DTSTART), so its time cannot be changed here.`);
  }
  const oldStartText = startProp.toICALString();

  if (changes.start) {
    writeTime(startProp, resolveTime(changes.start, startProp));
  }
  const start = timeValue(startProp) as ICAL.Time;

  // Occurrences of a recurring event are identified by their original start time (EXDATE, RECURRENCE-ID).
  const recurring = vevent.hasProperty('rrule') || vevent.hasProperty('rdate');
  if (recurring && startProp.toICALString() !== oldStartText) {
    if (start.isDate !== oldStart.isDate) {
      throw new CalendarError(
        `${capitalize(label)} is a recurring event, so it cannot be switched between all-day and timed here. ` +
          'Nothing was changed; do this in the Nextcloud Calendar app.'
      );
    }
    const exceptions =
      calendar.getAllSubcomponents('vevent').length - 1 +
      vevent.getAllProperties('exdate').reduce((count, property) => count + property.getValues().length, 0);
    if (exceptions > 0) {
      throw new CalendarError(
        `${capitalize(label)} is a recurring event with ${exceptions} cancelled or individually changed ` +
          'occurrence(s), which refer to the current start time. Moving the start of the series would detach them, ' +
          'so nothing was changed. Move the series in the Nextcloud Calendar app instead; its title, description, ' +
          'location and end can still be changed here.'
      );
    }
  }

  if (changes.end) {
    // DTEND and DURATION are mutually exclusive.
    vevent.removeAllProperties('duration');
    let endProp = vevent.getFirstProperty('dtend');
    const resolved = resolveTime(changes.end, endProp ?? startProp);
    if (!endProp) {
      endProp = new ICAL.Property('dtend', vevent);
      vevent.addProperty(endProp);
    }
    writeTime(endProp, resolved);
  }

  const endProp = vevent.getFirstProperty('dtend');
  const end = timeValue(endProp);
  const passBoth = changes.start && changes.end ? '' : changes.start ? ' Pass a new dtend as well.' : ' Pass a new dtstart as well.';
  if (endProp && end) {
    const startText = formatTime(start, startProp);
    const endText = formatTime(end, endProp);
    if (start.isDate !== end.isDate) {
      throw new CalendarError(
        `The start (${startText}) and end (${endText}) must both be dates (YYYY-MM-DD, an all-day event) or both ` +
          `date-times.${passBoth || ' Pass them in the same form.'}`
      );
    }
    if (compareTimes(end, endProp, start, startProp) <= 0) {
      if (start.isDate) {
        const nextDay = start.clone();
        nextDay.day += 1;
        throw new CalendarError(
          `The end date (${endText}) must be after the start date (${startText}). The end date of an all-day ` +
            `event is exclusive: a one-day event on ${startText} ends on ${formatTime(nextDay, startProp)}.${passBoth}`
        );
      }
      throw new CalendarError(`The end (${endText}) must be after the start (${startText}).${passBoth}`);
    }
  } else if (start.isDate) {
    const duration = safe(() => vevent.getFirstPropertyValue('duration'));
    if (duration instanceof ICAL.Duration && (duration.hours || duration.minutes || duration.seconds)) {
      throw new CalendarError(
        `${capitalize(label)} has a duration of ${duration.toString()}, which does not fit an all-day event. ` +
          'Pass a dtend date as well.'
      );
    }
  }
}

/** Turns a date input into a value for `reference`'s property, keeping the time zone of `reference`. */
function resolveTime(input: DateInput, reference: ICAL.Property): ResolvedTime {
  if (input.kind === 'date') {
    return { time: ICAL.Time.fromData({ year: input.year, month: input.month, day: input.day, isDate: true }) };
  }

  const referenceTime = timeValue(reference);
  const zone = referenceTime && !referenceTime.isDate ? zoneOf(reference, referenceTime) : undefined;

  if (input.kind === 'local') {
    const fields = {
      year: input.year,
      month: input.month,
      day: input.day,
      hour: input.hour,
      minute: input.minute,
      second: input.second,
      isDate: false,
    };
    switch (zone?.kind) {
      case 'defined':
        return { time: ICAL.Time.fromData(fields, zone.timezone), tzid: zone.tzid };
      case 'iana':
      case 'unknown':
        return { time: ICAL.Time.fromData(fields), tzid: zone.tzid };
      case 'floating':
        return { time: ICAL.Time.fromData(fields) };
      default:
        // UTC and all-day events have no time zone of their own: like nextcloud_calendar_create_event,
        // read the time in the time zone of this server.
        return { time: utcTime(serverLocalMillis(input)) };
    }
  }

  switch (zone?.kind) {
    case 'defined':
      return { time: utcTime(input.millis).convertToZone(zone.timezone), tzid: zone.tzid };
    case 'iana': {
      const wall = intlWallClock(zone.tzid, input.millis);
      if (wall) return { time: ICAL.Time.fromData({ ...wall, isDate: false }), tzid: zone.tzid };
      return { time: utcTime(input.millis) };
    }
    default:
      // UTC, floating, unknown time zone or a date: store the exact instant in UTC.
      return { time: utcTime(input.millis) };
  }
}

function writeTime(property: ICAL.Property, { time, tzid }: ResolvedTime): void {
  property.setValue(time);
  if (tzid && !time.isDate) {
    property.setParameter('tzid', tzid);
  } else {
    property.removeParameter('tzid');
  }
}

/** Compares two date or date-time values in time, honouring their time zones. */
function compareTimes(a: ICAL.Time, aProp: ICAL.Property, b: ICAL.Time, bProp: ICAL.Property): number {
  if (a.isDate || b.isDate) return compareNumbers(fieldsMillis(a), fieldsMillis(b));
  return compareNumbers(instantMillis(a, aProp), instantMillis(b, bProp));
}

function compareNumbers(a: number, b: number): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

function timeSignature(vevent: ICAL.Component): string {
  return ['dtstart', 'dtend', 'duration']
    .map((name) => vevent.getAllProperties(name).map((property) => property.toICALString()).join('\n'))
    .join('\n');
}

// -----------------------------------------------------------------------------
// Dates and time zones
// -----------------------------------------------------------------------------

const DATE_ONLY = /^(\d{4})-?(\d{2})-?(\d{2})$/;
const DATE_TIME =
  /^(\d{4})-?(\d{2})-?(\d{2})[T ](\d{2}):?(\d{2})(?::?(\d{2})(?:[.,]\d+)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i;

function parseDateInput(input: string, field: 'dtstart' | 'dtend'): DateInput {
  const value = input.trim();
  if (!value) {
    throw new CalendarError(`${field} cannot be empty. Leave ${field} out to keep the current value.`);
  }
  const invalid = () =>
    new CalendarError(
      `Invalid ${field} "${input}". Use an ISO 8601 date-time such as 2026-12-20T10:00:00+08:00, or YYYY-MM-DD ` +
        'for an all-day event.'
    );

  const dateOnly = DATE_ONLY.exec(value);
  if (dateOnly) {
    const [year, month, day] = dateOnly.slice(1, 4).map(Number);
    if (!isValidDate(year, month, day)) throw invalid();
    return { kind: 'date', year, month, day };
  }

  const dateTime = DATE_TIME.exec(value);
  if (!dateTime) throw invalid();
  const [year, month, day, hour, minute] = dateTime.slice(1, 6).map(Number);
  const second = Number(dateTime[6] ?? 0);
  if (!isValidDate(year, month, day) || hour > 23 || minute > 59 || second > 59) throw invalid();
  const fields = { year, month, day, hour, minute, second };

  const offset = dateTime[7];
  if (!offset) return { kind: 'local', ...fields };
  let offsetMinutes = 0;
  if (offset.toUpperCase() !== 'Z') {
    const digits = offset.replace(':', '');
    const hours = Number(digits.slice(1, 3));
    const minutes = Number(digits.slice(3, 5) || 0);
    if (hours > 14 || minutes > 59) throw invalid();
    offsetMinutes = (digits.startsWith('-') ? -1 : 1) * (hours * 60 + minutes);
  }
  return { kind: 'instant', millis: fieldsToUtcMillis(fields) - offsetMinutes * 60_000 };
}

function isValidDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const leapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return day <= daysInMonth;
}

function zoneOf(property: ICAL.Property, time: ICAL.Time): Zone {
  if (time.zone === ICAL.Timezone.utcTimezone) return { kind: 'utc' };
  const parameter = property.getParameter('tzid');
  const tzid = String((Array.isArray(parameter) ? parameter[0] : parameter) ?? '').trim();
  if (!tzid) return { kind: 'floating' };

  const zone = time.zone;
  if (zone instanceof ICAL.Timezone && zone !== ICAL.Timezone.localTimezone && zone.component) {
    return { kind: 'defined', tzid, timezone: zone };
  }
  return intlFormat(tzid) ? { kind: 'iana', tzid } : { kind: 'unknown', tzid };
}

/**
 * Formats a DATE or DATE-TIME for output: YYYY-MM-DD for dates; date-times end in Z (UTC), a UTC
 * offset (time zone known), " (TZID)" (time zone unknown) or nothing (floating time).
 * `zoneRef` is the property whose TZID applies to `time`.
 */
function formatTime(time: ICAL.Time, zoneRef: ICAL.Property): string {
  const date = `${pad(time.year, 4)}-${pad(time.month)}-${pad(time.day)}`;
  if (time.isDate) return date;

  const local = `${date}T${pad(time.hour)}:${pad(time.minute)}:${pad(time.second)}`;
  const zone = zoneOf(zoneRef, time);
  switch (zone.kind) {
    case 'utc':
      return `${local}Z`;
    case 'floating':
      return local;
    case 'unknown':
      return `${local} (${zone.tzid})`;
    default: {
      const offset = offsetSeconds(zone, time);
      if (offset === undefined) return `${local} (${zone.tzid})`;
      return offset === 0 && UTC_TZID.test(zone.tzid) ? `${local}Z` : `${local}${formatOffset(offset)}`;
    }
  }
}

function offsetSeconds(zone: Zone, time: ICAL.Time): number | undefined {
  if (zone.kind === 'defined') {
    return safe(() => time.utcOffset());
  }
  if (zone.kind === 'iana') {
    const utc = intlInstant(zone.tzid, time);
    return utc === undefined ? undefined : Math.round((fieldsMillis(time) - utc) / 1000);
  }
  return zone.kind === 'utc' ? 0 : undefined;
}

/** The instant of a date-time. Floating times and unknown time zones are taken as UTC. */
function instantMillis(time: ICAL.Time, property: ICAL.Property): number {
  const zone = zoneOf(property, time);
  if (zone.kind === 'utc' || zone.kind === 'defined') {
    const unix = safe(() => time.toUnixTime());
    if (unix !== undefined) return unix * 1000;
  }
  if (zone.kind === 'iana') {
    const utc = intlInstant(zone.tzid, time);
    if (utc !== undefined) return utc;
  }
  return fieldsMillis(time);
}

function formatOffset(seconds: number): string {
  const sign = seconds < 0 ? '-' : '+';
  const minutes = Math.round(Math.abs(seconds) / 60);
  return `${sign}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

function utcTime(millis: number): ICAL.Time {
  return ICAL.Time.fromJSDate(new Date(millis), true);
}

/** The wall-clock fields of a time, as if they were UTC. */
function fieldsMillis(time: ICAL.Time): number {
  return fieldsToUtcMillis({
    year: time.year,
    month: time.month,
    day: time.day,
    hour: time.isDate ? 0 : time.hour,
    minute: time.isDate ? 0 : time.minute,
    second: time.isDate ? 0 : time.second,
  });
}

function fieldsToUtcMillis({ year, month, day, hour, minute, second }: TimeFields): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  return date.getTime();
}

function serverLocalMillis({ year, month, day, hour, minute, second }: TimeFields): number {
  const date = new Date(0);
  date.setFullYear(year, month - 1, day);
  date.setHours(hour, minute, second, 0);
  return date.getTime();
}

// Time zones without a VTIMEZONE in the calendar object are looked up by name with Intl (IANA names).
const intlFormats = new Map<string, Intl.DateTimeFormat | null>();

function intlFormat(tzid: string): Intl.DateTimeFormat | null {
  let format = intlFormats.get(tzid);
  if (format === undefined) {
    try {
      format = new Intl.DateTimeFormat('en-US', {
        timeZone: tzid,
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
      });
    } catch {
      format = null;
    }
    if (intlFormats.size >= 100) intlFormats.clear();
    intlFormats.set(tzid, format);
  }
  return format;
}

/** The wall-clock time that the IANA time zone `tzid` shows at an instant. */
function intlWallClock(tzid: string, millis: number): TimeFields | undefined {
  const format = intlFormat(tzid);
  if (!format) return undefined;
  const parts: Record<string, number> = {};
  for (const part of format.formatToParts(new Date(millis))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  const { year, month, day, hour, minute, second } = parts;
  return { year, month, day, hour, minute, second };
}

/** The instant at which the IANA time zone `tzid` shows the wall-clock time of `time`. */
function intlInstant(tzid: string, time: ICAL.Time): number | undefined {
  const wall = fieldsMillis(time);
  let guess = wall;
  // Two rounds settle the offset, also next to daylight saving time changes.
  for (let round = 0; round < 2; round++) {
    const shown = intlWallClock(tzid, guess);
    if (!shown) return undefined;
    guess += wall - fieldsToUtcMillis(shown);
  }
  return guess;
}

// -----------------------------------------------------------------------------
// Values
// -----------------------------------------------------------------------------

function textValue(component: ICAL.Component, name: string): string | undefined {
  const value = safe(() => component.getFirstPropertyValue(name));
  if (value === null || value === undefined) return undefined;
  return typeof value === 'string' ? value : value.toString();
}

function integerValue(component: ICAL.Component, name: string): number | undefined {
  const value = safe(() => component.getFirstPropertyValue(name));
  const number = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(number) ? number : undefined;
}

function timeValue(property: ICAL.Property | null | undefined): ICAL.Time | undefined {
  const value = safe(() => property?.getFirstValue());
  return value instanceof ICAL.Time ? value : undefined;
}

/** Normalizes line breaks and drops control characters, which iCalendar text cannot hold. */
function cleanText(value: string): string {
  return value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
}

function optionalText(value: string): string | null {
  const text = cleanText(value).trim();
  return text ? text : null;
}

function safe<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// -----------------------------------------------------------------------------
// HTTP
// -----------------------------------------------------------------------------

const errorBodyParser = new XMLParser({ removeNSPrefix: true });

/** The message Nextcloud (sabre/dav) puts in a WebDAV error body. */
function serverMessage(body: unknown): string {
  if (typeof body !== 'string' || !body.includes('<')) return '';
  try {
    const message = errorBodyParser.parse(body)?.error?.message;
    const text = typeof message === 'string' || typeof message === 'number' ? String(message).trim() : '';
    return text.length > 300 ? `${text.slice(0, 300)}…` : text;
  } catch {
    return '';
  }
}

/**
 * The error for a failed CalDAV request. `messages` gives the message for specific status codes;
 * `action` describes the request otherwise, e.g. 'read event "a.ics" from calendar "personal"'.
 */
export function requestFailed(
  action: string,
  response: AxiosResponse<unknown>,
  messages: Partial<Record<number, string>> = {}
): CalendarError {
  const { status, statusText } = response;
  const detail = serverMessage(response.data);
  const said = detail ? ` Nextcloud said: "${detail}"` : '';
  const message =
    messages[status] ??
    (status === 401
      ? `Nextcloud rejected the login (401 Unauthorized) when trying to ${action}. Check the Nextcloud username and app password.`
      : `Nextcloud returned ${status}${statusText ? ` ${statusText}` : ''} when trying to ${action}.`);
  return new CalendarError(`${message}${said}`, status);
}

/** An ETag header usable in If-Match. */
export function etagFrom(header: unknown): string | undefined {
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== 'string' || !value.trim()) return undefined;
  // A proxy that compresses responses may weaken the ETag (W/"..."), which If-Match never matches.
  return value.trim().replace(/^W\//, '');
}
