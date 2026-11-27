/**
 * Helpers the test files share: a Web Storage double and a way to replace a
 * global for one test.
 */

import { afterEach } from 'bun:test';

/** What each test undoes when it ends (see cleanUpAfterEach()). */
export const CLEANUPS: Array<() => void> = [];

/**
 * Undo, after each test of the calling file, every change pushed to
 * CLEANUPS. Call it once at the top of a test file.
 */
export const cleanUpAfterEach = (): void => {
  afterEach(() => {
    while (CLEANUPS.length > 0) {
      CLEANUPS.pop()?.();
    }
  });
};

/**
 * A Web Storage area (`localStorage`, `sessionStorage`) in memory. Its keys
 * are enumerable properties, as in browsers, so `Object.keys()` lists them.
 * With a `quota` (in characters of keys and values), a write that would go
 * over it throws a `QuotaExceededError`, as a full browser storage does.
 */
export class FakeStorage {
  private readonly data!: Map<string, string>;
  private readonly quota!: number;

  constructor(quota: number = Infinity) {
    Object.defineProperty(this, 'data', {
      value: new Map<string, string>(),
      enumerable: false,
      configurable: false,
      writable: false,
    });

    Object.defineProperty(this, 'quota', {
      value: quota,
      enumerable: false,
      configurable: false,
      writable: false,
    });
  }

  get length(): number {
    return this.data.size;
  }

  /** The characters the keys and values take, as quotas count them. */
  get size(): number {
    let characters = 0;

    for (const [key, value] of this.data) {
      characters += key.length + value.length;
    }

    return characters;
  }

  key(index: number): string | null {
    return Array.from(this.data.keys())[index] ?? null;
  }

  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    const previous = this.data.get(key);
    const growth = key.length + value.length - (previous === undefined ? 0 : key.length + previous.length);

    if (this.size + growth > this.quota) {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }

    this.data.set(key, value);
    Object.defineProperty(this, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }

  removeItem(key: string): void {
    this.data.delete(key);
    delete (this as unknown as Record<string, unknown>)[key];
  }

  clear(): void {
    for (const key of Array.from(this.data.keys())) {
      this.removeItem(key);
    }
  }
}

/**
 * Replace a global until the test ends; push the returned function to
 * CLEANUPS.
 */
export const withGlobal = (name: string, value: unknown): () => void => {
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

/**
 * Give the storage adapters a `window` with these storage areas (and the
 * `Storage` class the adapters check for) until the test ends. Everything
 * else (`indexedDB`, `document`…) is still the test window's.
 */
export const useWebStorage = (areas: { localStorage?: FakeStorage; sessionStorage?: FakeStorage }): void => {
  const testWindow = Object.create(globalThis.window) as Window;

  // Own properties, so the window's read-only getters don't get in the way.
  for (const [name, area] of Object.entries(areas)) {
    Object.defineProperty(testWindow, name, { value: area, configurable: true });
  }

  CLEANUPS.push(withGlobal('Storage', FakeStorage));
  CLEANUPS.push(withGlobal('window', testWindow));
};
