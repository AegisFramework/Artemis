/**
 * ==============================
 * Space Adapter Types
 * ==============================
 */

import type { RequestOptions } from '../Request.js';

/**
 * Base configuration for all space adapters
 */
export interface SpaceConfiguration {
  name?: string;
  version?: string;
  store?: string;
}

/**
 * LocalStorage/SessionStorage configuration
 */
export type LocalStorageConfiguration = SpaceConfiguration;

/**
 * IndexedDB configuration with additional options
 */
export interface IndexedDBConfiguration extends SpaceConfiguration {
  props?: IDBObjectStoreParameters;
  index?: Record<string, {
    name: string;
    field: string;
    props?: IDBIndexParameters;
  }>;
}

/**
 * RemoteStorage configuration
 */
export interface RemoteStorageConfiguration extends SpaceConfiguration {
  endpoint?: string;
  props?: RequestOptions;
}

/**
 * Generic storage value type
 */
export type StorageValue = unknown;

/**
 * What a write resolves with: the key, and the value stored under it.
 */
export interface KeyValueResult {
  key: string;
  value: StorageValue;

  /**
   * Whether the write created the key (true) or replaced a value already
   * stored under it (false). Space runs the create callbacks when it's true
   * or missing, and the update callbacks when it's false. An adapter that
   * can't tell (RemoteStorage: the server knows) leaves it out.
   */
  created?: boolean;
}

/**
 * Upgrade callback function type
 */
export type UpgradeCallback<T = unknown> = (adapter: T, event?: IDBVersionChangeEvent) => void | Promise<void>;

/**
 * How a storage usage figure was measured:
 * - `'web-storage'`: the space's own keys and values in LocalStorage or
 *   SessionStorage, two bytes per character (UTF-16, the way browsers count
 *   their Web Storage quota), against a nominal 5 MB;
 * - `'estimate'`: the browser's estimate for the whole site
 *   (`navigator.storage.estimate()`: IndexedDB, Cache Storage…), not this
 *   space alone;
 * - `'memory'`: the values a MemoryStorage holds, as JSON text;
 * - any other name: a custom adapter's own measure (a file's size, say).
 */
// `string & {}` keeps the built-in names in editors' suggestions.
export type StorageUsageSource = 'web-storage' | 'estimate' | 'memory' | (string & {});

/**
 * How much room a space's data takes, and how much it may take.
 */
export interface StorageUsage {
  /** The bytes the data takes, approximately. */
  used: number;

  /** The bytes it may take, or null when there's no limit to compare with. */
  quota: number | null;

  /** How the figure was measured. */
  source: StorageUsageSource;
}

/**
 * The room browsers give LocalStorage and SessionStorage per site, roughly:
 * 5 MB. Some allow more, and every page of the site shares it.
 */
export const NOMINAL_WEB_STORAGE_QUOTA = 5 * 1024 * 1024;

/**
 * Base interface for all space adapters
 */
export interface SpaceAdapterInterface {
  name: string;
  version: string;
  store: string;

  open(): Promise<this>;
  set(key: string | null, value: StorageValue): Promise<KeyValueResult>;
  update(key: string, value: StorageValue): Promise<KeyValueResult>;
  get(key: string): Promise<StorageValue>;
  getAll(): Promise<Record<string, StorageValue>>;
  contains(key: string): Promise<void>;
  upgrade(oldVersion: string, newVersion: string, callback: UpgradeCallback): Promise<void>;
  rename(name: string): Promise<void>;
  key(index: number, full?: boolean): Promise<string>;
  keys(full?: boolean): Promise<string[]>;
  remove(key: string): Promise<StorageValue>;
  clear(): Promise<void>;
  configuration?(config: SpaceConfiguration): void;

  /**
   * How much room the space's data takes. Optional: an adapter that can't
   * tell (RemoteStorage: the data is on a server) leaves it out, or
   * resolves null.
   */
  usage?(): Promise<StorageUsage | null>;
}

/**
 * Space adapter constructor type
 */
export type SpaceAdapterConstructor = new (config: SpaceConfiguration) => SpaceAdapterInterface;

/**
 * The error every adapter rejects with when it doesn't hold a key: `get()`,
 * `contains()` and `remove()` of a key that was never written, or was
 * removed. Any other rejection means the storage itself failed (it's full,
 * blocked, or the server didn't answer) and says nothing about what it
 * holds, so don't treat it as "nothing stored". `isKeyNotFoundError()` tells
 * the two apart, including for the error of another copy of Artemis or of a
 * custom adapter that names its error `KeyNotFoundError`.
 */
export class KeyNotFoundError extends Error {
  /** The key the storage doesn't hold. */
  readonly key: string;

  /**
   * @param key - The key the storage doesn't hold
   * @param storage - The storage it was looked for in, for the message
   */
  constructor(key: string, storage: string = 'storage') {
    super(`Key "${key}" not found in ${storage}`);
    this.name = 'KeyNotFoundError';
    this.key = key;
  }
}

/**
 * Whether an error says that a key isn't stored, rather than that the
 * storage failed. It goes by the error's name, so it also recognizes the
 * error of another copy of Artemis, of another realm (an iframe, a test
 * runner) or of a custom adapter.
 *
 * @param error - What a storage operation rejected with
 * @returns Whether the key is simply missing
 *
 * @example
 * try {
 *   settings = await space.get('settings');
 * } catch (error) {
 *   if (!isKeyNotFoundError(error)) {
 *     throw error; // the storage failed: don't overwrite what it may hold
 *   }
 *
 *   settings = DEFAULT_SETTINGS;
 * }
 */
export const isKeyNotFoundError = (error: unknown): error is Error => {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'KeyNotFoundError';
};

/**
 * Whether a value is a plain object: one made by `{}`, `Object.create(null)`
 * or `JSON.parse()`, the only kind `update()` merges into and the RemoteStorage
 * adapter sends as it is. It counts a plain object from another realm (an
 * iframe, a worker's message, a test runner) too: its prototype is that
 * realm's `Object.prototype`, not this one's, but like any plain object's it
 * is the last link of its prototype chain.
 *
 * @param value - The value to check
 * @returns Whether it is a plain object
 */
export const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value) as object | null;

  return prototype === null || Object.getPrototypeOf(prototype) === null;
};

/**
 * A version split into its release part and its prerelease tag:
 * `'1.0.0-beta.2+build.5'` is `['1.0.0', 'beta.2']`. Build metadata (after
 * `+`) never counts.
 */
const splitVersion = (version: string): [string, string | null] => {
  const [withoutBuild] = version.split('+');
  const dash = withoutBuild.indexOf('-');

  if (dash === -1) {
    return [withoutBuild, null];
  }

  return [withoutBuild.slice(0, dash), withoutBuild.slice(dash + 1)];
};

/**
 * Compare two prerelease tags the way semantic versioning orders them: a
 * release (no tag) comes after any of its prereleases, numeric identifiers
 * compare as numbers and come before alphanumeric ones, and a longer tag
 * comes after a shorter one it starts with (`beta` < `beta.1` < `beta.2` <
 * `rc.1`).
 */
const comparePrereleases = (first: string | null, second: string | null): number => {
  if (first === second) {
    return 0;
  }

  if (first === null) {
    return 1;
  }

  if (second === null) {
    return -1;
  }

  const firstIdentifiers = first.split('.');
  const secondIdentifiers = second.split('.');

  for (let index = 0; index < Math.max(firstIdentifiers.length, secondIdentifiers.length); index++) {
    const firstIdentifier = firstIdentifiers[index];
    const secondIdentifier = secondIdentifiers[index];

    if (firstIdentifier === undefined) {
      return -1;
    }

    if (secondIdentifier === undefined) {
      return 1;
    }

    const firstIsNumber = /^\d+$/.test(firstIdentifier);
    const secondIsNumber = /^\d+$/.test(secondIdentifier);

    if (firstIsNumber && secondIsNumber) {
      const difference = Number(firstIdentifier) - Number(secondIdentifier);

      if (difference !== 0) {
        return Math.sign(difference);
      }

      continue;
    }

    if (firstIsNumber !== secondIsNumber) {
      return firstIsNumber ? -1 : 1;
    }

    if (firstIdentifier !== secondIdentifier) {
      return firstIdentifier < secondIdentifier ? -1 : 1;
    }
  }

  return 0;
};

/**
 * Convert a version string to a numeric value for comparison.
 * Supports up to 3 segments (e.g. "1.0.0"), each in the range 0-9999;
 * additional segments are ignored and segments above 9999 overflow into
 * the next group, breaking ordering. The result must also stay within
 * Number.MAX_SAFE_INTEGER, which the maximum supported version
 * ("9999.9999.9999") already exceeds, so in practice the first segment
 * cannot be larger than 9007 for comparisons to remain reliable.
 *
 * A prerelease tag or build metadata (`1.0.0-beta.1`, `1.0.0+build.5`)
 * doesn't count: the number is the release's. Use `compareVersions()` to
 * order a prerelease before its release.
 *
 * @param version - Version string (e.g., "1.0.0", "10.2.15")
 * @returns Numeric version for comparison
 */
export const versionToNumber = (version: string): number => {
  const [release] = splitVersion(version);

  if (release === '') {
    return 0;
  }

  const segments = release.split('.');
  let result = 0;
  const multipliers = [1000000000000, 100000000, 10000]; // 10000^3, 10000^2, 10000^1: up to 3 segments

  if (segments.length > multipliers.length) {
    console.warn(`versionToNumber: version "${version}" has more than ${multipliers.length} segments; extra segments will be ignored.`);
  }

  for (let i = 0; i < Math.min(segments.length, multipliers.length); i++) {
    const segment = parseInt(segments[i], 10) || 0;

    if (segment > 9999) {
      console.warn(`versionToNumber: segment "${segments[i]}" in version "${version}" exceeds the maximum supported value of 9999 and may break version ordering.`);
    }

    result += segment * multipliers[i];
  }

  if (!Number.isSafeInteger(result)) {
    console.warn(`versionToNumber: version "${version}" produces a value beyond Number.MAX_SAFE_INTEGER and may not compare correctly.`);
  }

  return result;
};

/**
 * Compare two version strings. Releases compare by their numbers (see
 * `versionToNumber()`), and a prerelease comes before its release, ordered
 * the way semantic versioning orders tags: `1.0.0-beta.1` < `1.0.0-beta.2`
 * < `1.0.0-rc.1` < `1.0.0`. Build metadata (`+build.5`) is ignored.
 *
 * @param v1 - First version string
 * @param v2 - Second version string
 * @returns -1 if v1 < v2, 0 if v1 === v2, 1 if v1 > v2
 *
 * @example
 * ['1.10.0', '1.2.0', '1.2.0-beta.1'].sort(compareVersions);
 * // ['1.2.0-beta.1', '1.2.0', '1.10.0']
 */
export const compareVersions = (v1: string, v2: string): number => {
  const n1 = versionToNumber(v1);
  const n2 = versionToNumber(v2);

  if (n1 < n2) {
    return -1;
  }

  if (n1 > n2) {
    return 1;
  }

  return comparePrereleases(splitVersion(v1)[1], splitVersion(v2)[1]);
};

/**
 * The upgrades that bring data stored at one version to another, in the
 * order they run. Upgrades are registered under `old::new` (the versions'
 * numbers, see `versionToNumber()`); every one that starts at or after the
 * stored version and ends at or before the target runs, even when none
 * starts exactly at the stored version (no upgrade was needed for the
 * versions in between).
 *
 * @param upgrades - The registered upgrades, keyed `old::new`
 * @param from - The number of the version the data is stored at
 * @param to - The number of the version to bring it to
 * @returns The keys of the upgrades to run, in order
 */
export const upgradesBetween = (upgrades: Record<string, unknown>, from: number, to: number): string[] => {
  return Object.keys(upgrades)
    .map((key) => {
      const [old, next] = key.split('::').map(Number);

      return { key, old, next };
    })
    .filter(({ old, next }) => old >= from && old < next && next <= to)
    .sort((first, second) => first.old - second.old || first.next - second.next)
    .map(({ key }) => key);
};

/**
 * Construct an empty container that preserves the original's subclass when
 * possible. Falls back to the built-in if the subclass constructor needs
 * arguments we don't have.
 */
const cloneCollection = <T extends Map<unknown, unknown> | Set<unknown>>(value: T, fallback: () => T): T => {
  const Constructor = (value as object).constructor as new () => T;

  try {
    return new Constructor();
  } catch {
    return fallback();
  }
};

/**
 * Clone a value to isolate it from later mutation by the caller.
 *
 * Best-effort: `structuredClone` is preferred when available, with manual
 * fallbacks for Date / RegExp / Map / Set / arrays / plain objects.
 * Custom class instances (anything whose prototype is not `Object.prototype`
 * or `null`) are returned **by reference** — preserving methods/identity
 * matters more than isolating mutation, and there is no general way to
 * reconstruct an arbitrary class instance.
 *
 * @param value - Value to clone
 * @returns Cloned value, or the same reference for class instances
 */
export const cloneValue = <T>(value: T): T => {
  if (value === null || typeof value !== 'object') {
    return value;
  }

  // Custom class instances pass through by reference. structuredClone would
  // happily clone them but strip the prototype, breaking methods. Returning
  // the original reference preserves identity and behavior; isolating
  // mutation of class state is the caller's responsibility.
  if (
    !Array.isArray(value)
    && !(value instanceof Date)
    && !(value instanceof RegExp)
    && !(value instanceof Map)
    && !(value instanceof Set)
  ) {
    const prototype = Object.getPrototypeOf(value);

    if (prototype !== Object.prototype && prototype !== null) {
      return value;
    }
  }

  if (typeof globalThis.structuredClone === 'function') {
    try {
      return globalThis.structuredClone(value);
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== 'DataCloneError') {
        throw error;
      }
    }
  }

  if (Array.isArray(value)) {
    return value.map((item) => cloneValue(item)) as T;
  }

  if (value instanceof Date) {
    return new Date(value.getTime()) as T;
  }

  if (value instanceof RegExp) {
    return new RegExp(value.source, value.flags) as T;
  }

  if (value instanceof Map) {
    const cloned = cloneCollection(value, () => new Map<unknown, unknown>());

    value.forEach((mapValue, mapKey) => {
      cloned.set(cloneValue(mapKey), cloneValue(mapValue));
    });

    return cloned as T;
  }

  if (value instanceof Set) {
    const cloned = cloneCollection(value, () => new Set<unknown>());

    value.forEach((setValue) => {
      cloned.add(cloneValue(setValue));
    });

    return cloned as T;
  }

  const cloned: Record<string, unknown> = {};

  for (const key of Object.keys(value as object)) {
    cloned[key] = cloneValue((value as Record<string, unknown>)[key]);
  }

  return cloned as T;
};

/**
 * Normalize a URL by ensuring proper slash handling
 *
 * @param base - Base URL
 * @param path - Path to append
 * @returns Normalized URL
 */
export const normalizeUrl = (base: string, path: string): string => {
  const normalizedBase = base.endsWith('/') ? base.slice(0, -1) : base;
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${normalizedBase}${normalizedPath}`;
};
