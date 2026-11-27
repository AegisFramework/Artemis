import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { Focus } from '../src';

afterEach(() => {
  Focus.releaseAllTraps();
  Focus.stopTrackingInput();
  document.body.innerHTML = '';
});

/** Put markup on the page. */
const page = (markup: string): void => {
  document.body.innerHTML = markup;
};

const element = (selector: string): HTMLElement => document.querySelector(selector) as HTMLElement;

const pressKey = (key: string, options: KeyboardEventInit = {}, target: EventTarget = document.activeElement ?? document): KeyboardEvent => {
  const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options });

  target.dispatchEvent(event);

  return event;
};

const pressPointer = (target: HTMLElement): void => {
  target.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
  target.focus();
  target.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
};

describe('Focus.trap()', () => {
  test('moves the focus in, wraps Tab and Shift+Tab, and gives the focus back', () => {
    page('<button id="opener">Open</button><div id="dialog"><button id="first">One</button><button id="last">Two</button></div>');
    element('#opener').focus();

    const trap = Focus.trap(element('#dialog'));
    trap.activate();

    expect(document.activeElement).toBe(element('#first'));
    expect(trap.active).toBe(true);

    element('#last').focus();
    pressKey('Tab');
    expect(document.activeElement).toBe(element('#first'));

    pressKey('Tab', { shiftKey: true });
    expect(document.activeElement).toBe(element('#last'));

    trap.deactivate();
    expect(document.activeElement).toBe(element('#opener'));
    expect(trap.active).toBe(false);
  });

  test('pulls back focus that leaves the container', () => {
    page('<button id="outside">Outside</button><div id="dialog"><button id="inside">Inside</button></div>');

    Focus.trap(element('#dialog')).activate();
    element('#outside').focus();

    expect(document.activeElement).toBe(element('#inside'));
  });

  test('focuses initialFocus instead of the first focusable element', () => {
    page('<div id="dialog"><button id="first">One</button><button id="safe">Cancel</button></div>');

    Focus.trap(element('#dialog'), { initialFocus: () => element('#safe') }).activate();

    expect(document.activeElement).toBe(element('#safe'));
  });

  test('a container with nothing to tab to takes the focus, until the trap deactivates', () => {
    page('<div id="alert">Saved.</div>');

    const trap = Focus.trap(element('#alert'));
    trap.activate();

    expect(document.activeElement).toBe(element('#alert'));
    expect(element('#alert').getAttribute('tabindex')).toBe('-1');
    expect(pressKey('Tab').defaultPrevented).toBe(true);

    trap.deactivate();
    expect(element('#alert').hasAttribute('tabindex')).toBe(false);
  });

  test('only the newest trap holds the focus, and the one under it takes over when it goes', () => {
    page('<div id="dialog"><button id="dialog-button">Log</button></div><div id="alert"><button id="alert-button">OK</button></div>');

    const dialog = Focus.trap(element('#dialog'));
    const alert = Focus.trap(element('#alert'));

    dialog.activate();
    alert.activate();

    expect(alert.isTopmost()).toBe(true);
    expect(dialog.isTopmost()).toBe(false);

    element('#dialog-button').focus();
    expect(document.activeElement).toBe(element('#alert-button'));

    alert.deactivate();
    expect(dialog.isTopmost()).toBe(true);
    expect(document.activeElement).toBe(element('#dialog-button'));
  });

  test('releaseAllTraps() deactivates every trap', () => {
    page('<div id="first"><button>One</button></div><div id="second"><button>Two</button></div>');

    const first = Focus.trap(element('#first'));
    const second = Focus.trap(element('#second'));

    first.activate();
    second.activate();
    Focus.releaseAllTraps();

    expect(first.active).toBe(false);
    expect(second.active).toBe(false);
  });
});

describe('keyboard focus', () => {
  test('usingKeyboard follows the latest input, and ignores shortcuts with Ctrl, Alt or Meta', () => {
    page('<button id="button">Go</button>');
    Focus.trackInput();

    expect(Focus.usingKeyboard).toBe(false);

    pressKey('c', { ctrlKey: true }, document);
    expect(Focus.usingKeyboard).toBe(false);

    pressKey('Tab', {}, document);
    expect(Focus.usingKeyboard).toBe(true);

    pressPointer(element('#button'));
    expect(Focus.usingKeyboard).toBe(false);
  });

  test('moveTo() shows the focus ring only to someone using the keyboard', () => {
    page('<button id="button">Go</button>');
    Focus.trackInput();

    const focus = spyOn(element('#button'), 'focus');

    Focus.moveTo(element('#button'), { preventScroll: true });
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true, focusVisible: false });

    pressKey('ArrowDown', {}, document);
    Focus.moveTo(element('#button'));
    expect(focus).toHaveBeenLastCalledWith({ focusVisible: true });
  });

  test('controlOwnsKey() leaves typing to text fields, and Space or Enter to controls reached by keyboard', () => {
    page('<input id="name"><button id="button">Go</button><div id="text">Story</div>');
    Focus.trackInput();

    expect(Focus.controlOwnsKey(pressKey(' ', {}, element('#name')))).toBe(true);
    expect(Focus.controlOwnsKey(pressKey('s', {}, element('#name')))).toBe(true);

    element('#button').focus();
    expect(Focus.controlOwnsKey(pressKey(' ', {}, element('#button')))).toBe(true);
    expect(Focus.controlOwnsKey(pressKey('Enter', {}, element('#button')))).toBe(true);
    expect(Focus.controlOwnsKey(pressKey('s', {}, element('#button')))).toBe(false);

    expect(Focus.controlOwnsKey(pressKey(' ', {}, element('#text')))).toBe(false);
  });

  test('controlOwnsKey() leaves Space to the page on a control a click focused', () => {
    page('<button id="button">Back</button>');
    Focus.trackInput();

    pressPointer(element('#button'));

    expect(Focus.controlOwnsKey(pressKey(' ', {}, element('#button')))).toBe(false);
  });
});
