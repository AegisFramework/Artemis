import { describe, expect, spyOn, test } from 'bun:test';
import { runInNewContext } from 'node:vm';

import {
  compareVersions,
  IndexedDBKeyNotFoundError,
  isKeyNotFoundError,
  KeyNotFoundError,
  LocalStorageKeyNotFoundError,
  NOMINAL_WEB_STORAGE_QUOTA,
  RemoteStorageKeyNotFoundError,
  Space,
  SpaceAdapter,
  versionToNumber,
} from '../src';
import type { SpaceAdapterInterface } from '../src';
import { isPlainObject } from '../src/SpaceAdapter/types';
import { cleanUpAfterEach, CLEANUPS, FakeStorage, useWebStorage, withGlobal } from './helpers';

cleanUpAfterEach();

describe('missing keys', () => {
  test('every adapter rejects with the same KeyNotFoundError', async () => {
    useWebStorage({ localStorage: new FakeStorage(), sessionStorage: new FakeStorage() });
    CLEANUPS.push(withGlobal('fetch', async () => new Response(null, { status: 404 })));

    const spaces = [
      new Space(SpaceAdapter.LocalStorage, { name: 'Errors' }),
      new Space(SpaceAdapter.SessionStorage, { name: 'Errors' }),
      new Space(SpaceAdapter.IndexedDB, { name: 'Errors', version: '1', store: 'values' }),
      new Space(SpaceAdapter.RemoteStorage, { name: 'Errors', endpoint: 'https://api.example.test/' }),
    ];

    for (const space of spaces) {
      const error = await space.get('missing').catch((reason: unknown) => reason);

      expect(error).toBeInstanceOf(KeyNotFoundError);
      expect((error as KeyNotFoundError).key).toBe('missing');
    }
  });

  test('the names each adapter used are the same class', () => {
    expect(LocalStorageKeyNotFoundError).toBe(KeyNotFoundError);
    expect(IndexedDBKeyNotFoundError).toBe(KeyNotFoundError);
    expect(RemoteStorageKeyNotFoundError).toBe(KeyNotFoundError);
  });

  test('keeps each adapter\'s message', () => {
    expect(new KeyNotFoundError('a').message).toBe('Key "a" not found in storage');
    expect(new KeyNotFoundError('a', 'IndexedDB').message).toBe('Key "a" not found in IndexedDB');
  });

  test('isKeyNotFoundError() goes by the name, so it knows another copy\'s error', () => {
    const foreign = new Error('Key "a" not found');
    foreign.name = 'KeyNotFoundError';

    expect(isKeyNotFoundError(new KeyNotFoundError('a'))).toBe(true);
    expect(isKeyNotFoundError(foreign)).toBe(true);
    expect(isKeyNotFoundError(new Error('The quota has been exceeded'))).toBe(false);
    expect(isKeyNotFoundError(null)).toBe(false);
    expect(isKeyNotFoundError('KeyNotFoundError')).toBe(false);
  });
});

describe('versions', () => {
  test('versionToNumber() ignores a prerelease tag and build metadata, without warning', () => {
    const warning = spyOn(console, 'warn').mockImplementation(() => { /* silenced */ });

    try {
      expect(versionToNumber('1.2.3-beta.1')).toBe(versionToNumber('1.2.3'));
      expect(versionToNumber('1.2.3+build.7')).toBe(versionToNumber('1.2.3'));
      expect(warning).not.toHaveBeenCalled();
    } finally {
      warning.mockRestore();
    }
  });

  test('compareVersions() puts a prerelease before its release', () => {
    expect(compareVersions('1.0.0-beta.1', '1.0.0')).toBe(-1);
    expect(compareVersions('1.0.0', '1.0.0-rc.1')).toBe(1);
    expect(compareVersions('1.0.0-beta.1', '0.9.0')).toBe(1);
  });

  test('compareVersions() orders prerelease tags the way semantic versioning does', () => {
    const ordered = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0'];
    const shuffled = [...ordered].reverse();

    expect(shuffled.sort(compareVersions)).toEqual(ordered);
  });

  test('compareVersions() ignores build metadata', () => {
    expect(compareVersions('1.0.0+build.1', '1.0.0+build.2')).toBe(0);
  });
});

/** A plain object made in another realm, as an iframe or a test runner would make it. */
const foreignObject = <T extends object>(source: string): T => runInNewContext(`(${source})`) as T;

describe('plain objects from another realm', () => {
  test('isPlainObject() counts them, and nothing but plain objects', () => {
    expect(isPlainObject({})).toBe(true);
    expect(isPlainObject(Object.create(null))).toBe(true);
    expect(isPlainObject(JSON.parse('{"a":1}'))).toBe(true);
    expect(isPlainObject(foreignObject('{ a: 1 }'))).toBe(true);

    expect(isPlainObject(null)).toBe(false);
    expect(isPlainObject([])).toBe(false);
    expect(isPlainObject(new Date())).toBe(false);
    expect(isPlainObject(new Map())).toBe(false);
    expect(isPlainObject(new FormData())).toBe(false);
    expect(isPlainObject(new (class Point {})())).toBe(false);
    expect(isPlainObject('text')).toBe(false);
  });

  test('LocalStorage update() merges one into the stored object', async () => {
    useWebStorage({ localStorage: new FakeStorage() });

    const space = new Space(SpaceAdapter.LocalStorage, { name: 'Realms' });
    await space.set('settings', { volume: 1, language: 'en' });
    await space.update('settings', foreignObject('{ volume: 0.5 }'));

    expect(await space.get('settings')).toEqual({ volume: 0.5, language: 'en' });
  });

  test('IndexedDB update() merges one into the stored object', async () => {
    const space = new Space(SpaceAdapter.IndexedDB, { name: 'Realms', version: '1', store: 'settings' });
    await space.set('settings', { volume: 1, language: 'en' });
    await space.update('settings', foreignObject('{ volume: 0.5 }'));

    expect(await space.get('settings')).toEqual({ volume: 0.5, language: 'en' });
  });

  test('RemoteStorage sends one as the request body, not wrapped like a primitive', async () => {
    const bodies: unknown[] = [];

    CLEANUPS.push(withGlobal('fetch', async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 204 });
    }));

    const space = new Space(SpaceAdapter.RemoteStorage, { endpoint: 'https://api.example.test/' });
    await space.set('settings', foreignObject('{ volume: 0.5 }'));

    expect(bodies).toEqual([{ volume: 0.5 }]);
  });
});

/**
 * Make every write request of the next IndexedDB transactions succeed and
 * their transaction abort right after, the way a browser rolls back a write
 * as it commits on a full disk.
 */
const abortAfterSuccessfulRequests = (method: 'put' | 'delete' | 'clear'): void => {
  const prototype = IDBObjectStore.prototype as unknown as Record<string, (...parameters: unknown[]) => IDBRequest>;
  const original = prototype[method];

  prototype[method] = function(this: IDBObjectStore, ...parameters: unknown[]): IDBRequest {
    const request = original.apply(this, parameters);

    request.addEventListener('success', () => {
      this.transaction.abort();
    });

    return request;
  };

  CLEANUPS.push(() => {
    prototype[method] = original;
  });
};

describe('IndexedDB writes', () => {
  const configuration = { name: 'Commits', version: '1', store: 'values' };

  test('set() rejects when its transaction fails to commit, and nothing is written', async () => {
    const space = new Space(SpaceAdapter.IndexedDB, configuration);
    await space.clear();

    abortAfterSuccessfulRequests('put');

    await expect(space.set('score', 10)).rejects.toThrow('Failed to set key "score"');

    CLEANUPS.pop()?.();
    await expect(space.get('score')).rejects.toBeInstanceOf(KeyNotFoundError);
  });

  test('update() rejects when its transaction fails to commit, and the stored value stays', async () => {
    const space = new Space(SpaceAdapter.IndexedDB, configuration);
    await space.set('settings', { volume: 1 });

    abortAfterSuccessfulRequests('put');

    await expect(space.update('settings', { volume: 0 })).rejects.toThrow('Failed to update key "settings"');

    CLEANUPS.pop()?.();
    expect(await space.get('settings')).toEqual({ volume: 1 });
  });

  test('remove() and clear() reject when their transaction fails to commit', async () => {
    const space = new Space(SpaceAdapter.IndexedDB, configuration);
    await space.set('score', 10);

    abortAfterSuccessfulRequests('delete');
    await expect(space.remove('score')).rejects.toThrow('Failed to delete key "score"');
    CLEANUPS.pop()?.();

    abortAfterSuccessfulRequests('clear');
    await expect(space.clear()).rejects.toThrow('Failed to clear store');
    CLEANUPS.pop()?.();

    expect(await space.get('score')).toBe(10);
  });

  test('a committed write resolves and reads back', async () => {
    const space = new Space(SpaceAdapter.IndexedDB, configuration);

    await space.set('score', 20);
    await space.update('score', 30);

    expect(await space.get('score')).toBe(30);
  });
});

describe('RemoteStorage results', () => {
  /** A server that answers every write with a status object, and every read with `stored`. */
  const answeringServer = (stored: unknown): void => {
    CLEANUPS.push(withGlobal('fetch', async (_url: string | URL | Request, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = method === 'GET' ? stored : { ok: true, saved: new Date(0).toISOString() };

      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }));
  };

  test('set() resolves with the value written, not the server\'s answer, and so do the create callbacks', async () => {
    answeringServer(null);

    const space = new Space(SpaceAdapter.RemoteStorage, { endpoint: 'https://api.example.test/' });
    const created: unknown[] = [];

    space.onCreate((key, value) => {
      created.push([key, value]);
    });

    expect(await space.set('save', { chapter: 2 })).toEqual({ key: 'save', value: { chapter: 2 } });
    expect(created).toEqual([['save', { chapter: 2 }]]);
  });

  test('update() resolves with the merged value written, and so do the update callbacks', async () => {
    answeringServer({ chapter: 1, name: 'Ada' });

    const space = new Space(SpaceAdapter.RemoteStorage, { endpoint: 'https://api.example.test/' });
    const updated: unknown[] = [];

    space.onUpdate((key, value) => {
      updated.push([key, value]);
    });

    expect(await space.update('save', { chapter: 2 })).toEqual({ key: 'save', value: { chapter: 2, name: 'Ada' } });
    expect(updated).toEqual([['save', { chapter: 2, name: 'Ada' }]]);
  });
});

describe('version upgrades', () => {
  test('LocalStorage runs every upgrade in between, even when none starts at the stored version', async () => {
    const storage = new FakeStorage();
    storage.setItem('App::1.0.0_settings', JSON.stringify({ volume: 1 }));
    useWebStorage({ localStorage: storage });

    const ran: string[] = [];
    const space = new Space(SpaceAdapter.LocalStorage, { name: 'App', version: '1.2.0' });

    await space.upgrade('1.1.0', '1.2.0', async (adapter) => {
      ran.push('1.1.0 → 1.2.0');
      await (adapter as SpaceAdapterInterface).update('settings', { language: 'en' });
    });

    await space.upgrade('1.2.0', '2.0.0', () => {
      ran.push('1.2.0 → 2.0.0');
    });

    await space.open();

    expect(ran).toEqual(['1.1.0 → 1.2.0']);
    expect(await space.get('settings')).toEqual({ volume: 1, language: 'en' });
    expect(storage.getItem('App::1.0.0_settings')).toBeNull();
  });

  test('IndexedDB runs every upgrade in between, even when none starts at the stored version', async () => {
    const configuration = { name: 'UpgradesBetween', store: 'values' };
    const first = new Space(SpaceAdapter.IndexedDB, { ...configuration, version: '1.0.0' });

    await first.set('settings', { volume: 1 });
    (first.adapter as unknown as { storage: IDBDatabase }).storage.close();

    const ran: string[] = [];
    const second = new Space(SpaceAdapter.IndexedDB, { ...configuration, version: '1.2.0' });

    await second.upgrade('1.1.0', '1.2.0', () => {
      ran.push('1.1.0 → 1.2.0');
    });

    await second.open();

    expect(ran).toEqual(['1.1.0 → 1.2.0']);
    expect(await second.get('settings')).toEqual({ volume: 1 });
  });

  test('a prerelease\'s keys move into its release, from the newest prerelease', async () => {
    const storage = new FakeStorage();
    storage.setItem('App::1.0.0-beta.1_save', JSON.stringify('old beta'));
    storage.setItem('App::1.0.0-beta.2_save', JSON.stringify('latest beta'));
    useWebStorage({ localStorage: storage });

    const space = new Space(SpaceAdapter.LocalStorage, { name: 'App', version: '1.0.0' });
    await space.open();

    expect(await space.get('save')).toBe('latest beta');
    expect(storage.getItem('App::1.0.0-beta.2_save')).toBeNull();
    expect(storage.getItem('App::1.0.0-beta.1_save')).toBe(JSON.stringify('old beta'));
  });

  test('without upgrades, the keys move one at a time, so a nearly full storage can still move them', async () => {
    // Copying both keys at once would need 216 characters; moving them, 162.
    const storage = new FakeStorage(170);
    storage.setItem('App::1.0.0_a', JSON.stringify('a'.repeat(40)));
    storage.setItem('App::1.0.0_b', JSON.stringify('b'.repeat(40)));
    useWebStorage({ localStorage: storage });

    const space = new Space(SpaceAdapter.LocalStorage, { name: 'App', version: '2.0.0' });
    await space.open();

    expect(await space.get('a')).toBe('a'.repeat(40));
    expect(await space.get('b')).toBe('b'.repeat(40));
    expect(storage.getItem('App::1.0.0_a')).toBeNull();
    expect(storage.getItem('App::1.0.0_b')).toBeNull();
  });

  test('a copy that runs out of room is undone, and the previous version is kept', async () => {
    const storage = new FakeStorage(170);
    storage.setItem('App::1.0.0_a', JSON.stringify('a'.repeat(40)));
    storage.setItem('App::1.0.0_b', JSON.stringify('b'.repeat(40)));
    useWebStorage({ localStorage: storage });

    const space = new Space(SpaceAdapter.LocalStorage, { name: 'App', version: '2.0.0' });

    await space.upgrade('1.0.0', '2.0.0', () => { /* never reached */ });

    await expect(space.open()).rejects.toThrow('quota');
    expect(storage.getItem('App::2.0.0_a')).toBeNull();
    expect(storage.getItem('App::2.0.0_b')).toBeNull();
    expect(storage.getItem('App::1.0.0_a')).toBe(JSON.stringify('a'.repeat(40)));
    expect(storage.getItem('App::1.0.0_b')).toBe(JSON.stringify('b'.repeat(40)));
  });
});

describe('MemoryStorage', () => {
  test('stores, merges, lists and removes like the other adapters', async () => {
    const space = new Space(SpaceAdapter.MemoryStorage, { name: 'Memory' });

    await space.set('settings', { volume: 1 });
    await space.update('settings', { language: 'en' });
    await space.set('score', 10);

    expect(await space.get('settings')).toEqual({ volume: 1, language: 'en' });
    expect(await space.keys()).toEqual(['settings', 'score']);
    expect(await space.key(1)).toBe('score');
    expect(await space.getAll()).toEqual({ settings: { volume: 1, language: 'en' }, score: 10 });

    await space.remove('score');
    await expect(space.get('score')).rejects.toBeInstanceOf(KeyNotFoundError);
    await expect(space.contains('score')).rejects.toBeInstanceOf(KeyNotFoundError);

    await space.clear();
    expect(await space.keys()).toEqual([]);
  });

  test('update() creates a missing key and replaces anything that isn\'t a plain object', async () => {
    const space = new Space(SpaceAdapter.MemoryStorage);

    await space.update('list', [1, 2]);
    await space.update('list', [3]);

    expect(await space.get('list')).toEqual([3]);
  });

  test('copies values in and out, so changing what was written or read changes nothing stored', async () => {
    const space = new Space(SpaceAdapter.MemoryStorage);
    const settings = { volume: 1 };

    await space.set('settings', settings);
    settings.volume = 0;

    const read = await space.get('settings') as { volume: number };
    read.volume = 0.5;

    expect(await space.get('settings')).toEqual({ volume: 1 });
  });

  test('copies like JSON by default, and like IndexedDB with structured-clone', async () => {
    const json = new Space(SpaceAdapter.MemoryStorage);
    const cloned = new Space(SpaceAdapter.MemoryStorage, { copy: 'structured-clone' });
    const date = new Date(0);

    await json.set('when', { date, skip: undefined });
    await cloned.set('when', { date });

    expect(await json.get('when')).toEqual({ date: date.toISOString() });
    expect((await cloned.get('when') as { date: Date }).date).toBeInstanceOf(Date);
  });

  test('spaces given the same records share them, and a test can seed and read them', async () => {
    const records = new Map<string, unknown>([['settings', { volume: 1 }]]);
    const first = new Space(SpaceAdapter.MemoryStorage, { records });
    const second = new Space(SpaceAdapter.MemoryStorage, { records });

    await first.update('settings', { language: 'en' });

    expect(await second.get('settings')).toEqual({ volume: 1, language: 'en' });
    expect(records.get('settings')).toEqual({ volume: 1, language: 'en' });
  });

  test('runs the Space callbacks and transformations', async () => {
    const space = new Space(SpaceAdapter.MemoryStorage);
    const created: string[] = [];

    space.onCreate((key) => {
      created.push(key);
    });

    space.addTransformation({
      id: 'double',
      set: (_key, value) => (value as number) * 2,
    });

    await space.set('score', 10);

    expect(created).toEqual(['score']);
    expect(await space.get('score')).toBe(20);
  });
});

describe('usage', () => {
  test('LocalStorage counts the space\'s own keys and values, two bytes per character', async () => {
    const storage = new FakeStorage();
    storage.setItem('Other::_ignored', JSON.stringify('x'.repeat(100)));
    useWebStorage({ localStorage: storage });

    const space = new Space(SpaceAdapter.LocalStorage, { name: 'App' });
    await space.set('a', 'bc');

    // 'App::_a' and '"bc"'.
    expect(await space.usage()).toEqual({ used: (7 + 4) * 2, quota: NOMINAL_WEB_STORAGE_QUOTA, source: 'web-storage' });
  });

  test('SessionStorage measures sessionStorage', async () => {
    useWebStorage({ localStorage: new FakeStorage(), sessionStorage: new FakeStorage() });

    const space = new Space(SpaceAdapter.SessionStorage, { name: 'App' });
    await space.set('a', 'bc');

    expect((await space.usage())?.used).toBe((7 + 4) * 2);
  });

  test('IndexedDB reports the browser\'s estimate, or null without one', async () => {
    const space = new Space(SpaceAdapter.IndexedDB, { name: 'Usage', version: '1', store: 'values' });

    CLEANUPS.push(withGlobal('navigator', { storage: { estimate: async () => ({ usage: 2048, quota: 1048576 }) } }));
    expect(await space.usage()).toEqual({ used: 2048, quota: 1048576, source: 'estimate' });
    CLEANUPS.pop()?.();

    CLEANUPS.push(withGlobal('navigator', {}));
    expect(await space.usage()).toBeNull();
  });

  test('MemoryStorage counts its values as JSON, with no quota', async () => {
    const space = new Space(SpaceAdapter.MemoryStorage);
    await space.set('a', 'bc');

    expect(await space.usage()).toEqual({ used: (1 + 4) * 2, quota: null, source: 'memory' });
  });

  test('a space whose adapter can\'t measure resolves null', async () => {
    const space = new Space(SpaceAdapter.RemoteStorage, { endpoint: 'https://api.example.test/' });

    expect(await space.usage()).toBeNull();
  });
});

describe('create and update callbacks', () => {
  /** A space that records which callbacks ran, as [kind, key]. */
  const recordingCallbacks = (space: Space): string[][] => {
    const events: string[][] = [];

    space.onCreate((key) => {
      events.push(['create', key]);
    });

    space.onUpdate((key) => {
      events.push(['update', key]);
    });

    return events;
  };

  test('set() runs the create callbacks for a new key, and the update callbacks for one it replaces', async () => {
    useWebStorage({ localStorage: new FakeStorage(), sessionStorage: new FakeStorage() });

    const spaces = {
      LocalStorage: new Space(SpaceAdapter.LocalStorage, { name: 'Callbacks' }),
      SessionStorage: new Space(SpaceAdapter.SessionStorage, { name: 'Callbacks' }),
      IndexedDB: new Space(SpaceAdapter.IndexedDB, { name: 'Callbacks', version: '1', store: 'values' }),
      'IndexedDB with a keyPath': new Space(SpaceAdapter.IndexedDB, { name: 'CallbacksKeyPath', version: '1', store: 'values', props: { keyPath: 'id' } }),
      MemoryStorage: new Space(SpaceAdapter.MemoryStorage),
    };

    for (const [name, space] of Object.entries(spaces)) {
      const events = recordingCallbacks(space);

      const first = await space.set('save', { chapter: 1 });
      const second = await space.set('save', { chapter: 2 });

      expect({ name, events }).toEqual({ name, events: [['create', 'save'], ['update', 'save']] });
      expect({ name, created: [first.created, second.created] }).toEqual({ name, created: [true, false] });
    }
  });

  test('IndexedDB: set(null) creates, and set() on the key it generated replaces that record', async () => {
    const space = new Space(SpaceAdapter.IndexedDB, { name: 'CallbacksGenerated', version: '1', store: 'values', props: { autoIncrement: true } });
    const events = recordingCallbacks(space);

    const generated = await space.adapter.set(null, { chapter: 1 });

    expect(generated.created).toBe(true);

    const replaced = await space.set(generated.key, { chapter: 2 });

    expect(replaced.created).toBe(false);
    expect(events).toEqual([['update', generated.key]]);
    expect(await space.keys()).toEqual([generated.key]);
    expect(await space.get(generated.key)).toEqual({ chapter: 2 });
  });

  test('update() runs the update callbacks, and its result says whether it created the key', async () => {
    const space = new Space(SpaceAdapter.MemoryStorage);
    const events = recordingCallbacks(space);

    const created = await space.update('settings', { volume: 1 });
    const merged = await space.update('settings', { language: 'en' });

    expect(events).toEqual([['update', 'settings'], ['update', 'settings']]);
    expect([created.created, merged.created]).toEqual([true, false]);
  });

  test('RemoteStorage can\'t tell, so set() runs the create callbacks, as before', async () => {
    CLEANUPS.push(withGlobal('fetch', async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })));

    const space = new Space(SpaceAdapter.RemoteStorage, { endpoint: 'https://api.example.test/' });
    const events = recordingCallbacks(space);

    const result = await space.set('save', { chapter: 1 });
    await space.set('save', { chapter: 2 });

    expect(result.created).toBeUndefined();
    expect(events).toEqual([['create', 'save'], ['create', 'save']]);
  });

  test('a custom adapter that doesn\'t say whether it created the key runs the create callbacks', async () => {
    class LegacyAdapter extends SpaceAdapter.MemoryStorage {
      override async set(key: string, value: unknown) {
        const { value: stored } = await super.set(key, value);

        return { key, value: stored };
      }
    }

    const space = new Space(LegacyAdapter);
    const events = recordingCallbacks(space);

    await space.set('save', 1);
    await space.set('save', 2);

    expect(events).toEqual([['create', 'save'], ['create', 'save']]);
  });

  test('the callbacks receive the value the set transformations produced', async () => {
    const space = new Space(SpaceAdapter.MemoryStorage);
    const updated: unknown[] = [];

    space.addTransformation({ id: 'double', set: (_key, value) => (value as number) * 2 });

    space.onUpdate((_key, value) => {
      updated.push(value);
    });

    await space.set('score', 1);
    await space.set('score', 5);

    expect(updated).toEqual([10]);
  });
});

describe('clear callbacks', () => {
  test('clear() runs them once the adapter emptied the space', async () => {
    const records = new Map<string, unknown>([['save', 1], ['settings', 2]]);
    const space = new Space(SpaceAdapter.MemoryStorage, { records });
    const sizes: number[] = [];

    space.onClear(() => {
      sizes.push(records.size);
    });

    await space.clear();

    expect(sizes).toEqual([0]);
  });

  test('one that throws is logged, and the others still run', async () => {
    const space = new Space(SpaceAdapter.MemoryStorage);
    const heard: string[] = [];
    const errors = spyOn(console, 'error').mockImplementation(() => {});

    space.onClear(() => {
      throw new Error('listener failed');
    });

    space.onClear(() => {
      heard.push('second');
    });

    let logged: number | undefined;

    try {
      await space.clear();
      logged = errors.mock.calls.length;
    } finally {
      errors.mockRestore();
    }

    expect(heard).toEqual(['second']);
    expect(logged).toBe(1);
  });

  test('a clear that fails runs none', async () => {
    class FailingClear extends SpaceAdapter.MemoryStorage {
      override async clear(): Promise<void> {
        throw new Error('disk full');
      }
    }

    const space = new Space(FailingClear);
    let heard = false;

    space.onClear(() => {
      heard = true;
    });

    await expect(space.clear()).rejects.toThrow('disk full');
    expect(heard).toBe(false);
  });
});

describe('custom adapters', () => {
  test('receive every property of the configuration, their own included', () => {
    const received: Record<string, unknown>[] = [];

    class BridgeAdapter extends SpaceAdapter.MemoryStorage {
      constructor(configuration: Record<string, unknown>) {
        super(configuration);
        received.push(configuration);
      }
    }

    const bridge = { send: () => {} };

    new Space(BridgeAdapter, { name: 'Game', bridge });

    expect(received[0]).toMatchObject({ name: 'Game', bridge });
  });

  test('can report usage measured their own way', async () => {
    class FileAdapter extends SpaceAdapter.MemoryStorage {
      override async usage() {
        return { used: 1234, quota: null, source: 'file' };
      }
    }

    expect(await new Space(FileAdapter).usage()).toEqual({ used: 1234, quota: null, source: 'file' });
  });
});
