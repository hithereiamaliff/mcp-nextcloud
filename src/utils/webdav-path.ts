/**
 * Helpers for putting file paths supplied by the model into WebDAV URLs.
 *
 * The file tools address /remote.php/dav/files/<user>/<path>. Axios resolves "." and ".." segments
 * (also written as "%2e"), treats "\" like "/" and drops tabs and line breaks, so an unchecked
 * path such as "../../calendars/<user>/personal/x.ics" would address another Nextcloud DAV tree:
 * calendars, address books or other users' files. Every path must go through encodeFilePath
 * before it becomes part of a URL.
 *
 * Each folder or file name follows the rules for single CalDAV ids (assertSafeId in
 * client/tasks.ts): it cannot be blank, "." or "..", or contain "/", "\", "%" or control characters.
 */

/** A path or name that cannot safely be used in a WebDAV URL. */
export class InvalidPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidPathError';
  }
}

/**
 * Splits a path into its folder and file names. Empty segments are dropped, so "", "/" (the root
 * of the user's files) and "/Documents//a.txt/" are fine. Throws an InvalidPathError naming the
 * problem if any name is blank, "." or "..", or contains "\", "%" or control characters.
 * `name` is the argument named in that error, e.g. "basePath".
 */
export function filePathSegments(path: string, name = 'path'): string[] {
  if (typeof path !== 'string') {
    throw new InvalidPathError(`Invalid ${name}: expected a path such as "/Documents/report.pdf".`);
  }
  const segments = path.split('/').filter((segment) => segment !== '');
  for (const segment of segments) {
    const problem = segmentProblem(segment);
    if (problem) {
      throw new InvalidPathError(`Invalid ${name} ${quote(path)}: ${problem}`);
    }
  }
  return segments;
}

/**
 * Validates a path with filePathSegments and percent-encodes each folder and file name for a URL:
 * "/Documents/My File #1.txt" becomes "Documents/My%20File%20%231.txt", and the root becomes "".
 */
export function encodeFilePath(path: string, name = 'path'): string {
  return filePathSegments(path, name).map(encodeURIComponent).join('/');
}

/**
 * Validates a path with filePathSegments and returns it in the form the file tools report paths:
 * a leading "/", no empty segments and no trailing "/" ("/" for the root).
 */
export function normalizeFilePath(path: string, name = 'path'): string {
  return `/${filePathSegments(path, name).join('/')}`;
}

/**
 * Validates a single URL path segment, such as the user name in /remote.php/dav/files/<user>/,
 * with the same rules plus no "/", and percent-encodes it.
 */
export function encodeSegment(value: string, name: string): string {
  if (typeof value !== 'string' || value.includes('/') || segmentProblem(value)) {
    throw new InvalidPathError(
      `Invalid ${name} ${quote(value)}: it cannot be blank, "." or "..", or contain "/", "\\", "%" ` +
        'or control characters.'
    );
  }
  return encodeURIComponent(value);
}

/**
 * Turns the href of an entry in a PROPFIND response for a user's files, such as
 * "/remote.php/dav/files/alice/My%20Documents/a%2Bb.txt", back into the plain path the file tools
 * take ("/My Documents/a+b.txt"). Nextcloud percent-encodes hrefs, so they are decoded here and
 * encoded exactly once again when the path is used. Returns undefined for an href outside a
 * files tree or one that cannot be decoded into a path.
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

/** Says what is wrong with a folder or file name, or returns undefined if it is safe. */
function segmentProblem(segment: string): string | undefined {
  if (/\p{Cc}/u.test(segment)) {
    return 'control characters such as tabs or line breaks are not allowed.';
  }
  const trimmed = segment.trim();
  if (trimmed === '') {
    return 'a folder or file name cannot be blank.';
  }
  if (trimmed === '.' || trimmed === '..') {
    return (
      '"." and ".." are not allowed. Paths start at the root of the user\'s Nextcloud files, ' +
      'for example "/Documents/report.pdf".'
    );
  }
  if (segment.includes('\\')) {
    return '"\\" is not allowed; separate folders with "/".';
  }
  if (segment.includes('%')) {
    return (
      '"%" is not allowed. Give the path as plain text, not URL-encoded ' +
      '(for example "/My Files/a b.txt", not "/My%20Files/a%20b.txt").'
    );
  }
  // A lone UTF-16 surrogate cannot be percent-encoded (encodeURIComponent would throw).
  if (/\p{Cs}/u.test(segment)) {
    return 'it contains malformed Unicode text.';
  }
  return undefined;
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
