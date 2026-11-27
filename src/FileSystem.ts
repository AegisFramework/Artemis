/**
 * ==============================
 * File System
 * ==============================
 */

import { Request, RequestOptions } from './Request.js';

/**
 * How `FileSystem.read()` reads a file: as text, as a data URL
 * (`'base64'`), as an ArrayBuffer (`'buffer'`) or as a binary string.
 */
export type FileReadType = 'text' | 'base64' | 'buffer' | 'binary';

/**
 * Return type mapping for file read operations
 */
export interface FileReadResult {
  text: string;
  base64: string;
  buffer: ArrayBuffer;
  binary: string;
}

/**
 * How long a downloaded file's object URL lives after the click, in
 * milliseconds: long enough for any browser to have started the download
 * (FileSaver.js waits as long), short enough not to keep large files in
 * memory for the rest of the page.
 */
const DOWNLOAD_URL_LIFETIME = 40_000;

const IMAGE_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'gif',
  'svg',
  'webp',
  'avif',
  'bmp',
  'ico',
  'tiff',
  'heic',
]);

const VIDEO_EXTENSIONS = new Set([
  'mp4',
  'webm',
  'ogg',
  'mov',
  'avi',
  'mkv',
  'm4v',
]);

const AUDIO_EXTENSIONS = new Set([
  'mp3',
  'wav',
  'ogg',
  'flac',
  'aac',
  'm4a',
  'wma',
]);

/**
 * A utility wrapper for File/Blob operations
 */
export class FileSystem {
  /**
   * Read a file from a remote URL.
   *
   * @param url - The URL to fetch
   * @param type - The format to return ('text', 'base64', 'buffer', 'binary')
   * @param options - Request options
   */
  static async readRemote<T extends FileReadType = 'base64'>(
    url: string,
    type: T = 'base64' as T,
    options: RequestOptions = {},
  ): Promise<FileReadResult[T]> {
    const blob = await Request.blob(url, {}, options);
    return FileSystem.read(blob, type);
  }

  /**
   * Read a local File or Blob.
   *
   * @param file - The File or Blob to read
   * @param type - The format to return
   */
  static async read<T extends FileReadType = 'text'>(file: File | Blob, type: T = 'text' as T): Promise<FileReadResult[T]> {
    switch (type) {
      case 'text':
        return file.text() as Promise<FileReadResult[T]>;

      case 'buffer':
        return file.arrayBuffer() as Promise<FileReadResult[T]>;

      case 'base64':
        return new Promise<FileReadResult[T]>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as FileReadResult[T]);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(file);
        });

      case 'binary':
        return new Promise<FileReadResult[T]>((resolve, reject) => {
          const reader = new FileReader();

          reader.onload = () => {
            const buffer = reader.result as ArrayBuffer;
            let binary = '';
            const bytes = new Uint8Array(buffer);
            const length = bytes.byteLength;

            for (let i = 0; i < length; i++) {
              binary += String.fromCharCode(bytes[i]);
            }

            resolve(binary as FileReadResult[T]);
          };

          reader.onerror = () => reject(reader.error);
          reader.readAsArrayBuffer(file);
        });

      default: {
        const exhaustiveCheck: never = type;
        throw new Error(`FileSystem.read: Unknown type ${exhaustiveCheck}`);
      }
    }
  }

  /**
   * Create a File object.
   * This is a synchronous operation.
   *
   * @param name - Filename
   * @param content - Data (String, Blob, ArrayBuffer)
   * @param mimeType - MIME type (e.g. 'application/json')
   */
  static create(name: string, content: BlobPart, mimeType: string = 'text/plain'): File {
    return new File([content], name, { type: mimeType });
  }

  /**
   * Trigger a browser download for a specific File or Blob.
   * This will creates a temporary anchor tag to force the download.
   *
   * The file's object URL lives on for a while after the click: the browser
   * reads it once the download starts, which can be later than the next
   * tick (Firefox, Safari, or a large file), and a URL revoked before that
   * makes the download fail. It's revoked after DOWNLOAD_URL_LIFETIME.
   *
   * @param file - The file to download
   * @param name - Optional rename for the downloaded file
   */
  static download(file: File | Blob, name?: string): void {
    const url = URL.createObjectURL(file);
    const a = document.createElement('a');

    a.href = url;

    // Determine filename: use provided name, or File.name if available, or fallback
    let filename: string;

    if (name !== undefined && name !== '') {
      filename = name;
    } else if (file instanceof File && file.name !== '') {
      filename = file.name;
    } else {
      filename = 'download';
    }

    a.download = filename;

    document.body.appendChild(a);
    a.click();
    a.remove();

    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, DOWNLOAD_URL_LIFETIME);
  }

  /**
   * Get the file extension safely
   *
   * @param name - Filename or path
   * @returns Lowercase extension without the dot, or empty string
   */
  static extension(name: string, allowHiddenFiles: boolean = false): string {
    // Strip any URL query string or fragment first: their contents may
    // include dots or slashes ('photo.JPG?download=1', 'page#/x.y') that
    // must not be mistaken for part of the filename
    const [withoutQuery] = name.split(/[?#]/);

    // Strip any directory portion so dots in directory names or URL
    // hosts are not mistaken for an extension
    const segments = withoutQuery.split(/[/\\]/);
    const filename = segments[segments.length - 1];
    const parts = filename.split('.');

    // No extension: "file" or hidden file ".gitignore"
    if (parts.length === 1 || (parts[0] === '' && parts.length === 2 && !allowHiddenFiles)) {
      return '';
    }

    return parts.pop()?.toLowerCase() ?? '';
  }

  /**
   * Check if a file is an image based on extension.
   *
   * @param name - Filename to check
   */
  static isImage(name: string): boolean {
    const ext = FileSystem.extension(name);
    return IMAGE_EXTENSIONS.has(ext);
  }

  /**
   * Check if a file is a video based on extension.
   *
   * @param name - Filename to check
   */
  static isVideo(name: string): boolean {
    const ext = FileSystem.extension(name);
    return VIDEO_EXTENSIONS.has(ext);
  }

  /**
   * Check if a file is audio based on extension.
   *
   * @param name - Filename to check
   */
  static isAudio(name: string): boolean {
    const ext = FileSystem.extension(name);
    return AUDIO_EXTENSIONS.has(ext);
  }

  /**
   * Convert bytes to human-readable size.
   *
   * @param bytes - Size in bytes
   * @param decimals - Number of decimal places
   */
  static humanSize(bytes: number, decimals: number = 2): string {
    if (!Number.isFinite(bytes) || bytes <= 0) {
      return '0 Bytes';
    }

    const k = 1024;
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB', 'PB'];

    // Clamp decimals to the range accepted by Number.prototype.toFixed
    let places = Math.floor(decimals);

    if (!Number.isFinite(places) || places < 0) {
      places = 0;
    }

    if (places > 100) {
      places = 100;
    }

    let i = Math.floor(Math.log(bytes) / Math.log(k));

    // Clamp the unit index to the available units
    if (i >= sizes.length) {
      i = sizes.length - 1;
    }

    let value = parseFloat((bytes / Math.pow(k, i)).toFixed(places));

    // Rounding can push the value up to the next unit (e.g. 1023.99 KB -> 1024 KB)
    if (value >= k && i < sizes.length - 1) {
      i += 1;
      value = parseFloat((bytes / Math.pow(k, i)).toFixed(places));
    }

    return value + ' ' + sizes[i];
  }
}
