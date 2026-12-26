import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';

import { exportFormat } from '../model/export.js';
import { checkExportCancellation, runExportProcess } from './export-process.js';
import { sliceGLibBytes } from './glib-bytes.js';

export async function writeBytesAsync(stream, bytes, cancellable, sliceOptions = undefined) {
  const total = bytes.get_size();
  let offset = 0;

  while (offset < total) {
    const chunk =
      offset === 0 ? bytes : sliceGLibBytes(bytes, offset, total - offset, sliceOptions);
    const written = await new Promise((resolve, reject) => {
      stream.write_bytes_async(chunk, GLib.PRIORITY_DEFAULT, cancellable, (source, result) => {
        try {
          resolve(source.write_bytes_finish(result));
        } catch (error) {
          reject(error);
        }
      });
    });

    if (written <= 0) throw new Error('Could not write temporary image export data.');
    offset += written;
  }
}

async function saveSourcePixels(pixbuf, file, cancellable) {
  const bytes = pixbuf.read_pixel_bytes();
  const stream = await new Promise((resolve, reject) => {
    file.create_async(
      Gio.FileCreateFlags.PRIVATE,
      GLib.PRIORITY_DEFAULT,
      cancellable,
      (source, result) => {
        try {
          resolve(source.create_finish(result));
        } catch (error) {
          reject(error);
        }
      },
    );
  });
  try {
    await writeBytesAsync(stream, bytes, cancellable);
  } finally {
    await new Promise((resolve, reject) => {
      stream.close_async(GLib.PRIORITY_DEFAULT, null, (source, result) => {
        try {
          resolve(source.close_finish(result));
        } catch (error) {
          reject(error);
        }
      });
    });
  }
}

export async function exportEditedImage({
  sourcePixbuf,
  imageDocument,
  canvasDocument = null,
  share = null,
  sourcePath,
  targetPath,
  format = 'png',
  cancellable = null,
  onProgress = null,
}) {
  const selectedFormat = exportFormat('image', format);
  checkExportCancellation(cancellable);
  if (!sourcePixbuf || !imageDocument) throw new Error('Open an image before exporting.');
  if (!targetPath || !GLib.path_is_absolute(targetPath))
    throw new Error('Choose a local export path.');
  const destination = Gio.File.new_for_path(targetPath);
  if (sourcePath && destination.equal(Gio.File.new_for_path(sourcePath)))
    throw new Error('Choose a new filename. Bolas never overwrites the original image.');
  if (destination.query_exists(cancellable))
    throw new Error(
      `A file named ${destination.get_basename()} already exists. Choose a new filename.`,
    );

  // Capture documents before the first await; the oriented pixels are immutable.
  const snapshot = JSON.stringify({
    image: imageDocument.toJSON(),
    canvas: canvasDocument?.toJSON() ?? null,
    share,
    format,
    source: {
      bitsPerSample: sourcePixbuf.get_bits_per_sample(),
      colorspace: sourcePixbuf.get_colorspace(),
      hasAlpha: sourcePixbuf.get_has_alpha(),
      height: sourcePixbuf.get_height(),
      nChannels: sourcePixbuf.get_n_channels(),
      rowstride: sourcePixbuf.get_rowstride(),
      width: sourcePixbuf.get_width(),
    },
  });
  const directory = GLib.path_get_dirname(targetPath);
  if (GLib.mkdir_with_parents(directory, 0o700) !== 0)
    throw new Error('Could not create the image export directory.');
  const staging = GLib.build_filenamev([directory, `.bolas-export-${GLib.uuid_string_random()}`]);
  // Gio refuses an existing directory, keeping cleanup confined to files we own.
  Gio.File.new_for_path(staging).make_directory(cancellable);
  if (GLib.chmod(staging, 0o700) !== 0) {
    GLib.rmdir(staging);
    throw new Error('Could not secure temporary image export files.');
  }
  const sourceFile = Gio.File.new_for_path(GLib.build_filenamev([staging, 'source.raw']));
  const snapshotFile = Gio.File.new_for_path(GLib.build_filenamev([staging, 'snapshot.json']));
  const outputPath = GLib.build_filenamev([staging, 'output']);
  try {
    onProgress?.({ fraction: null, message: 'Preparing image…' });
    await saveSourcePixels(sourcePixbuf, sourceFile, cancellable);
    await new Promise((resolve, reject) => {
      snapshotFile.replace_contents_async(
        new TextEncoder().encode(snapshot),
        null,
        false,
        Gio.FileCreateFlags.PRIVATE,
        cancellable,
        (source, result) => {
          try {
            resolve(source.replace_contents_finish(result));
          } catch (error) {
            reject(error);
          }
        },
      );
    });
    const worker = Gio.File.new_for_uri(import.meta.url)
      .get_parent()
      .get_child('image-export-worker.js')
      .get_path();
    await runExportProcess(['gjs', '-m', worker, staging], {
      cancellable,
      failureMessage: 'Image export failed.',
      unavailableMessage: 'The GJS image exporter is unavailable.',
      onLine: (line) => {
        const message = { rendering: 'Rendering image…', encoding: 'Encoding image…' }[line];
        if (message) onProgress?.({ fraction: null, message });
      },
    });
    checkExportCancellation(cancellable);
    onProgress?.({ fraction: null, message: 'Finishing export…' });
    if (GLib.chmod(outputPath, 0o600) !== 0)
      throw new Error('Could not secure the exported image.');
    Gio.File.new_for_path(outputPath).move(destination, Gio.FileCopyFlags.NONE, cancellable, null);
    onProgress?.({ fraction: 1, message: 'Export complete' });
    return { path: targetPath, mimeType: selectedFormat.mimeType };
  } finally {
    for (const name of ['source.raw', 'source.png', 'snapshot.json', 'render.png', 'output']) {
      const path = GLib.build_filenamev([staging, name]);
      if (GLib.file_test(path, GLib.FileTest.EXISTS)) GLib.unlink(path);
    }
    GLib.rmdir(staging);
  }
}
