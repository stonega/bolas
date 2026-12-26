# Video editor interaction performance

The video workspace keeps pointer input, media decoding, and GTK presentation
updates on separate schedules. Timeline drag signals retain only their newest
seek, trim, or timed-block resize request and apply it from a widget frame-clock callback. Media
timestamp, playing, and seeking notifications use a second latest-value
coalescer. Neither path may issue more than one presentation update per display
frame.

A timestamp-only update changes the timeline playhead, time label, active
caption, active blur regions, and imported-video transform. During playback a
continuous GTK frame-clock callback drives these values. The `GtkMediaFile`
paintable invalidates itself when a decoded frame is ready, so the playback tick
must not also call `queue_draw()` on the video picture. `GtkMediaStream` backends
may report timestamps much less often than the display refresh rate, so
`PlaybackClock` advances from the latest report with monotonic frame time and
reconciles forward when a newer backend timestamp arrives. Pause and seek states
still use the exact media or requested timestamp.
The update does not normalize
the complete timeline model, synchronize unrelated controls, reset widget
allocations, or repaint the background: `VideoEditorView` passes
`{ normalized: true }` to `videoSourceTransformAt()`, `resizeVideoTimelineBlock()`,
and `VideoTimeline.setTimeline()` for edits it already normalized while keeping
the public `normalizeVideoEdit()` API defensive against arbitrary or mutated
inputs. Full preview layout and Cairo backdrop
painting occur only when source geometry or share-canvas settings change.
The composed canvas is contain-fitted against the complete preview allocation
without an additional outer inset; presentation padding applies only between
the canvas edge and the imported recording.
Recording transforms are keyed and `VideoEffectPicture.setBlurRegions()`
compares blur region fields directly without allocating or stringifying when
unchanged, so unchanged effect state does not replace the GSK transform or
invalidate the video render node.

`VideoTimeline` caches its static layers (background, ruler, lane troughs,
video/audio clips, waveform bars, effect blocks, hints, and focus outline) onto
a DPI-scaled offscreen `Cairo.ImageSurface` (`TimelineLayerCache`) that rebuilds
only when timeline edits, selection, focus, size, or scale factor change.
Playhead-only ticks blit the cached surface and paint only the playhead line and
indicator, skipping `queue_draw()` when the playhead shifts by less than
`0.25 px`.

Direct blur-region drag updates use their own latest-value frame coalescer.
Pointer motion is converted from preview pixels to normalized source-video
coordinates immediately, but edit updates, timeline repainting, and the
effect-aware picture update run at most once per display frame. Releasing the
pointer flushes the final geometry so no last movement is lost. Pointer hover
cursor updates in both `VideoTimeline` and `VideoEditorView` cache the active
cursor name so unchanged motion events do not call `set_cursor_from_name()`.

Trim dragging combines edit normalization and seeking into one synchronization
pass. `GtkMediaStream` seeks may finish asynchronously, so the requested target
remains the visible playhead while GTK reports an active seek. A later media
notification reconciles the preview with the stream timestamp.

Timed-block edge dragging uses the same latest-value coalescer. Each presented
resize updates only the affected block, redraws the timeline, and refreshes
only the active caption, blur, or zoom preview state. Resizing a generated
input-focus block makes it a user-owned edit so a later automatic-focus scan
cannot replace the deliberate range.

Automatic input-focus analysis streams sampled grayscale PGM frames directly
from FFmpeg's stdout (`-f image2pipe -vcodec pgm pipe:1`) with bounded decoding
threads (`min(4, CPUs)`), `flags=fast_bilinear` downscaling, and a 480-frame
cap—eliminating temporary disk files and synchronous directory cleanup.
`PgmStreamParser` parses frames incrementally on `GLib.PRIORITY_DEFAULT_IDLE`
reads, and `changedComponents()` reuses flat typed arrays with early-exit on
whole-frame changes above 18% so analysis overlaps with FFmpeg decoding without
stalling the GTK main loop.

Video export memoizes the `availableH264Encoder()` probe, stages temporary
share backdrop and rounded-corner mask assets asynchronously as raw RGBA pixel
buffers (`-f rawvideo`), loops those single-frame inputs in FFmpeg memory
(`loop=-1:size=1`, `alphamerge=eof_action=repeat`) instead of re-decoding PNGs
30 times per second, and gates `boxblur` with `enable='between(t,...)'` so
inactive frames skip blur work.

Video thumbnail generation scales `VideoThumbnailQueue` concurrency to
`clamp(floor(CPUs / 2), 2, 6)`, deduplicates concurrent in-flight requests by
cache key with per-waiter cancellation safety, performs metadata/existence
checks asynchronously, and runs cache pruning asynchronously and throttled in
the background. Repeated video workspace saves (`Ctrl+S`) reuse the cached
source asset when file size and mtime are unchanged, clearing the cache on
editor disposal.

`LatestFrameCoalescer` and `PlaybackClock` are independent of GTK so deterministic
tests can verify that rapid updates schedule one frame, the newest value wins,
and playback advances at display-frame cadence even when backend timestamp
notifications are sparse. Integration tests continue to cover automatic-focus
detection and cancellation.

Back navigation first cancels export, automatic-focus analysis, workspace I/O,
queued interaction updates, and playback. The video workspace then uses a
non-animated programmatic navigation pop. Animating its live media paintable,
nested preview transforms, and Cairo-rendered backdrop as one outgoing surface
creates a large synchronous compositing cost on the GTK main loop. Image
workspace navigation remains animated, and video resources are still released
when the outgoing page reports that it is hidden.
