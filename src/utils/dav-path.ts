/**
 * Helpers for putting ids and file paths supplied by the model into WebDAV URLs.
 *
 * Ids end up in request paths such as /remote.php/dav/calendars/<user>/<calendarId>/<eventId>, and
 * file paths in /remote.php/dav/files/<user>/<path>. Axios resolves "." and ".." segments (also
 * written as "%2e"), treats "\" like "/" and drops tabs and line breaks, so an unchecked id such as
 * "../../../files/<user>/report.pdf", or a path such as "../../calendars/<user>/personal/x.ics",
 * would address a different Nextcloud resource. Every id must go through davSegment (or
 * assertSafeId), and every file path through encodeFilePath, before it becomes part of a URL. An
 * id and each folder or file name in a path follow the same rules (see nameProblem).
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
  if (nameProblem(id)) {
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

/** A file path that cannot safely be used in a WebDAV URL. */
export class InvalidPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidPathError';
  }
}

/**
 * Validates a path in the user's files and percent-encodes each folder and file name for a URL:
 * "/Documents/My File #1.txt" becomes "Documents/My%20File%20%231.txt". Empty segments are
 * dropped, so "" and "/" (the root) become "". Throws an InvalidPathError if a name is "." or
 * "..", blank, or contains "\", "%" or control characters; `name` is the argument named in that
 * error, e.g. "basePath".
 */
export function encodeFilePath(path: string, name = 'path'): string {
  return filePathSegments(path, name).map(encodeURIComponent).join('/');
}

/**
 * Validates a path like encodeFilePath and returns it in the form the file tools report paths:
 * a leading "/", no empty segments and no trailing "/" ("/" for the root).
 */
export function normalizeFilePath(path: string, name = 'path'): string {
  return `/${filePathSegments(path, name).join('/')}`;
}

/**
 * Turns the href of an entry in a PROPFIND response for a user's files, such as
 * "/remote.php/dav/files/alice/My%20Documents/a%2Bb.txt", back into the plain path the file tools
 * take ("/My Documents/a+b.txt"), decoding one name at a time; encodeFilePath encodes it again.
 * Returns undefined for an href outside a files tree or one that cannot be decoded into a path.
 */
export function filePathFromHref(href: string): string | undefined {
  const marker = '/remote.php/dav/files/';
  const start = typeof href === 'string' ? href.indexOf(marker) : -1;
  if (start === -1) return undefined;
  // The first segment after the marker is the user; the rest is the path inside their files.
  const [user, ...encoded] = href.slice(start + marker.length).split('/').filter(Boolean);
  if (!user) return undefined;
  try {
    const segments = encoded.map((segment) => decodeURIComponent(segment));
    // An encoded "/" inside a name would change which folders the path walks through.
    if (segments.some((segment) => segment.includes('/'))) return undefined;
    return `/${segments.join('/')}`;
  } catch {
    return undefined;
  }
}

type NameProblem = 'control' | 'blank' | 'dots' | 'slash' | 'backslash' | 'percent';

/**
 * The rule for an id and for each folder or file name in a path: it cannot be blank, "." or ".."
 * (also with surrounding whitespace), or contain "/", "\", "%" or control characters. Says what is
 * wrong, or returns undefined if the name is safe as one URL path segment.
 */
function nameProblem(value: string): NameProblem | undefined {
  if (/\p{Cc}/u.test(value)) return 'control';
  const trimmed = value.trim();
  if (!trimmed) return 'blank';
  if (trimmed === '.' || trimmed === '..') return 'dots';
  if (value.includes('/')) return 'slash';
  if (value.includes('\\')) return 'backslash';
  if (value.includes('%')) return 'percent';
  return undefined;
}

/** What an InvalidPathError says about each problem with a folder or file name. */
const PATH_PROBLEMS: Record<NameProblem, string> = {
  control: 'control characters such as tabs or line breaks are not allowed.',
  blank: 'a folder or file name cannot be blank.',
  dots:
    '"." and ".." are not allowed. Paths start at the root of the user\'s Nextcloud files, ' +
    'for example "/Documents/report.pdf".',
  slash: '"/" can only separate folders.',
  backslash: '"\\" is not allowed; separate folders with "/".',
  percent:
    '"%" is not allowed. Give the path as plain text, not URL-encoded ' +
    '(for example "/My Files/a b.txt", not "/My%20Files/a%20b.txt").',
};

/** Splits a path into its folder and file names, dropping empty segments, and checks each name. */
function filePathSegments(path: string, name: string): string[] {
  if (typeof path !== 'string') {
    throw new InvalidPathError(`Invalid ${name}: expected a path such as "/Documents/report.pdf".`);
  }
  const segments = path.split('/').filter((segment) => segment !== '');
  for (const segment of segments) {
    const problem = nameProblem(segment);
    // A lone UTF-16 surrogate cannot be percent-encoded (encodeURIComponent would throw).
    const message = problem
      ? PATH_PROBLEMS[problem]
      : /\p{Cs}/u.test(segment)
        ? 'it contains malformed Unicode text.'
        : undefined;
    if (message) {
      throw new InvalidPathError(`Invalid ${name} ${quote(path)}: ${message}`);
    }
  }
  return segments;
}

/** Quotes a value for an error message, escaping control characters and shortening long values. */
function quote(value: unknown): string {
  if (typeof value !== 'string') return String(value);
  // JSON.stringify escapes U+0000 to U+001F; escape DEL and the C1 controls too, so none is invisible.
  return JSON.stringify(value.length > 120 ? `${value.slice(0, 120)}…` : value).replace(
    /\p{Cc}/gu,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
}
