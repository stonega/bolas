import GdkPixbuf from 'gi://GdkPixbuf?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';

const FORMAT_LABELS = Object.freeze({
  bmp: 'BMP',
  gif: 'GIF',
  jpeg: 'JPEG',
  png: 'PNG',
  tiff: 'TIFF',
  webp: 'WebP',
});

const HEADER_SNIFF_BYTES = 64 * 1024;
const MAX_IMAGE_DIMENSION = 1_000_000;
const PNG_COLOR_TYPES = new Set([0, 2, 3, 4, 6]);
const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

export function imageFormatLabel(name) {
  const normalized = String(name ?? '').toLowerCase();
  return FORMAT_LABELS[normalized] ?? (normalized ? normalized.toUpperCase() : 'Image');
}

function validDimensions(width, height) {
  return (
    Number.isInteger(width) &&
    Number.isInteger(height) &&
    width > 0 &&
    height > 0 &&
    width <= MAX_IMAGE_DIMENSION &&
    height <= MAX_IMAGE_DIMENSION
  );
}

export function parsePngHeader(bytes) {
  if (!bytes || bytes.length < 29) return null;
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  )
    return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    view.getUint32(8, false) !== 13 ||
    bytes[12] !== 0x49 ||
    bytes[13] !== 0x48 ||
    bytes[14] !== 0x44 ||
    bytes[15] !== 0x52
  )
    return null;

  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  const bitDepth = bytes[24];
  const colorType = bytes[25];
  if (
    !validDimensions(width, height) ||
    ![1, 2, 4, 8, 16].includes(bitDepth) ||
    !PNG_COLOR_TYPES.has(colorType)
  )
    return null;

  return { format: 'png', height, width };
}

function parseGifHeader(bytes) {
  if (bytes.length < 10) return null;
  if (
    bytes[0] !== 0x47 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x38 ||
    (bytes[4] !== 0x37 && bytes[4] !== 0x39) ||
    bytes[5] !== 0x61
  )
    return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint16(6, true);
  const height = view.getUint16(8, true);
  return validDimensions(width, height) ? { format: 'gif', height, width } : null;
}

function parseBmpHeader(bytes) {
  if (bytes.length < 26 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dibSize = view.getUint32(14, true);
  let width = 0;
  let height = 0;
  if (dibSize === 12) {
    width = view.getUint16(18, true);
    height = view.getUint16(20, true);
  } else if (dibSize >= 40) {
    width = view.getInt32(18, true);
    height = Math.abs(view.getInt32(22, true));
  } else {
    return null;
  }
  return validDimensions(width, height) ? { format: 'bmp', height, width } : null;
}

function parseWebpHeader(bytes) {
  if (bytes.length < 30) return null;
  if (
    bytes[0] !== 0x52 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x46 ||
    bytes[8] !== 0x57 ||
    bytes[9] !== 0x45 ||
    bytes[10] !== 0x42 ||
    bytes[11] !== 0x50
  )
    return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const c0 = bytes[12];
  const c1 = bytes[13];
  const c2 = bytes[14];
  const c3 = bytes[15];

  if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x58) {
    // VP8X extended header
    const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
    const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
    return validDimensions(width, height) ? { format: 'webp', height, width } : null;
  }
  if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x20) {
    // VP8 lossy keyframe
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    const width = view.getUint16(26, true) & 0x3fff;
    const height = view.getUint16(28, true) & 0x3fff;
    return validDimensions(width, height) ? { format: 'webp', height, width } : null;
  }
  if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x4c) {
    // VP8L lossless
    if (bytes[20] !== 0x2f) return null;
    const bits = view.getUint32(21, true);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return validDimensions(width, height) ? { format: 'webp', height, width } : null;
  }
  return null;
}

function parseJpegHeader(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;

  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) return null;
    const marker = bytes[offset++];

    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda) return null;
    if (offset + 2 > bytes.length) return null;

    const segmentLength = view.getUint16(offset, false);
    if (segmentLength < 2 || offset + segmentLength > bytes.length) return null;

    if (JPEG_SOF_MARKERS.has(marker)) {
      if (segmentLength < 7) return null;
      const height = view.getUint16(offset + 3, false);
      const width = view.getUint16(offset + 5, false);
      return validDimensions(width, height) ? { format: 'jpeg', height, width } : null;
    }

    offset += segmentLength;
  }

  return null;
}

export function parseImageHeader(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 10) return null;
  return (
    parsePngHeader(bytes) ??
    parseJpegHeader(bytes) ??
    parseWebpHeader(bytes) ??
    parseGifHeader(bytes) ??
    parseBmpHeader(bytes)
  );
}

function sniffImageHeader(file) {
  let stream = null;
  try {
    stream = file.read(null);
    const first = stream.read_bytes(32, null).toArray();
    if (first.length < 10) return null;

    // Fast 32-byte path covers PNG, WebP, GIF, and BMP without larger reads.
    const quick =
      parsePngHeader(first) ??
      parseWebpHeader(first) ??
      parseGifHeader(first) ??
      parseBmpHeader(first);
    if (quick) return quick;

    // JPEGs may carry EXIF/ICC segments before SOF; read up to 64 KiB.
    if (first[0] === 0xff && first[1] === 0xd8) {
      const rest = stream.read_bytes(HEADER_SNIFF_BYTES - first.length, null).toArray();
      const combined = new Uint8Array(first.length + rest.length);
      combined.set(first, 0);
      combined.set(rest, first.length);
      return parseJpegHeader(combined);
    }
    return null;
  } catch (error) {
    if (error?.matches?.(Gio.io_error_quark(), Gio.IOErrorEnum.NOT_FOUND)) {
      throw new Error('The selected image no longer exists.');
    }
    return null;
  } finally {
    try {
      stream?.close(null);
    } catch {
      // Ignore close errors after read failures.
    }
  }
}

export function inspectImagePath(path) {
  const resolvedPath = String(path ?? '');
  if (!resolvedPath || !GLib.path_is_absolute(resolvedPath)) {
    throw new Error('Choose a local image file.');
  }

  const file = Gio.File.new_for_path(resolvedPath);
  const parsed = sniffImageHeader(file);
  if (parsed) {
    return {
      basename: GLib.path_get_basename(resolvedPath),
      format: imageFormatLabel(parsed.format),
      height: parsed.height,
      path: resolvedPath,
      width: parsed.width,
    };
  }

  if (!file.query_exists(null)) {
    throw new Error('The selected image no longer exists.');
  }

  const [format, width, height] = GdkPixbuf.Pixbuf.get_file_info(resolvedPath);
  if (!format || width <= 0 || height <= 0) {
    throw new Error('The selected file is not a supported image.');
  }

  return {
    basename: GLib.path_get_basename(resolvedPath),
    format: imageFormatLabel(format.get_name()),
    height,
    path: resolvedPath,
    width,
  };
}

export function inspectImageFile(file) {
  const path = file?.get_path?.() ?? '';
  return inspectImagePath(path);
}
