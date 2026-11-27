import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';

import { Debug, DebugLevel } from '../src';

// Other test files set levels too: each test starts from the page's default.
beforeEach(() => {
  Debug.reset();
});

afterEach(() => {
  Debug.reset();
});

/** Run `body` with console[method] silenced and recorded. */
const recording = (method: 'warn' | 'error', body: (calls: unknown[][]) => void): void => {
  const calls: unknown[][] = [];

  const spy = spyOn(console, method).mockImplementation((...args: unknown[]) => {
    calls.push(args);
  });

  try {
    body(calls);
  } finally {
    spy.mockRestore();
  }
};

describe('Debug levels', () => {
  test('levelChosen tells a level set to NONE from the default', () => {
    expect(Debug.currentLevel).toBe(DebugLevel.NONE);
    expect(Debug.levelChosen).toBe(false);

    Debug.setLevel(DebugLevel.NONE);
    expect(Debug.levelChosen).toBe(true);

    Debug.reset();
    expect(Debug.levelChosen).toBe(false);
  });

  test('setLevel() refuses what isn\'t a level, like level() does', () => {
    recording('warn', (warnings) => {
      Debug.setLevel(DebugLevel.INFO);
      Debug.setLevel(9 as DebugLevel);

      expect(Debug.currentLevel).toBe(DebugLevel.INFO);
      expect(warnings).toHaveLength(1);
    });
  });

  test('onLevelSet() hears every level set, with the previous one, until it stops', () => {
    const heard: Array<[DebugLevel, DebugLevel]> = [];

    const stop = Debug.onLevelSet((level, previous) => {
      heard.push([level, previous]);
    });

    Debug.level(DebugLevel.WARNING);
    Debug.setLevel(DebugLevel.WARNING);
    stop();
    Debug.setLevel(DebugLevel.DEBUG);

    expect(heard).toEqual([[DebugLevel.WARNING, DebugLevel.NONE], [DebugLevel.WARNING, DebugLevel.WARNING]]);
  });

  test('a listener that throws doesn\'t keep the others from hearing', () => {
    const heard: DebugLevel[] = [];

    const stopFirst = Debug.onLevelSet(() => {
      throw new Error('listener failed');
    });

    const stopSecond = Debug.onLevelSet((level) => {
      heard.push(level);
    });

    recording('error', (errors) => {
      Debug.setLevel(DebugLevel.ERROR);

      expect(errors).toHaveLength(1);
    });

    stopFirst();
    stopSecond();
    expect(heard).toEqual([DebugLevel.ERROR]);
  });
});

describe('Debug.warnOnce()', () => {
  test('shows each warning once', () => {
    Debug.setLevel(DebugLevel.WARNING);

    recording('warn', (warnings) => {
      Debug.warnOnce('legacy', 'legacy is deprecated');
      Debug.warnOnce('legacy', 'legacy is deprecated');
      Debug.warnOnce('other', 'other is deprecated');

      expect(warnings).toEqual([['legacy is deprecated'], ['other is deprecated']]);
    });
  });

  test('a warning the level hides still shows once the level allows it', () => {
    recording('warn', (warnings) => {
      Debug.warnOnce('legacy', 'legacy is deprecated');
      Debug.setLevel(DebugLevel.WARNING);
      Debug.warnOnce('legacy', 'legacy is deprecated');

      expect(warnings).toEqual([['legacy is deprecated']]);
    });
  });
});

describe('Debug copies', () => {
  test('the methods work passed around, without Debug as `this`', () => {
    const { error } = Debug;
    Debug.setLevel(DebugLevel.ERROR);

    recording('error', (errors) => {
      error('detached');

      expect(errors).toEqual([['detached']]);
    });
  });

  test('another copy of Artemis on the page shares the level, the listeners and the warnings', async () => {
    const { Debug: OtherDebug } = await import('../src/Debug.ts?copy') as typeof import('../src/Debug');

    expect(OtherDebug).not.toBe(Debug);

    const heard: DebugLevel[] = [];

    const stop = Debug.onLevelSet((level) => {
      heard.push(level);
    });

    OtherDebug.setLevel(DebugLevel.WARNING);
    expect(Debug.currentLevel).toBe(DebugLevel.WARNING);
    expect(Debug.levelChosen).toBe(true);
    expect(heard).toEqual([DebugLevel.WARNING]);
    stop();

    recording('warn', (warnings) => {
      Debug.warnOnce('shared', 'once');
      OtherDebug.warnOnce('shared', 'once');

      expect(warnings).toHaveLength(1);
    });
  });
});

describe('Debug compatibility', () => {
  test('code that patched the _level field still notices every level set', () => {
    const holder = Debug as unknown as { _level: DebugLevel };
    const descriptor = Object.getOwnPropertyDescriptor(Debug, '_level') as PropertyDescriptor;
    const seen: DebugLevel[] = [];
    let level = descriptor.value as DebugLevel;

    // What Monogatari 3.0.0-alpha.1 does to tell a chosen level from the default.
    Object.defineProperty(Debug, '_level', {
      configurable: true,
      get: () => level,
      set: (value: DebugLevel) => {
        level = value;
        seen.push(value);
      },
    });

    try {
      Debug.setLevel(DebugLevel.NONE);
      Debug.level(DebugLevel.INFO);

      expect(seen).toEqual([DebugLevel.NONE, DebugLevel.INFO]);
      expect(holder._level).toBe(DebugLevel.INFO);
    } finally {
      Object.defineProperty(Debug, '_level', descriptor);
    }
  });
});
