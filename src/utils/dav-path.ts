/**
 * Helpers for putting ids supplied by the model into CalDAV/CardDAV URLs.
 *
 * Ids end up in request paths such as /remote.php/dav/calendars/<user>/<calendarId>/<eventId>.
 * Axios resolves "." and ".." segments (and treats "\" like "/"), so an unchecked id such as
 * "../../../files/<user>/report.pdf" would address a different Nextcloud resource, for example
 * a file in the user's Files. Every id must go through davSegment (or assertSafeId) before it
 * becomes part of a URL.
 */

/** An id that cannot safely be used as a single URL path segment. */
export class InvalidIdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidIdError';
  }
}

/**
 * Rejects ids that could escape their collection in a URL: empty ids, "." and "..", and ids that
 * contain "/", "\", "%" or control characters. Returns the id without surrounding whitespace.
 */
export function assertSafeId(value: string, name: string): string {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!id || id === '.' || id === '..' || /[/\\%\p{Cc}]/u.test(id)) {
    throw new InvalidIdError(
      `Invalid ${name} ${quote(value)}: use the id exactly as the list tools return it. ` +
        'An id cannot be empty, "." or "..", or contain "/", "\\", "%" or control characters.'
    );
  }
  return id;
}

/** Validates an id with assertSafeId and encodes it as one URL path segment. */
export function davSegment(value: string, name: string): string {
  return encodeURIComponent(assertSafeId(value, name));
}

/**
 * Returns the last segment of a WebDAV href, URL-decoded. Nextcloud percent-encodes hrefs
 * (a file "a b.ics" is listed as "a%20b.ics"), so this gives the plain id that davSegment
 * accepts and encodes again.
 */
export function lastPathSegment(href: string): string {
  const segments = String(href ?? '').split('/').filter(Boolean);
  const last = segments[segments.length - 1] ?? '';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

/** Quotes a value for an error message, escaping control characters and shortening long values. */
function quote(value: unknown): string {
  if (typeof value !== 'string') return String(value);
  return JSON.stringify(value.length > 120 ? `${value.slice(0, 120)}…` : value);
}
