import axios, { AxiosInstance, AxiosRequestConfig, AxiosResponse } from 'axios';
import { XMLParser } from 'fast-xml-parser';

/** A CalDAV/CardDAV request that Nextcloud did not complete. The message is meant for the user. */
export class DavRequestError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'DavRequestError';
  }
}

export class BaseNextcloudClient {
  protected readonly client: AxiosInstance;
  protected readonly username: string;

  constructor(baseURL: string, username: string, authToken: string) {
    this.username = username;
    this.client = axios.create({
      baseURL,
      headers: {
        Authorization: `Basic ${Buffer.from(`${username}:${authToken}`).toString('base64')}`,
        'OCS-APIRequest': 'true',
      },
    });
  }

  protected async makeRequest<T>(config: AxiosRequestConfig): Promise<T> {
    try {
      // Replace {username} placeholder in URL with actual username
      if (config.url) {
        config.url = config.url.replace('{username}', this.username);
      }
      
      const response = await this.client.request<T>(config);
      return response.data;
    } catch (error) {
      if (axios.isAxiosError(error)) {
        const status = error.response?.status;
        const statusText = error.response?.statusText;
        const responseData = error.response?.data;
        
        // Provide more detailed error information, especially for 412 Precondition Failed
        if (status === 412) {
          throw new Error(`Nextcloud API request failed: ${error.message} (Status: ${status} ${statusText}) - This usually indicates an ETag mismatch. Response: ${JSON.stringify(responseData)}`);
        }
        
        throw new Error(`Nextcloud API request failed: ${error.message} (Status: ${status} ${statusText})`);
      } else {
        throw new Error(`An unexpected error occurred: ${error}`);
      }
    }
  }

  /**
   * Sends a CalDAV/CardDAV request and returns the response body. Only 2xx responses (which
   * include 207 Multi-Status) count as success; for any other status this throws a
   * DavRequestError explaining what went wrong. `action` describes the request in that
   * message, e.g. 'delete event "x.ics" from calendar "personal"'.
   */
  protected async makeWebDAVRequest(config: AxiosRequestConfig, action?: string): Promise<string> {
    // Replace {username} placeholder in URL with actual username
    if (config.url) {
      config.url = config.url.replace('{username}', this.username);
    }
    const description = action ?? `${(config.method ?? 'GET').toUpperCase()} ${config.url ?? ''}`;

    let response: AxiosResponse<string>;
    try {
      response = await this.client.request<string>({
        ...config,
        headers: {
          'Content-Type': 'application/xml; charset=utf-8',
          'Depth': config.headers?.['Depth'] || '1',
          ...config.headers,
        },
        responseType: 'text',
        // Judge the status below: WebDAV error responses carry a useful message in the body.
        validateStatus: () => true,
      });
    } catch (error) {
      const reason = axios.isAxiosError(error) ? error.message : String(error);
      throw new DavRequestError(`Could not reach Nextcloud to ${description}: ${reason}`);
    }

    if (response.status >= 200 && response.status < 300) {
      return response.data;
    }
    throw davRequestError(description, response, config.method);
  }
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'PROPFIND', 'REPORT']);

const davErrorParser = new XMLParser({ removeNSPrefix: true });

/** The message Nextcloud (sabre/dav) puts in a WebDAV error body, e.g. "Calendar object not found". */
function serverMessage(body: unknown): string {
  if (typeof body !== 'string' || !body.includes('<')) return '';
  try {
    const message = davErrorParser.parse(body)?.error?.message;
    const text = typeof message === 'string' || typeof message === 'number' ? String(message).trim() : '';
    return text.length > 300 ? `${text.slice(0, 300)}…` : text;
  } catch {
    return '';
  }
}

function davRequestError(action: string, response: AxiosResponse<string>, method?: string): DavRequestError {
  const { status, statusText } = response;
  const detail = serverMessage(response.data);
  const said = detail ? ` Nextcloud said: "${detail}"` : '';
  const isWrite = !READ_METHODS.has((method ?? 'GET').toUpperCase());
  switch (status) {
    case 401:
      return new DavRequestError(
        `Nextcloud rejected the login (401 Unauthorized) when trying to ${action}. ` +
          'Check the Nextcloud username and app password.',
        status
      );
    case 403:
      return new DavRequestError(
        `Nextcloud refused to ${action} (403 Forbidden): this account has no permission for it, ` +
          `or the calendar or address book is read-only.${said}`,
        status
      );
    case 404:
      // Nextcloud also answers 404 (not 403) to changes in a calendar or address book that is
      // shared with the account read-only.
      return new DavRequestError(
        `Not found (404) when trying to ${action}. Check the ids with the list tools` +
          (isWrite
            ? '; if they are right, the calendar or address book is probably shared with this account ' +
              'read-only, which Nextcloud reports as 404 for changes.'
            : '.') +
          said,
        status
      );
    case 412:
      return new DavRequestError(
        `Could not ${action}: it was changed on the server in the meantime (412 Precondition Failed). ` +
          `Load it again and retry.${said}`,
        status
      );
    default:
      return new DavRequestError(
        `Nextcloud returned ${status}${statusText ? ` ${statusText}` : ''} when trying to ${action}.${said}`,
        status
      );
  }
}