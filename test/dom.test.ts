import { describe, expect, test } from 'bun:test';

import { DOM } from '../src/DOM';

describe('DOM.toggleClass', () => {
  test('toggles every class when names are separated by extra whitespace', () => {
    const element = document.createElement('div');
    const dom = new DOM(element);

    dom.toggleClass('alpha  beta');

    expect(element.classList.contains('alpha')).toBe(true);
    expect(element.classList.contains('beta')).toBe(true);
    expect(element.getAttribute('class')).toBe('alpha beta');
  });

  test('toggles classes with leading, trailing, and tab whitespace', () => {
    const element = document.createElement('div');
    const dom = new DOM(element);

    dom.toggleClass('  alpha\tbeta  ');

    expect(element.classList.contains('alpha')).toBe(true);
    expect(element.classList.contains('beta')).toBe(true);
    expect(element.getAttribute('class')).toBe('alpha beta');
  });

  test('toggles classes back off when names carry extra whitespace', () => {
    const element = document.createElement('div');
    element.className = 'alpha beta';
    const dom = new DOM(element);

    dom.toggleClass('alpha  beta');

    expect(element.classList.contains('alpha')).toBe(false);
    expect(element.classList.contains('beta')).toBe(false);
    expect(element.getAttribute('class')).toBe('');
  });

  test('ignores empty and whitespace-only input without throwing', () => {
    const element = document.createElement('div');
    element.className = 'alpha';
    const dom = new DOM(element);

    expect(() => dom.toggleClass('')).not.toThrow();
    expect(() => dom.toggleClass('   ')).not.toThrow();
    expect(element.getAttribute('class')).toBe('alpha');
  });
});

describe('DOM.removeClass', () => {
  test('removes all classes from HTML elements when called without arguments', () => {
    const element = document.createElement('div');
    element.className = 'one two three';
    const dom = new DOM(element);

    dom.removeClass();

    expect(element.getAttribute('class')).toBeNull();
    expect(element.classList.contains('one')).toBe(false);
    expect(element.classList.contains('two')).toBe(false);
    expect(element.classList.contains('three')).toBe(false);
  });

  test('removes all classes from SVG elements when called without arguments', () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'one two');
    const dom = new DOM(svg);

    expect(() => dom.removeClass()).not.toThrow();
    expect(svg.hasAttribute('class')).toBe(false);
    expect(svg.getAttribute('class')).toBeNull();
  });

  test('still removes a single named class', () => {
    const element = document.createElement('div');
    element.className = 'one two';
    const dom = new DOM(element);

    dom.removeClass('one');

    expect(element.classList.contains('one')).toBe(false);
    expect(element.classList.contains('two')).toBe(true);
  });
});

describe('DOM.style', () => {
  test('sets camelCase properties given as a string key', () => {
    const element = document.createElement('div');
    const dom = new DOM(element);

    dom.style('backgroundColor', 'red');

    expect(element.style.getPropertyValue('background-color')).toBe('red');
    expect(dom.style('background-color')).toBe('red');
  });

  test('sets camelCase properties given as an object', () => {
    const element = document.createElement('div');
    const dom = new DOM(element);

    dom.style({ backgroundColor: 'blue', marginTop: '10px', zIndex: 5 });

    expect(element.style.getPropertyValue('background-color')).toBe('blue');
    expect(element.style.getPropertyValue('margin-top')).toBe('10px');
    expect(element.style.getPropertyValue('z-index')).toBe('5');
  });

  test('passes kebab-case properties through unchanged', () => {
    const element = document.createElement('div');
    const dom = new DOM(element);

    dom.style('background-color', 'green');
    dom.style({ 'margin-top': '20px' });

    expect(element.style.getPropertyValue('background-color')).toBe('green');
    expect(element.style.getPropertyValue('margin-top')).toBe('20px');
  });

  test('does not rewrite case-sensitive CSS custom properties', () => {
    const element = document.createElement('div');
    const dom = new DOM(element);

    dom.style('--brandColor', 'red');
    dom.style({ '--textSize': '12px' });

    // --brandColor and --brand-color are different variables; rewriting the
    // name would set a variable the user's stylesheets never read
    expect(element.style.getPropertyValue('--brandColor')).toBe('red');
    expect(element.style.getPropertyValue('--brand-color')).toBe('');
    expect(element.style.getPropertyValue('--textSize')).toBe('12px');
    expect(dom.style('--brandColor')).toBe('red');
  });

  test('reads camelCase properties with the same normalization as writes', () => {
    const element = document.createElement('div');
    const dom = new DOM(element);

    dom.style('backgroundColor', 'red');

    expect(dom.style('backgroundColor')).toBe('red');
  });
});
