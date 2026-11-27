/**
 * ==============================
 * Util
 * ==============================
 */

/** Any function, synchronous or asynchronous, returning a T. */
export type Callable<T = unknown> = (...args: any[]) => T | Promise<T>;

/**
 * A function made by `Util.debounce()`: calling it schedules the call, and it
 * can drop or hurry a call it scheduled.
 */
export interface DebouncedFunction<T extends (...args: any[]) => unknown> {
  (...args: Parameters<T>): void;

  /**
   * Drop the scheduled call, if there is one: for a component going away,
   * whose callback must not run on what's left of it.
   */
  cancel(): void;

  /** Make the scheduled call now instead of waiting, if there is one. */
  flush(): void;

  /** Whether a call is scheduled. */
  readonly pending: boolean;
}

/** General utilities: UUIDs, debouncing and throttling, and calling a function as async. */
export class Util {
  /**
   * Calls a function and ensures it returns a Promise.
   *
   * @param callable - The function to run
   * @param context - The `this` context
   * @param args - Arguments to pass
   */
  static async callAsync<T = unknown>(callable: Callable<T>, context: unknown, ...args: unknown[]): Promise<T> {
    return callable.apply(context, args);
  }

  /**
   * Generates a UUID v4.
   */
  static uuid(): string {
    if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
      return crypto.randomUUID();
    }

    // Fallback using crypto.getRandomValues
    if (typeof crypto !== 'undefined' && 'getRandomValues' in crypto) {
      return '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) => {
        const num = parseInt(c, 10);
        const random = crypto.getRandomValues(new Uint8Array(1))[0];
        const shifted = 15 >> Math.floor(num / 4);
        return (num ^ (random & shifted)).toString(16);
      });
    }

    // Insecure Fallback, pretty sure no current browser should need this
    const generate = (): string => Math.floor((1 + Math.random()) * 0x10000).toString(16).substring(1);
    return `${generate()}${generate()}-${generate()}-${generate()}-${generate()}-${generate()}${generate()}${generate()}`;
  }

  /**
   * Debounce a function call: the function runs once, `delay` milliseconds
   * after the last of a burst of calls, with that call's arguments. The
   * returned function can also `cancel()` the scheduled call, `flush()` it
   * now, and tell whether one is `pending`.
   *
   * @param fn - Function to debounce
   * @param delay - Delay in milliseconds
   *
   * @example
   * const save = Util.debounce((text: string) => draft.set('text', text), 500);
   *
   * editor.addEventListener('input', () => save(editor.value));
   * window.addEventListener('pagehide', () => save.flush());
   */
  static debounce<T extends (...args: any[]) => unknown>(fn: T, delay: number): DebouncedFunction<T> {
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    let pendingArguments: Parameters<T> | null = null;

    const run = (): void => {
      const args = pendingArguments as Parameters<T>;

      timeoutId = null;
      pendingArguments = null;
      fn(...args);
    };

    const debounced = (...args: Parameters<T>): void => {
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
      }

      pendingArguments = args;
      timeoutId = setTimeout(run, delay);
    };

    return Object.defineProperties(debounced, {
      cancel: {
        value: (): void => {
          if (timeoutId !== null) {
            clearTimeout(timeoutId);
          }

          timeoutId = null;
          pendingArguments = null;
        },
      },
      flush: {
        value: (): void => {
          if (timeoutId !== null) {
            clearTimeout(timeoutId);
            run();
          }
        },
      },
      pending: {
        get: (): boolean => timeoutId !== null,
      },
    }) as DebouncedFunction<T>;
  }

  /**
   * Throttle a function call.
   *
   * @param fn - Function to throttle
   * @param limit - Minimum time between calls in milliseconds
   */
  static throttle<T extends (...args: any[]) => unknown>(fn: T, limit: number): (...args: Parameters<T>) => void {
    let inThrottle = false;

    return (...args: Parameters<T>): void => {
      if (!inThrottle) {
        fn(...args);
        inThrottle = true;

        setTimeout(() => {
          inThrottle = false;
        }, limit);
      }
    };
  }
}
