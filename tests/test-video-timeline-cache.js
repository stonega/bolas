import Cairo from 'cairo';
import System from 'system';

import { TIMELINE_PLAYHEAD_REDRAW_EPSILON_PX, TimelineLayerCache } from '../src/video/timeline.js';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

try {
  const cache = new TimelineLayerCache();
  const target = new Cairo.ImageSurface(Cairo.Format.ARGB32, 320, 120);
  const cr = new Cairo.Context(target);

  try {
    let staticDrawCalls = 0;
    const drawStatic = (staticCr, width, height) => {
      staticDrawCalls++;
      staticCr.setSourceRGB(0.1, 0.2, 0.3);
      staticCr.rectangle(0, 0, width, height);
      staticCr.fill();
    };

    cache.paint(cr, 320, 120, 1, drawStatic);
    assert(
      cache.buildCount === 1 && staticDrawCalls === 1,
      'initial paint must build static layer',
    );

    // Subsequent playback frames with the same geometry/version must reuse the cached surface.
    for (let frame = 0; frame < 10; frame++) cache.paint(cr, 320, 120, 1, drawStatic);
    assert(
      cache.buildCount === 1 && staticDrawCalls === 1,
      'unchanged static layer must not be redrawn across playback frames',
    );

    // Sub-pixel playhead movement below epsilon must skip redraw; movement >= epsilon must redraw.
    assert(
      cache.shouldRedrawForPlayhead(100),
      'playhead must redraw before any position has been recorded',
    );
    cache.recordPlayheadX(100);
    assert(
      !cache.shouldRedrawForPlayhead(100 + TIMELINE_PLAYHEAD_REDRAW_EPSILON_PX * 0.5),
      'sub-pixel playhead drift below threshold must skip redraw',
    );
    assert(
      cache.shouldRedrawForPlayhead(100 + TIMELINE_PLAYHEAD_REDRAW_EPSILON_PX),
      'playhead movement at or above threshold must trigger redraw',
    );

    // Invalidating static state (edit, selection, focus) must force a rebuild and reset playhead memory.
    cache.invalidate();
    assert(
      cache.shouldRedrawForPlayhead(100),
      'invalidation must clear the last drawn playhead coordinate',
    );
    cache.paint(cr, 320, 120, 1, drawStatic);
    assert(cache.buildCount === 2, 'invalidation must rebuild the cached static surface');

    // DPI scale factor change must rebuild the cached surface at the new device scale.
    cache.paint(cr, 320, 120, 2, drawStatic);
    assert(cache.buildCount === 3, 'DPI scale factor change must rebuild the static surface');

    // Resize must rebuild the cached surface.
    cache.paint(cr, 480, 120, 2, drawStatic);
    assert(cache.buildCount === 4, 'size change must rebuild the static surface');

    // Disposing must release the surface and force a clean rebuild if painted again.
    cache.dispose();
    cache.paint(cr, 480, 120, 2, drawStatic);
    assert(cache.buildCount === 5, 'painting after dispose must rebuild the static surface');
  } finally {
    cache.dispose();
    cr.$dispose();
    target.finish();
  }

  print('video timeline layer cache is valid');
  System.exit(0);
} catch (error) {
  printerr(error.stack ?? error.message);
  System.exit(1);
}
