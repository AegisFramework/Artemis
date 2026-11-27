import { describe, expect, test } from 'bun:test';

import { Platform } from '../src';
import { cleanUpAfterEach, CLEANUPS, withGlobal } from './helpers';

cleanUpAfterEach();

/** A media query whose match the test switches, the way a setting changes. */
class FakeMediaQuery {
  matches = false;
  readonly listeners = new Set<(event: { matches: boolean }) => void>();

  constructor(readonly media: string, readonly modern: boolean) {}

  addEventListener(_type: 'change', listener: (event: { matches: boolean }) => void): void {
    this.listeners.add(listener);
  }

  removeEventListener(_type: 'change', listener: (event: { matches: boolean }) => void): void {
    this.listeners.delete(listener);
  }

  addListener(listener: (event: { matches: boolean }) => void): void {
    this.listeners.add(listener);
  }

  removeListener(listener: (event: { matches: boolean }) => void): void {
    this.listeners.delete(listener);
  }

  change(matches: boolean): void {
    this.matches = matches;

    for (const listener of this.listeners) {
      listener({ matches });
    }
  }
}

/** Give the window fake media queries, and return them by query. */
const fakeMedia = (modern: boolean = true): Map<string, FakeMediaQuery> => {
  const queries = new Map<string, FakeMediaQuery>();

  const matchMedia = (query: string): FakeMediaQuery => {
    if (!queries.has(query)) {
      const media = new FakeMediaQuery(query, modern);

      if (!modern) {
        // Safari before 14: no addEventListener on media queries.
        Object.defineProperty(media, 'addEventListener', { value: undefined });
      }

      queries.set(query, media);
    }

    return queries.get(query) as FakeMediaQuery;
  };

  const testWindow = Object.create(globalThis.window) as Window;
  Object.defineProperty(testWindow, 'matchMedia', { value: matchMedia });
  CLEANUPS.push(withGlobal('window', testWindow));

  return queries;
};

describe('Platform preference changes', () => {
  test('onReducedMotionChange() reports every change until it is stopped', () => {
    const queries = fakeMedia();
    const changes: boolean[] = [];

    const stop = Platform.onReducedMotionChange((reduced) => {
      changes.push(reduced);
    });

    const media = queries.get('(prefers-reduced-motion: reduce)') as FakeMediaQuery;
    media.change(true);
    media.change(false);
    stop();
    media.change(true);

    expect(changes).toEqual([true, false]);
    expect(media.listeners.size).toBe(0);
  });

  test('onDarkModeChange() and onOrientationChange() report theirs', () => {
    const queries = fakeMedia();
    const changes: unknown[] = [];

    Platform.onDarkModeChange((dark) => {
      changes.push(dark);
    });

    Platform.onOrientationChange((orientation) => {
      changes.push(orientation);
    });

    queries.get('(prefers-color-scheme: dark)')?.change(true);
    queries.get('(orientation: portrait)')?.change(true);
    queries.get('(orientation: portrait)')?.change(false);

    expect(changes).toEqual([true, 'portrait', 'landscape']);
  });

  test('works where media queries only have addListener()', () => {
    const queries = fakeMedia(false);
    const changes: boolean[] = [];

    const stop = Platform.onReducedMotionChange((reduced) => {
      changes.push(reduced);
    });

    queries.get('(prefers-reduced-motion: reduce)')?.change(true);
    stop();

    expect(changes).toEqual([true]);
    expect(queries.get('(prefers-reduced-motion: reduce)')?.listeners.size).toBe(0);
  });
});
