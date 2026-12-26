# Image and video export

`presentExportDialog()` in `src/window.js` owns the shared `Adw.Dialog`, format
row, native destination chooser, status label, progress bar, and Cancel/Done
controls. `model/export.js` defines PNG/JPEG and WebM/MP4, their MIME types and
extensions, and timestamp progress parsing. A mismatched known extension is
replaced when the user chooses another format. Non-local chooser results are
rejected explicitly.

The modal's primary action is labeled Export. Its action row gives Cancel and
Export/Done buttons a minimum height of 44 logical pixels. Progress uses a
cohesive vertical block (`spacing: 6`) containing a horizontal progress row
above a full-width status label:

- The progress row pairs an expanding `Gtk.ProgressBar` (`show_text: false`,
  vertically centered, with an `Export progress` accessible label and dynamic
  accessible description) with a right-aligned, vertically centered `Gtk.Label`
  styled with native `caption`, `dim-label`, and `numeric` classes for the
  inline percentage (`0%`–`100%`).
- During indeterminate pulsing (`fraction === null`), the percentage label is
  hidden so the bar spans the full row width without a blank right gap.
- During determinate progress (`0 <= fraction <= 1`) and `100%` completion, the
  percentage label appears inline to the right of the bar.
- In initial, file-chooser, cancelled, and error states, the progress row is
  hidden, the fraction is reset to `0`, and the percentage label is hidden and
  cleared.
- Progress status appears below the progress row across the full dialog width
  with native `caption` and `dim-label` styles for smaller, muted gray text.
  Errors retain the `error` style for visibility.

`exportProgressPresentation()` and `applyExportProgressPresentation()` in
`src/window.js` encapsulate this state mapping so deterministic unit tests in
`tests/test-export-dialog.js` verify every state without launching native
dialogs or requiring a live desktop session.

One cancellable covers the chooser and export. Format and Export controls are
disabled while it is active, so repeated clicks cannot launch concurrent jobs.
Closing the active dialog requests cancellation and waits for cleanup; disposing
the workspace cancels the job, stops progress animation, and suppresses late UI
updates. Errors stay in the dialog with controls re-enabled for retry. Export
does not change the project's saved fingerprint.

`services/export-process.js` starts children without a shell, drains stdout
incrementally, retains only a bounded stderr tail, and waits for process exit
after cancellation before permitting staging cleanup. Video encoding reads
FFmpeg `-progress pipe:1` records. `out_time_us` is divided by the selected
duration after speed adjustment, kept monotonic, and capped at 99% until the
container is finished and moved into place.

MP4 uses x264 when present and OpenH264 otherwise, with AAC audio and fast-start
container metadata. Encoder discovery is asynchronous. x264 uses CRF 23;
OpenH264 uses 8 Mbit/s. WebM keeps the existing VP9 CRF 32 and Opus settings.
Missing encoders produce an actionable error instead of silently changing format.

Image export asynchronously writes the immutable oriented source pixbuf's raw
pixel bytes (`source.raw`) into a private staging directory beside the
destination alongside a JSON snapshot containing pixel metadata, the image
document, canvas document, composition options, and format. A separate GJS
worker reconstructs the `GdkPixbuf` directly from `source.raw` without an
intermediate PNG encode/decode round-trip and invokes the existing
full-resolution renderer. PNG retains alpha via `Cairo.ImageSurface.writeToPNG`;
JPEG composites onto white, converts directly via `Gdk.pixbuf_get_from_surface`,
and encodes at quality 95 without a temporary PNG round-trip. Image progress
pulses through actual preparation, rendering, encoding, and finalization stages
because the native image encoders do not expose percentages.

Only a completed, mode-0600 file is moved to the destination with
`Gio.FileCopyFlags.NONE`; an existing destination, including one created during
rendering, is refused. The source and unrelated files are never replaced. Worker
inputs and partial output are removed on success, failure, or cancellation.
The worker and new service/model modules are included in the Meson installation.

Run `bun run check` for deterministic and integration checks. The image test
compares output against the live renderer, exercises JPEG transparency,
cancellation, progress, main-loop responsiveness, and destination protection.
Video tests render both containers where H.264 encoding is available, inspect
codecs and audio, and verify edited duration and progress. On systems with only
Fedora's `noopenh264` placeholder, they verify MP4 failure and cleanup instead;
WebM tests always run. Native UI smoke checks remain separate from these tests.

Runnable service examples:

```sh
gjs -m examples/export-image.js input.png output.jpg jpeg
gjs -m examples/edit-video.js input.webm output.mp4 0 3 --mp4
```
