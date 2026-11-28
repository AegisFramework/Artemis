/**
 * ==============================
 * Debug
 * ==============================
 */

/** The global symbol the shared debug state lives under. */
const SHARED_STATE_KEY = Symbol.for('@aegis-framework/artemis/debug');

/**
 * Debug level enum
 */
export enum DebugLevel {
  NONE = 0,
  ERROR = 1,
  WARNING = 2,
  INFO = 3,
  DEBUG = 4,
  ALL = 5,
}

/**
 * What `Debug.onLevelSet()` calls: the level just set, and the one before.
 */
export type DebugLevelListener = (level: DebugLevel, previous: DebugLevel) => void;

/**
 * When `Debug.warnOnce()` shows a warning:
 * - `'at-warning-level'` (the default): while the level is WARNING or above,
 *   like `warning()`;
 * - `'unless-silenced'`: also while no level has been chosen (see
 *   `levelChosen`), so a library's setup warnings reach a developer who never
 *   set one, while a page that chose a level below WARNING stays quiet. One
 *   given while the page still loads, before its own scripts could choose a
 *   level, waits until they ran (`DOMContentLoaded`) or a level is chosen,
 *   whichever comes first;
 * - `'always'`: whatever the level, NONE included: for deprecations, which
 *   must reach the developer.
 */
export type WarnOnceShow = 'at-warning-level' | 'unless-silenced' | 'always';

/**
 * What `Debug.warnOnce()` takes in place of a bare id.
 */
export interface WarnOnceOptions {
  /** What the warning is about; one warning per id. */
  id: string;

  /** When to show it; `'at-warning-level'` by default. */
  show?: WarnOnceShow;
}

/** A warning waiting for the page's scripts or a level, by id. */
interface PendingWarning {
  show: WarnOnceShow;
  args: unknown[];
}

/**
 * What every copy of Artemis on the page shares about the debug level. A
 * page can hold two copies (an app's own bundle and a library's, a debug
 * bundle next to the main one); keeping this under a global symbol makes
 * them agree on the level, on who listens to it and on what was already
 * warned once.
 */
interface DebugState {
  level: DebugLevel;
  chosen: boolean;
  listeners: Set<DebugLevelListener>;
  warned: Set<string>;

  /** `'unless-silenced'` warnings given while the page loaded, by id. */
  pending: Map<string, PendingWarning>;

  /** Whether a copy waits for the page's scripts or a level to decide them. */
  waitingForPage: boolean;
}

/** The page's debug state: the one another copy of Artemis made, or a new one. */
const sharedState = (): DebugState => {
  const holder = globalThis as unknown as Record<symbol, Partial<DebugState> | undefined>;
  const existing = holder[SHARED_STATE_KEY];

  if (existing !== undefined && typeof existing.level === 'number' && existing.listeners instanceof Set && existing.warned instanceof Set) {
    // An older copy of Artemis made it without what later versions keep
    if (!(existing.pending instanceof Map)) {
      existing.pending = new Map();
    }

    if (typeof existing.waitingForPage !== 'boolean') {
      existing.waitingForPage = false;
    }

    return existing as DebugState;
  }

  const state: DebugState = {
    level: DebugLevel.NONE,
    chosen: false,
    listeners: new Set(),
    warned: new Set(),
    pending: new Map(),
    waitingForPage: false,
  };

  holder[SHARED_STATE_KEY] = state;

  return state;
};

const STATE = sharedState();

/** Whether the page is still loading, so its own scripts may not have run yet. */
const pageIsLoading = (): boolean => {
  return typeof document === 'object' && document !== null && document.readyState === 'loading';
};

/** Whether `warnOnce()` shows a warning now, keeps it quiet, or waits. */
const warningVerdict = (show: WarnOnceShow): 'show' | 'quiet' | 'wait' => {
  if (show === 'always') {
    return 'show';
  }

  if (show === 'unless-silenced' && !STATE.chosen) {
    return pageIsLoading() ? 'wait' : 'show';
  }

  return STATE.level >= DebugLevel.WARNING ? 'show' : 'quiet';
};

/** Whether a value is one of the DebugLevel values. */
const isDebugLevel = (level: unknown): level is DebugLevel => {
  return typeof level === 'number' && Number.isInteger(level) && level >= DebugLevel.NONE && level <= DebugLevel.ALL;
};

/**
 * This class acts as a proxy for the console. It shares the same methods as the
 * web console but they are conditioned to a debug level.
 *
 * The level is shared by every copy of Artemis on the page, and the methods
 * don't depend on `this`, so they can be passed around:
 * `promise.catch(Debug.error)`.
 */
export class Debug {
  /**
   * The level, mirrored for code written against versions that kept it in
   * this field (and patched it to notice when the level was set). Every
   * level set is written to it. Use `currentLevel`, `levelChosen` and
   * `onLevelSet()` instead.
   */
  private static _level: DebugLevel = STATE.level;

  /**
   * Get the current debug level
   */
  static get currentLevel(): DebugLevel {
    return STATE.level;
  }

  /**
   * Whether a level was set since the page loaded (with `level()` or
   * `setLevel()`, by any copy of Artemis), even to `NONE`. Tells a page
   * that chose to keep the console quiet from one that never chose, since
   * `NONE` is also the default.
   */
  static get levelChosen(): boolean {
    return STATE.chosen;
  }

  /**
   * Set or get the log level
   *
   * @param level - The debug level to use
   * @returns The current debug level
   */
  static level(level?: DebugLevel): DebugLevel {
    if (typeof level !== 'undefined') {
      Debug.setLevel(level);
    }

    return STATE.level;
  }

  /**
   * Set the debug level. A value that isn't a DebugLevel is refused with a
   * console warning, and the level stays as it was.
   *
   * @param level - The debug level to set
   */
  static setLevel(level: DebugLevel): void {
    if (!isDebugLevel(level)) {
      console.warn(`Invalid debug level: ${level}. Expected an integer between ${DebugLevel.NONE} and ${DebugLevel.ALL}.`);
      return;
    }

    const previous = STATE.level;

    STATE.level = level;
    STATE.chosen = true;
    Debug._level = level;

    for (const listener of [...STATE.listeners]) {
      try {
        listener(level, previous);
      } catch (error) {
        console.error(error);
      }
    }
  }

  /**
   * Call `callback` every time a level is set, with the new level and the
   * one before: also when it's the level it already was, which is when a
   * level is chosen (see `levelChosen`). Compare the two to act on changes
   * only.
   *
   * @param callback - Receives the level set and the previous one
   * @returns A function that stops listening
   *
   * @example
   * Debug.onLevelSet((level, previous) => {
   *   if (level !== previous) {
   *     overlay.hidden = level < DebugLevel.DEBUG;
   *   }
   * });
   */
  static onLevelSet(callback: DebugLevelListener): () => void {
    STATE.listeners.add(callback);

    return () => {
      STATE.listeners.delete(callback);
    };
  }

  /**
   * Put the debug level back as it is when the page loads (`NONE`, not
   * chosen), and forget what `warnOnce()` already warned about. For tests.
   * Listeners stay, and aren't called.
   */
  static reset(): void {
    STATE.level = DebugLevel.NONE;
    STATE.chosen = false;
    STATE.warned.clear();
    STATE.pending.clear();
    STATE.waitingForPage = false;
    Debug._level = DebugLevel.NONE;
  }

  /**
   * Check if a specific level is enabled
   *
   * @param level - The level to check
   */
  static isEnabled(level: DebugLevel): boolean {
    return STATE.level >= level;
  }

  /**
   * Show a warning once for the page: later calls with the same id show
   * nothing, in any copy of Artemis. For deprecations and setup problems
   * that would otherwise repeat on every call. Like `warning()`, it shows
   * only at WARNING or above, unless `show` says otherwise (see
   * `WarnOnceShow`). While the level hides it, it isn't marked as shown, so
   * it still appears on a later call once a level shows warnings.
   *
   * @param id - What the warning is about (one warning per id), or the id
   * with when to show it
   * @param args - Arguments to log
   * @returns Whether this call showed the warning
   *
   * @example
   * Debug.warnOnce('options.legacyName', 'The legacyName option is deprecated: use name.');
   *
   * // A setup problem a developer should see without setting a level first
   * Debug.warnOnce({ id: 'csp:img', show: 'unless-silenced' }, 'Images are blocked by the page\'s Content Security Policy.');
   *
   * // A deprecation, shown even at NONE
   * Debug.warnOnce({ id: 'legacyHelper()', show: 'always' }, 'legacyHelper() is deprecated: use helper().');
   */
  static warnOnce(id: string | WarnOnceOptions, ...args: unknown[]): boolean {
    const { id: warningId, show = 'at-warning-level' } = typeof id === 'string' ? { id } : id;

    if (STATE.warned.has(warningId)) {
      return false;
    }

    const verdict = warningVerdict(show);

    if (verdict === 'wait') {
      STATE.pending.set(warningId, { show, args });
      Debug.waitForPage();

      return false;
    }

    if (verdict === 'quiet') {
      return false;
    }

    STATE.warned.add(warningId);
    STATE.pending.delete(warningId);
    console.warn(...args);

    return true;
  }

  /**
   * Decide the waiting warnings once the page's scripts ran or a level is
   * chosen, whichever comes first.
   */
  private static waitForPage(): void {
    if (STATE.waitingForPage) {
      return;
    }

    STATE.waitingForPage = true;

    const decide = (): void => {
      stopFollowingLevel();
      document.removeEventListener('DOMContentLoaded', decide);

      if (!STATE.waitingForPage) {
        return;
      }

      STATE.waitingForPage = false;

      const pending = [...STATE.pending];

      STATE.pending.clear();

      for (const [id, { show, args }] of pending) {
        Debug.warnOnce({ id, show }, ...args);
      }
    };

    const stopFollowingLevel = Debug.onLevelSet(decide);

    document.addEventListener('DOMContentLoaded', decide, { once: true });
  }

  /**
   * Log the given elements.
   * Logs will only be made if the level is set to DEBUG or above
   *
   * @param args - Arguments to log
   */
  static log(...args: unknown[]): void {
    if (STATE.level >= DebugLevel.DEBUG) {
      console.log(...args);
    }
  }

  /**
   * Show a debugging log
   * Logs will only be made if the level is set DEBUG or above
   *
   * @param args - Arguments to log
   */
  static debug(...args: unknown[]): void {
    if (STATE.level >= DebugLevel.DEBUG) {
      console.debug(...args);
    }
  }

  /**
   * Show an info log
   * Logs will only be made if the level is set to INFO or above
   *
   * @param args - Arguments to log
   */
  static info(...args: unknown[]): void {
    if (STATE.level >= DebugLevel.INFO) {
      console.info(...args);
    }
  }

  /**
   * Show an error log
   * Logs will only be made if the level is set to ERROR or above
   *
   * @param args - Arguments to log
   */
  static error(...args: unknown[]): void {
    if (STATE.level >= DebugLevel.ERROR) {
      console.error(...args);
    }
  }

  /**
   * Show a warning log
   * Logs will only be made if the level is set to WARNING or above
   *
   * @param args - Arguments to log
   */
  static warning(...args: unknown[]): void {
    if (STATE.level >= DebugLevel.WARNING) {
      console.warn(...args);
    }
  }

  /**
   * Alias for warning()
   *
   * @param args - Arguments to log
   */
  static warn(...args: unknown[]): void {
    Debug.warning(...args);
  }

  /**
   * Show data as a table
   * Table will only be made if the level is set to DEBUG or above
   *
   * @param data - Data to display as table
   * @param columns - Optional column names to include
   */
  static table(data: unknown, columns?: string[]): void {
    if (STATE.level >= DebugLevel.DEBUG) {
      console.table(data, columns);
    }
  }

  /**
   * Start an indented group
   *
   * @param args - Group label arguments
   */
  static group(...args: unknown[]): void {
    if (STATE.level >= DebugLevel.DEBUG) {
      console.group(...args);
    }
  }

  /**
   * Start an indented group collapsed by default
   *
   * @param args - Group label arguments
   */
  static groupCollapsed(...args: unknown[]): void {
    if (STATE.level >= DebugLevel.DEBUG) {
      console.groupCollapsed(...args);
    }
  }

  /**
   * End a previously started group
   */
  static groupEnd(): void {
    if (STATE.level >= DebugLevel.DEBUG) {
      console.groupEnd();
    }
  }

  /**
   * Start a timer
   * The timer will only start if the level is set to DEBUG or above
   *
   * @param label - Timer label
   */
  static time(label?: string): void {
    if (STATE.level >= DebugLevel.DEBUG) {
      console.time(label);
    }
  }

  /**
   * Log the time a timer has been running for
   * The time will only be logged if the level is set to DEBUG or above
   *
   * @param label - Timer label
   * @param args - Additional arguments to log
   */
  static timeLog(label?: string, ...args: unknown[]): void {
    if (STATE.level >= DebugLevel.DEBUG) {
      console.timeLog(label, ...args);
    }
  }

  /**
   * End a timer
   * The timer will only be available if the level is set to DEBUG or above
   *
   * @param label - Timer label
   */
  static timeEnd(label?: string): void {
    if (STATE.level >= DebugLevel.DEBUG) {
      console.timeEnd(label);
    }
  }

  /**
   * Show the stack trace
   * The stack trace will only be available if the level is set to DEBUG or above
   *
   * @param args - Arguments to log with trace
   */
  static trace(...args: unknown[]): void {
    if (STATE.level >= DebugLevel.DEBUG) {
      console.trace(...args);
    }
  }

  /**
   * Log a message if a condition is false
   * Only logs if the level is set to ERROR or above
   *
   * @param condition - Condition to check
   * @param args - Arguments to log if condition is false
   */
  static assert(condition: boolean, ...args: unknown[]): void {
    if (STATE.level >= DebugLevel.ERROR) {
      console.assert(condition, ...args);
    }
  }

  /**
   * Clear the console
   * Only clears if the level is set to DEBUG or above
   */
  static clear(): void {
    if (STATE.level >= DebugLevel.DEBUG) {
      console.clear();
    }
  }

  /**
   * Increment a counter with the given label
   * Only counts if the level is set to DEBUG or above
   *
   * @param label - Counter label
   */
  static count(label?: string): void {
    if (STATE.level >= DebugLevel.DEBUG) {
      console.count(label);
    }
  }

  /**
   * Reset a counter with the given label
   * Only resets if the level is set to DEBUG or above
   *
   * @param label - Counter label
   */
  static countReset(label?: string): void {
    if (STATE.level >= DebugLevel.DEBUG) {
      console.countReset(label);
    }
  }

  /**
   * Display an interactive listing of the properties of an object
   * Only displays if the level is set to DEBUG or above
   *
   * @param data - Object to display
   */
  static dir(data: unknown): void {
    if (STATE.level >= DebugLevel.DEBUG) {
      console.dir(data);
    }
  }

  /**
   * Display XML/HTML element representation
   * Only displays if the level is set to DEBUG or above
   *
   * @param data - Element to display
   */
  static dirxml(data: unknown): void {
    if (STATE.level >= DebugLevel.DEBUG) {
      console.dirxml(data);
    }
  }

  /**
   * Safely stringify a value for %o/%O/%j substitutions. JSON.stringify
   * throws on circular references and BigInt values; a debug formatter
   * must never throw, so fall back to String() in those cases.
   */
  private static safeStringify(value: unknown): string {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }

  /**
   * Create a formatted string with substitution values
   *
   * @param format - Format string
   * @param args - Substitution values
   */
  static format(format: string, ...args: unknown[]): string {
    let result = format;
    let argIndex = 0;

    result = result.replace(/%[sdioOcj%]/g, (match) => {
      if (match === '%%') {
        return '%';
      }

      if (argIndex >= args.length) {
        return match;
      }

      const arg = args[argIndex++];

      switch (match) {
        case '%s': return String(arg);
        case '%d':
        case '%i': return String(parseInt(String(arg), 10));
        case '%o':
        case '%O': return Debug.safeStringify(arg);
        case '%c': return ''; // CSS styling not supported in string format
        case '%j': return Debug.safeStringify(arg);
        default: return match;
      }
    });

    return result;
  }
}
