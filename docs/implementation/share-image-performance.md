# Unified image-composition performance

The image workspace keeps full-resolution rendering separate from its live
preview. Export and app handoff render from the original oriented pixbuf
plus the live image and canvas documents asynchronously in the image export
worker so Share and Export never block the GTK main loop. The interactive
preview scales only sources whose longest edge exceeds 1600 pixels and caches
a 3-tier Cairo surface pipeline:

1. **Image layer surface** (`renderDocumentToSurface`): rebuilt only when the
   preview pixbuf or image-layer document changes.
2. **Composition backdrop surface** (`renderCompositionBackdropToSurface`):
   rebuilt only when the image layer, share settings, or canvas transforms
   change. `paintShareBackground` maintains a bounded LRU cache (8 entries) of
   pre-scaled canvas background surfaces (both bundled PNG assets and
   procedural gradients), and `paintShadow` uses an `EVEN_ODD` clip inset inside
   the opaque media bounds to avoid rasterizing hidden interior shadow pixels.
3. **Final composed surface** (`renderCanvasAnnotationsToSurface`): blits the
   cached backdrop 1:1 and paints only canvas annotations, allowing smooth
   60+ FPS drawing and dragging.

`pixbufHasTransparency` scans contiguous and padded 4-channel RGBA buffers via
an unrolled `Uint32Array` fast path on little-endian hosts (respecting
rowstride padding and caching results per pixbuf in a `WeakMap`).

Continuous share sliders debounce `Gio.Settings` preference writes (200 ms,
flushed on widget destroy) and only reset viewport fit when `ratioId` changes.
During active drawing/dragging transactions, `ImageDocument` skips per-pointer-move
deep-clone/fingerprint diffing, appends pencil points in O(1) via
`appendPencilPoint`, and defers non-canvas sidebar resync until drag end.

Workspace Save reuses original oriented PNG bytes when available (zero
re-encode cost for static unoriented PNGs and reopened `.bolas` workspaces) or
encodes asynchronously via `encodePixbufPngAsync` so Save never freezes the GTK
main loop.

Presentation canvases are contain-fitted without a reserved stage inset, so
one canvas dimension always reaches the corresponding preview edge. An inset
is applied only when explicitly requested for ordinary image inspection.

Adding a background does not flatten editor annotations. The bounded image
preview is rendered to a Cairo surface, fitted by the shared background painter,
then transformed and annotated by the canvas document. Full-resolution export
repeats the same pipeline from the original pixbuf. Pointer mapping performs the
inverse canvas transform in memory; it does not create an intermediate image.

The background chooser begins with a procedural checkerboard None swatch, then
uses 192 × 84 bundled swatches from
`src/share/backgrounds/swatches/`. These are center-cropped versions of the
1600 × 900 canvas artwork and are installed beside the full assets. Controls
must never decode full canvas backgrounds solely to draw chooser tiles. The
chooser uses a homogeneous GTK flow layout that adds columns as its container
widens and never drops below three columns. Selecting None keeps the panel open,
disables the presentation canvas, and preserves it for later re-enablement.

Still images now enter the unified workspace directly through the main window's
native navigation push. There is no second composer entrance or duplicate live
preview to allocate.

Workspace Save reuses the bounded live composition surface to produce a private
Recents thumbnail no larger than 640 × 400. Home queries its metadata
asynchronously, decodes only that small PNG per visible grid cell, and never opens
the full compressed workspace for card rendering. Unbinding a recycled cell
cancels its metadata request.

Tests cover preview-source bounds, every swatch asset, full composition export,
and reversible layer mapping through crop, rotation, and flip. When changing
this path, also verify entry with an opaque 4K source because opaque-alpha
inspection and Cairo scaling are the most expensive case.
