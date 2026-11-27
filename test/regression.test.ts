import { describe, expect, spyOn, test } from 'bun:test';

import { Form, Text } from '../src';
import * as Browser from '../src/browser';
import { RequestError } from '../src/Request';
import { Space, SpaceAdapter } from '../src/Space';
import { IndexedDB } from '../src/SpaceAdapter/IndexedDB';
import { KeyNotFoundError as LocalStorageKeyNotFoundError, LocalStorage } from '../src/SpaceAdapter/LocalStorage';
import { KeyNotFoundError as RemoteStorageKeyNotFoundError, RemoteStorage } from '../src/SpaceAdapter/RemoteStorage';
import { SessionStorage } from '../src/SpaceAdapter/SessionStorage';
import { cloneValue, compareVersions, versionToNumber } from '../src/SpaceAdapter/types';
import type {
  IndexedDBConfiguration,
  KeyValueResult,
  LocalStorageConfiguration,
  RemoteStorageConfiguration,
  SpaceAdapterInterface,
  SpaceConfiguration,
  StorageValue,
} from '../src/SpaceAdapter/types';
import { cleanUpAfterEach, CLEANUPS, FakeStorage, withGlobal } from './helpers';

cleanUpAfterEach();

/**
 * Storage backend that keeps values in a private Map without exposing them as
 * enumerable properties, so enumeration via Object.keys() finds nothing.
 */
class MapOnlyStorage {
  private readonly data!: Map<string, string>;

  constructor() {
    Object.defineProperty(this, 'data', {
      value: new Map<string, string>(),
      enumerable: false,
      configurable: false,
      writable: false,
    });
  }

  get length(): number {
    return this.data.size;
  }

  key(index: number): string | null {
    return Array.from(this.data.keys())[index] ?? null;
  }

  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }

  removeItem(key: string): void {
    this.data.delete(key);
  }

  clear(): void {
    this.data.clear();
  }
}

class ThrowingGetItemStorage extends FakeStorage {
  override getItem(_key: string): string | null {
    throw new Error('storage down');
  }
}

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

const captureRequest = (url: string | URL | Request, init?: RequestInit): CapturedRequest => {
  const body = init?.body;
  let parsedBody: unknown = body;

  if (typeof body === 'string') {
    const trimmed = body.trimStart();

    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      parsedBody = JSON.parse(body);
    }
  }

  return {
    url: String(url),
    method: (init?.method ?? 'GET').toUpperCase(),
    headers: (init?.headers ?? {}) as Record<string, string>,
    body: parsedBody,
  };
};

const echoJson = (request: CapturedRequest): Response => {
  return new Response(JSON.stringify(request.body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
};

/**
 * Minimal user-written adapter. It exists to prove that Space accepts any
 * adapter satisfying the structural SpaceAdapterInterface, not just the four
 * built-in adapters.
 */
class StubAdapter implements SpaceAdapterInterface {
  public name: string;
  public version: string;
  public store: string;
  public data: Map<string, StorageValue>;

  constructor(configuration: SpaceConfiguration) {
    this.name = configuration.name ?? '';
    this.version = configuration.version ?? '';
    this.store = configuration.store ?? '';
    this.data = new Map<string, StorageValue>();
  }

  async open(): Promise<this> {
    return this;
  }

  async set(key: string | null, value: StorageValue): Promise<KeyValueResult> {
    const actualKey = key ?? String(this.data.size);
    this.data.set(actualKey, value);
    return { key: actualKey, value };
  }

  async update(key: string, value: StorageValue): Promise<KeyValueResult> {
    this.data.set(key, value);
    return { key, value };
  }

  async get(key: string): Promise<StorageValue> {
    return this.data.get(key);
  }

  async getAll(): Promise<Record<string, StorageValue>> {
    return Object.fromEntries(this.data);
  }

  async contains(key: string): Promise<void> {
    if (!this.data.has(key)) {
      throw new Error(`Key "${key}" not found in stub adapter`);
    }
  }

  async upgrade(): Promise<void> {
    // Migrations are a no-op for the in-memory stub.
  }

  async rename(name: string): Promise<void> {
    this.name = name;
  }

  async key(index: number): Promise<string> {
    return Array.from(this.data.keys())[index];
  }

  async keys(): Promise<string[]> {
    return Array.from(this.data.keys());
  }

  async remove(key: string): Promise<StorageValue> {
    const value = this.data.get(key);
    this.data.delete(key);
    return value;
  }

  async clear(): Promise<void> {
    this.data.clear();
  }
}

describe('browser entrypoint', () => {
  test('re-exports the public API', () => {
    expect(Browser.Text).toBe(Text);
  });
});

describe('storage cloning', () => {
  test('preserves structured values when cloning for transformations', () => {
    const date = new Date('2026-04-24T00:00:00.000Z');
    const map = new Map<string, unknown>([['createdAt', date]]);
    const original = { date, map };

    const cloned = cloneValue(original);

    expect(cloned).not.toBe(original);
    expect(cloned.date).toEqual(date);
    expect(cloned.date).not.toBe(date);
    expect(cloned.map).toBeInstanceOf(Map);
    expect(cloned.map.get('createdAt')).toEqual(date);
  });

  test('clones Set independently', () => {
    const original = new Set([1, 2, 3]);
    const cloned = cloneValue(original);
    expect(cloned).not.toBe(original);
    expect(cloned).toBeInstanceOf(Set);
    expect(Array.from(cloned)).toEqual([1, 2, 3]);
    cloned.add(4);
    expect(original.has(4)).toBe(false);
  });

  test('clones RegExp preserving source and flags', () => {
    const original = /foo/giu;
    const cloned = cloneValue(original);
    expect(cloned).not.toBe(original);
    expect(cloned.source).toBe('foo');
    expect(cloned.flags).toBe('giu');
  });

  test('returns class instances by reference', () => {
    class CustomThing {
      constructor(public name: string) {}
      greet() { return `hi ${this.name}`; }
    }

    const original = new CustomThing('Diana');
    const cloned = cloneValue(original);

    // Custom class instances are passed through — preserving methods/identity
    // matters more than isolating mutation.
    expect(cloned).toBe(original);
    expect(cloned.greet()).toBe('hi Diana');
  });

  test('falls back to manual clone when structuredClone is unavailable', () => {
    CLEANUPS.push(withGlobal('structuredClone', undefined));
    const date = new Date('2026-04-24T00:00:00.000Z');
    const cloned = cloneValue({ when: date });
    expect(cloned.when).toBeInstanceOf(Date);
    expect(cloned.when.getTime()).toBe(date.getTime());
    expect(cloned.when).not.toBe(date);
  });
});

describe('Space custom adapters', () => {
  test('accepts a user-written adapter outside the built-in ones', async () => {
    const space = new Space(StubAdapter, { name: 'Custom' });
    await space.open();
    await space.set('key', 'value');

    expect(await space.get('key')).toBe('value');
    expect(space.adapter).toBeInstanceOf(StubAdapter);
  });

  test('constructor accepts adapter-specific configurations', () => {
    const remoteConfiguration: RemoteStorageConfiguration = {
      name: 'Remote',
      version: '1.0.0',
      endpoint: 'https://example.com/storage',
      props: {
        headers: { Authorization: 'Bearer token' },
        timeout: 5000,
      },
    };

    const indexedDBConfiguration: IndexedDBConfiguration = {
      name: 'Indexed',
      version: '1.0.0',
      store: 'store',
      props: { keyPath: 'id' },
      index: { byName: { name: 'byName', field: 'name' } },
    };

    const localConfiguration: LocalStorageConfiguration = {
      name: 'Local',
    };

    const remoteSpace = new Space(SpaceAdapter.RemoteStorage, remoteConfiguration);
    const indexedSpace = new Space(SpaceAdapter.IndexedDB, indexedDBConfiguration);
    const localSpace = new Space(SpaceAdapter.LocalStorage, localConfiguration);

    expect(remoteSpace.adapter.name).toBe('Remote');
    expect(indexedSpace.adapter.name).toBe('Indexed');
    expect(localSpace.adapter.name).toBe('Local');
  });
});

describe('Space.rename', () => {
  test('syncs the stored configuration so configuration() returns the new name', async () => {
    const space = new Space(StubAdapter, { name: 'OldName' });

    expect(space.configuration()?.name).toBe('OldName');

    await space.rename('NewName');

    expect(space.adapter.name).toBe('NewName');
    expect(space.configuration()?.name).toBe('NewName');
  });
});

describe('Space listener resilience', () => {
  test('a throwing onCreate listener does not reject set() and remaining listeners still run', async () => {
    const space = new Space(StubAdapter, { name: 'CreateListeners' });
    const calls: string[] = [];
    const errorSpy = spyOn(console, 'error').mockImplementation(() => { /* silenced */ });

    try {
      space.onCreate(() => { calls.push('first'); });
      space.onCreate(() => { throw new Error('create listener boom'); });
      space.onCreate(() => { calls.push('third'); });

      const result = await space.set('key', 'value');

      expect(result).toEqual({ key: 'key', value: 'value' });
      expect(calls).toEqual(['first', 'third']);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test('a throwing onUpdate listener does not reject update() and remaining listeners still run', async () => {
    const space = new Space(StubAdapter, { name: 'UpdateListeners' });
    const calls: string[] = [];
    const errorSpy = spyOn(console, 'error').mockImplementation(() => { /* silenced */ });

    try {
      space.onUpdate(() => { calls.push('first'); });
      space.onUpdate(() => { throw new Error('update listener boom'); });
      space.onUpdate(() => { calls.push('third'); });

      const result = await space.update('key', 'value');

      expect(result).toEqual({ key: 'key', value: 'value' });
      expect(calls).toEqual(['first', 'third']);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test('a throwing onDelete listener does not reject remove() and remaining listeners still run', async () => {
    const space = new Space(StubAdapter, { name: 'DeleteListeners' });
    const calls: string[] = [];
    const errorSpy = spyOn(console, 'error').mockImplementation(() => { /* silenced */ });

    try {
      await space.set('key', 'value');
      space.onDelete(() => { calls.push('first'); });
      space.onDelete(() => { throw new Error('delete listener boom'); });
      space.onDelete(() => { calls.push('third'); });

      await space.remove('key');

      expect(calls).toEqual(['first', 'third']);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(await space.get('key')).toBeUndefined();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('Space set transformations', () => {
  test('set() stores the original value reference when no transformations are registered', async () => {
    const space = new Space(StubAdapter, { name: 'Identity' });
    const value = { nested: { count: 1 } };

    await space.set('key', value);

    expect((space.adapter as StubAdapter).data.get('key')).toBe(value);
  });

  test('set() still clones the value once a transformation is registered', async () => {
    const space = new Space(StubAdapter, { name: 'Cloned' });
    space.addTransformation({ id: 'identity', set: (key, value) => value });
    const value = { nested: { count: 1 } };

    await space.set('key', value);

    const stored = (space.adapter as StubAdapter).data.get('key');
    expect(stored).not.toBe(value);
    expect(stored).toEqual(value);
  });
});

describe('versionToNumber', () => {
  test('keeps the historical numeric output for supported versions', () => {
    expect(versionToNumber('')).toBe(0);
    expect(versionToNumber('1.2.3')).toBe(1000200030000);
    expect(versionToNumber('10.2.15')).toBe(10000200150000);
  });

  test('does not warn for supported version shapes', () => {
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => { /* silenced */ });

    try {
      versionToNumber('1.2.3');
      versionToNumber('9007.0.0');

      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('warns and ignores segments beyond the third one', () => {
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => { /* silenced */ });

    try {
      expect(versionToNumber('1.2.3.4')).toBe(versionToNumber('1.2.3'));
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('warns when a segment exceeds the supported 0-9999 range', () => {
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => { /* silenced */ });

    try {
      versionToNumber('1.10000.0');

      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('warns when the result exceeds Number.MAX_SAFE_INTEGER', () => {
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => { /* silenced */ });

    try {
      versionToNumber('9999.9999.9999');

      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('compareVersions', () => {
  test('orders versions numerically', () => {
    expect(compareVersions('10.0.0', '2.0.0')).toBe(1);
    expect(compareVersions('2.0.0', '10.0.0')).toBe(-1);
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
  });
});

describe('LocalStorage upgrades', () => {
  test('rolls back copied data and preserves the old version when an upgrade fails', async () => {
    const storage = new FakeStorage();
    storage.setItem('App::1.0.0_config', JSON.stringify({ enabled: true }));

    CLEANUPS.push(withGlobal('Storage', FakeStorage));
    CLEANUPS.push(withGlobal('window', { localStorage: storage }));

    const space = new Space(SpaceAdapter.LocalStorage, {
      name: 'App',
      version: '2.0.0',
    });

    await space.upgrade('1.0.0', '2.0.0', () => {
      throw new Error('upgrade failed');
    });

    await expect(space.open()).rejects.toThrow('upgrade failed');
    expect(storage.getItem('App::1.0.0_config')).toBe(JSON.stringify({ enabled: true }));
    expect(storage.getItem('App::2.0.0_config')).toBeNull();
  });

  test('removes old-version keys after a successful upgrade', async () => {
    const storage = new FakeStorage();
    storage.setItem('App::1.0.0_config', JSON.stringify({ enabled: true }));

    CLEANUPS.push(withGlobal('Storage', FakeStorage));
    CLEANUPS.push(withGlobal('window', { localStorage: storage }));

    const space = new Space(SpaceAdapter.LocalStorage, {
      name: 'App',
      version: '2.0.0',
    });

    await space.upgrade('1.0.0', '2.0.0', () => { /* identity migration */ });
    await space.open();

    expect(storage.getItem('App::2.0.0_config')).toBe(JSON.stringify({ enabled: true }));
    expect(storage.getItem('App::1.0.0_config')).toBeNull();
  });

  test('selects the previous version numerically rather than lexicographically', async () => {
    // Lexicographic sort would put "10" before "2"; numeric sort must pick
    // 10.0.0 as the immediate predecessor of 11.0.0.
    const storage = new FakeStorage();
    storage.setItem('App::2.0.0_data', JSON.stringify('v2'));
    storage.setItem('App::10.0.0_data', JSON.stringify('v10'));

    CLEANUPS.push(withGlobal('Storage', FakeStorage));
    CLEANUPS.push(withGlobal('window', { localStorage: storage }));

    const upgradesRun: string[] = [];

    const space = new Space(SpaceAdapter.LocalStorage, {
      name: 'App',
      version: '11.0.0',
    });

    await space.upgrade('2.0.0', '3.0.0', () => { upgradesRun.push('2->3'); });
    await space.upgrade('10.0.0', '11.0.0', () => { upgradesRun.push('10->11'); });
    await space.open();

    expect(upgradesRun).toEqual(['10->11']);
    expect(storage.getItem('App::11.0.0_data')).toBe(JSON.stringify('v10'));
    expect(storage.getItem('App::10.0.0_data')).toBeNull();

    // 2.0.0 is older than 10.0.0 and is not part of the active migration chain.
    expect(storage.getItem('App::2.0.0_data')).toBe(JSON.stringify('v2'));
  });

  test('recovers and re-opens after a previously failed upgrade', async () => {
    const storage = new FakeStorage();
    storage.setItem('App::1.0.0_config', JSON.stringify({ enabled: true }));

    CLEANUPS.push(withGlobal('Storage', FakeStorage));
    CLEANUPS.push(withGlobal('window', { localStorage: storage }));

    let shouldFail = true;

    const space = new Space(SpaceAdapter.LocalStorage, {
      name: 'App',
      version: '2.0.0',
    });

    await space.upgrade('1.0.0', '2.0.0', () => {
      if (shouldFail) {
        throw new Error('boom');
      }
    });

    await expect(space.open()).rejects.toThrow('boom');
    expect(storage.getItem('App::1.0.0_config')).toBe(JSON.stringify({ enabled: true }));
    expect(storage.getItem('App::2.0.0_config')).toBeNull();

    shouldFail = false;
    await space.open();

    expect(storage.getItem('App::2.0.0_config')).toBe(JSON.stringify({ enabled: true }));
    expect(storage.getItem('App::1.0.0_config')).toBeNull();
  });
});

describe('LocalStorage migration candidates', () => {
  test('leaves foreign keys untouched when opening a versioned space', async () => {
    const storage = new FakeStorage();
    storage.setItem('App::settings_foo', JSON.stringify({ theme: 'dark' }));
    storage.setItem('App::2.0.0-beta_notes', JSON.stringify('draft'));

    CLEANUPS.push(withGlobal('Storage', FakeStorage));
    CLEANUPS.push(withGlobal('window', { localStorage: storage }));

    const adapter = new LocalStorage({ name: 'App', version: '1.0.0' });
    await adapter.open();

    // Neither key is a real previous version, so nothing may be moved...
    expect(storage.getItem('App::settings_foo')).toBe(JSON.stringify({ theme: 'dark' }));
    expect(storage.getItem('App::2.0.0-beta_notes')).toBe(JSON.stringify('draft'));

    // ...and nothing may be created in the versioned namespace.
    expect(storage.getItem('App::1.0.0_foo')).toBeNull();
    expect(storage.getItem('App::1.0.0_notes')).toBeNull();
  });

  test('migrates from the most recent predecessor, leaving older namespaces untouched', async () => {
    const storage = new FakeStorage();
    storage.setItem('App::0.9.0_config', JSON.stringify({ enabled: true }));
    storage.setItem('App::_legacy', JSON.stringify('unversioned'));

    CLEANUPS.push(withGlobal('Storage', FakeStorage));
    CLEANUPS.push(withGlobal('window', { localStorage: storage }));

    const adapter = new LocalStorage({ name: 'App', version: '1.0.0' });
    await adapter.open();

    expect(storage.getItem('App::1.0.0_config')).toBe(JSON.stringify({ enabled: true }));
    expect(storage.getItem('App::0.9.0_config')).toBeNull();

    // 0.9.0 is the most recent predecessor, so migration runs from it alone;
    // the older unversioned namespace is left alone in this scenario.
    expect(storage.getItem('App::_legacy')).toBe(JSON.stringify('unversioned'));
    expect(storage.getItem('App::1.0.0_legacy')).toBeNull();
  });

  test('migrates an unversioned namespace into the versioned one', async () => {
    const storage = new FakeStorage();
    storage.setItem('App::_config', JSON.stringify({ enabled: true }));
    storage.setItem('App::_theme', JSON.stringify('dark'));

    CLEANUPS.push(withGlobal('Storage', FakeStorage));
    CLEANUPS.push(withGlobal('window', { localStorage: storage }));

    const adapter = new LocalStorage({ name: 'App', version: '1.0.0' });
    await adapter.open();

    // The unversioned namespace is the only predecessor, so its keys are
    // copied into the versioned namespace and the originals removed.
    expect(storage.getItem('App::1.0.0_config')).toBe(JSON.stringify({ enabled: true }));
    expect(storage.getItem('App::1.0.0_theme')).toBe(JSON.stringify('dark'));
    expect(storage.getItem('App::_config')).toBeNull();
    expect(storage.getItem('App::_theme')).toBeNull();
  });

  test('runs declared upgrades for an unversioned predecessor', async () => {
    const storage = new FakeStorage();
    storage.setItem('App::_config', JSON.stringify({ enabled: true }));

    CLEANUPS.push(withGlobal('Storage', FakeStorage));
    CLEANUPS.push(withGlobal('window', { localStorage: storage }));

    const adapter = new LocalStorage({ name: 'App', version: '1.0.0' });

    const upgraded: string[] = [];

    await adapter.upgrade('', '1.0.0', async (instance) => {
      upgraded.push('unversioned->1.0.0');
      await instance.set('migrated', true);
    });

    await adapter.open();

    expect(upgraded).toEqual(['unversioned->1.0.0']);
    expect(storage.getItem('App::1.0.0_config')).toBe(JSON.stringify({ enabled: true }));
    expect(storage.getItem('App::1.0.0_migrated')).toBe(JSON.stringify(true));
    expect(storage.getItem('App::_config')).toBeNull();
  });
});

describe('LocalStorage update', () => {
  test('overwrites arrays instead of merging them into objects', async () => {
    const storage = new FakeStorage();

    CLEANUPS.push(withGlobal('Storage', FakeStorage));
    CLEANUPS.push(withGlobal('window', { localStorage: storage }));

    const adapter = new LocalStorage({ name: 'App' });
    await adapter.set('list', [1, 2, 3]);
    await adapter.update('list', [4]);

    expect(await adapter.get('list')).toEqual([4]);
  });

  test('merges plain object values', async () => {
    const storage = new FakeStorage();

    CLEANUPS.push(withGlobal('Storage', FakeStorage));
    CLEANUPS.push(withGlobal('window', { localStorage: storage }));

    const adapter = new LocalStorage({ name: 'App' });
    await adapter.set('settings', { theme: 'dark', sound: true });
    await adapter.update('settings', { sound: false });

    expect(await adapter.get('settings')).toEqual({ theme: 'dark', sound: false });
  });

  test('overwrites when only one side is a plain object', async () => {
    const storage = new FakeStorage();

    CLEANUPS.push(withGlobal('Storage', FakeStorage));
    CLEANUPS.push(withGlobal('window', { localStorage: storage }));

    const adapter = new LocalStorage({ name: 'App' });
    await adapter.set('mixed', { theme: 'dark' });
    await adapter.update('mixed', [1, 2]);

    expect(await adapter.get('mixed')).toEqual([1, 2]);
  });

  test('creates the value when the key is missing', async () => {
    const storage = new FakeStorage();

    CLEANUPS.push(withGlobal('Storage', FakeStorage));
    CLEANUPS.push(withGlobal('window', { localStorage: storage }));

    const adapter = new LocalStorage({ name: 'App' });
    await adapter.update('greeting', 'hello');

    expect(await adapter.get('greeting')).toBe('hello');
    expect(storage.getItem('App::_greeting')).toBe(JSON.stringify('hello'));
  });

  test('rethrows read failures that are not missing keys', async () => {
    const storage = new ThrowingGetItemStorage();

    CLEANUPS.push(withGlobal('Storage', FakeStorage));
    CLEANUPS.push(withGlobal('window', { localStorage: storage }));

    const adapter = new LocalStorage({ name: 'App' });

    await expect(adapter.update('anything', 'value')).rejects.toThrow('storage down');
    expect(storage.length).toBe(0);
  });
});

describe('LocalStorage constructor', () => {
  test('uses the default configuration when none is provided', () => {
    const adapter = new LocalStorage();

    expect(adapter.name).toBe('');
    expect(adapter.version).toBe('');
    expect(adapter.store).toBe('');
    expect(adapter.id).toBe('');
  });

  test('SessionStorage also works without configuration', () => {
    const adapter = new SessionStorage();

    expect(adapter.name).toBe('');
    expect(adapter.id).toBe('');
  });
});

describe('LocalStorage contains', () => {
  test('resolves when the key exists without enumerating storage keys', async () => {
    const storage = new MapOnlyStorage();
    storage.setItem('App::_present', JSON.stringify('here'));

    CLEANUPS.push(withGlobal('Storage', MapOnlyStorage));
    CLEANUPS.push(withGlobal('window', { localStorage: storage }));

    const adapter = new LocalStorage({ name: 'App' });

    // MapOnlyStorage exposes no enumerable properties, so an implementation
    // based on keys() would see an empty space and reject.
    await expect(adapter.contains('present')).resolves.toBeUndefined();
  });

  test('rejects with KeyNotFoundError when the key is missing', async () => {
    const storage = new FakeStorage();

    CLEANUPS.push(withGlobal('Storage', FakeStorage));
    CLEANUPS.push(withGlobal('window', { localStorage: storage }));

    const adapter = new LocalStorage({ name: 'App' });

    await expect(adapter.contains('missing')).rejects.toBeInstanceOf(LocalStorageKeyNotFoundError);
  });
});

describe('SessionStorage adapter', () => {
  test('writes to sessionStorage and not localStorage', async () => {
    const local = new FakeStorage();
    const session = new FakeStorage();

    CLEANUPS.push(withGlobal('Storage', FakeStorage));
    CLEANUPS.push(withGlobal('window', { localStorage: local, sessionStorage: session }));

    const adapter = new SessionStorage({ name: 'App' });
    await adapter.set('token', 'abc');

    expect(session.getItem('App::_token')).toBe(JSON.stringify('abc'));
    expect(local.getItem('App::_token')).toBeNull();
  });

  test('upgrade() is a no-op that warns and registers nothing', async () => {
    const session = new FakeStorage();
    session.setItem('App::1.0.0_config', JSON.stringify('old'));

    CLEANUPS.push(withGlobal('Storage', FakeStorage));
    CLEANUPS.push(withGlobal('window', { localStorage: new FakeStorage(), sessionStorage: session }));

    const warnings: string[] = [];
    const originalWarn = console.warn;

    console.warn = (...args: unknown[]) => {
      warnings.push(String(args[0]));
    };

    CLEANUPS.push(() => {
      console.warn = originalWarn;
    });

    const adapter = new SessionStorage({ name: 'App', version: '2.0.0' });

    let callbackRan = false;

    await expect(adapter.upgrade('1.0.0', '2.0.0', () => {
      callbackRan = true;
    })).resolves.toBeUndefined();

    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain('no-op');
    expect(callbackRan).toBe(false);
    expect(Object.keys(adapter.upgrades)).toEqual([]);

    // open() performs no migration either, even with old-version keys around.
    await adapter.open();
    expect(session.getItem('App::1.0.0_config')).toBe(JSON.stringify('old'));
    expect(session.getItem('App::2.0.0_config')).toBeNull();
  });
});

describe('RemoteStorage responses', () => {
  test('throws RequestError for failed mutation responses', async () => {
    CLEANUPS.push(withGlobal('fetch', async () => new Response('{"error":"nope"}', {
      status: 500,
      statusText: 'Internal Server Error',
    })));

    const storage = new RemoteStorage({
      endpoint: 'https://api.example.test/',
      store: 'items',
    });

    await expect(storage.set('item-1', { name: 'One' })).rejects.toBeInstanceOf(RequestError);
  });

  test('maps 404 reads to RemoteStorageKeyNotFoundError', async () => {
    CLEANUPS.push(withGlobal('fetch', async () => new Response('', {
      status: 404,
      statusText: 'Not Found',
    })));

    const storage = new RemoteStorage({
      endpoint: 'https://api.example.test/',
      store: 'items',
    });

    await expect(storage.get('missing')).rejects.toBeInstanceOf(RemoteStorageKeyNotFoundError);
  });

  test('does not create a record when update fails for reasons other than missing key', async () => {
    const methods: string[] = [];

    CLEANUPS.push(withGlobal('fetch', async (_url: string | URL | Request, init?: RequestInit) => {
      methods.push(init?.method ?? 'GET');
      return new Response('{"error":"down"}', {
        status: 500,
        statusText: 'Internal Server Error',
      });
    }));

    const storage = new RemoteStorage({
      endpoint: 'https://api.example.test/',
      store: 'items',
    });

    await expect(storage.update('item-1', { name: 'One' })).rejects.toBeInstanceOf(RequestError);
    expect(methods).toEqual(['GET']);
  });

  test('rethrows RequestError when PUT fails after a successful GET', async () => {
    const methods: string[] = [];

    CLEANUPS.push(withGlobal('fetch', async (_url: string | URL | Request, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      methods.push(method);

      if (method === 'GET') {
        return new Response(JSON.stringify({ existing: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response('{"error":"down"}', {
        status: 500,
        statusText: 'Internal Server Error',
      });
    }));

    const storage = new RemoteStorage({
      endpoint: 'https://api.example.test/',
      store: 'items',
    });

    await expect(storage.update('item-1', { name: 'One' })).rejects.toBeInstanceOf(RequestError);
    expect(methods).toEqual(['GET', 'PUT']);
  });

  test('unwraps wrapped primitive values from the wire format', async () => {
    CLEANUPS.push(withGlobal('fetch', async () => new Response(JSON.stringify({
      __artemis_value__: 42,
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })));

    const storage = new RemoteStorage({
      endpoint: 'https://api.example.test/',
      store: 'items',
    });

    expect(await storage.get('answer')).toBe(42);
  });

  test('passes through real records that share neither the marker key nor shape', async () => {
    CLEANUPS.push(withGlobal('fetch', async () => new Response(JSON.stringify({
      name: 'Diana',
      role: 'engineer',
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })));

    const storage = new RemoteStorage({
      endpoint: 'https://api.example.test/',
      store: 'items',
    });

    expect(await storage.get('user')).toEqual({ name: 'Diana', role: 'engineer' });
  });

  test('unwraps wrapped values inside getAll responses', async () => {
    CLEANUPS.push(withGlobal('fetch', async () => new Response(JSON.stringify({
      a: { __artemis_value__: [1, 2, 3] },
      b: { name: 'real' },
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })));

    const storage = new RemoteStorage({
      endpoint: 'https://api.example.test/',
      store: 'items',
    });

    const result = await storage.getAll();
    expect(result.a).toEqual([1, 2, 3]);
    expect(result.b).toEqual({ name: 'real' });
  });

  test('double-wraps records that already match the wrapper shape on set', async () => {
    let sentBody: unknown = null;

    CLEANUPS.push(withGlobal('fetch', async (_url: string | URL | Request, init?: RequestInit) => {
      const body = init?.body;
      sentBody = typeof body === 'string' ? JSON.parse(body) : body;
      return new Response(typeof body === 'string' ? body : 'null', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }));

    const storage = new RemoteStorage({
      endpoint: 'https://api.example.test/',
      store: 'items',
      props: { headers: { 'Content-Type': 'application/json' } },
    });

    const result = await storage.set('item', { __artemis_value__: 42 });

    // Wire body double-wraps so unwrap can recover the user's record.
    expect(sentBody).toEqual({ __artemis_value__: { __artemis_value__: 42 } });

    // Echoed response unwraps once back to the original record shape.
    expect(result.value).toEqual({ __artemis_value__: 42 });
  });

  test('round-trips a record that matches the wrapper shape', async () => {
    // Server is dumb echo storage: returns the exact body sent.
    let stored: unknown = null;

    CLEANUPS.push(withGlobal('fetch', async (_url: string | URL | Request, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();

      if (method === 'POST' || method === 'PUT') {
        stored = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
        return new Response(typeof init?.body === 'string' ? init.body : 'null', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response(JSON.stringify(stored), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }));

    const storage = new RemoteStorage({
      endpoint: 'https://api.example.test/',
      store: 'items',
      props: { headers: { 'Content-Type': 'application/json' } },
    });

    const original = { __artemis_value__: 42 };
    await storage.set('item', original);
    expect(await storage.get('item')).toEqual(original);
  });
});

describe('RemoteStorage default JSON body', () => {
  test('sends a JSON body by default on set', async () => {
    let sent: CapturedRequest | null = null;

    CLEANUPS.push(withGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
      const request = captureRequest(url, init);
      sent = request;
      return echoJson(request);
    }));

    const storage = new RemoteStorage({
      endpoint: 'https://api.example.test/',
      store: 'items',
    });

    const value = { nested: { deep: [1, 2, 3] } };
    const result = await storage.set('item-1', value);

    expect(sent!.method).toBe('POST');
    expect(sent!.headers['Content-Type']).toBe('application/json');

    // Nested values must survive serialization; form-urlencoding corrupted them.
    expect(sent!.body).toEqual(value);
    expect(result).toEqual({ key: 'item-1', value });
  });

  test('wraps primitive values as JSON objects by default', async () => {
    let sent: CapturedRequest | null = null;

    CLEANUPS.push(withGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
      const request = captureRequest(url, init);
      sent = request;
      return echoJson(request);
    }));

    const storage = new RemoteStorage({
      endpoint: 'https://api.example.test/',
      store: 'items',
    });

    const result = await storage.set('greeting', 'hello');

    expect(sent!.body).toEqual({ __artemis_value__: 'hello' });
    expect(result).toEqual({ key: 'greeting', value: 'hello' });
  });

  test('sends a JSON body by default on update', async () => {
    const sent: CapturedRequest[] = [];

    CLEANUPS.push(withGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
      const request = captureRequest(url, init);
      sent.push(request);

      if (request.method === 'GET') {
        return new Response(JSON.stringify({ existing: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return echoJson(request);
    }));

    const storage = new RemoteStorage({
      endpoint: 'https://api.example.test/',
      store: 'items',
    });

    await storage.update('item-1', { name: 'One' });

    const put = sent.find((request) => request.method === 'PUT');
    expect(put).toBeDefined();
    expect(put!.headers['Content-Type']).toBe('application/json');
    expect(put!.body).toEqual({ existing: true, name: 'One' });
  });

  test('does not override a user-configured Content-Type', async () => {
    let sent: CapturedRequest | null = null;

    CLEANUPS.push(withGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
      const request = captureRequest(url, init);
      sent = request;
      return new Response(null, { status: 204 });
    }));

    const storage = new RemoteStorage({
      endpoint: 'https://api.example.test/',
      store: 'items',
      props: { headers: { 'Content-Type': 'application/vnd.api+json' } },
    });

    await storage.set('item-1', { name: 'One' });

    expect(sent!.headers['Content-Type']).toBe('application/vnd.api+json');
  });

  test('treats a user-configured Content-Type case-insensitively', async () => {
    let sent: CapturedRequest | null = null;

    CLEANUPS.push(withGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
      const request = captureRequest(url, init);
      sent = request;
      return new Response(null, { status: 204 });
    }));

    const storage = new RemoteStorage({
      endpoint: 'https://api.example.test/',
      store: 'items',
      props: { headers: { 'CONTENT-TYPE': 'application/vnd.api+json' } },
    });

    await storage.set('item-1', { name: 'One' });

    // Header names are case-insensitive, so no duplicate JSON header may be
    // added next to the user's own differently-cased one.
    expect(sent!.headers['CONTENT-TYPE']).toBe('application/vnd.api+json');
    expect(sent!.headers['Content-Type']).toBeUndefined();
  });
});

describe('RemoteStorage key encoding', () => {
  const key = 'a/b?c=d&e f';
  const encoded = 'a%2Fb%3Fc%3Dd%26e%20f';

  test('encodes special characters in keys for get, set and remove', async () => {
    const urls: string[] = [];

    CLEANUPS.push(withGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
      urls.push(String(url));
      const method = (init?.method ?? 'GET').toUpperCase();

      if (method === 'GET') {
        return new Response(JSON.stringify({ name: 'One' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response(null, { status: 204 });
    }));

    const storage = new RemoteStorage({
      endpoint: 'https://api.example.test/',
      store: 'items',
    });

    await storage.get(key);
    await storage.set(key, { name: 'One' });
    await storage.remove(key);

    const expected = `https://api.example.test/items/${encoded}`;
    expect(urls).toEqual([expected, expected, expected]);
  });

  test('encodes special characters in keys for update (GET and PUT)', async () => {
    const requests: CapturedRequest[] = [];

    CLEANUPS.push(withGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
      const request = captureRequest(url, init);
      requests.push(request);

      if (request.method === 'GET') {
        return new Response(JSON.stringify({ existing: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response(null, { status: 204 });
    }));

    const storage = new RemoteStorage({
      endpoint: 'https://api.example.test/',
      store: 'items',
    });

    await storage.update(key, { name: 'One' });

    const expected = `https://api.example.test/items/${encoded}`;
    expect(requests.map((request) => request.method)).toEqual(['GET', 'PUT']);
    expect(requests.map((request) => request.url)).toEqual([expected, expected]);
  });
});

describe('RemoteStorage empty responses', () => {
  test('maps a 204 get response to KeyNotFoundError', async () => {
    CLEANUPS.push(withGlobal('fetch', async () => new Response(null, { status: 204 })));

    const storage = new RemoteStorage({
      endpoint: 'https://api.example.test/',
      store: 'items',
    });

    await expect(storage.get('missing')).rejects.toBeInstanceOf(RemoteStorageKeyNotFoundError);
  });

  test('maps an empty 200 get body to KeyNotFoundError', async () => {
    CLEANUPS.push(withGlobal('fetch', async () => new Response('', {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })));

    const storage = new RemoteStorage({
      endpoint: 'https://api.example.test/',
      store: 'items',
    });

    await expect(storage.get('missing')).rejects.toBeInstanceOf(RemoteStorageKeyNotFoundError);
  });

  test('returns an empty object from getAll when the read body is empty', async () => {
    let response = new Response(null, { status: 204 });
    CLEANUPS.push(withGlobal('fetch', async () => response));

    const storage = new RemoteStorage({
      endpoint: 'https://api.example.test/',
      store: 'items',
    });

    expect(await storage.getAll()).toEqual({});

    response = new Response('', {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
    expect(await storage.getAll()).toEqual({});
  });

  test('returns an empty array from keys when the read body is empty', async () => {
    let response = new Response(null, { status: 204 });
    CLEANUPS.push(withGlobal('fetch', async () => response));

    const storage = new RemoteStorage({
      endpoint: 'https://api.example.test/',
      store: 'items',
    });

    expect(await storage.keys()).toEqual([]);

    response = new Response('', {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
    expect(await storage.keys()).toEqual([]);
  });

  test('falls back to set when update reads an empty body for the key', async () => {
    const requests: CapturedRequest[] = [];

    CLEANUPS.push(withGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
      const request = captureRequest(url, init);
      requests.push(request);

      if (request.method === 'GET') {
        return new Response(null, { status: 204 });
      }

      return echoJson(request);
    }));

    const storage = new RemoteStorage({
      endpoint: 'https://api.example.test/',
      store: 'items',
    });

    const result = await storage.update('item-1', { name: 'One' });

    expect(requests.map((request) => request.method)).toEqual(['GET', 'POST']);
    expect(result).toEqual({ key: 'item-1', value: { name: 'One' } });
  });
});

describe('RemoteStorage mutation fallbacks', () => {
  test('set resolves the input value when the server answers 204', async () => {
    CLEANUPS.push(withGlobal('fetch', async () => new Response(null, { status: 204 })));

    const storage = new RemoteStorage({
      endpoint: 'https://api.example.test/',
      store: 'items',
    });

    const value = { name: 'One' };
    expect(await storage.set('item-1', value)).toEqual({ key: 'item-1', value });
  });

  test('set resolves the input value when the server answers an empty 200 body', async () => {
    CLEANUPS.push(withGlobal('fetch', async () => new Response('', {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })));

    const storage = new RemoteStorage({
      endpoint: 'https://api.example.test/',
      store: 'items',
    });

    expect(await storage.set('item-1', 'hello')).toEqual({ key: 'item-1', value: 'hello' });
  });

  test('update resolves the merged value when the server answers 204', async () => {
    CLEANUPS.push(withGlobal('fetch', async (_url: string | URL | Request, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();

      if (method === 'GET') {
        return new Response(JSON.stringify({ existing: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response(null, { status: 204 });
    }));

    const storage = new RemoteStorage({
      endpoint: 'https://api.example.test/',
      store: 'items',
    });

    const result = await storage.update('item-1', { name: 'One' });
    expect(result).toEqual({ key: 'item-1', value: { existing: true, name: 'One' } });
  });
});

describe('RemoteStorage configuration', () => {
  test('applies props passed to configuration()', async () => {
    const sentHeaders: Array<Record<string, string>> = [];

    CLEANUPS.push(withGlobal('fetch', async (_url: string | URL | Request, init?: RequestInit) => {
      sentHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(JSON.stringify({ name: 'One' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }));

    const storage = new RemoteStorage({
      endpoint: 'https://api.example.test/',
      store: 'items',
    });

    storage.configuration({ props: { headers: { Authorization: 'Bearer token' } } });
    await storage.get('item-1');

    expect(sentHeaders[0].Authorization).toBe('Bearer token');
  });

  test('keeps constructor props when configuration() omits them', async () => {
    const sentHeaders: Array<Record<string, string>> = [];

    CLEANUPS.push(withGlobal('fetch', async (_url: string | URL | Request, init?: RequestInit) => {
      sentHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(JSON.stringify({ name: 'One' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }));

    const storage = new RemoteStorage({
      endpoint: 'https://api.example.test/',
      store: 'items',
      props: { headers: { Authorization: 'Bearer token' } },
    });

    storage.configuration({ version: '2.0.0' });
    await storage.get('item-1');

    expect(sentHeaders[0].Authorization).toBe('Bearer token');
  });
});

describe('IndexedDB key handling', () => {
  let counter = 0;
  const dbName = (label: string) => `artemis-test-${label}-${++counter}-${Date.now()}`;

  test('stores out-of-line keys when no keyPath is configured', async () => {
    const adapter = new IndexedDB({
      name: dbName('out-of-line'),
      version: '1.0.0',
      store: 'items',
    });

    await adapter.open();

    await adapter.set('alpha', 'just a string');
    await adapter.set('beta', { nested: 'object' });

    expect(await adapter.get('alpha')).toBe('just a string');
    expect(await adapter.get('beta')).toEqual({ nested: 'object' });

    const all = await adapter.getAll();
    expect(all).toEqual({ alpha: 'just a string', beta: { nested: 'object' } });
  });

  test('inlines the key into record values for inline keyPath stores', async () => {
    const adapter = new IndexedDB({
      name: dbName('inline-record'),
      version: '1.0.0',
      store: 'items',
      props: { keyPath: 'id' },
    });

    await adapter.open();

    await adapter.set('alpha', { name: 'Diana' });
    expect(await adapter.get('alpha')).toEqual({ id: 'alpha', name: 'Diana' });

    // getAll strips the keyPath property to match the Space key/value shape.
    const all = await adapter.getAll();
    expect(all).toEqual({ alpha: { name: 'Diana' } });
  });

  test('throws when setting a primitive value against an inline keyPath store', async () => {
    const adapter = new IndexedDB({
      name: dbName('inline-primitive'),
      version: '1.0.0',
      store: 'items',
      props: { keyPath: 'id' },
    });

    await adapter.open();

    await expect(adapter.set('alpha', 'not a record')).rejects.toThrow(/uses keyPath "id"/);
  });

  test('update() merges plain object values', async () => {
    const adapter = new IndexedDB({
      name: dbName('update-merge'),
      version: '1.0.0',
      store: 'items',
    });

    await adapter.open();

    await adapter.set('alpha', { name: 'Diana' });
    await adapter.update('alpha', { age: 30 });

    expect(await adapter.get('alpha')).toEqual({ name: 'Diana', age: 30 });
  });

  test('update() replaces rather than merges when either side is non-record', async () => {
    const adapter = new IndexedDB({
      name: dbName('update-replace'),
      version: '1.0.0',
      store: 'items',
    });

    await adapter.open();

    await adapter.set('alpha', 'first');
    await adapter.update('alpha', 'second');
    expect(await adapter.get('alpha')).toBe('second');

    await adapter.set('beta', { name: 'Diana' });
    await adapter.update('beta', [1, 2, 3]);
    expect(await adapter.get('beta')).toEqual([1, 2, 3]);
  });

  test('rejects open() when a sync upgrade callback throws', async () => {
    const name = dbName('upgrade-throw');

    const v1 = new IndexedDB({ name, version: '1.0.0', store: 'items' });
    await v1.open();
    v1.storage?.close();

    const v2 = new IndexedDB({ name, version: '2.0.0', store: 'items' });

    await v2.upgrade('1.0.0', '2.0.0', () => {
      throw new Error('upgrade boom');
    });

    await expect(v2.open()).rejects.toThrow('upgrade boom');
  });

  test('rejects open() when an async upgrade callback rejects after commit', async () => {
    const name = dbName('upgrade-async');

    const v1 = new IndexedDB({ name, version: '1.0.0', store: 'items' });
    await v1.open();
    v1.storage?.close();

    const v2 = new IndexedDB({ name, version: '2.0.0', store: 'items' });

    // Async rejections happen *after* the version-change transaction commits,
    // so we can't roll back. open() must still surface the failure rather
    // than silently log and resolve.
    await v2.upgrade('1.0.0', '2.0.0', () => Promise.reject(new Error('async upgrade boom')));

    await expect(v2.open()).rejects.toThrow('async upgrade boom');

    // Adapter is poisoned: subsequent open() must also reject. Otherwise the
    // version-bump-with-no-upgrade-applied state would be silently usable.
    expect(v2.storage).toBeUndefined();
    await expect(v2.open()).rejects.toThrow('async upgrade boom');

    // Operations against the poisoned adapter must fail too.
    await expect(v2.set('x', { id: 'x' })).rejects.toThrow('async upgrade boom');
  });

  test('throws when configuration() changes keyPath after open()', async () => {
    const adapter = new IndexedDB({
      name: dbName('cfg-keypath'),
      version: '1.0.0',
      store: 'items',
      props: { keyPath: 'id' },
    });

    await adapter.open();

    expect(() => adapter.configuration({ props: { keyPath: 'uuid' } } as never)).toThrow(/Cannot change keyPath/);
  });

  test('open() does not deadlock when an async upgrade callback uses adapter methods', async () => {
    const name = dbName('upgrade-reentrant');

    const v1 = new IndexedDB({ name, version: '1.0.0', store: 'items' });
    await v1.open();
    await v1.set('legacy', 'value');
    v1.storage?.close();

    const v2 = new IndexedDB({ name, version: '2.0.0', store: 'items' });

    await v2.upgrade('1.0.0', '2.0.0', async (adapter) => {
      // Re-enters open() while the upgrade is in flight. Without the raw db
      // handle being exposed, this awaited the in-flight open() promise
      // itself and open() never resolved.
      await adapter.getAll();
    });

    await v2.open();
    expect(await v2.get('legacy')).toBe('value');
  });

  test('get(), contains() and remove() work with a legitimately stored null', async () => {
    const adapter = new IndexedDB({
      name: dbName('null-value'),
      version: '1.0.0',
      store: 'items',
    });

    await adapter.open();

    await adapter.set('null-key', null);

    expect(await adapter.get('null-key')).toBeNull();
    await expect(adapter.contains('null-key')).resolves.toBeUndefined();
    expect(await adapter.remove('null-key')).toBeNull();
    await expect(adapter.get('null-key')).rejects.toThrow(/not found/);
  });

  test('autoIncrement numeric keys round-trip through get(), keys(), update() and remove()', async () => {
    const adapter = new IndexedDB({
      name: dbName('auto-increment'),
      version: '1.0.0',
      store: 'items',
      props: { autoIncrement: true },
    });

    await adapter.open();

    const first = await adapter.set(null, 'first');
    expect(first.key).toBe('1');
    expect(await adapter.get(first.key)).toBe('first');

    const allKeys = await adapter.keys();
    expect(allKeys).toContain('1');
    expect(await adapter.get(allKeys[0])).toBe('first');

    const second = await adapter.set(null, { name: 'Diana' });
    const updated = await adapter.update(second.key, { age: 30 });
    expect(updated.value).toEqual({ name: 'Diana', age: 30 });
    expect(await adapter.get(second.key)).toEqual({ name: 'Diana', age: 30 });

    expect(await adapter.remove(first.key)).toBe('first');
    await expect(adapter.get(first.key)).rejects.toThrow(/not found/);
  });

  test('only generated numeric keys are coerced in autoIncrement stores', async () => {
    const adapter = new IndexedDB({
      name: dbName('key-coercion'),
      version: '1.0.0',
      store: 'items',
      props: { autoIncrement: true },
    });

    await adapter.open();

    const db = adapter.storage as IDBDatabase;

    const rawPut = (rawKey: string, rawValue: unknown): Promise<void> => new Promise((resolve, reject) => {
      const op = db.transaction('items', 'readwrite').objectStore('items').put(rawValue, rawKey);
      op.onsuccess = () => resolve();
      op.onerror = () => reject(op.error);
    });

    const rawGet = (rawKey: IDBValidKey): Promise<unknown> => new Promise((resolve, reject) => {
      const op = db.transaction('items', 'readonly').objectStore('items').get(rawKey);
      op.onsuccess = () => resolve(op.result);
      op.onerror = () => reject(op.error);
    });

    // Generated keys still round-trip (guards the original readback fix)
    const generated = await adapter.set(null, 'generated');
    expect(await adapter.get(generated.key)).toBe('generated');

    // '007' is not a canonical generated key: it must stay a string key and
    // must not collide with the numeric key 7
    await adapter.set('007', 'bond');
    await adapter.set('7', 'seven');
    expect(await adapter.get('007')).toBe('bond');
    expect(await adapter.get('7')).toBe('seven');

    // Simulate a record written under the literal string key '7' (older
    // versions stored explicit keys as strings): reads must prefer it, and
    // writes must update it in place instead of shadowing it
    await rawPut('7', 'legacy');
    expect(await adapter.get('7')).toBe('legacy');

    await adapter.update('7', 'via-update');
    expect(await adapter.get('7')).toBe('via-update');

    await adapter.set('7', 'set-in-place');
    expect(await adapter.get('7')).toBe('set-in-place');

    // The numeric record was never overwritten by the string-keyed writes
    expect(await rawGet(7)).toBe('seven');

    // remove() deletes the record its read matched — the string one — after
    // which the numeric record becomes reachable again
    expect(await adapter.remove('7')).toBe('set-in-place');
    expect(await adapter.get('7')).toBe('seven');

    expect(await adapter.remove('007')).toBe('bond');
    await expect(adapter.get('007')).rejects.toThrow(/not found/);
  });

  test('open() rejects with a descriptive error when the version change is blocked', async () => {
    const name = dbName('blocked');

    // Hold a raw connection open with no onversionchange handler so it
    // blocks any version bump against the same database.
    const blocker = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = window.indexedDB.open(name, 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });

    try {
      const adapter = new IndexedDB({ name, version: '2.0.0', store: 'items' });
      await expect(adapter.open()).rejects.toThrow(/blocked/);
    } finally {
      blocker.close();
    }
  });

  test('closes the late connection when a blocked open eventually succeeds', async () => {
    const name = dbName('blocked-leak');

    // Hold a raw connection open with no onversionchange handler so it
    // blocks any version bump against the same database.
    const blocker = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = window.indexedDB.open(name, 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });

    const adapter = new IndexedDB({ name, version: '2.0.0', store: 'items' });
    await expect(adapter.open()).rejects.toThrow(/blocked/);

    // Once the blocker closes, the queued request succeeds. The resulting
    // handle is untracked and must be closed, not leaked, or it would block
    // any later version change (fake-indexeddb enforces this like browsers).
    blocker.close();
    await new Promise((resolve) => setTimeout(resolve, 50));

    // If the v2 handle had leaked open, this v3 upgrade would be blocked.
    const upgraded = new IndexedDB({ name, version: '3.0.0', store: 'items' });
    await upgraded.open();
    upgraded.storage?.close();
  });

  test('an open connection closes itself on versionchange instead of blocking an upgrade', async () => {
    const name = dbName('versionchange');

    const v1 = new IndexedDB({ name, version: '1.0.0', store: 'items' });
    await v1.open();

    // v2's version bump fires versionchange on v1's connection; v1 must
    // close itself and drop its handle rather than block v2 forever.
    const v2 = new IndexedDB({ name, version: '2.0.0', store: 'items' });
    await v2.open();

    expect(v1.storage).toBeUndefined();

    await v2.set('key', 'value');
    expect(await v2.get('key')).toBe('value');
  });

  test('update() resolves with the merged value, not the patch', async () => {
    const adapter = new IndexedDB({
      name: dbName('update-merged'),
      version: '1.0.0',
      store: 'items',
    });

    await adapter.open();

    await adapter.set('alpha', { name: 'Diana' });
    const result = await adapter.update('alpha', { age: 30 });

    expect(result.key).toBe('alpha');
    expect(result.value).toEqual({ name: 'Diana', age: 30 });
  });

  test('configuration() throws when changing name, version or store after open()', async () => {
    const adapter = new IndexedDB({
      name: dbName('cfg-guard'),
      version: '1.0.0',
      store: 'items',
    });

    await adapter.open();

    expect(() => adapter.configuration({ name: 'other' })).toThrow(/Cannot change name/);
    expect(() => adapter.configuration({ version: '2.0.0' })).toThrow(/Cannot change version/);
    expect(() => adapter.configuration({ store: 'other' })).toThrow(/Cannot change store/);

    // Re-applying the same values is harmless and must not throw.
    expect(() => adapter.configuration({ name: adapter.name, version: '1.0.0', store: 'items' })).not.toThrow();
  });

  test('configuration() still applies changes before open()', async () => {
    const adapter = new IndexedDB({
      name: dbName('cfg-pre-open'),
      version: '1.0.0',
      store: 'items',
    });

    adapter.configuration({ store: 'renamed', version: '2.0.0' });

    expect(adapter.store).toBe('renamed');
    expect(adapter.version).toBe('2.0.0');

    await adapter.open();
    await adapter.set('key', 'value');
    expect(await adapter.get('key')).toBe('value');
  });

  test('creates the object store when the store name changes alongside a version bump', async () => {
    const name = dbName('store-change');

    const v1 = new IndexedDB({ name, version: '1.0.0', store: 'items' });
    await v1.open();
    await v1.set('legacy', 'value');
    v1.storage?.close();

    const v2 = new IndexedDB({ name, version: '2.0.0', store: 'things' });
    await v2.open();

    expect(v2.storage?.objectStoreNames.contains('things')).toBe(true);

    await v2.set('key', 'value');
    expect(await v2.get('key')).toBe('value');
  });

  test('open() throws a descriptive error when IndexedDB is unavailable', async () => {
    const globalWindow = window as unknown as Record<string, unknown>;
    const original = globalWindow.indexedDB;

    try {
      globalWindow.indexedDB = undefined;

      const adapter = new IndexedDB({
        name: dbName('unavailable'),
        version: '1.0.0',
        store: 'items',
      });

      await expect(adapter.open()).rejects.toThrow(/not supported/);
    } finally {
      globalWindow.indexedDB = original;
    }
  });
});

describe('Form regression', () => {
  const makeForm = (html: string): HTMLFormElement => {
    const container = document.createElement('div');
    container.innerHTML = html;
    document.body.appendChild(container);
    CLEANUPS.push(() => container.remove());
    return container.querySelector('form') as HTMLFormElement;
  };

  test('clears the radio group when the value matches no option', () => {
    makeForm(`
      <form data-form="rad-clear">
        <input type="radio" name="color" value="red" checked>
        <input type="radio" name="color" value="green">
      </form>
    `);

    Form.fill('rad-clear', { color: 'unknown' });

    const checked = document.querySelector('input[name="color"]:checked');
    expect(checked).toBeNull();
  });

  test('preserves radio selection when the data value is null', () => {
    makeForm(`
      <form data-form="rad-keep">
        <input type="radio" name="color" value="red" checked>
        <input type="radio" name="color" value="green">
      </form>
    `);

    Form.fill('rad-keep', { color: null });

    const checked = document.querySelector<HTMLInputElement>('input[name="color"]:checked');
    expect(checked?.value).toBe('red');
  });

  test('parseNumbers converts numeric strings in text inputs (default true)', () => {
    makeForm(`
      <form data-form="t-pn">
        <input type="text" name="age" value="30">
        <input type="text" name="city" value="Paris">
      </form>
    `);

    const values = Form.values('t-pn');
    expect(values.age).toBe(30);
    expect(values.city).toBe('Paris');
  });

  test('parseNumbers=false leaves numeric strings as strings', () => {
    makeForm(`
      <form data-form="t-pn-off">
        <input type="text" name="age" value="30">
      </form>
    `);

    const values = Form.values('t-pn-off', { parseNumbers: false });
    expect(values.age).toBe('30');
  });

  test('handles form names containing apostrophes without crashing the selector', () => {
    makeForm('<form data-form="it\'s-tricky"><input name="a" value="1"></form>');

    expect(() => Form.values("it's-tricky")).not.toThrow();
    expect(Form.values("it's-tricky")).toEqual({ a: 1 });
  });

  test('handles form names containing newlines without throwing SyntaxError', () => {
    const form = makeForm('<form data-form="weird"><input name="a" value="1"></form>');

    // Set the attribute imperatively so happy-dom preserves the literal LF
    // (HTML attribute parsing can normalize whitespace in some contexts).
    form.setAttribute('data-form', 'weird\nname');

    expect(() => Form.values('weird\nname')).not.toThrow();
    expect(Form.values('weird\nname')).toEqual({ a: 1 });
  });

  test('handles control characters and backslashes in field names', () => {
    const form = makeForm('<form data-form="ctrl-test"></form>');
    const input = document.createElement('input');
    input.setAttribute('name', 'weird\\name');
    input.value = 'ok';
    form.appendChild(input);

    expect(() => Form.values('ctrl-test')).not.toThrow();
    expect(Form.values('ctrl-test')).toEqual({ 'weird\\name': 'ok' });
  });

  test('values() omits named submit/button/reset/image controls', () => {
    makeForm(`
      <form data-form="fix-buttons">
        <input type="text" name="title" value="Hello">
        <input type="submit" name="save" value="Save">
        <input type="button" name="cancel" value="Cancel">
        <input type="reset" name="wipe" value="Reset">
        <input type="image" name="go" src="go.png">
      </form>
    `);

    expect(Form.values('fix-buttons')).toEqual({ title: 'Hello' });
  });

  test('values() does not produce the literal string "undefined" for any control', () => {
    makeForm(`
      <form data-form="fix-no-undefined">
        <input type="text" name="title" value="Hello">
        <input type="submit" name="save" value="Save">
        <select name="empty"></select>
      </form>
    `);

    for (const value of Object.values(Form.values('fix-no-undefined'))) {
      expect(value).not.toBe('undefined');
    }
  });

  test('values() keeps whitespace-only text as a string instead of coercing to 0', () => {
    makeForm(`
      <form data-form="fix-whitespace">
        <input type="text" name="note" value="   ">
      </form>
    `);

    expect(Form.values('fix-whitespace').note).toBe('   ');
  });

  test('values() returns null for an empty number input', () => {
    makeForm(`
      <form data-form="fix-number-empty">
        <input type="number" name="age">
      </form>
    `);

    expect(Form.values('fix-number-empty').age).toBeNull();
  });

  test('values() still parses a filled number input', () => {
    makeForm(`
      <form data-form="fix-number-filled">
        <input type="number" name="age" value="42">
      </form>
    `);

    expect(Form.values('fix-number-filled').age).toBe(42);
  });

  test('fill() checks the matching box of a multi-checkbox group given a scalar', () => {
    const form = makeForm(`
      <form data-form="fix-checks">
        <input type="checkbox" name="choice" value="a">
        <input type="checkbox" name="choice" value="b">
      </form>
    `);

    Form.fill('fix-checks', { choice: 'a' });

    const checked = Array.from(form.querySelectorAll<HTMLInputElement>('input[name="choice"]:checked')).map((input) => input.value);
    expect(checked).toEqual(['a']);
    expect(Form.values('fix-checks').choice).toEqual(['a']);
  });

  test('fill() selects the matching options of a <select multiple> given an array', () => {
    const form = makeForm(`
      <form data-form="fix-multi">
        <select name="fruit" multiple>
          <option value="apple">Apple</option>
          <option value="banana">Banana</option>
          <option value="cherry">Cherry</option>
        </select>
      </form>
    `);

    Form.fill('fix-multi', { fruit: ['apple', 'cherry'] });

    const select = form.querySelector('select') as HTMLSelectElement;
    const selected = Array.from(select.options).filter((option) => option.selected).map((option) => option.value);
    expect(selected).toEqual(['apple', 'cherry']);
  });

  test('values() still escapes control characters and quotes in form names', () => {
    const form = makeForm('<form data-form="fix-esc"><input name="a" value="1"></form>');
    form.setAttribute('data-form', "esc\u0007'name");

    expect(Form.values("esc\u0007'name")).toEqual({ a: 1 });
  });
});
