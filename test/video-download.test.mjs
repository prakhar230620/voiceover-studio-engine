import test from 'node:test';
import assert from 'node:assert/strict';
import { isPublicAddress, sniffVideoType, validateVideoUrlStructure, videoDownloadLimits } from '../lib/video.mjs';

test('video importer only accepts public HTTPS domains on standard ports', () => {
  assert.equal(validateVideoUrlStructure('https://cdn.example.com/video.mp4').hostname, 'cdn.example.com');
  assert.throws(() => validateVideoUrlStructure('http://cdn.example.com/video.mp4'), /HTTPS/);
  assert.throws(() => validateVideoUrlStructure('https://127.0.0.1/video.mp4'), /host is not allowed/);
  assert.throws(() => validateVideoUrlStructure('https://localhost/video.mp4'), /host is not allowed/);
  assert.throws(() => validateVideoUrlStructure('https://user:pass@cdn.example.com/video.mp4'), /HTTPS/);
  assert.throws(() => validateVideoUrlStructure('https://cdn.example.com:8443/video.mp4'), /HTTPS/);
});

test('video importer blocks private, loopback, link-local and reserved IP addresses', () => {
  for (const address of ['0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.1.1', '172.16.0.1', '192.168.1.1', '192.0.2.1', '224.0.0.1', '::1', 'fc00::1', 'fd00::1', 'fe80::1', 'ff02::1', '2001:db8::1', '::ffff:10.0.0.1']) {
    assert.equal(isPublicAddress(address), false, address);
  }
  assert.equal(isPublicAddress('8.8.8.8'), true);
  assert.equal(isPublicAddress('1.1.1.1'), true);
  assert.equal(isPublicAddress('2001:4860:4860::8888'), true);
});

test('video signature detection recognizes MP4 and EBML containers', () => {
  const mp4 = Buffer.alloc(16);
  mp4.write('ftyp', 4, 'ascii');
  assert.equal(sniffVideoType(mp4), 'video/mp4');
  assert.equal(sniffVideoType(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00])), 'video/webm');
  assert.equal(sniffVideoType(Buffer.from('<html>not a video</html>')), null);
});

test('video import limits remain within the existing private storage bucket limit', () => {
  assert.equal(videoDownloadLimits.maxBytes, 45 * 1024 * 1024);
  assert.ok(videoDownloadLimits.timeoutMs <= 45_000);
});
