import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { Debug, DebugLevel, Text, Util } from '../src';

afterEach(() => {
  Debug.setLevel(DebugLevel.NONE);
});

describe('Text.capitalize', () => {
  test('capitalizes non-ASCII leading letters', () => {
    expect(Text.capitalize('école française')).toBe('École Française');
  });

  test('capitalizes astral-plane letters without splitting surrogate pairs', () => {
    // '𐐨' (U+10428, Deseret small letter long i) uppercases to '𐐀' (U+10400);
    // charAt(0) would only grab the high surrogate and leave it unchanged
    expect(Text.capitalize('𐐨abc')).toBe('𐐀abc');
  });

  test('still capitalizes ASCII words', () => {
    expect(Text.capitalize('hello world')).toBe('Hello World');
  });

  test('preserves case after the first letter when preserveCase is true', () => {
    expect(Text.capitalize('école FRANÇAISE', { preserveCase: true })).toBe('École FRANÇAISE');
  });

  test('lowercases the rest of each word by default', () => {
    expect(Text.capitalize('hELLO wORLD')).toBe('Hello World');
  });
});

describe('Text.friendly', () => {
  test('strips leading and trailing hyphens', () => {
    expect(Text.friendly('-Hello World--')).toBe('hello-world');
  });

  test('still produces plain slugs', () => {
    expect(Text.friendly('Héllo Wörld')).toBe('hello-world');
  });
});

describe('Text.truncate', () => {
  test('does not split surrogate pairs', () => {
    // 5 emoji = 5 code points but 10 UTF-16 units; slicing by code units
    // used to cut the first emoji in half.
    expect(Text.truncate('🙂🙂🙂🙂🙂', 4)).toBe('🙂...');
  });

  test('returns an empty string for negative maxLength', () => {
    expect(Text.truncate('hello', -1)).toBe('');
  });

  test('truncates plain text with ellipsis', () => {
    expect(Text.truncate('hello world', 8)).toBe('hello...');
  });

  test('returns text that fits unchanged', () => {
    expect(Text.truncate('hello', 5)).toBe('hello');
  });

  test('cuts the ellipsis when maxLength is shorter than the ellipsis', () => {
    expect(Text.truncate('hello', 2)).toBe('..');
  });
});

describe('Debug.format', () => {
  test('does not throw on circular objects', () => {
    const circular: Record<string, unknown> = { name: 'loop' };
    circular.self = circular;

    expect(() => Debug.format('%o', circular)).not.toThrow();
    expect(Debug.format('%o', circular)).toBe(String(circular));
    expect(Debug.format('%O', circular)).toBe(String(circular));
    expect(Debug.format('%j', circular)).toBe(String(circular));
  });

  test('does not throw on BigInt values', () => {
    expect(() => Debug.format('%o', BigInt(10))).not.toThrow();
    expect(Debug.format('%j', BigInt(10))).toBe('10');
  });

  test('still stringifies plain values', () => {
    expect(Debug.format('%o', { a: 1 })).toBe('{"a":1}');
    expect(Debug.format('%j', [1, 2])).toBe('[1,2]');
  });

  test('handles the other substitutions unchanged', () => {
    expect(Debug.format('%s %d %%', 'x', 42)).toBe('x 42 %');
  });
});

describe('Debug.level', () => {
  test('accepts valid enum values', () => {
    expect(Debug.level(DebugLevel.INFO)).toBe(DebugLevel.INFO);
    expect(Debug.currentLevel).toBe(DebugLevel.INFO);
  });

  test('rejects non-integer, negative, out-of-range and NaN values with a warning', () => {
    Debug.setLevel(DebugLevel.INFO);

    const warn = spyOn(console, 'warn').mockImplementation(() => {});

    for (const invalid of [2.5, -1, 6, NaN, Infinity]) {
      expect(Debug.level(invalid as DebugLevel)).toBe(DebugLevel.INFO);
    }

    expect(warn).toHaveBeenCalledTimes(5);
    expect(Debug.currentLevel).toBe(DebugLevel.INFO);

    warn.mockRestore();
  });
});

describe('Util.callAsync', () => {
  test('resolves with the result of a typed callable', async () => {
    await expect(Util.callAsync((value: number) => value * 2, null, 21)).resolves.toBe(42);
  });

  test('rejects when the callable throws synchronously', async () => {
    await expect(Util.callAsync(() => {
      throw new Error('nope');
    }, null)).rejects.toThrow('nope');
  });

  test('rejects when the callable returns a rejected promise', async () => {
    await expect(Util.callAsync(() => Promise.reject(new Error('async nope')), null)).rejects.toThrow('async nope');
  });
});

describe('Util.debounce', () => {
  test('collapses rapid calls into a single delayed invocation', async () => {
    let calls = 0;

    const debounced = Util.debounce((value: number) => {
      calls += value;
    }, 20);

    debounced(1);
    debounced(2);
    debounced(3);
    expect(calls).toBe(0);

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls).toBe(3);
  });

  test('cancel() drops the scheduled call', async () => {
    const calls: number[] = [];

    const debounced = Util.debounce((value: number) => {
      calls.push(value);
    }, 10);

    debounced(1);
    expect(debounced.pending).toBe(true);

    debounced.cancel();
    expect(debounced.pending).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(calls).toEqual([]);
  });

  test('flush() makes the scheduled call now, with the latest arguments, and only once', async () => {
    const calls: number[] = [];

    const debounced = Util.debounce((value: number) => {
      calls.push(value);
    }, 10);

    debounced.flush();
    expect(calls).toEqual([]);

    debounced(1);
    debounced(2);
    debounced.flush();
    expect(calls).toEqual([2]);

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(calls).toEqual([2]);
  });

  test('still schedules new calls after a cancel() or a flush()', async () => {
    const calls: number[] = [];

    const debounced = Util.debounce((value: number) => {
      calls.push(value);
    }, 10);

    debounced(1);
    debounced.cancel();
    debounced(2);

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(calls).toEqual([2]);
  });
});

describe('Util.throttle', () => {
  test('limits invocation frequency', async () => {
    let calls = 0;

    const throttled = Util.throttle(() => {
      calls++;
    }, 20);

    throttled();
    throttled();
    throttled();
    expect(calls).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 50));
    throttled();
    expect(calls).toBe(2);
  });
});
