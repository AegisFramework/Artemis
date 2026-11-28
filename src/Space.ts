/**
 * ==============================
 * Space
 * ==============================
 */

import { IndexedDB } from './SpaceAdapter/IndexedDB.js';
import { LocalStorage } from './SpaceAdapter/LocalStorage.js';
import { MemoryStorage } from './SpaceAdapter/MemoryStorage.js';
import type { MemoryStorageConfiguration } from './SpaceAdapter/MemoryStorage.js';
import { RemoteStorage } from './SpaceAdapter/RemoteStorage.js';
import { SessionStorage } from './SpaceAdapter/SessionStorage.js';
import { cloneValue } from './SpaceAdapter/types.js';
import type { IndexedDBConfiguration, KeyValueResult, RemoteStorageConfiguration, SpaceAdapterConstructor, SpaceAdapterInterface, SpaceConfiguration, StorageUsage, StorageValue, UpgradeCallback } from './SpaceAdapter/types.js';

/**
 * List of Adapters Available
 */
// eslint-disable-next-line house/constants-at-the-top -- a public name, kept as it is
export const SpaceAdapter = {
  LocalStorage,
  SessionStorage,
  IndexedDB,
  RemoteStorage,
  MemoryStorage,
};

/**
 * Space adapter type (any of the available adapters)
 */
export type SpaceAdapterType = SpaceAdapterInterface;

/**
 * Callback function type for space events
 */
export type SpaceCallback = (key: string, value: StorageValue) => void;

/**
 * What `onClear()` calls once `clear()` emptied the space.
 */
export type SpaceClearCallback = () => void;

/**
 * The configuration a Space takes: a built-in adapter's, or a custom
 * adapter's own (its constructor receives every property given here).
 */
export type AnySpaceConfiguration = SpaceConfiguration | IndexedDBConfiguration | RemoteStorageConfiguration | MemoryStorageConfiguration | (SpaceConfiguration & Record<string, unknown>);

/**
 * Transformation function type
 */
export type TransformationFunction = (key: string, value: StorageValue) => StorageValue;

/**
 * Transformation configuration
 */
export interface Transformation {
  id: string;
  get?: TransformationFunction | null;
  set?: TransformationFunction | null;
}

/**
 * Space provides a simple wrapper for different Storage APIs. It aims to
 * provide data independence through storage namespaces and versioning, allowing
 * transparent data formatting and content modifications through versions.
 *
 * A write runs in this order: the set transformations (in the order they were
 * added, on a copy of the value), the adapter's write, then the callbacks,
 * which receive the key and the value the adapter stored. `set()` runs the
 * create callbacks for a key it created and the update callbacks for one it
 * replaced; `update()` runs the update callbacks; `remove()` the delete
 * callbacks; `clear()` the clear callbacks. A callback that throws is logged
 * and doesn't stop the others. Reads run the adapter's read, then the get
 * transformations.
 */
export class Space {
  private _configuration: SpaceConfiguration;
  public adapter: SpaceAdapterType;

  public callbacks: {
    create: SpaceCallback[];
    update: SpaceCallback[];
    delete: SpaceCallback[];
    clear: SpaceClearCallback[];
  };

  public transformations: Record<string, Transformation>;

  /**
   * Create a new Space Object. If no name and version is defined, the global
   * LocalSpace space is used.
   *
   * @param adapter - Space Adapter to use
   * @param configuration - Configuration object for the space
   */
  constructor(adapter: SpaceAdapterConstructor = SpaceAdapter.LocalStorage, configuration: AnySpaceConfiguration = {}) {
    // Assign the provided configuration to the default one
    this._configuration = { name: '', version: '', store: '', ...configuration };

    // Set up the adapter instance to use
    this.adapter = new adapter(this._configuration);

    // This object stores all the callbacks the user can define for the space operations
    this.callbacks = {
      create: [],
      update: [],
      delete: [],
      clear: [],
    };

    // A transformation is an object that can contain set and get functions
    this.transformations = {};
  }

  /**
   * Modify the space configuration, it will also be passed down to the adapter
   * using its configuration() function.
   *
   * @param object - Configuration object to set up
   * @returns Configuration object if no param was passed
   */
  configuration(object: SpaceConfiguration | null = null): SpaceConfiguration | undefined {
    if (object !== null) {
      this._configuration = { ...this._configuration, ...object };

      if (this.adapter.configuration) {
        this.adapter.configuration(object);
      }

      return undefined;
    } else {
      return this._configuration;
    }
  }

  /**
   * Open the Storage Object to be used depending on the SpaceAdapter
   *
   * @returns Promise resolving to this Space
   */
  async open(): Promise<this> {
    await this.adapter.open();
    return this;
  }

  /**
   * Apply set transformations to a value
   *
   * @param key - The key being set
   * @param value - The value to transform
   * @returns The transformed value
   */
  private applySetTransformations(key: string, value: StorageValue): StorageValue {
    if (Object.keys(this.transformations).length === 0) {
      return value;
    }

    let transformedValue = cloneValue(value);

    for (const transformation of Object.values(this.transformations)) {
      if (typeof transformation.set === 'function') {
        transformedValue = transformation.set(key, transformedValue);
      }
    }

    return transformedValue;
  }

  /**
   * Apply get transformations to a value
   *
   * @param key - The key being retrieved
   * @param value - The value to transform
   * @returns The transformed value
   */
  private applyGetTransformations(key: string, value: StorageValue): StorageValue {
    let transformedValue = value;

    for (const transformation of Object.values(this.transformations)) {
      if (typeof transformation.get === 'function') {
        transformedValue = transformation.get(key, transformedValue);
      }
    }

    return transformedValue;
  }

  /**
   * Call every callback in `callbacks` with `parameters`. One that throws is
   * logged, and the rest still run.
   */
  private runCallbacks<T extends unknown[]>(callbacks: Array<(...parameters: T) => void>, ...parameters: T): void {
    for (const callback of callbacks) {
      try {
        callback.call(null, ...parameters);
      } catch (error) {
        console.error(error);
      }
    }
  }

  /**
   * Store a key-value pair. Runs the create callbacks when the key is new,
   * and the update callbacks when it replaced a stored value. An adapter
   * that can't tell (RemoteStorage) runs the create callbacks.
   *
   * @param key - Key with which this value will be saved
   * @param value - Value to save
   * @returns Promise with key, value, and (when the adapter can tell) whether the key was new
   */
  async set(key: string, value: StorageValue): Promise<KeyValueResult> {
    const transformedValue = this.applySetTransformations(key, value);
    const result = await this.adapter.set(key, transformedValue);

    this.runCallbacks(result.created === false ? this.callbacks.update : this.callbacks.create, result.key, result.value);

    return result;
  }

  /**
   * Update a key-value pair. In difference with the set() method, the update
   * method will use Object.assign() in the case of objects so no value is lost.
   *
   * @param key - Key with which this value will be saved
   * @param value - Value to save
   * @returns Promise with key and value
   */
  async update(key: string, value: StorageValue): Promise<KeyValueResult> {
    const transformedValue = this.applySetTransformations(key, value);
    const result = await this.adapter.update(key, transformedValue);

    this.runCallbacks(this.callbacks.update, result.key, result.value);

    return result;
  }

  /**
   * Retrieves a value from storage given its key
   *
   * @param key - Key with which the value was saved
   * @returns Promise resolving to the retrieved value
   */
  async get(key: string): Promise<StorageValue> {
    const value = await this.adapter.get(key);
    return this.applyGetTransformations(key, value);
  }

  /**
   * Retrieves all the values in the space in a key-value JSON object
   *
   * @returns Promise resolving to all values
   */
  async getAll(): Promise<Record<string, StorageValue>> {
    const values = await this.adapter.getAll();
    const transformedValues: Record<string, StorageValue> = {};

    for (const key of Object.keys(values)) {
      transformedValues[key] = this.applyGetTransformations(key, values[key]);
    }

    return transformedValues;
  }

  /**
   * Iterate over every value in the space
   *
   * @param callback - A callback function receiving the key and value
   * @returns Promise resolving when all callbacks have been resolved
   */
  async each(callback: (key: string, value: StorageValue) => unknown): Promise<unknown[]> {
    const values = await this.getAll();
    const promises: unknown[] = [];

    for (const [key, value] of Object.entries(values)) {
      promises.push(callback.call(this, key, value));
    }

    return Promise.all(promises);
  }

  /**
   * Check if a space contains a given key. Not all adapters may give this information
   *
   * @param key - Key to look for
   * @returns Promise that resolves if key exists
   */
  contains(key: string): Promise<void> {
    return this.adapter.contains(key);
  }

  /**
   * Upgrade a Space Version. Not all adapters may provide this functionality
   *
   * @param oldVersion - The version of the storage to be upgraded
   * @param newVersion - The version to be upgraded to
   * @param callback - Function to transform the old stored values
   * @returns Promise for the upgrade operation
   */
  async upgrade(oldVersion: string, newVersion: string, callback: UpgradeCallback): Promise<this> {
    await this.adapter.upgrade(oldVersion, newVersion, callback);
    return this;
  }

  /**
   * Rename a Space. Not all adapters may provide this functionality
   *
   * @param name - New name to be used
   * @returns Promise for the rename operation
   */
  async rename(name: string): Promise<void> {
    await this.adapter.rename(name);
    this._configuration.name = name;
  }

  /**
   * Add a callback function to be run every time `set()` writes a key that
   * didn't exist. (An adapter that can't tell, like RemoteStorage, reports
   * every `set()` here.)
   *
   * @param callback - Callback Function. Key and Value pair will be sent as parameters.
   */
  onCreate(callback: SpaceCallback): void {
    this.callbacks.create.push(callback);
  }

  /**
   * Add a callback function to be run every time a stored value changes:
   * `update()`, or `set()` on a key that already existed.
   *
   * @param callback - Callback Function. Key and Value pair will be sent as parameters.
   */
  onUpdate(callback: SpaceCallback): void {
    this.callbacks.update.push(callback);
  }

  /**
   * Add a callback function to be run every time a value is deleted.
   *
   * @param callback - Callback Function. Key and Value pair will be sent as parameters.
   */
  onDelete(callback: SpaceCallback): void {
    this.callbacks.delete.push(callback);
  }

  /**
   * Add a callback function to be run every time `clear()` empties the space.
   *
   * @param callback - Callback Function, called without parameters.
   *
   * @example
   * space.onClear(() => {
   *   cachedSize = 0;
   * });
   */
  onClear(callback: SpaceClearCallback): void {
    this.callbacks.clear.push(callback);
  }

  /**
   * Add a transformation function to the space.
   *
   * @param transformation - Transformation configuration with id, get, and set functions
   */
  addTransformation({ id, get, set }: Transformation): void {
    this.transformations[id] = { id, get, set };
  }

  /**
   * Remove a transformation function given its id
   *
   * @param id - Name or identifier of the transformation to remove
   */
  removeTransformation(id: string): void {
    delete this.transformations[id];
  }

  /**
   * Get the key that corresponds to a given index in the storage.
   * Not all adapters may provide this functionality
   *
   * @param index - Index to get the key from
   * @param full - Whether to return the full key name including space id
   * @returns Promise resolving to the key's name
   */
  key(index: number, full: boolean = false): Promise<string> {
    return this.adapter.key(index, full);
  }

  /**
   * Return all keys stored in the space. Not all adapters may provide this functionality
   *
   * @param full - Whether to return the full key name including space id
   * @returns Promise resolving to array of keys
   */
  keys(full: boolean = false): Promise<string[]> {
    return this.adapter.keys(full);
  }

  /**
   * Delete a value from the space given its key
   *
   * @param key - Key of the item to delete
   * @returns Promise that resolves after deletion
   */
  async remove(key: string): Promise<void> {
    const value = await this.adapter.remove(key);

    this.runCallbacks(this.callbacks.delete, key, value);
  }

  /**
   * Clear the entire space, then run the clear callbacks.
   *
   * @returns Promise for the clear operation
   */
  async clear(): Promise<void> {
    await this.adapter.clear();

    this.runCallbacks(this.callbacks.clear);
  }

  /**
   * How much room the space's data takes, and how much it may take, as its
   * adapter measures it (see `StorageUsage`). Resolves null when the adapter
   * can't tell: RemoteStorage, or a browser without a storage estimate.
   *
   * @returns Promise resolving to the usage, or null
   *
   * @example
   * const usage = await space.usage();
   *
   * if (usage !== null && usage.quota !== null && usage.used / usage.quota > 0.8) {
   *   showStorageWarning();
   * }
   */
  async usage(): Promise<StorageUsage | null> {
    if (typeof this.adapter.usage !== 'function') {
      return null;
    }

    return this.adapter.usage();
  }
}

// Re-export adapter types
export { LocalStorage } from './SpaceAdapter/LocalStorage.js';
export { SessionStorage } from './SpaceAdapter/SessionStorage.js';
export { IndexedDB } from './SpaceAdapter/IndexedDB.js';
export { RemoteStorage } from './SpaceAdapter/RemoteStorage.js';
export { MemoryStorage } from './SpaceAdapter/MemoryStorage.js';
export type { MemoryStorageConfiguration, MemoryStorageCopy } from './SpaceAdapter/MemoryStorage.js';
export { compareVersions, isKeyNotFoundError, KeyNotFoundError, NOMINAL_WEB_STORAGE_QUOTA, versionToNumber } from './SpaceAdapter/types.js';

/**
 * The names each adapter's error had before they shared one class. They are
 * all `KeyNotFoundError` now, so `instanceof` with any of them is true for a
 * missing key in any adapter.
 *
 * Kept for code written before: prefer `KeyNotFoundError`, or `isKeyNotFoundError()`.
 */
export { KeyNotFoundError as LocalStorageKeyNotFoundError, KeyNotFoundError as IndexedDBKeyNotFoundError, KeyNotFoundError as RemoteStorageKeyNotFoundError } from './SpaceAdapter/types.js';
export type { SpaceConfiguration, LocalStorageConfiguration, IndexedDBConfiguration, RemoteStorageConfiguration, StorageValue, KeyValueResult, UpgradeCallback, SpaceAdapterInterface, SpaceAdapterConstructor, StorageUsage, StorageUsageSource } from './SpaceAdapter/types.js';
