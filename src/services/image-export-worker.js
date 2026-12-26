import Gdk from 'gi://Gdk?version=4.0';
import GdkPixbuf from 'gi://GdkPixbuf?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import Cairo from 'cairo';
import System from 'system';

import { ImageDocument } from '../editor/document.js';
import { renderCompositionToSurface, renderDocumentToSurface } from '../editor/renderer.js';
import { exportFormat } from '../model/export.js';

function loadStagedSource(directory, descriptor) {
  const rawPath = GLib.build_filenamev([directory, 'source.raw']);
  if (descriptor && GLib.file_test(rawPath, GLib.FileTest.EXISTS)) {
    const width = Math.trunc(Number(descriptor.width));
    const height = Math.trunc(Number(descriptor.height));
    const rowstride = Math.trunc(Number(descriptor.rowstride));
    const bitsPerSample = Math.trunc(Number(descriptor.bitsPerSample ?? 8));
    const hasAlpha = Boolean(descriptor.hasAlpha);
    const channels = Math.trunc(Number(descriptor.nChannels ?? (hasAlpha ? 4 : 3)));
    const colorspace = descriptor.colorspace ?? GdkPixbuf.Colorspace.RGB;

    if (width < 1 || height < 1 || rowstride < width * channels || bitsPerSample !== 8)
      throw new Error('The staged source pixel metadata is invalid.');

    const [bytes] = Gio.File.new_for_path(rawPath).load_bytes(null);
    const minimumBytes = (height - 1) * rowstride + width * channels;
    if (bytes.get_size() < minimumBytes)
      throw new Error('The staged source pixel data is incomplete.');

    return GdkPixbuf.Pixbuf.new_from_bytes(
      bytes,
      colorspace,
      hasAlpha,
      bitsPerSample,
      width,
      height,
      rowstride,
    );
  }

  return GdkPixbuf.Pixbuf.new_from_file(GLib.build_filenamev([directory, 'source.png']));
}

// This process receives only a private staging directory. All expensive Cairo
// drawing and image encoding happen here, away from the GTK main loop.
try {
  const directory = ARGV[0];
  const [, bytes] = GLib.file_get_contents(GLib.build_filenamev([directory, 'snapshot.json']));
  const snapshot = JSON.parse(new TextDecoder().decode(bytes));
  exportFormat('image', snapshot.format);
  const source = loadStagedSource(directory, snapshot.source);
  const document = ImageDocument.fromJSON(snapshot.image);
  print('rendering');
  const surface = snapshot.share
    ? renderCompositionToSurface(
        source,
        document,
        snapshot.canvas ? ImageDocument.fromJSON(snapshot.canvas) : null,
        snapshot.share,
      )
    : renderDocumentToSurface(source, document);
  const outputPath = GLib.build_filenamev([directory, 'output']);
  try {
    print('encoding');
    if (snapshot.format === 'png') surface.writeToPNG(outputPath);
    else {
      const width = surface.getWidth();
      const height = surface.getHeight();
      const opaque = new Cairo.ImageSurface(Cairo.Format.RGB24, width, height);
      const context = new Cairo.Context(opaque);
      try {
        context.setSourceRGB(1, 1, 1);
        context.paint();
        context.setSourceSurface(surface, 0, 0);
        context.paint();
        opaque.flush();
        const pixbuf = Gdk.pixbuf_get_from_surface(opaque, 0, 0, width, height);
        if (!pixbuf) throw new Error('Could not convert the rendered image for JPEG export.');
        pixbuf.savev(outputPath, 'jpeg', ['quality'], ['95']);
      } finally {
        context.$dispose();
        opaque.finish();
      }
    }
  } finally {
    surface.finish();
  }
} catch (error) {
  printerr(error.message);
  System.exit(1);
}
