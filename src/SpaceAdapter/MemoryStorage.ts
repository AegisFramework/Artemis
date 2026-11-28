/**
 * ==============================
 * Memory Storage Adapter
 * ==============================
 */

import { cloneValue, isPlainObject, KeyNotFoundError } from './types.js';
import type { KeyValueResult, SpaceAdapterInterface, SpaceConfiguration, StorageUsage, StorageValue, UpgradeCallback } from './types.js';

/**
 * How a MemoryStorage copies values in and out:
 * - `'json'`: what a JSON round trip keeps, like LocalStorage (a Date
 *   becomes its text, a function or `undefined` property disappears);
 * - `'structured-clone'`: what IndexedDB keeps (Dates, Maps, Sets, Blobs,
 *   typed arrays…).
 */
export type MemoryStorageCopy = 'json' | 'structured-clone';

/**
 * MemoryStorage configuration
 */
export interface MemoryStorageConfiguration extends SpaceConfiguration {
  /**
   * Where the values live. A new Map by default, so each space starts empty
   * and nothing outlives the page. Pass the same Map to several spaces to
   * share their values, or to put values in before a test and read them
   * afterwards.
   */
  records?: Map<string, StorageValue>;

  /**
   * How values are copied in and out: `'json'` (the default, like
   * LocalStorage) or `'structured-clone'` (like IndexedDB).
   */
  copy?: MemoryStorageCopy;
}

/** A copy of a value as a JSON round trip keeps it; one JSON can't write becomes null. */
const jsonCopy = (value: StorageValue): StorageValue => {
  const serialized = JSON.stringify(value);

  return typeof serialized === 'undefined' ? null : JSON.parse(serialized);
};

/** A structured clone of a value, or Artemis' own deep copy where structuredClone() is missing. */
const structuredCopy = (value: StorageValue): StorageValue => {
  return typeof structuredClone === 'function' ? structuredClone(value) : cloneValue(value);
};

/**
 * The Memory Storage Adapter keeps a space's values in a Map, in memory: for
 * tests (no browser storage, no timers, every operation settles at once), for
 * data that must not persist, or as a fallback where the browser blocks
 * storage. Values are copied in and out, so what you read back is what a
 * persistent adapter would give you, never the object you wrote.
 *
 * It doesn't keep versions: nothing outlives the page, so there's never an
 * older version to upgrade, and `upgrade()` does nothing.
 *
 * @example
 * const records = new Map([['settings', { volume: 1 }]]);
 * const space = new Space(SpaceAdapter.MemoryStorage, { records });
 *
 * await space.update('settings', { language: 'en' });
 * records.get('settings'); // { volume: 1, language: 'en' }
 */
export class MemoryStorage implements SpaceAdapterInterface {
  public name: string;
  public version: string;
  public store: string;

  /** Where the values live (see MemoryStorageConfiguration.records). */
  public readonly records: Map<string, StorageValue>;

  private readonly copy: (value: StorageValue) => StorageValue;

  /**
   * Create a new MemoryStorage.
   *
   * @param configuration - Configuration Object for the Adapter
   */
  constructor({ name = '', version = '', store = '', records = new Map(), copy = 'json' }: MemoryStorageConfiguration = {}) {
    this.name = name;
    this.version = version;
    this.store = store;
    this.records = records;
    this.copy = copy === 'structured-clone' ? structuredCopy : jsonCopy;
  }

  /**
   * Modify the configuration
   *
   * @param config - Configuration object to set up
   */
  configuration(config: SpaceConfiguration): void {
    this.name = config.name ?? this.name;
    this.version = config.version ?? this.version;
    this.store = config.store ?? this.store;
  }

  /**
   * Open the Storage Object. There's nothing to open: it resolves at once.
   *
   * @returns Promise resolving to this adapter
   */
  async open(): Promise<this> {
    return this;
  }

  /**
   * Store a key-value pair
   *
   * @param key - Key with which this value will be saved
   * @param value - Value to save
   * @returns Promise with key, value, and whether the key was new
   */
  async set(key: string, value: StorageValue): Promise<KeyValueResult> {
    const created = !this.records.has(key);

    this.records.set(key, this.copy(value));

    return { key, value, created };
  }

  /**
   * Update a key-value pair. When both the stored and the new value are plain
   * objects, they are merged so no property is lost; any other value type is
   * overwritten. If the key does not exist, the value is created.
   *
   * @param key - Key with which this value will be saved
   * @param value - Value to save
   * @returns Promise with key and the stored value
   */
  async update(key: string, value: StorageValue): Promise<KeyValueResult> {
    if (!this.records.has(key)) {
      return this.set(key, value);
    }

    const current = await this.get(key);
    const merged = isPlainObject(current) && isPlainObject(value) ? { ...current, ...value } : value;

    return this.set(key, merged);
  }

  /**
   * Retrieves a value from storage given its key
   *
   * @param key - Key with which the value was saved
   * @returns Promise resolving to a copy of the stored value
   */
  async get(key: string): Promise<StorageValue> {
    if (!this.records.has(key)) {
      throw new KeyNotFoundError(key, 'memory');
    }

    return this.copy(this.records.get(key));
  }

  /**
   * Retrieves all the values in the space in a key-value JSON object
   *
   * @returns Promise resolving to all values
   */
  async getAll(): Promise<Record<string, StorageValue>> {
    const values: Record<string, StorageValue> = {};

    for (const [key, value] of this.records) {
      values[key] = this.copy(value);
    }

    return values;
  }

  /**
   * Check if the space contains a given key.
   *
   * @param key - Key to look for
   * @returns Promise that resolves if key exists
   */
  async contains(key: string): Promise<void> {
    if (!this.records.has(key)) {
      throw new KeyNotFoundError(key, 'memory');
    }
  }

  /**
   * Upgrades never run: values in memory don't outlive the page, so they are
   * never at an older version.
   *
   * @param _oldVersion - Ignored
   * @param _newVersion - Ignored
   * @param _callback - Ignored
   */
  async upgrade(_oldVersion: string, _newVersion: string, _callback: UpgradeCallback<MemoryStorage>): Promise<void> {
    return Promise.resolve();
  }

  /**
   * Rename the space. The values stay where they are.
   *
   * @param name - New name to be used
   */
  async rename(name: string): Promise<void> {
    this.name = name;
  }

  /**
   * Get the key that corresponds to a given index, in the order keys were
   * first written.
   *
   * @param index - Index to get the key from
   * @returns Promise resolving to the key's name
   */
  async key(index: number): Promise<string> {
    const keys = await this.keys();

    if (index < 0 || index >= keys.length) {
      throw new Error(`Index ${index} out of bounds. Space has ${keys.length} keys.`);
    }

    return keys[index];
  }

  /**
   * Return all keys stored in the space, in the order they were first written.
   *
   * @returns Promise resolving to array of keys
   */
  async keys(): Promise<string[]> {
    return Array.from(this.records.keys());
  }

  /**
   * Delete a value from the space given its key
   *
   * @param key - Key of the item to delete
   * @returns Promise resolving to the value of the deleted object
   */
  async remove(key: string): Promise<StorageValue> {
    const value = await this.get(key);

    this.records.delete(key);

    return value;
  }

  /**
   * How much room the values take, as JSON text (two bytes per character,
   * like a JavaScript string). There's no quota: memory isn't a storage
   * with one.
   *
   * @returns Promise resolving to the usage
   */
  async usage(): Promise<StorageUsage> {
    let characters = 0;

    for (const [key, value] of this.records) {
      characters += key.length + (JSON.stringify(value) ?? '').length;
    }

    return { used: characters * 2, quota: null, source: 'memory' };
  }

  /**
   * Clear the entire space
   */
  async clear(): Promise<void> {
    this.records.clear();
  }
}
