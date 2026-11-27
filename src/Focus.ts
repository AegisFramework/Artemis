/**
 * ==============================
 * Focus
 * ==============================
 */

/**
 * What Tab reaches inside a focus trap's container.
 */
const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

/**
 * Elements someone types into: every key belongs to them.
 */
const TEXT_ENTRY_SELECTOR = 'input, select, textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="searchbox"], [role="combobox"], [role="spinbutton"], [role="slider"]';

/**
 * Controls that Space or Enter activates natively (or, for an ARIA widget,
 * through its own key handling).
 */
const ACTIVATABLE_SELECTOR = [
  'button',
  'a[href]',
  'area[href]',
  'summary',
  'audio[controls]',
  'video[controls]',
  '[role="button"]',
  '[role="link"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="option"]',
  '[role="treeitem"]',
].join(', ');

/**
 * A focus trap made by `Focus.trap()`.
 */
export interface FocusTrap {
  /** Remember where the focus was, move it into the container and hold it there. */
  activate(): void;

  /** Let the focus go, and give it back to where it was before activate(). */
  deactivate(): void;

  /** Whether the trap is active (between activate() and deactivate()). */
  readonly active: boolean;

  /**
   * Whether this trap is the newest active one: the one that answers Tab
   * and holds the focus. A trap under a newer one (a dialog under an alert)
   * stays inert until the newer one deactivates.
   */
  isTopmost(): boolean;
}

/**
 * How `Focus.trap()` places the focus.
 */
export interface FocusTrapOptions {
  /**
   * What receives the focus when the trap activates, instead of the first
   * focusable element: an element inside the container (it may be one that
   * only scripts focus, `tabindex="-1"`, such as the dialog itself), or a
   * function returning one when the trap activates. When it returns
   * nothing, the first focusable element is focused as usual.
   */
  initialFocus?: HTMLElement | (() => HTMLElement | null | undefined) | null;
}

/** What the stack of active traps holds of each one. */
interface ActiveTrap {
  deactivate(): void;
}

/**
 * Every active trap, newest last. Only the topmost one holds the focus: two
 * active traps would otherwise each pull the focus back into their own
 * container, without end.
 */
const ACTIVE_TRAPS: ActiveTrap[] = [];

/**
 * What the page's input was, followed by Focus.trackInput(): where a pointer
 * press last put the focus, and whether the latest input was a key press.
 */
const INPUT = {
  tracking: false,
  latestWasKeyboard: false,
  pointerFocusedElement: null as Element | null,
  pointerPressTarget: null as EventTarget | null,
};

/** Whether `element` comes before `other` in document order. */
const precedes = (element: Node, other: Node): boolean => {
  return (element.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
};

const notePointerPress = (event: Event): void => {
  INPUT.pointerPressTarget = event.target;
  INPUT.latestWasKeyboard = false;
};

const noteKeyboardInput = (event: KeyboardEvent): void => {
  // Switching windows and browser shortcuts aren't using the page.
  if (event.ctrlKey || event.altKey || event.metaKey) {
    return;
  }

  INPUT.latestWasKeyboard = true;
};

const noteFocus = (event: Event): void => {
  const focused = event.target as Element | null;
  const pressed = INPUT.pointerPressTarget;
  const fromPointer = focused !== null && pressed instanceof Node && typeof focused.contains === 'function' && focused.contains(pressed);

  INPUT.pointerFocusedElement = fromPointer ? focused : null;
  INPUT.pointerPressTarget = null;
};

const notePointerRelease = (): void => {
  INPUT.pointerPressTarget = null;
};

/** Whether a key event is Space or Enter, the keys that activate a control. */
const isActivationKey = (event: KeyboardEvent): boolean => {
  if (typeof event.key === 'string' && event.key !== '' && event.key !== 'Unidentified') {
    return event.key === ' ' || event.key === 'Spacebar' || event.key === 'Enter';
  }

  return event.keyCode === 32 || event.keyCode === 13;
};

/**
 * The element a key event really started from: inside an open shadow root
 * the event's target is retargeted to the host.
 */
const keyOrigin = (event: KeyboardEvent): Element | null => {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  const origin = path.length > 0 ? path[0] : event.target;

  return origin instanceof Element ? origin : null;
};

/**
 * Keyboard focus helpers: a focus trap for dialogs and other modal layers,
 * and a focus ring shown only to people using the keyboard.
 */
export class Focus {
  /**
   * Hold the keyboard focus inside `container` while the trap is active,
   * for a dialog or any other modal layer. Nothing happens until
   * `activate()`. While active:
   * - Tab and Shift+Tab wrap within the container;
   * - focus trying to leave the container is pulled back;
   * - only the newest active trap holds the focus and answers Tab, so
   *   stacked layers (an alert over a dialog) don't fight over it;
   * - a container with nothing to tab to (an alert without buttons, an
   *   empty list) takes the focus itself, so it never stays behind.
   *
   * `deactivate()` gives the focus back to where it was before.
   *
   * @param container - The element to keep the focus in
   * @param options - Where the focus goes when the trap activates
   * @returns The trap
   *
   * @example
   * const trap = Focus.trap(dialog, { initialFocus: dialog.querySelector('[autofocus]') });
   *
   * dialog.showModal();
   * trap.activate();
   *
   * dialog.addEventListener('close', () => trap.deactivate());
   */
  static trap(container: HTMLElement, options: FocusTrapOptions = {}): FocusTrap {
    let previousFocus: HTMLElement | null = null;
    let active = false;
    let addedTabIndex = false;

    const focusable = (): HTMLElement[] => {
      return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
        .filter((element) => !element.hasAttribute('aria-hidden'));
    };

    const isTopmost = (): boolean => ACTIVE_TRAPS[ACTIVE_TRAPS.length - 1] === self;

    /** What activate() focuses: the initialFocus element, or the first focusable one. */
    const initialTarget = (): HTMLElement | undefined => {
      const requested = typeof options.initialFocus === 'function' ? options.initialFocus() : options.initialFocus;

      if (requested && container.contains(requested)) {
        return requested;
      }

      return focusable()[0];
    };

    /**
     * Focus the container itself: where the focus waits while there's
     * nothing focusable inside. A container that can't take the focus gets
     * `tabindex="-1"` (focusable by script only) until the trap deactivates.
     */
    const focusContainer = (focusOptions?: FocusOptions): void => {
      if (!container.hasAttribute('tabindex')) {
        container.setAttribute('tabindex', '-1');
        addedTabIndex = true;
      }

      if (document.activeElement !== container) {
        container.focus(focusOptions);
      }
    };

    const focusInitialTarget = (focusOptions?: FocusOptions): void => {
      const target = initialTarget();

      if (typeof target !== 'undefined') {
        target.focus(focusOptions);
        return;
      }

      focusContainer(focusOptions);
    };

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Tab' || !isTopmost()) {
        return;
      }

      const elements = focusable();

      if (elements.length === 0) {
        // Nothing to tab to: the focus stays where it waits.
        event.preventDefault();

        if (!container.contains(document.activeElement)) {
          focusInitialTarget();
        }

        return;
      }

      const first = elements[0];
      const last = elements[elements.length - 1];
      const current = document.activeElement as HTMLElement | null;
      const index = current === null ? -1 : elements.indexOf(current);

      if (index > -1) {
        if (event.shiftKey && current === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && current === last) {
          event.preventDefault();
          first.focus();
        }

        return;
      }

      // The focus is on something Tab doesn't reach: the container itself,
      // an element only scripts focus, or something outside. Moving on from
      // there by hand keeps it inside: left to the browser, Shift+Tab from
      // the container would leave it, the trap would pull the focus straight
      // back, and the last control could never be reached backwards.
      event.preventDefault();

      if (current === null || current === container || !container.contains(current)) {
        (event.shiftKey ? last : first).focus();
        return;
      }

      if (event.shiftKey) {
        const previous = elements.filter((element) => precedes(element, current));
        (previous[previous.length - 1] ?? last).focus();
      } else {
        (elements.find((element) => precedes(current, element)) ?? first).focus();
      }
    };

    const handleFocusIn = (event: FocusEvent): void => {
      // A container that left the page has nothing to pull the focus into.
      if (!isTopmost() || !container.isConnected) {
        return;
      }

      if (!container.contains(event.target as Node)) {
        focusInitialTarget();
      }
    };

    const deactivate = (): void => {
      if (!active) {
        return;
      }

      active = false;
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('focusin', handleFocusIn);

      const index = ACTIVE_TRAPS.indexOf(self);

      if (index > -1) {
        ACTIVE_TRAPS.splice(index, 1);
      }

      // The tabindex the trap gave the container goes with it.
      if (addedTabIndex) {
        addedTabIndex = false;

        if (container.getAttribute('tabindex') === '-1') {
          container.removeAttribute('tabindex');
        }
      }

      // An element that left the page can't take the focus back.
      if (previousFocus?.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }

      previousFocus = null;
    };

    const self: ActiveTrap = { deactivate };

    return {
      activate: (): void => {
        if (active) {
          return;
        }

        active = true;
        previousFocus = document.activeElement as HTMLElement | null;
        ACTIVE_TRAPS.push(self);

        // Where the page scrolls once the trap is active is the caller's call.
        focusInitialTarget({ preventScroll: true });
        document.addEventListener('keydown', handleKeyDown);
        document.addEventListener('focusin', handleFocusIn);
      },
      deactivate,
      get active(): boolean {
        return active;
      },
      isTopmost,
    };
  }

  /**
   * Deactivate every active trap, newest first. For tests and teardown: a
   * layer left open must not keep holding the focus.
   */
  static releaseAllTraps(): void {
    for (const trap of [...ACTIVE_TRAPS].reverse()) {
      trap.deactivate();
    }
  }

  /**
   * Start following the page's input: whether the latest input was a key
   * press or a mouse, touch or pen press, and where a pointer press put the
   * focus. `usingKeyboard`, `moveTo()` and `controlOwnsKey()` start it on
   * their first use; call this early (when the page loads) so their first
   * answer already knows the input before it.
   */
  static trackInput(): void {
    if (INPUT.tracking || typeof document === 'undefined') {
      return;
    }

    INPUT.tracking = true;
    document.addEventListener('mousedown', notePointerPress, true);
    document.addEventListener('focusin', noteFocus, true);
    document.addEventListener('click', notePointerRelease, true);
    document.addEventListener('keydown', noteKeyboardInput, true);
  }

  /**
   * Stop following the page's input, and forget what it recorded.
   */
  static stopTrackingInput(): void {
    if (!INPUT.tracking) {
      return;
    }

    INPUT.tracking = false;
    document.removeEventListener('mousedown', notePointerPress, true);
    document.removeEventListener('focusin', noteFocus, true);
    document.removeEventListener('click', notePointerRelease, true);
    document.removeEventListener('keydown', noteKeyboardInput, true);
    INPUT.latestWasKeyboard = false;
    INPUT.pointerFocusedElement = null;
    INPUT.pointerPressTarget = null;
  }

  /**
   * Whether the person is using the keyboard: their latest input was a key
   * press (without Ctrl, Alt or Meta), not a mouse, touch or pen press.
   * False until they press a key.
   */
  static get usingKeyboard(): boolean {
    Focus.trackInput();

    return INPUT.latestWasKeyboard;
  }

  /**
   * Move the focus to an element the page just put in front of the person
   * (the first option of a menu, a dialog's button), showing the focus ring
   * only if they are using the keyboard. Browsers decide on their own
   * whether focus moved by a script shows the ring, and Chromium shows it
   * even right after a mouse click; this decides from the latest input
   * instead, through focus()'s `focusVisible` option. A browser without the
   * option ignores it and keeps its own heuristic.
   *
   * @param element - The element to focus
   * @param options - Other focus options (`preventScroll`)
   */
  static moveTo(element: HTMLElement, options: FocusOptions = {}): void {
    element.focus({ ...options, focusVisible: Focus.usingKeyboard });
  }

  /**
   * Whether a key belongs to the control it was pressed on, rather than to a
   * keyboard shortcut of the page: every key typed into a text field, and
   * Space or Enter on a control they activate (a button, a link, a
   * checkbox…), unless a pointer press put the focus there. A clicked button
   * keeps the focus, and a shortcut on Space should keep working after it.
   *
   * @param event - The key event
   * @returns Whether to leave the key to the control
   *
   * @example
   * document.addEventListener('keydown', (event) => {
   *   if (event.key === ' ' && !Focus.controlOwnsKey(event)) {
   *     event.preventDefault();
   *     player.togglePause();
   *   }
   * });
   */
  static controlOwnsKey(event: KeyboardEvent): boolean {
    Focus.trackInput();

    const origin = keyOrigin(event);

    if (origin === null || typeof origin.closest !== 'function') {
      return false;
    }

    if (origin.closest(TEXT_ENTRY_SELECTOR) !== null) {
      return true;
    }

    if (!isActivationKey(event)) {
      return false;
    }

    const control = origin.closest(ACTIVATABLE_SELECTOR);

    if (control === null) {
      return false;
    }

    return INPUT.pointerFocusedElement === null || !INPUT.pointerFocusedElement.contains(control);
  }
}
