import { afterEach, describe, expect, test } from 'bun:test';

import { Request, RequestError, RequestTimeoutError } from '../src/Request';

interface FetchCall {
  url: string;
  init?: RequestInit;
}

const CLEANUPS: Array<() => void> = [];

const withGlobal = (name: string, value: unknown): () => void => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, {
    value,
    configurable: true,
    writable: true,
  });

  return () => {
    if (descriptor) {
      Object.defineProperty(globalThis, name, descriptor);
    } else {
      delete (globalThis as unknown as Record<string, unknown>)[name];
    }
  };
};

afterEach(() => {
  while (CLEANUPS.length > 0) {
    CLEANUPS.pop()?.();
  }
});

const mockFetch = (handler: (url: string, init?: RequestInit) => Response | Promise<Response>): FetchCall[] => {
  const calls: FetchCall[] = [];

  CLEANUPS.push(withGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  }));

  return calls;
};

describe('Request.serialize', () => {
  test('skips null and undefined items inside arrays', () => {
    const serialized = Request.serialize({ tags: ['a', null, undefined, 'b'] });

    expect(serialized).toBe('tags[]=a&tags[]=b');
  });

  test('keeps serializing object items inside arrays', () => {
    const serialized = Request.serialize({ items: [{ name: 'one' }] });

    expect(serialized).toBe('items%5B0%5D%5Bname%5D=one');
  });
});

describe('Request URL-encoded bodies', () => {
  test('serializes nested objects and arrays instead of coercing them with String()', async () => {
    const calls = mockFetch(() => new Response('', { status: 200 }));

    await Request.post('https://api.example.test/submit', {
      user: { name: 'Diana' },
      tags: ['a', 'b'],
    });

    const body = calls[0].init?.body;
    expect(typeof body).toBe('string');

    const params = new URLSearchParams(body as string);
    expect(params.get('user[name]')).toBe('Diana');
    expect(params.getAll('tags[]')).toEqual(['a', 'b']);

    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/x-www-form-urlencoded');
  });

  test('treats application/json with a charset parameter as JSON', async () => {
    const calls = mockFetch(() => new Response('', { status: 200 }));

    await Request.post('https://api.example.test/submit', { name: 'Diana' }, {
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });

    expect(calls[0].init?.body).toBe(JSON.stringify({ name: 'Diana' }));
  });

  test('matches the JSON media type case-insensitively', async () => {
    const calls = mockFetch(() => new Response('', { status: 200 }));

    await Request.post('https://api.example.test/submit', { name: 'Diana' }, {
      headers: { 'Content-Type': 'Application/JSON' },
    });

    expect(calls[0].init?.body).toBe(JSON.stringify({ name: 'Diana' }));
  });

  test('finds the Content-Type header regardless of key casing', async () => {
    const calls = mockFetch(() => new Response('', { status: 200 }));

    await Request.post('https://api.example.test/submit', { name: 'Diana' }, {
      headers: { 'CONTENT-TYPE': 'application/json' },
    });

    expect(calls[0].init?.body).toBe(JSON.stringify({ name: 'Diana' }));
  });
});

describe('Request query strings', () => {
  test('keeps serializing nested plain-object query data', async () => {
    const calls = mockFetch(() => new Response('', { status: 200 }));

    await Request.get('https://api.example.test/users', { filter: { role: 'admin' } });

    const url = new URL(calls[0].url);
    expect(url.searchParams.get('filter[role]')).toBe('admin');
  });

  test('serializes FormData string entries into the query string and skips File values', async () => {
    const calls = mockFetch(() => new Response('', { status: 200 }));
    const data = new FormData();
    data.append('name', 'Diana');
    data.append('role', 'engineer');
    data.append('avatar', new File(['pixels'], 'avatar.png', { type: 'image/png' }));

    await Request.get('https://api.example.test/users', data);

    const url = new URL(calls[0].url);
    expect(url.searchParams.get('name')).toBe('Diana');
    expect(url.searchParams.get('role')).toBe('engineer');
    expect(url.searchParams.has('avatar')).toBe(false);
    expect(calls[0].init?.body).toBeUndefined();
  });

  test('serializes FormData string entries into the query string for DELETE', async () => {
    const calls = mockFetch(() => new Response('', { status: 200 }));
    const data = new FormData();
    data.append('id', 'item-1');

    await Request.delete('https://api.example.test/items', data);

    const url = new URL(calls[0].url);
    expect(url.searchParams.get('id')).toBe('item-1');
  });
});

describe('Request relative addresses', () => {
  const page = (): { setURL: (url: string) => void } => (window as unknown as { happyDOM: { setURL: (url: string) => void } }).happyDOM;

  // Resolved against the site's root, a page in a folder of the site asked
  // for its files at the root, as a game served from a folder (itch.io)
  // found when its music didn't load.
  test('a relative address is resolved against the page, not the site\'s root', async () => {
    const calls = mockFetch(() => new Response('', { status: 200 }));
    const previous = location.href;

    page().setURL('https://games.example.test/my-game/index.html');

    try {
      await Request.get('assets/music/theme.mp3');
      await Request.get('/api/scores');

      expect(calls[0].url).toBe('https://games.example.test/my-game/assets/music/theme.mp3');
      expect(calls[1].url).toBe('https://games.example.test/api/scores');
    } finally {
      page().setURL(previous);
    }
  });
});

describe('Request FormData bodies', () => {
  test('removes a user-set Content-Type with unusual casing when sending FormData', async () => {
    const calls = mockFetch(() => new Response('', { status: 200 }));
    const data = new FormData();
    data.append('name', 'Diana');

    await Request.post('https://api.example.test/submit', data, {
      headers: { 'Content-TYPE': 'multipart/form-data' },
    });

    const headers = calls[0].init?.headers as Record<string, string>;
    const contentTypeKey = Object.keys(headers).find((key) => key.toLowerCase() === 'content-type');

    expect(contentTypeKey).toBeUndefined();
    expect(calls[0].init?.body).toBe(data);
  });
});

describe('Request abort signals', () => {
  test('aborts the fetch signal when the user-provided signal aborts', async () => {
    const calls = mockFetch(() => new Response('', { status: 200 }));
    const userController = new AbortController();

    const pending = Request.get('https://api.example.test/users', {}, {
      signal: userController.signal,
    });

    userController.abort(new Error('user cancelled'));
    await pending;

    const signal = calls[0].init?.signal;
    expect(signal?.aborted).toBe(true);
    expect((signal?.reason as Error).message).toBe('user cancelled');
  });

  test('respects an already-aborted user signal', async () => {
    const calls = mockFetch(() => new Response('', { status: 200 }));
    const userController = new AbortController();
    userController.abort(new Error('cancelled before send'));

    await Request.get('https://api.example.test/users', {}, {
      signal: userController.signal,
    });

    expect(calls[0].init?.signal?.aborted).toBe(true);
  });

  test('links signals manually when AbortSignal.any is unavailable', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
    Object.defineProperty(AbortSignal, 'any', {
      value: undefined,
      configurable: true,
      writable: true,
    });

    CLEANUPS.push(() => {
      if (descriptor) {
        Object.defineProperty(AbortSignal, 'any', descriptor);
      }
    });

    const calls = mockFetch(() => new Response('', { status: 200 }));
    const userController = new AbortController();

    const pending = Request.get('https://api.example.test/users', {}, {
      signal: userController.signal,
    });

    userController.abort(new Error('user cancelled'));
    await pending;

    const signal = calls[0].init?.signal;
    expect(signal?.aborted).toBe(true);
    expect((signal?.reason as Error).message).toBe('user cancelled');
  });

  test('still applies the timeout when a user signal is provided', async () => {
    CLEANUPS.push(withGlobal('fetch', (_url: string | URL, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason);
        });
      });
    }));

    const userController = new AbortController();

    await expect(Request.get('https://api.example.test/slow', {}, {
      timeout: 10,
      signal: userController.signal,
    })).rejects.toBeInstanceOf(RequestTimeoutError);
  });

  test('detaches fallback listeners from the user signal once the request settles', async () => {
    // Force the manual-link fallback
    const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
    Object.defineProperty(AbortSignal, 'any', {
      value: undefined,
      configurable: true,
      writable: true,
    });

    CLEANUPS.push(() => {
      if (descriptor) {
        Object.defineProperty(AbortSignal, 'any', descriptor);
      }
    });

    mockFetch(() => new Response('ok', { status: 200 }));

    const userController = new AbortController();
    const userSignal = userController.signal;

    let added = 0;
    let removed = 0;
    const originalAdd = userSignal.addEventListener.bind(userSignal);
    const originalRemove = userSignal.removeEventListener.bind(userSignal);

    userSignal.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) => {
      if (type === 'abort') {
        added += 1;
      }

      originalAdd(type, listener, options);
    }) as typeof userSignal.addEventListener;

    userSignal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) => {
      if (type === 'abort') {
        removed += 1;
      }

      originalRemove(type, listener, options);
    }) as typeof userSignal.removeEventListener;

    await Request.get('https://api.example.test/users', {}, { signal: userSignal });

    // A long-lived signal reused across requests must not accumulate one
    // retained listener (and controller) per request
    expect(added).toBeGreaterThan(0);
    expect(removed).toBe(added);
  });
});

describe('Request.json', () => {
  test('returns null for a 204 No Content response', async () => {
    mockFetch(() => new Response(null, { status: 204 }));

    await expect(Request.json('https://api.example.test/empty')).resolves.toBeNull();
  });

  test('returns null for a 205 Reset Content response', async () => {
    mockFetch(() => new Response(null, { status: 205 }));

    await expect(Request.json('https://api.example.test/empty')).resolves.toBeNull();
  });

  test('returns null for a 200 response with an empty body', async () => {
    mockFetch(() => new Response('', { status: 200 }));

    await expect(Request.json('https://api.example.test/empty')).resolves.toBeNull();
  });

  test('parses a JSON body as before', async () => {
    mockFetch(() => new Response(JSON.stringify({ name: 'Diana' }), { status: 200 }));

    await expect(Request.json('https://api.example.test/user')).resolves.toEqual({ name: 'Diana' });
  });

  test('still throws RequestError for non-ok responses', async () => {
    mockFetch(() => new Response('', { status: 500, statusText: 'Internal Server Error' }));

    await expect(Request.json('https://api.example.test/down')).rejects.toBeInstanceOf(RequestError);
  });
});

describe('Request.postJson', () => {
  test('returns null for a 204 No Content response', async () => {
    mockFetch(() => new Response(null, { status: 204 }));

    await expect(Request.postJson('https://api.example.test/empty', {})).resolves.toBeNull();
  });

  test('returns null for a 200 response with an empty body', async () => {
    mockFetch(() => new Response('', { status: 200 }));

    await expect(Request.postJson('https://api.example.test/empty', {})).resolves.toBeNull();
  });

  test('parses a JSON body as before', async () => {
    mockFetch(() => new Response(JSON.stringify({ created: true }), { status: 200 }));

    await expect(Request.postJson('https://api.example.test/user', { name: 'Diana' })).resolves.toEqual({ created: true });
  });

  test('replaces a differently-cased user Content-Type instead of duplicating it', async () => {
    const calls = mockFetch(() => new Response(JSON.stringify({ ok: true }), { status: 200 }));

    await Request.postJson('https://api.example.test/user', { a: 1 }, { headers: { 'content-type': 'text/plain' } });

    const headers = (calls[0].init?.headers ?? {}) as Record<string, string>;
    expect(headers['content-type']).toBeUndefined();
    expect(headers['Content-Type']).toBe('application/json');

    // The body must be JSON too: a leftover 'text/plain' header used to send
    // it through the form-urlencoded branch as "a=1" instead
    expect(calls[0].init?.body).toBe(JSON.stringify({ a: 1 }));
  });
});
