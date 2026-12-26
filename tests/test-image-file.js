import GdkPixbuf from 'gi://GdkPixbuf?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import System from 'system';

import {
  imageFormatLabel,
  inspectImagePath,
  parseImageHeader,
  parsePngHeader,
} from '../src/model/image-file.js';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const token = GLib.uuid_string_random();
const pngPath = GLib.build_filenamev([GLib.get_tmp_dir(), `bolas-image-${token}.png`]);
const jpegPath = GLib.build_filenamev([GLib.get_tmp_dir(), `bolas-image-${token}.jpg`]);
const corruptPath = GLib.build_filenamev([GLib.get_tmp_dir(), `bolas-image-${token}.bad`]);
const temporaryPaths = [pngPath, jpegPath, corruptPath];

try {
  const pixbuf = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8, 32, 24);
  pixbuf.fill(0x3d6fb4ff);
  pixbuf.savev(pngPath, 'png', [], []);

  const rgbPixbuf = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, 64, 48);
  rgbPixbuf.fill(0x3d6fb4ff);
  rgbPixbuf.savev(jpegPath, 'jpeg', ['quality'], ['90']);
  GLib.file_set_contents(corruptPath, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00]));

  const image = inspectImagePath(pngPath);
  assert(image.path === pngPath, 'the inspected path changed');
  assert(image.width === 32 && image.height === 24, 'PNG image dimensions are incorrect');
  assert(image.format === 'PNG', 'PNG image format is incorrect');

  const jpeg = inspectImagePath(jpegPath);
  assert(jpeg.width === 64 && jpeg.height === 48, 'JPEG image dimensions are incorrect');
  assert(jpeg.format === 'JPEG', 'JPEG image format is incorrect');
  assert(imageFormatLabel('jpeg') === 'JPEG', 'JPEG label is incorrect');

  // Pure header parser coverage for GIF, BMP, WebP (VP8X/VP8/VP8L), and malformed buffers
  const gif89 = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0xf0, 0x00]);
  const parsedGif = parseImageHeader(gif89);
  assert(
    parsedGif?.format === 'gif' && parsedGif.width === 320 && parsedGif.height === 240,
    'GIF header parsing failed',
  );

  const bmp40 = new Uint8Array(26);
  bmp40[0] = 0x42;
  bmp40[1] = 0x4d;
  const bmpView = new DataView(bmp40.buffer);
  bmpView.setUint32(14, 40, true);
  bmpView.setInt32(18, 640, true);
  bmpView.setInt32(22, -480, true);
  const parsedBmp = parseImageHeader(bmp40);
  assert(
    parsedBmp?.format === 'bmp' && parsedBmp.width === 640 && parsedBmp.height === 480,
    'BMP header parsing failed',
  );

  const webpVp8x = new Uint8Array(30);
  webpVp8x.set([0x52, 0x49, 0x46, 0x46], 0);
  webpVp8x.set([0x57, 0x45, 0x42, 0x50], 8);
  webpVp8x.set([0x56, 0x50, 0x38, 0x58], 12);
  // width-1 = 799 (0x00031f), height-1 = 599 (0x000257)
  webpVp8x[24] = 0x1f;
  webpVp8x[25] = 0x03;
  webpVp8x[26] = 0x00;
  webpVp8x[27] = 0x57;
  webpVp8x[28] = 0x02;
  webpVp8x[29] = 0x00;
  const parsedVp8x = parseImageHeader(webpVp8x);
  assert(
    parsedVp8x?.format === 'webp' && parsedVp8x.width === 800 && parsedVp8x.height === 600,
    'WebP VP8X header parsing failed',
  );

  const webpVp8l = new Uint8Array(30);
  webpVp8l.set([0x52, 0x49, 0x46, 0x46], 0);
  webpVp8l.set([0x57, 0x45, 0x42, 0x50], 8);
  webpVp8l.set([0x56, 0x50, 0x38, 0x4c], 12);
  webpVp8l[20] = 0x2f;
  new DataView(webpVp8l.buffer).setUint32(21, (199 & 0x3fff) | ((99 & 0x3fff) << 14), true);
  const parsedVp8l = parseImageHeader(webpVp8l);
  assert(
    parsedVp8l?.format === 'webp' && parsedVp8l.width === 200 && parsedVp8l.height === 100,
    'WebP VP8L header parsing failed',
  );

  assert(
    parsePngHeader(new Uint8Array([0x89, 0x50, 0x4e, 0x47])) === null,
    'truncated PNG accepted',
  );
  assert(
    parseImageHeader(new Uint8Array([0xff, 0xd8, 0xff, 0xd9])) === null,
    'empty JPEG accepted',
  );
  assert(parseImageHeader(new Uint8Array(32)) === null, 'zeroed buffer accepted');

  let rejectedCorrupt = false;
  try {
    inspectImagePath(corruptPath);
  } catch {
    rejectedCorrupt = true;
  }
  assert(rejectedCorrupt, 'corrupt image file must be rejected');

  let rejected = false;
  try {
    inspectImagePath('relative.png');
  } catch {
    rejected = true;
  }
  assert(rejected, 'relative image paths must be rejected');

  print('image file inspection is valid');
  System.exit(0);
} catch (error) {
  printerr(String(error));
  printerr(error.stack ?? error.message);
  System.exit(1);
} finally {
  for (const path of temporaryPaths) {
    if (GLib.file_test(path, GLib.FileTest.EXISTS)) Gio.File.new_for_path(path).delete(null);
  }
}
