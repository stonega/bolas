import GdkPixbuf from 'gi://GdkPixbuf?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import System from 'system';

import {
  generateImageThumbnail,
  IMAGE_THUMBNAIL_MAX_HEIGHT,
  IMAGE_THUMBNAIL_MAX_WIDTH,
  ImageThumbnailQueue,
  imageThumbnailCacheDirectory,
  imageThumbnailCachePath,
  isImageThumbnailCancellation,
} from '../src/services/image-thumbnail.js';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertPrivate(path, message) {
  const mode = Gio.File.new_for_path(path)
    .query_info(Gio.FILE_ATTRIBUTE_UNIX_MODE, Gio.FileQueryInfoFlags.NONE, null)
    .get_attribute_uint32(Gio.FILE_ATTRIBUTE_UNIX_MODE);
  assert((mode & 0o077) === 0, message);
}

function removeTree(path) {
  const file = Gio.File.new_for_path(path);
  if (!file.query_exists(null)) return;
  if (
    file.query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null) === Gio.FileType.DIRECTORY
  ) {
    const entries = file.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
    try {
      for (let entry = entries.next_file(null); entry; entry = entries.next_file(null))
        removeTree(file.get_child(entry.get_name()).get_path());
    } finally {
      entries.close(null);
    }
  }
  file.delete(null);
}

const root = GLib.dir_make_tmp('bolas-image-thumb-test-XXXXXX');
const cacheDirectory = GLib.build_filenamev([root, 'cache']);
const largePath = GLib.build_filenamev([root, 'large.png']);
const smallPath = GLib.build_filenamev([root, 'small.png']);
const appId = 'io.test.Bolas';

let exitCode = 1;
const loop = new GLib.MainLoop(null, false);

async function runTests() {
  const large = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8, 1200, 800);
  large.fill(0x2266aaff);
  large.savev(largePath, 'png', [], []);

  const small = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8, 32, 24);
  small.fill(0xcc4422ff);
  small.savev(smallPath, 'png', [], []);

  const pathA = imageThumbnailCachePath(largePath, {
    appId,
    cacheDirectory,
    fileSize: 100,
    modifiedTime: 200,
  });
  const pathB = imageThumbnailCachePath(largePath, {
    appId,
    cacheDirectory,
    fileSize: 101,
    modifiedTime: 200,
  });
  const pathC = imageThumbnailCachePath(largePath, {
    appId,
    cacheDirectory,
    fileSize: 100,
    modifiedTime: 201,
  });
  assert(pathA !== pathB, 'cache path must change when file size changes');
  assert(pathA !== pathC, 'cache path must change when modified time changes');
  assert(
    pathA.startsWith(imageThumbnailCacheDirectory(cacheDirectory, appId)),
    'cache path must live inside private image-thumbnails directory',
  );

  // Large image is scaled down within default bounds and saved privately
  const thumbPath = await generateImageThumbnail({
    appId,
    cacheDirectory,
    sourcePath: largePath,
  });
  assert(GLib.file_test(thumbPath, GLib.FileTest.EXISTS), 'thumbnail file was not created');
  assertPrivate(thumbPath, 'thumbnail file permissions are not private');
  assertPrivate(
    imageThumbnailCacheDirectory(cacheDirectory, appId),
    'thumbnail cache directory permissions are not private',
  );
  const thumbPixbuf = GdkPixbuf.Pixbuf.new_from_file(thumbPath);
  assert(
    thumbPixbuf.get_width() <= IMAGE_THUMBNAIL_MAX_WIDTH &&
      thumbPixbuf.get_height() <= IMAGE_THUMBNAIL_MAX_HEIGHT,
    'thumbnail exceeded maximum bounds',
  );
  assert(
    thumbPixbuf.get_width() === 405 && thumbPixbuf.get_height() === 270,
    `unexpected scaled thumbnail size: ${thumbPixbuf.get_width()}x${thumbPixbuf.get_height()}`,
  );

  // Cache hit returns the same file without overwriting it
  const sentinel = new Uint8Array([1, 2, 3, 4]);
  GLib.file_set_contents(thumbPath, sentinel);
  const cachedPath = await generateImageThumbnail({
    appId,
    cacheDirectory,
    sourcePath: largePath,
  });
  assert(cachedPath === thumbPath, 'cache hit returned a different path');
  const [, cachedBytes] = GLib.file_get_contents(cachedPath);
  assert(cachedBytes.length === sentinel.length, 'cache hit regenerated existing thumbnail');

  // Small image is not upscaled
  const smallThumbPath = await generateImageThumbnail({
    appId,
    cacheDirectory,
    sourcePath: smallPath,
  });
  const smallThumb = GdkPixbuf.Pixbuf.new_from_file(smallThumbPath);
  assert(
    smallThumb.get_width() === 32 && smallThumb.get_height() === 24,
    'small image thumbnail was unexpectedly upscaled',
  );

  // Pre-cancelled request rejects as cancellation
  const cancelled = new Gio.Cancellable();
  cancelled.cancel();
  let gotCancel = false;
  try {
    await generateImageThumbnail({
      appId,
      cacheDirectory,
      cancellable: cancelled,
      sourcePath: largePath,
    });
  } catch (error) {
    gotCancel = isImageThumbnailCancellation(error);
  }
  assert(gotCancel, 'cancelled thumbnail generation did not report cancellation');

  // Queue enforces concurrency limit and cancels queued work cleanly
  let active = 0;
  let peakActive = 0;
  const resolvers = [];
  const started = [];
  const queue = new ImageThumbnailQueue({
    maxConcurrent: 2,
    runJob: (options) => {
      started.push(options.id);
      active++;
      peakActive = Math.max(peakActive, active);
      return new Promise((resolve) => {
        resolvers.push(() => {
          active--;
          resolve(`/tmp/thumb-${options.id}.png`);
        });
      });
    },
  });

  const job1 = queue.request({ id: 1 });
  const job2 = queue.request({ id: 2 });
  const cancel3 = new Gio.Cancellable();
  const job3 = queue.request({ cancellable: cancel3, id: 3 });
  const job4 = queue.request({ id: 4 });

  assert(peakActive === 2, `queue exceeded maxConcurrent=2 (peak=${peakActive})`);
  cancel3.cancel();

  let job3Cancelled = false;
  try {
    await job3;
  } catch (error) {
    job3Cancelled = isImageThumbnailCancellation(error);
  }
  assert(job3Cancelled, 'queued job did not cancel immediately');

  while (resolvers.length > 0) {
    const finish = resolvers.shift();
    finish();
    await Promise.resolve();
    await Promise.resolve();
  }
  const [res1, res2, res4] = await Promise.all([job1, job2, job4]);
  assert(
    res1 === '/tmp/thumb-1.png' && res2 === '/tmp/thumb-2.png' && res4 === '/tmp/thumb-4.png',
    'queue results mismatched',
  );
  assert(!started.includes(3), 'cancelled queued job should never have started');
  assert(peakActive === 2, 'queue peak concurrency exceeded limit');

  print('image thumbnail cache and queue rules are valid');
  exitCode = 0;
}

runTests()
  .catch((error) => {
    printerr(error.stack ?? error.message);
    exitCode = 1;
  })
  .finally(() => {
    removeTree(root);
    loop.quit();
  });

loop.run();
System.exit(exitCode);
