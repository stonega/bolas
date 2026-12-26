import GdkPixbuf from 'gi://GdkPixbuf?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';

import { APP_ID } from '../config.js';
import { inspectImagePath } from '../model/image-file.js';

export const IMAGE_THUMBNAIL_MAX_WIDTH = 480;
export const IMAGE_THUMBNAIL_MAX_HEIGHT = 270;

const DEFAULT_MAX_CONCURRENT = 3;
const MAX_CACHE_ENTRIES = 256;

function cancellationError() {
  const error = new Error('Image thumbnail generation was cancelled.');
  error.cancelled = true;
  return error;
}

export function isImageThumbnailCancellation(error) {
  return Boolean(
    error?.cancelled || error?.matches?.(Gio.io_error_quark(), Gio.IOErrorEnum.CANCELLED),
  );
}

function positiveLimit(value, fallback) {
  const number = Math.floor(Number(value));
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

export function imageThumbnailCacheDirectory(
  cacheDirectory = GLib.get_user_cache_dir(),
  appId = APP_ID,
) {
  return GLib.build_filenamev([cacheDirectory, appId, 'image-thumbnails']);
}

export function imageThumbnailCachePath(
  sourcePath,
  {
    appId = APP_ID,
    cacheDirectory = GLib.get_user_cache_dir(),
    fileSize = 0,
    maxHeight = IMAGE_THUMBNAIL_MAX_HEIGHT,
    maxWidth = IMAGE_THUMBNAIL_MAX_WIDTH,
    modifiedTime = 0,
  } = {},
) {
  const canonicalPath = GLib.canonicalize_filename(String(sourcePath ?? ''), null);
  const identity = JSON.stringify([
    canonicalPath,
    Number(fileSize),
    Number(modifiedTime),
    positiveLimit(maxWidth, IMAGE_THUMBNAIL_MAX_WIDTH),
    positiveLimit(maxHeight, IMAGE_THUMBNAIL_MAX_HEIGHT),
  ]);
  const digest = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, identity, -1);
  return GLib.build_filenamev([
    imageThumbnailCacheDirectory(cacheDirectory, appId),
    `${digest}.png`,
  ]);
}

function sourceMetadata(source, modifiedTime, fileSize, cancellable) {
  if (modifiedTime !== null && fileSize !== null) return { fileSize, modifiedTime };

  const info = source.query_info(
    `${Gio.FILE_ATTRIBUTE_STANDARD_SIZE},${Gio.FILE_ATTRIBUTE_TIME_MODIFIED}`,
    Gio.FileQueryInfoFlags.NONE,
    cancellable,
  );
  return {
    fileSize: fileSize ?? Number(info.get_size()),
    modifiedTime:
      modifiedTime ?? Number(info.get_attribute_uint64(Gio.FILE_ATTRIBUTE_TIME_MODIFIED)),
  };
}

function pruneThumbnailCache(directoryPath, keepPath, maxEntries = MAX_CACHE_ENTRIES) {
  let enumerator;
  try {
    const directory = Gio.File.new_for_path(directoryPath);
    enumerator = directory.enumerate_children(
      `${Gio.FILE_ATTRIBUTE_STANDARD_NAME},${Gio.FILE_ATTRIBUTE_STANDARD_TYPE},${Gio.FILE_ATTRIBUTE_TIME_MODIFIED}`,
      Gio.FileQueryInfoFlags.NONE,
      null,
    );
    const entries = [];
    for (let info = enumerator.next_file(null); info; info = enumerator.next_file(null)) {
      const name = info.get_name();
      if (
        info.get_file_type() !== Gio.FileType.REGULAR ||
        name.startsWith('.') ||
        !name.endsWith('.png')
      )
        continue;
      entries.push({
        modifiedTime: Number(info.get_attribute_uint64(Gio.FILE_ATTRIBUTE_TIME_MODIFIED)),
        path: GLib.build_filenamev([directoryPath, name]),
      });
    }
    entries.sort((left, right) => right.modifiedTime - left.modifiedTime);
    for (const entry of entries.slice(maxEntries)) {
      if (entry.path !== keepPath) Gio.File.new_for_path(entry.path).delete(null);
    }
  } catch (_error) {
    // Cache pruning is best effort and must not hide an otherwise valid preview.
  } finally {
    try {
      enumerator?.close(null);
    } catch (_error) {
      // The enumerator may already be closed after a failed read.
    }
  }
}

function readStreamAsync(file, cancellable) {
  return new Promise((resolve, reject) => {
    file.read_async(GLib.PRIORITY_DEFAULT_IDLE, cancellable, (source, result) => {
      try {
        resolve(source.read_finish(result));
      } catch (error) {
        reject(error);
      }
    });
  });
}

function decodeScaledPixbufAsync(inputStream, width, height, cancellable) {
  return new Promise((resolve, reject) => {
    GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
      inputStream,
      width,
      height,
      true,
      cancellable,
      (_object, result) => {
        try {
          resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(result));
        } catch (error) {
          reject(error);
        }
      },
    );
  });
}

function replaceStreamAsync(file, cancellable) {
  return new Promise((resolve, reject) => {
    file.replace_async(
      null,
      false,
      Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION,
      GLib.PRIORITY_DEFAULT_IDLE,
      cancellable,
      (source, result) => {
        try {
          resolve(source.replace_finish(result));
        } catch (error) {
          reject(error);
        }
      },
    );
  });
}

function savePngStreamAsync(pixbuf, outputStream, cancellable) {
  return new Promise((resolve, reject) => {
    pixbuf.save_to_streamv_async(
      outputStream,
      'png',
      ['compression'],
      ['1'],
      cancellable,
      (_object, result) => {
        try {
          resolve(GdkPixbuf.Pixbuf.save_to_stream_finish(result));
        } catch (error) {
          reject(error);
        }
      },
    );
  });
}

export async function generateImageThumbnail({
  appId = APP_ID,
  cacheDirectory = GLib.get_user_cache_dir(),
  cancellable = null,
  fileSize = null,
  maxHeight = IMAGE_THUMBNAIL_MAX_HEIGHT,
  maxWidth = IMAGE_THUMBNAIL_MAX_WIDTH,
  modifiedTime = null,
  sourcePath,
}) {
  const inputPath = String(sourcePath ?? '');
  if (!inputPath || !GLib.path_is_absolute(inputPath))
    throw new Error('Choose a local image for its preview.');
  if (cancellable?.is_cancelled()) throw cancellationError();

  const source = Gio.File.new_for_path(inputPath);
  let metadata;
  try {
    metadata = sourceMetadata(source, modifiedTime, fileSize, cancellable);
  } catch (error) {
    if (isImageThumbnailCancellation(error)) throw cancellationError();
    if (error?.matches?.(Gio.io_error_quark(), Gio.IOErrorEnum.NOT_FOUND))
      throw new Error('The image is no longer available.');
    throw error;
  }

  const boundedWidth = positiveLimit(maxWidth, IMAGE_THUMBNAIL_MAX_WIDTH);
  const boundedHeight = positiveLimit(maxHeight, IMAGE_THUMBNAIL_MAX_HEIGHT);
  const outputPath = imageThumbnailCachePath(inputPath, {
    appId,
    cacheDirectory,
    ...metadata,
    maxHeight: boundedHeight,
    maxWidth: boundedWidth,
  });
  const output = Gio.File.new_for_path(outputPath);
  if (GLib.file_test(outputPath, GLib.FileTest.EXISTS)) return outputPath;

  let targetWidth = boundedWidth;
  let targetHeight = boundedHeight;
  try {
    const inspected = inspectImagePath(inputPath);
    targetWidth = Math.min(inspected.width, boundedWidth);
    targetHeight = Math.min(inspected.height, boundedHeight);
  } catch {
    // Let the async pixbuf decoder report unreadable or unsupported inputs.
  }

  const directory = GLib.path_get_dirname(outputPath);
  if (GLib.mkdir_with_parents(directory, 0o700) !== 0)
    throw new Error('Could not create the private image preview cache.');
  if (GLib.chmod(directory, 0o700) !== 0)
    throw new Error('Could not secure the private image preview cache.');

  const temporaryPath = GLib.build_filenamev([directory, `.${GLib.uuid_string_random()}.tmp.png`]);
  const temporary = Gio.File.new_for_path(temporaryPath);
  let inputStream = null;
  let outputStream = null;
  try {
    inputStream = await readStreamAsync(source, cancellable);
    const decoded = await decodeScaledPixbufAsync(
      inputStream,
      targetWidth,
      targetHeight,
      cancellable,
    );
    const oriented = decoded.apply_embedded_orientation() ?? decoded;
    if (cancellable?.is_cancelled()) throw cancellationError();

    outputStream = await replaceStreamAsync(temporary, cancellable);
    await savePngStreamAsync(oriented, outputStream, cancellable);
    outputStream.close(null);
    outputStream = null;

    if (cancellable?.is_cancelled()) throw cancellationError();
    if (GLib.chmod(temporaryPath, 0o600) !== 0)
      throw new Error('Could not secure the image preview.');
    try {
      temporary.move(output, Gio.FileCopyFlags.NONE, null, null);
    } catch (error) {
      if (!error.matches?.(Gio.io_error_quark(), Gio.IOErrorEnum.EXISTS)) throw error;
    }
    pruneThumbnailCache(directory, outputPath);
    return outputPath;
  } catch (error) {
    throw isImageThumbnailCancellation(error) || cancellable?.is_cancelled()
      ? cancellationError()
      : error;
  } finally {
    try {
      inputStream?.close(null);
    } catch {
      // Ignore stream close errors during cleanup.
    }
    try {
      outputStream?.close(null);
    } catch {
      // Ignore stream close errors during cleanup.
    }
    if (GLib.file_test(temporaryPath, GLib.FileTest.EXISTS)) GLib.unlink(temporaryPath);
  }
}

export class ImageThumbnailQueue {
  constructor({ maxConcurrent = DEFAULT_MAX_CONCURRENT, runJob = generateImageThumbnail } = {}) {
    this._active = 0;
    this._maxConcurrent = Math.max(1, Math.floor(Number(maxConcurrent) || 1));
    this._pending = [];
    this._runJob = runJob;
  }

  request(options) {
    const cancellable = options?.cancellable ?? null;
    if (cancellable?.is_cancelled()) return Promise.reject(cancellationError());

    return new Promise((resolve, reject) => {
      const job = {
        cancellable,
        cancellationSignalId: 0,
        options,
        reject,
        resolve,
        settled: false,
        started: false,
      };
      job.cancellationSignalId =
        cancellable?.connect(() => {
          job.cancellationSignalId = 0;
          if (job.started || job.settled) return;
          const index = this._pending.indexOf(job);
          if (index >= 0) this._pending.splice(index, 1);
          job.settled = true;
          reject(cancellationError());
        }) ?? 0;
      this._pending.push(job);
      this._drain();
    });
  }

  _drain() {
    while (this._active < this._maxConcurrent && this._pending.length > 0) {
      const job = this._pending.shift();
      if (job.settled) continue;
      job.started = true;
      this._active++;
      Promise.resolve(this._runJob(job.options))
        .then((path) => this._settle(job, job.resolve, path))
        .catch((error) => this._settle(job, job.reject, error))
        .finally(() => {
          this._active--;
          this._drain();
        });
    }
  }

  _settle(job, callback, value) {
    if (job.settled) return;
    job.settled = true;
    if (job.cancellationSignalId) job.cancellable.disconnect(job.cancellationSignalId);
    job.cancellationSignalId = 0;
    callback(value);
  }
}
