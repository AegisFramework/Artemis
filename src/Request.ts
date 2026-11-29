/**
 * ==============================
 * Request
 * ==============================
 */

/** The data of a request: query parameters for GET, HEAD and DELETE, the body otherwise. */
export type RequestData = Record<string, unknown> | FormData;

/**
 * The options of a request: those of `fetch()` (`headers`, `credentials`,
 * `signal`…), but the body and method, which the request method sets, and
 * a `timeout` in milliseconds.
 */
export interface RequestOptions extends Omit<RequestInit, 'body' | 'method'> {
  headers?: Record<string, string>;

  /** How long to wait for the response, in milliseconds, before rejecting with a RequestTimeoutError. */
  timeout?: number;
}

/**
 * Error thrown when a request fails
 */
export class RequestError extends Error {
  public status: number;
  public statusText: string;
  public response: Response;

  constructor(response: Response, message?: string) {
    super(message || `Request failed: ${response.status} ${response.statusText}`);
    this.name = 'RequestError';
    this.status = response.status;
    this.statusText = response.statusText;
    this.response = response;
  }
}

/**
 * Error thrown when a request times out
 */
export class RequestTimeoutError extends Error {
  constructor(url: string, timeout: number) {
    super(`Request to "${url}" timed out after ${timeout}ms`);
    this.name = 'RequestTimeoutError';
  }
}

/**
 * An HTTP client on the Fetch API: a method per HTTP verb, JSON, text,
 * Blob and ArrayBuffer helpers, timeouts, and errors for failed responses.
 */
export class Request {
  /**
   * Serialize data to URL query string
   * Handles nested objects and arrays
   *
   * @param data - Data to serialize
   * @param prefix - Key prefix for nested objects
   */
  static serialize(data: RequestData, prefix?: string): string {
    if (data instanceof FormData) {
      const params = new URLSearchParams();

      data.forEach((value, key) => {
        if (typeof value === 'string') {
          params.append(key, value);
        }
      });

      return params.toString();
    }

    const params: string[] = [];

    for (const [key, value] of Object.entries(data)) {
      if (value === undefined || value === null) {
        continue;
      }

      const paramKey = prefix ? `${prefix}[${key}]` : key;

      if (Array.isArray(value)) {
        value.forEach((item, index) => {
          if (item === undefined || item === null) {
            // Skip nullish array items, consistent with top-level null handling
            return;
          }

          if (typeof item === 'object') {
            params.push(Request.serialize(item as Record<string, unknown>, `${paramKey}[${index}]`));
          } else {
            params.push(`${encodeURIComponent(paramKey)}[]=${encodeURIComponent(String(item))}`);
          }
        });
      } else if (typeof value === 'object') {
        params.push(Request.serialize(value as Record<string, unknown>, paramKey));
      } else {
        params.push(`${encodeURIComponent(paramKey)}=${encodeURIComponent(String(value))}`);
      }
    }

    return params.filter(Boolean).join('&');
  }

  /**
   * Parse a URL safely. A relative address is resolved against the page's
   * own address (`document.baseURI`), as `fetch()` and the browser resolve
   * it: against the site's root, a page in a folder of a site
   * (`https://example.com/game/`) would ask for `assets/theme.mp3` at
   * `https://example.com/assets/theme.mp3`.
   *
   * @param url - URL to parse
   */
  private static parseUrl(url: string): URL {
    try {
      return new URL(url);
    } catch {
      try {
        return new URL(url, typeof document !== 'undefined' && document.baseURI ? document.baseURI : window.location.href);
      } catch (error) {
        throw new Error(`Invalid URL: "${url}"`, { cause: error });
      }
    }
  }

  /**
   * Create an AbortController with timeout
   *
   * @param timeout - Timeout in milliseconds
   * @param url - URL for error message
   */
  private static createTimeoutController(timeout: number | undefined, url: string): { controller: AbortController; timeoutId?: ReturnType<typeof setTimeout> } {
    const controller = new AbortController();

    if (!timeout) {
      return { controller };
    }

    const timeoutId = setTimeout(() => {
      controller.abort(new RequestTimeoutError(url, timeout));
    }, timeout);

    return { controller, timeoutId };
  }

  /**
   * Combine an optional user-provided AbortSignal with the internal timeout
   * signal so external cancellation keeps working alongside the timeout
   *
   * @param userSignal - Signal provided through the request options
   * @param timeoutSignal - Signal controlled by the request timeout
   * @returns The combined signal plus a cleanup that detaches any listeners
   * the manual fallback attached (long-lived user signals would otherwise
   * accumulate one retained controller per request)
   */
  private static combineSignals(
    userSignal: AbortSignal | null | undefined,
    timeoutSignal: AbortSignal,
  ): { signal: AbortSignal; cleanup: () => void } {
    if (!userSignal) {
      return { signal: timeoutSignal, cleanup: () => undefined };
    }

    if (typeof AbortSignal.any === 'function') {
      return { signal: AbortSignal.any([userSignal, timeoutSignal]), cleanup: () => undefined };
    }

    const controller = new AbortController();
    const detach: Array<() => void> = [];

    for (const signal of [userSignal, timeoutSignal]) {
      if (signal.aborted) {
        controller.abort(signal.reason);
        break;
      }

      const onAbort = () => controller.abort(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      detach.push(() => signal.removeEventListener('abort', onAbort));
    }

    return {
      signal: controller.signal,
      cleanup: () => detach.forEach((run) => run()),
    };
  }

  /**
   * Find a header key case-insensitively
   *
   * @param headers - Headers record to search
   * @param name - Header name to look for
   */
  private static findHeaderKey(headers: Record<string, string>, name: string): string | undefined {
    const lowerName = name.toLowerCase();
    return Object.keys(headers).find((key) => key.toLowerCase() === lowerName);
  }

  private static async send(
    method: string,
    url: string,
    data: RequestData = {},
    options: RequestOptions = {},
  ): Promise<Response> {
    const { timeout, ...fetchOptions } = options;
    const urlObj = Request.parseUrl(url);
    let body: BodyInit | undefined = undefined;
    const headers = { ...fetchOptions.headers };

    if (['GET', 'DELETE', 'HEAD'].includes(method.toUpperCase())) {
      if (data instanceof FormData) {
        // Only string entries can go in the query string; serialize() skips File/Blob values
        const serialized = Request.serialize(data);
        const formParams = new URLSearchParams(serialized);
        formParams.forEach((value, key) => urlObj.searchParams.append(key, value));
      } else if (data && typeof data === 'object') {
        Object.entries(data).forEach(([key, val]) => {
          if (val !== undefined && val !== null) {
            if (typeof val === 'object') {
              // Nested objects/arrays: use serialize for proper encoding
              const serialized = Request.serialize({ [key]: val });
              const nestedParams = new URLSearchParams(serialized);
              nestedParams.forEach((v, k) => urlObj.searchParams.append(k, v));
            } else {
              urlObj.searchParams.append(key, String(val));
            }
          }
        });
      }
    } else {
      const contentTypeKey = Request.findHeaderKey(headers, 'Content-Type');
      const contentType = contentTypeKey ? headers[contentTypeKey] : undefined;

      if (data instanceof FormData) {
        // Browser automatically sets Content-Type to multipart/form-data with
        // boundary, remove any user-set header to let the browser do its job
        if (contentTypeKey) {
          delete headers[contentTypeKey];
        }

        body = data;
      } else if (contentType && contentType.toLowerCase().startsWith('application/json')) {
        body = JSON.stringify(data);
      } else {
        if (!contentType) {
          headers['Content-Type'] = 'application/x-www-form-urlencoded';
        }

        body = Request.serialize(data);
      }
    }

    const { controller, timeoutId } = Request.createTimeoutController(timeout, url);
    const { signal, cleanup } = Request.combineSignals(fetchOptions.signal, controller.signal);

    try {
      const response = await fetch(urlObj.toString(), {
        ...fetchOptions,
        method,
        headers,
        body,
        signal,
      });

      return response;
    } finally {
      cleanup();

      if (timeoutId) {
        clearTimeout(timeoutId);
      }
    }
  }

  /**
   * Make a GET request
   *
   * @param url - Request URL
   * @param data - Query parameters
   * @param options - Request options
   */
  static get(url: string, data: RequestData = {}, options: RequestOptions = {}): Promise<Response> {
    return Request.send('GET', url, data, options);
  }

  /**
   * Make a POST request
   *
   * @param url - Request URL
   * @param data - Request body
   * @param options - Request options
   */
  static post(url: string, data: RequestData, options: RequestOptions = {}): Promise<Response> {
    return Request.send('POST', url, data, options);
  }

  /**
   * Make a PUT request
   *
   * @param url - Request URL
   * @param data - Request body
   * @param options - Request options
   */
  static put(url: string, data: RequestData, options: RequestOptions = {}): Promise<Response> {
    return Request.send('PUT', url, data, options);
  }

  /**
   * Make a PATCH request
   *
   * @param url - Request URL
   * @param data - Request body
   * @param options - Request options
   */
  static patch(url: string, data: RequestData, options: RequestOptions = {}): Promise<Response> {
    return Request.send('PATCH', url, data, options);
  }

  /**
   * Make a DELETE request
   *
   * @param url - Request URL
   * @param data - Query parameters
   * @param options - Request options
   */
  static delete(url: string, data: RequestData = {}, options: RequestOptions = {}): Promise<Response> {
    return Request.send('DELETE', url, data, options);
  }

  /**
   * Make a HEAD request
   *
   * @param url - Request URL
   * @param data - Query parameters
   * @param options - Request options
   */
  static head(url: string, data: RequestData = {}, options: RequestOptions = {}): Promise<Response> {
    return Request.send('HEAD', url, data, options);
  }

  /**
   * Make a GET request and parse JSON response
   *
   * @param url - Request URL
   * @param data - Query parameters
   * @param options - Request options
   * @returns The parsed JSON body, or null when the response has no body
   * @throws {RequestError} If the response is not ok
   */
  static async json<T = unknown>(url: string, data: RequestData = {}, options: RequestOptions = {}): Promise<T | null> {
    const response = await Request.get(url, data, options);

    if (!response.ok) {
      throw new RequestError(response);
    }

    // 204 No Content and 205 Reset Content responses carry no body by definition
    if (response.status === 204 || response.status === 205) {
      return null;
    }

    const text = await response.text();

    if (!text) {
      return null;
    }

    return JSON.parse(text) as T;
  }

  /**
   * Make a POST request with JSON body and parse JSON response
   *
   * @param url - Request URL
   * @param data - Request body
   * @param options - Request options
   * @returns The parsed JSON body, or null when the response has no body
   * @throws {RequestError} If the response is not ok
   */
  static async postJson<T = unknown>(url: string, data: RequestData, options: RequestOptions = {}): Promise<T | null> {
    const headers = { ...options.headers };

    // Replace any user-set Content-Type regardless of casing: leaving a
    // differently-cased one in place would send conflicting headers, and
    // send() would serialize the body for the wrong media type.
    const existingContentType = Request.findHeaderKey(headers, 'Content-Type');

    if (existingContentType !== undefined) {
      delete headers[existingContentType];
    }

    headers['Content-Type'] = 'application/json';

    const response = await Request.post(url, data, { ...options, headers });

    if (!response.ok) {
      throw new RequestError(response);
    }

    // 204 No Content and 205 Reset Content responses carry no body by definition
    if (response.status === 204 || response.status === 205) {
      return null;
    }

    const text = await response.text();

    if (!text) {
      return null;
    }

    return JSON.parse(text) as T;
  }

  /**
   * Make a GET request and return as Blob
   *
   * @param url - Request URL
   * @param data - Query parameters
   * @param options - Request options
   * @throws {RequestError} If the response is not ok
   */
  static async blob(url: string, data: RequestData = {}, options: RequestOptions = {}): Promise<Blob> {
    const response = await Request.get(url, data, options);

    if (!response.ok) {
      throw new RequestError(response);
    }

    return response.blob();
  }

  /**
   * Make a GET request and return as text
   *
   * @param url - Request URL
   * @param data - Query parameters
   * @param options - Request options
   * @throws {RequestError} If the response is not ok
   */
  static async text(url: string, data: RequestData = {}, options: RequestOptions = {}): Promise<string> {
    const response = await Request.get(url, data, options);

    if (!response.ok) {
      throw new RequestError(response);
    }

    return response.text();
  }

  /**
   * Make a GET request and return as ArrayBuffer
   *
   * @param url - Request URL
   * @param data - Query parameters
   * @param options - Request options
   * @throws {RequestError} If the response is not ok
   */
  static async arrayBuffer(url: string, data: RequestData = {}, options: RequestOptions = {}): Promise<ArrayBuffer> {
    const response = await Request.get(url, data, options);

    if (!response.ok) {
      throw new RequestError(response);
    }

    return response.arrayBuffer();
  }

  /**
   * Check if a URL exists (returns 2xx status)
   *
   * @param url - URL to check
   * @param options - Request options
   */
  static async exists(url: string, options: RequestOptions = {}): Promise<boolean> {
    try {
      const response = await Request.head(url, {}, options);
      return response.ok;
    } catch {
      return false;
    }
  }
}
