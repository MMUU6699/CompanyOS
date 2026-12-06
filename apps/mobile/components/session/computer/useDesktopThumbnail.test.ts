import { describe, expect, test } from 'bun:test';
import { detectValidImageMime } from './base64';

function makeBuffer(magic: number[], totalLen: number): ArrayBuffer {
  const arr = new Uint8Array(totalLen);
  for (let i = 0; i < magic.length; i++) arr[i] = magic[i];
  return arr.buffer;
}

describe('detectValidImageMime', () => {
  test('accepts valid PNG, JPEG, and WEBP payloads above minimum size', () => {
    expect(detectValidImageMime(makeBuffer([0x89, 0x50, 0x4e, 0x47], 512), 'image/png')).toBe('image/png');
    expect(detectValidImageMime(makeBuffer([0xff, 0xd8, 0xff, 0xe0], 512), 'image/jpeg')).toBe('image/jpeg');
    expect(
      detectValidImageMime(
        makeBuffer([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50], 512),
        'image/webp',
      ),
    ).toBe('image/webp');
  });

  test('rejects HTML error pages, empty/tiny payloads, and non-image buffers', () => {
    // HTML error body (200 OK proxy page)
    const html = new TextEncoder().encode('<!DOCTYPE html><html><body>502 Bad Gateway' + ' '.repeat(300) + '</body></html>').buffer;
    expect(detectValidImageMime(html, 'text/html')).toBeNull();
    expect(detectValidImageMime(html, 'image/png')).toBeNull();

    // Too small (< 256 bytes)
    expect(detectValidImageMime(makeBuffer([0x89, 0x50, 0x4e, 0x47], 64), 'image/png')).toBeNull();

    // Random non-image bytes with image/png header
    expect(detectValidImageMime(makeBuffer([0x00, 0x00, 0x00, 0x00], 512), 'image/png')).toBeNull();
  });
});
