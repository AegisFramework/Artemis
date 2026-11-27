/**
 * ==============================
 * Text
 * ==============================
 */

/** How `Text.capitalize()` treats the rest of each word. */
export interface CapitalizeOptions {
  preserveCase?: boolean; // Whether to preserve the case of letters after the first character
}

/** Text transformations: capitalizing, slugs, truncating, and parts of a string. */
export class Text {
  /**
   * Capitalize the first letter of each word.
   *
   * @param text - Text to capitalize
   * @param options - Capitalization options
   * @returns Capitalized text
   */
  static capitalize(text: string, options: CapitalizeOptions = {}): string {
    const { preserveCase = false } = options;

    return text.replace(/\p{L}\S*/gu, (word) => {
      // Destructure by code point: charAt(0)/substring(1) would split an
      // astral letter's surrogate pair (e.g. '𐐨' would never uppercase).
      const [firstChar = '', ...restChars] = word;
      const rest = preserveCase ? restChars.join('') : restChars.join('').toLowerCase();
      return firstChar.toUpperCase() + rest;
    });
  }

  /**
   * Get the currently selected text in the document.
   */
  static selection(): string {
    return window.getSelection()?.toString() || '';
  }

  /**
   * Get the text after a given key/substring.
   *
   * @param key - The substring to search for
   * @param text - The text to search in
   * @returns Text after the key, or empty string if not found
   */
  static suffix(key: string, text: string): string {
    const index = text.indexOf(key);

    if (index === -1) {
      return '';
    }

    return text.slice(index + key.length);
  }

  /**
   * Get the text before a given key/substring.
   *
   * @param key - The substring to search for
   * @param text - The text to search in
   * @returns Text before the key, or empty string if not found
   */
  static prefix(key: string, text: string): string {
    const index = text.indexOf(key);

    if (index === -1) {
      return '';
    }

    return text.slice(0, index);
  }

  /**
   * Convert text to a URL-friendly slug.
   *
   * @param text - Text to convert
   * @returns URL-friendly slug
   */
  static friendly(text: string): string {
    return text
      .toString() // Ensure it's a string
      .normalize('NFD') // Split accents from letters (e.g. é -> e + ´)
      .replace(/[\u0300-\u036f]/g, '') // Remove the separated accents
      .toLowerCase() // Standardize to lowercase
      .trim() // Remove leading/trailing whitespace
      .replace(/\s+/g, '-') // Replace spaces with -
      .replace(/[^\w-]+/g, '') // Remove all non-word chars (except -)
      .replace(/--+/g, '-') // Replace multiple - with single -
      .replace(/^-+|-+$/g, ''); // Remove leading/trailing -
  }

  /**
   * Truncate text to a maximum length with ellipsis.
   *
   * @param text - Text to truncate
   * @param maxLength - Maximum length (including ellipsis)
   * @param ellipsis - Ellipsis string to append (default: '...')
   */
  static truncate(text: string, maxLength: number, ellipsis: string = '...'): string {
    if (maxLength < 0) {
      return '';
    }

    // Slice by code points (not UTF-16 units) so surrogate pairs are never split
    const characters = Array.from(text);
    const ellipsisCharacters = Array.from(ellipsis);

    if (characters.length <= maxLength) {
      return text;
    }

    if (maxLength <= ellipsisCharacters.length) {
      return ellipsisCharacters.slice(0, maxLength).join('');
    }

    return characters.slice(0, maxLength - ellipsisCharacters.length).join('').trimEnd() + ellipsis;
  }

  /**
   * Check if a string is empty or contains only whitespace.
   */
  static isBlank(text: string | null | undefined): boolean {
    return text === null || text === undefined || text.trim() === '';
  }
}
