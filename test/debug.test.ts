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

describe('Debug.warnOnce() show', () => {
  /** Run `body` as if the page were still loading, before its own scripts ran. */
  const whileLoading = (body: () => void): void => {
    const descriptor = Object.getOwnPropertyDescriptor(document, 'readyState');

    Object.defineProperty(document, 'readyState', { configurable: true, get: () => 'loading' });

    try {
      body();
    } finally {
      if (descriptor === undefined) {
        delete (document as unknown as Record<string, unknown>).readyState;
      } else {
        Object.defineProperty(document, 'readyState', descriptor);
      }
    }
  };

  test('says whether the call showed the warning', () => {
    Debug.setLevel(DebugLevel.WARNING);

    recording('warn', () => {
      expect(Debug.warnOnce('legacy', 'once')).toBe(true);
      expect(Debug.warnOnce('legacy', 'once')).toBe(false);
    });
  });

  test('\'always\' shows at NONE, once', () => {
    Debug.setLevel(DebugLevel.NONE);

    recording('warn', (warnings) => {
      Debug.warnOnce({ id: 'deprecated', show: 'always' }, 'helper() is deprecated');
      Debug.warnOnce({ id: 'deprecated', show: 'always' }, 'helper() is deprecated');

      expect(warnings).toEqual([['helper() is deprecated']]);
    });
  });

  test('\'unless-silenced\' shows while no level is chosen', () => {
    recording('warn', (warnings) => {
      expect(Debug.levelChosen).toBe(false);
      expect(Debug.warnOnce({ id: 'setup', show: 'unless-silenced' }, 'the page has no stylesheet')).toBe(true);
      expect(warnings).toEqual([['the page has no stylesheet']]);
    });
  });

  test('\'unless-silenced\' stays quiet under a level chosen below WARNING, and shows once one allows it', () => {
    recording('warn', (warnings) => {
      Debug.setLevel(DebugLevel.ERROR);
      Debug.warnOnce({ id: 'setup', show: 'unless-silenced' }, 'the page has no stylesheet');
      expect(warnings).toEqual([]);

      Debug.setLevel(DebugLevel.WARNING);
      Debug.warnOnce({ id: 'setup', show: 'unless-silenced' }, 'the page has no stylesheet');
      expect(warnings).toEqual([['the page has no stylesheet']]);
    });
  });

  test('\'unless-silenced\' while the page loads waits for its scripts, then shows', () => {
    recording('warn', (warnings) => {
      whileLoading(() => {
        expect(Debug.warnOnce({ id: 'early', show: 'unless-silenced' }, 'an early problem')).toBe(false);
        expect(warnings).toEqual([]);
      });

      document.dispatchEvent(new window.Event('DOMContentLoaded'));

      expect(warnings).toEqual([['an early problem']]);
    });
  });

  test('\'unless-silenced\' while the page loads follows a level chosen meanwhile', () => {
    recording('warn', (warnings) => {
      whileLoading(() => {
        Debug.warnOnce({ id: 'quieted', show: 'unless-silenced' }, 'quieted by the page');
        Debug.warnOnce({ id: 'shown', show: 'unless-silenced' }, 'shown with the page\'s level');
        Debug.setLevel(DebugLevel.NONE);
      });

      expect(warnings).toEqual([]);

      // Not marked as shown: a level that shows warnings brings it back on the next call.
      Debug.setLevel(DebugLevel.WARNING);
      Debug.warnOnce({ id: 'quieted', show: 'unless-silenced' }, 'quieted by the page');
      expect(warnings).toEqual([['quieted by the page']]);
    });
  });

  test('a warning that waited and was decided isn\'t decided again on DOMContentLoaded', () => {
    recording('warn', (warnings) => {
      whileLoading(() => {
        Debug.warnOnce({ id: 'early', show: 'unless-silenced' }, 'an early problem');
        Debug.setLevel(DebugLevel.WARNING);
      });

      document.dispatchEvent(new window.Event('DOMContentLoaded'));

      expect(warnings).toEqual([['an early problem']]);
    });
  });

  test('an older copy\'s shared state gains what this version keeps', async () => {
    const key = Symbol.for('@aegis-framework/artemis/debug');
    const holder = globalThis as unknown as Record<symbol, unknown>;
    const current = holder[key];

    // What Artemis 0.7.0 kept on the page
    const older = { level: DebugLevel.NONE, chosen: false, listeners: new Set(), warned: new Set() };
    holder[key] = older;

    try {
      const { Debug: NewerDebug } = await import('../src/Debug.ts?beside-0.7.0') as typeof import('../src/Debug');

      recording('warn', (warnings) => {
        NewerDebug.warnOnce({ id: 'setup', show: 'unless-silenced' }, 'shown');
        expect(warnings).toEqual([['shown']]);
      });

      expect(older.warned.has('setup')).toBe(true);
      expect((older as Record<string, unknown>).pending).toBeInstanceOf(Map);
    } finally {
      holder[key] = current;
    }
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
