/**
 * ==============================
 * IndexedDB Adapter
 * ==============================
 */

import { isPlainObject, KeyNotFoundError, upgradesBetween, versionToNumber } from './types.js';
import type { IndexedDBConfiguration, KeyValueResult, SpaceAdapterInterface, StorageUsage, StorageValue, UpgradeCallback } from './types.js';

export { KeyNotFoundError };

/**
 * Wait for a write transaction to commit. Its request can succeed and the
 * transaction still fail as it commits (a full disk reports a
 * QuotaExceededError then, and nothing is written), so a write is only done
 * once this resolves. It rejects with `failure` and the transaction's error.
 */
const committed = (transaction: IDBTransaction, failure: string): Promise<void> => {
  const done = new Promise<void>((resolve, reject) => {
    const fail = (): void => {
      const error = transaction.error;

      reject(new Error(`${failure}: ${error?.message ?? 'the transaction was aborted'}`, { cause: error ?? undefined }));
    };

    transaction.addEventListener('complete', () => {
      resolve();
    });

    transaction.addEventListener('abort', fail);
    transaction.addEventListener('error', fail);
  });

  // A request that fails first is the error reported; this one would only
  // repeat it, so it must not show up as unhandled.
  done.catch(() => { /* reported by the request, or awaited with it */ });

  return done;
};

/**
 * The IndexedDB Adapter provides the Space Class the ability to interact
 * with the IndexedDB API found in most modern browsers.
 */
export class IndexedDB implements SpaceAdapterInterface {
  public name: string;
  public version: string;
  public store: string;
  public props: IDBObjectStoreParameters;
  public index: Record<string, { name: string; field: string; props?: IDBIndexParameters }>;
  public keyPath: string | null;
  public numericVersion: number;
  public upgrades: Record<string, UpgradeCallback<IndexedDB>>;
  public storage: IDBDatabase | undefined;
  private _openPromise: Promise<this> | undefined;
  private _connectionPromise: Promise<this> | undefined;
  private _failedUpgradeError: unknown | undefined;

  /**
   * Create a new IndexedDB. Differently from Local and Session Storages, the
   * IndexedDB Adapter requires a mandatory name, version and store name.
   *
   * @param configuration - Configuration Object for the Adapter
   */
  constructor({ name = '', version = '', store = '', props = {}, index = {} }: IndexedDBConfiguration) {
    this.name = name;
    this.version = version;
    this.store = store;
    this.props = props || {};
    this.index = index;

    this.keyPath = typeof props?.keyPath === 'string' ? props.keyPath : null;
    this.upgrades = {};

    this.numericVersion = versionToNumber(version);
  }

  /**
   * Modify the configuration
   *
   * @param config - Configuration object to set up
   */
  configuration(config: IndexedDBConfiguration): void {
    const opened = this.storage instanceof IDBDatabase;

    if (config.name !== undefined) {
      if (opened && config.name !== this.name) {
        throw new Error(
          'Cannot change name after the IndexedDB has been opened. '
          + `The open connection still points at database "${this.name}"; `
          + `create a new adapter instance for "${config.name}" instead.`,
        );
      }

      this.name = config.name;
    }

    if (config.version !== undefined) {
      if (opened && versionToNumber(config.version) !== this.numericVersion) {
        throw new Error(
          'Cannot change version after the IndexedDB has been opened. '
          + `The open connection still uses version "${this.version}"; `
          + 'create a new adapter instance and migrate via upgrade() instead.',
        );
      }

      this.version = config.version;
      this.numericVersion = versionToNumber(config.version);
    }

    if (config.store !== undefined) {
      if (opened && config.store !== this.store) {
        throw new Error(
          'Cannot change store after the IndexedDB has been opened. '
          + `The open connection still uses store "${this.store}"; `
          + 'create a new adapter instance instead.',
        );
      }

      this.store = config.store;
    }

    if (config.props !== undefined) {
      const newKeyPath = typeof config.props.keyPath === 'string' ? config.props.keyPath : null;

      if (this.storage instanceof IDBDatabase && newKeyPath !== this.keyPath) {
        // Mutating keyPath after open would silently route writes through the
        // wrong field while the on-disk store still uses the original keyPath.
        // Force the caller to bump the version and migrate via upgrade().
        throw new Error(
          'Cannot change keyPath after the IndexedDB has been opened. '
          + `The on-disk store still uses keyPath "${this.keyPath ?? '<out-of-line>'}"; `
          + 'bump the version and migrate via upgrade() instead.',
        );
      }

      this.props = config.props;
      this.keyPath = newKeyPath;
    }
  }

  private valueWithInlineKey(key: string, value: StorageValue): Record<string, unknown> {
    if (!isPlainObject(value)) {
      throw new Error(`IndexedDB store "${this.store}" uses keyPath "${this.keyPath}" and requires object values when setting an explicit key.`);
    }

    return { ...value, [this.keyPath as string]: key };
  }

  private mergeValues(currentValue: StorageValue, value: StorageValue): StorageValue {
    if (isPlainObject(currentValue) && isPlainObject(value)) {
      return { ...currentValue, ...value };
    }

    return value;
  }

  private createStore(db: IDBDatabase): void {
    const store = db.createObjectStore(this.store, this.props);

    for (const indexKey of Object.keys(this.index)) {
      const idx = this.index[indexKey];
      store.createIndex(idx.name, idx.field, idx.props);
    }
  }

  private coercibleNumericKey(key: string): number | undefined {
    // Out-of-line autoIncrement stores generate numeric keys, but the
    // adapter API speaks strings: set(null, value) resolves String(key)
    // and keys() stringifies. Only canonical decimal strings can have come
    // from a generated key ('007', '1e5', or precision-losing values could
    // not), so only those may be coerced back to numbers.
    if (this.keyPath === null && this.props.autoIncrement === true && String(Number(key)) === key) {
      return Number(key);
    }

    return undefined;
  }

  /**
   * Find the record for a user-facing string key. The literal string key
   * always wins so records explicitly stored under string keys are never
   * shadowed by a generated numeric key; only when no string-keyed record
   * exists may a canonical numeric string map to a generated key.
   *
   * @param store - Object store to search
   * @param key - User-facing string key
   * @returns The actual stored key and its value
   * @throws {KeyNotFoundError} If neither key form exists
   */
  private findEntry(store: IDBObjectStore, key: string): Promise<{ storedKey: IDBValidKey; value: StorageValue }> {
    return new Promise((resolve, reject) => {
      const op = store.get(key);

      op.addEventListener('success', () => {
        if (typeof op.result !== 'undefined') {
          resolve({ storedKey: key, value: op.result });
          return;
        }

        const numericKey = this.coercibleNumericKey(key);

        if (typeof numericKey === 'undefined') {
          reject(new KeyNotFoundError(key, 'IndexedDB'));
          return;
        }

        const fallback = store.get(numericKey);

        fallback.addEventListener('success', () => {
          if (typeof fallback.result !== 'undefined') {
            resolve({ storedKey: numericKey, value: fallback.result });
          } else {
            reject(new KeyNotFoundError(key, 'IndexedDB'));
          }
        });

        fallback.addEventListener('error', () => {
          reject(new Error(`Failed to get key "${key}": ${fallback.error?.message}`));
        });
      });

      op.addEventListener('error', () => {
        reject(new Error(`Failed to get key "${key}": ${op.error?.message}`));
      });
    });
  }

  /**
   * The key a record for a user-facing string key is stored under, the way
   * findEntry() looks for it: the literal string key first, then the
   * coerced numeric key of a canonical generated-key string. Undefined when
   * neither holds a record. Reads keys only, never the values.
   *
   * @param store - Object store to check
   * @param key - User-facing string key
   * @returns The stored key, or undefined
   */
  private existingKey(store: IDBObjectStore, key: string): Promise<IDBValidKey | undefined> {
    const numericKey = this.coercibleNumericKey(key);

    const lookUp = (candidate: IDBValidKey): Promise<boolean> => new Promise((resolve, reject) => {
      const op = store.getKey(candidate);

      op.addEventListener('success', () => {
        resolve(typeof op.result !== 'undefined');
      });

      op.addEventListener('error', () => {
        reject(new Error(`Failed to set key "${key}": ${op.error?.message}`));
      });
    });

    return lookUp(key).then(async (found) => {
      if (found) {
        return key;
      }

      if (typeof numericKey === 'undefined') {
        return undefined;
      }

      return (await lookUp(numericKey)) ? numericKey : undefined;
    });
  }

  /**
   * Open the Storage Object
   *
   * @returns Promise resolving to this adapter
   */
  async open(): Promise<this> {
    if (this.name === '') {
      throw new Error('IndexedDB requires a name. No name has been defined for this space.');
    }

    if (this.store === '') {
      throw new Error('IndexedDB requires a store name. No store has been defined for this space.');
    }

    if (this.numericVersion < 1) {
      throw new Error('IndexedDB requires a version >= 1. No valid version has been defined for this space.');
    }

    if (typeof window === 'undefined' || !window.indexedDB) {
      throw new Error('IndexedDB is not supported in this environment: window.indexedDB is unavailable.');
    }

    if (this._failedUpgradeError !== undefined) {
      // Async upgrade failure persists across open() calls. The on-disk
      // version was already bumped before the failure surfaced, so re-opening
      // would skip the upgrade and silently use possibly-inconsistent data.
      // The caller must handle recovery (delete the database, ship a new
      // version, or instantiate a fresh adapter).
      throw this._failedUpgradeError;
    }

    if (this.storage instanceof IDBDatabase) {
      return this;
    }

    if (this._openPromise) {
      // An open() is already in flight. Wait only for the raw connection
      // instead of _openPromise itself: _openPromise settles after pending
      // async upgrade callbacks, and those callbacks may be waiting on this
      // very call (e.g. `await adapter.getAll()` inside an upgrade), which
      // would deadlock. The connection is only ready after onsuccess, so
      // transactions created afterwards no longer hit the version-change
      // transaction.
      return this._connectionPromise as Promise<this>;
    }

    const asyncUpgradeErrors: unknown[] = [];
    const upgradePromises: Promise<void>[] = [];

    const connection = (async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = window.indexedDB.open(this.name, this.numericVersion);
        let upgradeError: unknown;
        let blocked = false;

        request.onerror = (event) => {
          if (upgradeError instanceof Error) {
            reject(upgradeError);
          } else if (upgradeError !== undefined) {
            reject(new Error(`IndexedDB "${this.name}" upgrade failed`, { cause: upgradeError }));
          } else {
            reject(new Error(`Failed to open IndexedDB "${this.name}": ${(event.target as IDBOpenDBRequest).error?.message}`));
          }
        };

        request.onblocked = () => {
          blocked = true;
          reject(new Error(
            `Opening IndexedDB "${this.name}" was blocked: another connection `
            + 'has the database open and is preventing the version change. '
            + 'Close the other connection and try again.',
          ));
        };

        request.onsuccess = (event) => {
          const db = (event.target as IDBOpenDBRequest).result;

          if (blocked) {
            // The open already rejected as blocked, but the request went
            // through once the blocker closed. This handle is untracked —
            // close it so it can't block future version changes.
            db.close();
            return;
          }

          resolve(db);
        };

        request.onupgradeneeded = (event: IDBVersionChangeEvent) => {
          const db = (event.target as IDBOpenDBRequest).result;

          try {
            if (event.oldVersion < 1) {
              // Create all the needed Stores
              this.createStore(db);
            } else {
              if (!db.objectStoreNames.contains(this.store)) {
                // The store name changed alongside the version bump; create
                // the new store or every transaction would throw NotFoundError.
                this.createStore(db);
              }

              // Every declared upgrade between the stored version and this one
              for (const upgradeKey of upgradesBetween(this.upgrades, event.oldVersion, this.numericVersion)) {
                const result = this.upgrades[upgradeKey].call(this, this, event);

                if (result instanceof Promise) {
                  // Attach the catch handler immediately so the rejection is
                  // never observed as unhandled while we wait for the
                  // version-change transaction to commit. We re-surface the
                  // collected errors after all upgrades settle.
                  upgradePromises.push(result.catch((err) => { asyncUpgradeErrors.push(err); }));
                }
              }
            }
          } catch (error) {
            upgradeError = error;
            (event.target as IDBOpenDBRequest).transaction?.abort();
          }
        };
      });

      this.storage = db;

      // Another connection requesting a version change (e.g. a newer adapter
      // upgrading the same database) would be blocked by this connection.
      // Close it and drop the handle so the next operation re-opens cleanly.
      db.onversionchange = () => {
        db.close();

        if (this.storage === db) {
          this.storage = undefined;
        }
      };

      return db;
    })();

    // Resolves as soon as the raw connection exists, before any async
    // upgrade work settles; the re-entrant branch above returns it. Its
    // rejection is re-surfaced through _openPromise below, so don't let it
    // look unhandled when no re-entrant caller awaits it.
    this._connectionPromise = connection.then(() => this);
    this._connectionPromise.catch(() => { /* surfaced via _openPromise */ });

    this._openPromise = (async () => {
      const db = await connection;

      // Wait for any async upgrade work to settle. The IDB version-change
      // transaction commits as soon as `onsuccess` fires, so by the time
      // these settle the version bump is already on disk and we can't roll
      // back. We still surface failures so the caller knows the migration
      // didn't complete and can stop using the potentially-inconsistent
      // data. Upgrades that need transactional safety must run
      // synchronously inside onupgradeneeded.
      await Promise.all(upgradePromises);

      if (asyncUpgradeErrors.length > 0) {
        const error = asyncUpgradeErrors.length === 1
          ? asyncUpgradeErrors[0]
          : new AggregateError(
            asyncUpgradeErrors as Error[],
            `IndexedDB "${this.name}": ${asyncUpgradeErrors.length} async upgrade callback(s) rejected after the version-change transaction committed.`,
          );

        // Poison the adapter: close the connection, drop the storage handle,
        // and remember the failure so subsequent open() calls also reject.
        try {
          db.close();
        } catch { /* close() never throws in spec, but be defensive */ }

        this.storage = undefined;
        this._failedUpgradeError = error;
        throw error;
      }

      return this;
    })();

    try {
      return await this._openPromise;
    } finally {
      this._openPromise = undefined;
      this._connectionPromise = undefined;
    }
  }

  /**
   * Store a key-value pair. Because of the nature of IndexedDB,
   * stored values must be JSON objects. Like every write of this adapter,
   * it resolves once its transaction committed: a write the browser rolls
   * back as it commits (a full disk) rejects.
   *
   * @param key - Key with which this value will be saved
   * @param value - Value to save
   * @returns Promise with key, value, and whether the key was new
   */
  async set(key: string | null = null, value: StorageValue): Promise<KeyValueResult> {
    await this.open();

    const store = (this.storage as IDBDatabase)
      .transaction(this.store, 'readwrite')
      .objectStore(this.store);

    const done = committed(store.transaction, `Failed to set key "${key}"`);

    // A record already stored under the key is replaced in place: under
    // the literal string key when it exists (writing under the coerced
    // numeric key would shadow it, and reads prefer the string key),
    // otherwise under the coerced numeric key of a canonical generated-key
    // string. Looked up in the same transaction, so the answer holds.
    const existing = key === null ? undefined : await this.existingKey(store, key);
    const created = typeof existing === 'undefined';

    const writeKey = key !== null && this.keyPath === null
      ? existing ?? this.coercibleNumericKey(key) ?? key
      : key;

    const written = new Promise<KeyValueResult>((resolve, reject) => {
      let op: IDBRequest;

      if (key !== null) {
        if (this.keyPath) {
          op = store.put(this.valueWithInlineKey(key, value));
        } else {
          op = store.put(value, writeKey as IDBValidKey);
        }
      } else {
        op = store.add(value);
      }

      op.addEventListener('success', (event) => {
        resolve({ key: String((event.target as IDBRequest).result), value, created });
      });

      op.addEventListener('error', (event) => {
        reject(new Error(`Failed to set key "${key}": ${(event.target as IDBRequest).error?.message}`));
      });
    });

    const [result] = await Promise.all([written, done]);

    return result;
  }

  /**
   * Update a key-value pair. The update method will use Object.assign()
   * in the case of objects so no value is lost.
   *
   * @param key - Key with which this value will be saved
   * @param value - Value to save
   * @returns Promise with key and value
   */
  async update(key: string, value: StorageValue): Promise<KeyValueResult> {
    await this.open();

    const store = (this.storage as IDBDatabase)
      .transaction(this.store, 'readwrite')
      .objectStore(this.store);

    const done = committed(store.transaction, `Failed to update key "${key}"`);

    const entry = await this.findEntry(store, key).catch((error: unknown) => {
      if (error instanceof KeyNotFoundError) {
        return undefined;
      }

      throw error;
    });

    if (typeof entry === 'undefined') {
      return this.set(key, value);
    }

    const written = new Promise<KeyValueResult>((resolve, reject) => {
      const mergedValue = this.mergeValues(entry.value, value);

      const op = this.keyPath
        ? store.put(this.valueWithInlineKey(key, mergedValue))
        : store.put(mergedValue, entry.storedKey);

      op.addEventListener('success', (event) => {
        resolve({ key: String((event.target as IDBRequest).result), value: mergedValue, created: false });
      });

      op.addEventListener('error', (event) => {
        reject(new Error(`Failed to update key "${key}": ${(event.target as IDBRequest).error?.message}`));
      });
    });

    const [result] = await Promise.all([written, done]);

    return result;
  }

  /**
   * Retrieves a value from storage given its key
   *
   * @param key - Key with which the value was saved
   * @returns Promise resolving to the retrieved value
   */
  async get(key: string): Promise<StorageValue> {
    await this.open();

    const store = (this.storage as IDBDatabase)
      .transaction(this.store, 'readonly')
      .objectStore(this.store);

    const { value } = await this.findEntry(store, key);
    return value;
  }

  /**
   * Retrieves all the values in the space in a key-value JSON object.
   * If the store uses an inline keyPath, the keyPath property is removed from
   * the returned items to match the Space key-value shape.
   *
   * @returns Promise resolving to all values
   */
  async getAll(): Promise<Record<string, StorageValue>> {
    await this.open();

    return new Promise((resolve, reject) => {
      const transaction = (this.storage as IDBDatabase)
        .transaction(this.store, 'readonly')
        .objectStore(this.store);

      const op = transaction.openCursor();
      const keyPath = this.keyPath;
      const results: Record<string, StorageValue> = {};

      op.addEventListener('success', (event) => {
        const cursor = (event.target as IDBRequest).result as IDBCursorWithValue | null;

        if (!cursor) {
          resolve(results);
          return;
        }

        const key = String(cursor.key);
        const item = cursor.value;

        if (keyPath && isPlainObject(item)) {
          const id = item[keyPath] ?? key;

          // Create a shallow copy to avoid mutating the original item
          const itemCopy = { ...item };
          delete itemCopy[keyPath];
          results[String(id)] = itemCopy;
        } else {
          results[key] = item;
        }

        cursor.continue();
      });

      op.addEventListener('error', (event) => {
        reject(new Error(`Failed to get all items: ${(event.target as IDBRequest).error?.message}`));
      });
    });
  }

  /**
   * Check if the space contains a given key.
   *
   * @param key - Key to look for
   * @returns Promise that resolves if key exists
   */
  async contains(key: string): Promise<void> {
    await this.get(key);
  }

  /**
   * Upgrade a Space Version. Upgrades must be declared before the open()
   * method is executed.
   *
   * @param oldVersion - The version to be upgraded
   * @param newVersion - The version to be upgraded to
   * @param callback - Function to transform the old stored values
   * @returns Promise
   */
  async upgrade(oldVersion: string, newVersion: string, callback: UpgradeCallback<IndexedDB>): Promise<void> {
    const key = `${versionToNumber(oldVersion)}::${versionToNumber(newVersion)}`;
    this.upgrades[key] = callback;
    return Promise.resolve();
  }

  /**
   * Renaming the space is not possible with the IndexedDB adapter therefore
   * this function always gets rejected.
   *
   * @returns Promise rejection
   */
  rename(): Promise<never> {
    return Promise.reject(new Error('IndexedDB does not support renaming databases. Create a new database and migrate data manually.'));
  }

  /**
   * Getting a key by its index is not possible in this adapter, therefore this
   * function always gets rejected.
   *
   * @returns Promise rejection
   */
  key(): Promise<never> {
    return Promise.reject(new Error('IndexedDB does not support getting keys by index. Use keys() to get all keys.'));
  }

  /**
   * Return all keys stored in the space.
   *
   * @returns Promise resolving to array of keys
   */
  async keys(): Promise<string[]> {
    await this.open();

    return new Promise((resolve, reject) => {
      const transaction = (this.storage as IDBDatabase)
        .transaction(this.store, 'readonly')
        .objectStore(this.store);

      const op = transaction.getAllKeys();

      op.addEventListener('success', (event) => {
        resolve((event.target as IDBRequest).result.map(String));
      }, false);

      op.addEventListener('error', (event) => {
        reject(new Error(`Failed to get keys: ${(event.target as IDBRequest).error?.message}`));
      }, false);
    });
  }

  /**
   * Delete a value from the space given its key
   *
   * @param key - Key of the item to delete
   * @returns Promise resolving to the value of the deleted object
   */
  async remove(key: string): Promise<StorageValue> {
    await this.open();

    const store = (this.storage as IDBDatabase)
      .transaction(this.store, 'readwrite')
      .objectStore(this.store);

    const done = committed(store.transaction, `Failed to delete key "${key}"`);
    const { storedKey, value } = await this.findEntry(store, key);

    const removed = new Promise<StorageValue>((resolve, reject) => {
      const op = store.delete(storedKey);

      op.addEventListener('success', () => {
        resolve(value);
      }, false);

      op.addEventListener('error', (event) => {
        reject(new Error(`Failed to delete key "${key}": ${(event.target as IDBRequest).error?.message}`));
      }, false);
    });

    const [result] = await Promise.all([removed, done]);

    return result;
  }

  /**
   * How much room the site's data takes, as the browser estimates it
   * (`navigator.storage.estimate()`). The estimate covers the whole site
   * (every database, Cache Storage…), not this space alone. Resolves null
   * where the browser has no estimate.
   *
   * @returns Promise resolving to the usage, or null
   */
  async usage(): Promise<StorageUsage | null> {
    if (typeof navigator === 'undefined' || typeof navigator.storage?.estimate !== 'function') {
      return null;
    }

    const estimate = await navigator.storage.estimate();

    return { used: estimate.usage ?? 0, quota: estimate.quota ?? null, source: 'estimate' };
  }

  /**
   * Clear the entire space
   *
   * @returns Promise for the clear operation
   */
  async clear(): Promise<void> {
    await this.open();

    const store = (this.storage as IDBDatabase)
      .transaction(this.store, 'readwrite')
      .objectStore(this.store);

    const done = committed(store.transaction, 'Failed to clear store');

    const cleared = new Promise<void>((resolve, reject) => {
      const op = store.clear();

      op.addEventListener('success', () => {
        resolve();
      }, false);

      op.addEventListener('error', (event) => {
        reject(new Error(`Failed to clear store: ${(event.target as IDBRequest).error?.message}`));
      }, false);
    });

    await Promise.all([cleared, done]);
  }
}
