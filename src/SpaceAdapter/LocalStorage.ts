/**
 * ==============================
 * Local Storage Adapter
 * ==============================
 */

import { compareVersions, isPlainObject, KeyNotFoundError, NOMINAL_WEB_STORAGE_QUOTA, upgradesBetween, versionToNumber } from './types.js';
import type { KeyValueResult, LocalStorageConfiguration, SpaceAdapterInterface, StorageUsage, StorageValue, UpgradeCallback } from './types.js';

export { KeyNotFoundError };

/**
 * A version a namespace can belong to: numbers separated by dots, with an
 * optional prerelease tag and build metadata (`1.2.0`, `2.0.0-beta.1`).
 */
const VERSION_PATTERN = /^\d+(\.\d+)*(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

/**
 * The Local Storage Adapter provides the Space Class the ability to interact
 * with the localStorage API found in most modern browsers.
 */
export class LocalStorage implements SpaceAdapterInterface {
  public name: string;
  public version: string;
  public store: string;
  public id: string;
  public numericVersion: number;
  public upgrades: Record<string, UpgradeCallback<LocalStorage>>;
  public storage: Storage | undefined;
  private _openPromise: Promise<this> | undefined;

  /**
   * Create a new LocalStorage. If no configuration is provided, the LocalStorage
   * global object is used. The LocalStorage Adapter can provide independency
   * by store name and space name.
   *
   * @param configuration - Configuration Object for the Adapter
   */
  constructor({ name = '', version = '', store = '' }: LocalStorageConfiguration = {}) {
    this.name = name;
    this.version = version;
    this.store = store;
    this.upgrades = {};

    this.numericVersion = versionToNumber(version);
    this.id = this.computeId();
  }

  /**
   * Compute the storage ID based on current name, version, and store
   *
   * @returns The computed ID string
   */
  private computeId(): string {
    if (this.name !== '' && this.version !== '' && this.store !== '') {
      return `${this.name}::${this.store}::${this.version}_`;
    } else if (this.name !== '' && this.version !== '') {
      return `${this.name}::${this.version}_`;
    } else if (this.name !== '') {
      return `${this.name}::_`;
    } else {
      return '';
    }
  }

  /**
   * The start of this space's keys without the version (`Name::Store::`),
   * which every version's namespace shares.
   */
  private versionlessId(): string {
    if (this.store !== '') {
      return `${this.name}::${this.store}::`;
    }

    return `${this.name}::`;
  }

  /**
   * The newest version older than this one that has keys stored, if any:
   * the namespace open() moves into this version's. A version's prerelease
   * is older than the version itself (`1.0.0-beta.2` moves into `1.0.0`),
   * and the unversioned namespace (`Name::_`) is older than any version.
   * Anything else that shares the prefix (`Name::settings_x`) is not a
   * version of this space.
   */
  private previousVersion(versionless: string): string | undefined {
    const storedVersions = new Set<string>();

    for (const key of Object.keys(window.localStorage)) {
      if (key.indexOf(versionless) !== 0) {
        continue;
      }

      const [segment] = key.slice(versionless.length).split('_');

      if (segment.indexOf('::') === -1 && (segment === '' || VERSION_PATTERN.test(segment))) {
        storedVersions.add(segment);
      }
    }

    return Array.from(storedVersions)
      .filter((storedVersion) => compareVersions(storedVersion, this.version) < 0)
      .sort(compareVersions)
      .pop();
  }

  /**
   * Put this version's namespace back the way a snapshot of it was: keys it
   * didn't have are removed. Best effort: a key that can't be written back
   * doesn't stop the others.
   */
  private restoreNamespace(snapshot: Map<string, string | null>): void {
    const keys = new Set([
      ...snapshot.keys(),
      ...Object.keys(window.localStorage).filter((key) => key.indexOf(this.id) === 0),
    ]);

    for (const key of keys) {
      try {
        const previous = snapshot.get(key) ?? null;

        if (previous === null) {
          window.localStorage.removeItem(key);
        } else {
          window.localStorage.setItem(key, previous);
        }
      } catch {
        // Keep restoring the rest.
      }
    }
  }

  /**
   * Modify the configuration
   *
   * @param config - Configuration object to set up
   */
  configuration(config: LocalStorageConfiguration): void {
    if (config.name !== undefined) {
      this.name = config.name;
    }

    if (config.version !== undefined) {
      this.version = config.version;
      this.numericVersion = versionToNumber(config.version);
    }

    if (config.store !== undefined) {
      this.store = config.store;
    }

    // Recalculate the ID after configuration changes
    this.id = this.computeId();
  }

  /**
   * Open the Storage Object.
   *
   * A versioned space keeps its keys under its version (`Name::1.0.0_key`).
   * When an older version has keys stored, open() brings the newest of
   * them into this version's namespace and runs the upgrade callbacks
   * declared between the two versions (every one of them, even when none
   * starts exactly at the stored version). A prerelease counts as older
   * than its release (`1.0.0-beta.2` moves into `1.0.0`), and the
   * unversioned namespace of the same name as older than any version.
   *
   * - With no upgrade to run, the keys are moved one at a time, so a nearly
   *   full storage can still move them; a failure partway leaves each key
   *   in one namespace or the other, and the next open() moves the rest.
   * - With upgrades, they run on a copy of the old keys. If copying or an
   *   upgrade fails, this version's namespace is put back the way it was,
   *   the old keys are kept, and open() rejects; the next open() tries
   *   again.
   *
   * Caveats:
   * - Rollback is best-effort, not transactional. localStorage has no atomic
   *   multi-key API, so a quota error or other cross-tab write during rollback
   *   can leave the snapshot partially restored.
   * - Concurrent writes from another tab to the target namespace between the
   *   snapshot and a rollback will be clobbered by the restore.
   * - Data stored by a newer version (after a rollback of a deploy) is left
   *   where it is: an older version can't know how to read it.
   *
   * @returns Promise resolving to this adapter
   */
  async open(): Promise<this> {
    // Already opened
    if (this.storage instanceof Storage) {
      return this;
    }

    // Currently opening - wait for it
    if (this._openPromise) {
      return this._openPromise;
    }

    // Start opening
    this._openPromise = (async () => {
      // Without a name, the space is the whole storage: there's no version
      // namespace to move from.
      if (this.version === '' || this.name === '') {
        this.storage = window.localStorage;
        return this;
      }

      const versionless = this.versionlessId();
      const oldVersion = this.previousVersion(versionless);

      if (oldVersion === undefined) {
        this.storage = window.localStorage;
        return this;
      }

      const upgradesToApply = upgradesBetween(this.upgrades, versionToNumber(oldVersion), this.numericVersion);
      const previousId = `${versionless}${oldVersion}_`;

      // Every key of the previous version, with its namespace.
      const previousKeys = Object.keys(window.localStorage).filter((key) => {
        return key.indexOf(previousId) === 0;
      });

      if (upgradesToApply.length === 0) {
        // Nothing to transform, so nothing to roll back: move the keys one
        // at a time. That needs room for one key, never for the whole
        // namespace twice, so a nearly full storage can still move. A
        // failure partway leaves each key in one namespace or the other,
        // and the next open() moves the rest.
        for (const previousKey of previousKeys) {
          const previous = window.localStorage.getItem(previousKey);

          if (previous !== null) {
            window.localStorage.setItem(this.id + previousKey.slice(previousId.length), previous);
          }

          window.localStorage.removeItem(previousKey);
        }

        this.storage = window.localStorage;
        return this;
      }

      // The upgrades transform a copy of the previous version's keys. If
      // copying or any upgrade fails, the target namespace is put back as
      // it was and the previous version is kept, so the next open() can
      // try again.
      const targetSnapshot = new Map<string, string | null>();

      Object.keys(window.localStorage).filter((key) => {
        return key.indexOf(this.id) === 0;
      }).forEach((key) => {
        targetSnapshot.set(key, window.localStorage.getItem(key));
      });

      try {
        for (const previousKey of previousKeys) {
          const previous = window.localStorage.getItem(previousKey);

          if (previous !== null) {
            window.localStorage.setItem(this.id + previousKey.slice(previousId.length), previous);
          }
        }

        this.storage = window.localStorage;

        for (const upgradeKey of upgradesToApply) {
          await this.upgrades[upgradeKey].call(this, this);
        }

        for (const previousKey of previousKeys) {
          window.localStorage.removeItem(previousKey);
        }
      } catch (error) {
        this.restoreNamespace(targetSnapshot);
        this.storage = undefined;
        throw error;
      }

      return this;
    })();

    try {
      return await this._openPromise;
    } finally {
      this._openPromise = undefined;
    }
  }

  /**
   * Store a key-value pair
   *
   * @param key - Key with which this value will be saved
   * @param value - Value to save
   * @returns Promise with key, value, and whether the key was new
   */
  async set(key: string, value: StorageValue): Promise<KeyValueResult> {
    await this.open();

    const storage = this.storage as Storage;
    const created = storage.getItem(this.id + key) === null;

    storage.setItem(this.id + key, JSON.stringify(value));

    return { key, value, created };
  }

  /**
   * Update a key-value pair. When both the stored and the new value are plain
   * objects, they are merged so no property is lost; any other value type is
   * overwritten. If the key does not exist, the value is created.
   *
   * @param key - Key with which this value will be saved
   * @param value - Value to save
   * @returns Promise with key and value
   */
  async update(key: string, value: StorageValue): Promise<KeyValueResult> {
    try {
      const currentValue = await this.get(key);

      if (isPlainObject(currentValue) && isPlainObject(value)) {
        value = { ...currentValue, ...value };
      }

      (this.storage as Storage).setItem(this.id + key, JSON.stringify(value));
      return { key, value, created: false };
    } catch (error) {
      if (error instanceof KeyNotFoundError) {
        return this.set(key, value);
      }

      throw error;
    }
  }

  /**
   * Retrieves a value from storage given its key
   *
   * @param key - Key with which the value was saved
   * @returns Promise resolving to the retrieved value
   */
  async get(key: string): Promise<StorageValue> {
    await this.open();
    const rawValue = (this.storage as Storage).getItem(this.id + key);

    if (rawValue === null) {
      throw new KeyNotFoundError(key);
    }

    try {
      return JSON.parse(rawValue);
    } catch {
      // Unable to parse as JSON, return raw value
      return rawValue;
    }
  }

  /**
   * Retrieves all the values in the space in a key-value JSON object
   *
   * @returns Promise resolving to all values
   */
  async getAll(): Promise<Record<string, StorageValue>> {
    const keys = await this.keys();
    const values: Record<string, StorageValue> = {};

    for (const key of keys) {
      try {
        values[key] = await this.get(key);
      } catch {
        // Skip keys that fail to retrieve
      }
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
    await this.open();
    const rawValue = (this.storage as Storage).getItem(this.id + key);

    if (rawValue === null) {
      throw new KeyNotFoundError(key);
    }
  }

  /**
   * Upgrade a Space Version
   *
   * @param oldVersion - The version of the storage to be upgraded
   * @param newVersion - The version to be upgraded to
   * @param callback - Function to transform the old stored values
   * @returns Promise
   */
  async upgrade(oldVersion: string, newVersion: string, callback: UpgradeCallback<LocalStorage>): Promise<void> {
    const key = `${versionToNumber(oldVersion)}::${versionToNumber(newVersion)}`;
    this.upgrades[key] = callback;
    return Promise.resolve();
  }

  /**
   * Rename a Space
   *
   * @param name - New name to be used
   * @returns Promise for the rename operation
   */
  async rename(name: string): Promise<void> {
    if (this.name === name) {
      throw new Error('Cannot rename: new name is identical to current name');
    }

    const keys = await this.keys();
    const oldId = this.id;
    this.name = name;
    this.id = this.computeId();

    for (const key of keys) {
      const rawValue = (this.storage as Storage).getItem(`${oldId}${key}`);

      if (rawValue !== null) {
        // Directly copy the raw value to avoid double-encoding
        (this.storage as Storage).setItem(this.id + key, rawValue);
        (this.storage as Storage).removeItem(`${oldId}${key}`);
      }
    }
  }

  /**
   * Get the key that corresponds to a given index in the storage.
   * Only considers keys belonging to this space.
   *
   * @param index - Index to get the key from
   * @param full - Whether to return the full key name including space id
   * @returns Promise resolving to the key's name
   */
  async key(index: number, full: boolean = false): Promise<string> {
    const spaceKeys = await this.keys(full);

    if (index < 0 || index >= spaceKeys.length) {
      throw new Error(`Index ${index} out of bounds. Space has ${spaceKeys.length} keys.`);
    }

    return spaceKeys[index];
  }

  /**
   * Return all keys stored in the space.
   *
   * @param full - Whether to return the full key name including space id
   * @returns Promise resolving to array of keys
   */
  async keys(full: boolean = false): Promise<string[]> {
    await this.open();

    return Object.keys(this.storage as Storage).filter((key) => {
      return key.indexOf(this.id) === 0;
    }).map((key) => {
      if (full === true) {
        return key;
      } else {
        return key.replace(this.id, '');
      }
    });
  }

  /**
   * Delete a value from the space given its key
   *
   * @param key - Key of the item to delete
   * @returns Promise resolving to the value of the deleted object
   */
  async remove(key: string): Promise<StorageValue> {
    const value = await this.get(key);
    (this.storage as Storage).removeItem(this.id + key);
    return value;
  }

  /**
   * How much room the space's keys and values take in the storage: two bytes
   * per character (UTF-16, the way browsers count their quota), against a
   * nominal 5 MB. It is approximate: browsers count and limit Web Storage
   * differently, and every page of the site shares the room.
   *
   * @returns Promise resolving to the usage
   */
  async usage(): Promise<StorageUsage> {
    await this.open();

    const storage = this.storage as Storage;
    let characters = 0;

    for (const key of Object.keys(storage)) {
      if (key.indexOf(this.id) === 0) {
        characters += key.length + (storage.getItem(key)?.length ?? 0);
      }
    }

    return { used: characters * 2, quota: NOMINAL_WEB_STORAGE_QUOTA, source: 'web-storage' };
  }

  /**
   * Clear the entire space
   *
   * @returns Promise for the clear operation
   */
  async clear(): Promise<void> {
    const keys = await this.keys();

    for (const key of keys) {
      (this.storage as Storage).removeItem(this.id + key);
    }
  }
}
