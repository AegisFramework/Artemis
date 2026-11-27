import { describe, expect, spyOn, test } from 'bun:test';

import { FileSystem } from '../src/FileSystem';

describe('FileSystem.extension', () => {
  test('returns the lowercase extension for plain filenames', () => {
    expect(FileSystem.extension('photo.JPG')).toBe('jpg');
    expect(FileSystem.extension('archive.tar.gz')).toBe('gz');
  });

  test('ignores dots in directory segments of POSIX paths', () => {
    expect(FileSystem.extension('/home/user.v2/config')).toBe('');
    expect(FileSystem.extension('/home/user.v2/config.json')).toBe('json');
  });

  test('ignores dots in directory segments of Windows paths', () => {
    expect(FileSystem.extension('C:\\Users\\name.v2\\document')).toBe('');
    expect(FileSystem.extension('C:\\Users\\name.v2\\document.PDF')).toBe('pdf');
  });

  test('ignores dots in URL hosts and paths', () => {
    expect(FileSystem.extension('https://example.com/file')).toBe('');
    expect(FileSystem.extension('https://example.com/assets.v2/image.webp')).toBe('webp');
  });

  test('strips URL query strings and fragments before parsing', () => {
    expect(FileSystem.extension('photo.JPG?download=1')).toBe('jpg');
    expect(FileSystem.extension('photo.JPG#preview')).toBe('jpg');
    expect(FileSystem.extension('https://example.com/file?v=1#x')).toBe('');

    // A dot inside the query or fragment is not an extension
    expect(FileSystem.extension('image?file=other.zip')).toBe('');
    expect(FileSystem.extension('image#/path/file.zip')).toBe('');
  });

  test('detects file types despite URL query strings', () => {
    expect(FileSystem.isImage('photo.JPG?download=1')).toBe(true);
    expect(FileSystem.isVideo('movie.MP4?v=2')).toBe(true);
    expect(FileSystem.isAudio('song.OGG#t=10')).toBe(true);
  });

  test('returns empty string when there is no extension', () => {
    expect(FileSystem.extension('no-extension')).toBe('');
  });

  test('treats dotfiles as extension-less unless allowed', () => {
    expect(FileSystem.extension('.gitignore')).toBe('');
    expect(FileSystem.extension('/path/to/.gitignore')).toBe('');
    expect(FileSystem.extension('.gitignore', true)).toBe('gitignore');
  });
});

describe('FileSystem.humanSize', () => {
  test('formats common sizes', () => {
    expect(FileSystem.humanSize(0)).toBe('0 Bytes');
    expect(FileSystem.humanSize(500)).toBe('500 Bytes');
    expect(FileSystem.humanSize(2048)).toBe('2 KB');
    expect(FileSystem.humanSize(1500, 1)).toBe('1.5 KB');
  });

  test('returns 0 Bytes for non-positive or non-finite input', () => {
    expect(FileSystem.humanSize(-5)).toBe('0 Bytes');
    expect(FileSystem.humanSize(NaN)).toBe('0 Bytes');
    expect(FileSystem.humanSize(Infinity)).toBe('0 Bytes');
    expect(FileSystem.humanSize(-Infinity)).toBe('0 Bytes');
  });

  test('clamps the unit to the largest known size', () => {
    expect(FileSystem.humanSize(1024 ** 6)).toBe('1024 PB');
  });

  test('clamps invalid decimals instead of throwing', () => {
    expect(() => FileSystem.humanSize(1024, -1)).not.toThrow();
    expect(FileSystem.humanSize(1024, -1)).toBe('1 KB');
    expect(FileSystem.humanSize(1024, NaN)).toBe('1 KB');
  });

  test('rolls over to the next unit when rounding reaches 1024', () => {
    expect(FileSystem.humanSize(1048575)).toBe('1 MB');
  });
});

describe('FileSystem type guards', () => {
  test('isImage recognizes image extensions', () => {
    expect(FileSystem.isImage('photo.png')).toBe(true);
    expect(FileSystem.isImage('/dir.v2/pic.webp')).toBe(true);
    expect(FileSystem.isImage('https://example.com/banner.avif')).toBe(true);
    expect(FileSystem.isImage('song.mp3')).toBe(false);
    expect(FileSystem.isImage('no-extension')).toBe(false);
  });

  test('isVideo recognizes video extensions', () => {
    expect(FileSystem.isVideo('movie.mp4')).toBe(true);
    expect(FileSystem.isVideo('/media.v2/clip.mkv')).toBe(true);
    expect(FileSystem.isVideo('photo.png')).toBe(false);
  });

  test('isAudio recognizes audio extensions', () => {
    expect(FileSystem.isAudio('song.mp3')).toBe(true);
    expect(FileSystem.isAudio('/media.v2/track.flac')).toBe(true);
    expect(FileSystem.isAudio('movie.mp4')).toBe(false);
  });
});

describe('FileSystem.download', () => {
  test('clicks a link to the file and revokes its URL only well after the download starts', () => {
    const created: string[] = [];
    const revoked: string[] = [];
    const delays: number[] = [];
    const clicked: string[] = [];

    const createObjectURL = spyOn(URL, 'createObjectURL').mockImplementation(() => {
      created.push('blob:file');
      return 'blob:file';
    });

    const revokeObjectURL = spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
      revoked.push(url);
    });

    const timers = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, delay?: number) => {
      delays.push(delay ?? 0);
      callback();
      return 0;
    }) as unknown as typeof setTimeout);

    const click = spyOn(window.HTMLAnchorElement.prototype, 'click').mockImplementation(function(this: HTMLAnchorElement) {
      clicked.push(`${this.download} ${this.href}`);
    });

    try {
      FileSystem.download(new Blob(['saved']), 'save.json');

      expect(created).toEqual(['blob:file']);
      expect(clicked).toEqual(['save.json blob:file']);
      expect(document.querySelector('a[download]')).toBeNull();
      expect(revoked).toEqual(['blob:file']);
      expect(delays[0]).toBeGreaterThanOrEqual(1000);
    } finally {
      createObjectURL.mockRestore();
      revokeObjectURL.mockRestore();
      timers.mockRestore();
      click.mockRestore();
    }
  });
});
