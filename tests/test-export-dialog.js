import Gio from 'gi://Gio?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import System from 'system';

import { applyExportProgressPresentation, exportProgressPresentation } from '../src/window.js';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function sourceText(pathParts) {
  let file = Gio.File.new_for_uri(import.meta.url)
    .get_parent()
    .get_parent();
  for (const part of pathParts) file = file.get_child(part);
  const [loaded, contents] = file.load_contents(null);
  assert(loaded, `${pathParts.join('/')} could not be read`);
  return new TextDecoder().decode(contents);
}

function createFakeWidgets() {
  const classes = new Set(['caption', 'dim-label']);
  const accessible = new Map();
  let fractionCalls = 0;
  const state = {
    fraction: 0,
    percentLabel: '',
    percentVisible: false,
    progressRowVisible: false,
    progressSectionVisible: false,
    pulsing: false,
    pulseStarts: 0,
    pulseStops: 0,
    statusLabel: '',
    statusVisible: false,
  };
  const widgets = {
    percent: {
      set_label(value) {
        state.percentLabel = value;
      },
      set_visible(value) {
        state.percentVisible = value;
      },
    },
    progress: {
      set_fraction(value) {
        fractionCalls++;
        state.fraction = value;
      },
      update_property(props, values) {
        for (let index = 0; index < props.length; index++) {
          accessible.set(props[index], values[index]);
        }
      },
    },
    progressRow: {
      set_visible(value) {
        state.progressRowVisible = value;
      },
    },
    progressSection: {
      set_visible(value) {
        state.progressSectionVisible = value;
      },
    },
    status: {
      add_css_class(name) {
        classes.add(name);
      },
      remove_css_class(name) {
        classes.delete(name);
      },
      set_label(value) {
        state.statusLabel = value;
      },
      set_visible(value) {
        state.statusVisible = value;
      },
    },
  };
  const pulseControls = {
    startPulse() {
      state.pulsing = true;
      state.pulseStarts++;
    },
    stopPulse() {
      state.pulsing = false;
      state.pulseStops++;
    },
  };
  return {
    accessible,
    classes,
    getFractionCalls: () => fractionCalls,
    pulseControls,
    state,
    widgets,
  };
}

try {
  // 1. Initial state: progress row and status both hidden.
  const initial = exportProgressPresentation();
  assert(!initial.sectionVisible, 'initial state must hide the progress section');
  assert(!initial.progressVisible, 'initial state must hide the progress row');
  assert(!initial.statusVisible, 'initial state must hide the status label');
  assert(!initial.percentVisible && initial.percentText === '', 'initial state has no percentage');
  assert(initial.fraction === 0 && !initial.pulse && !initial.isError, 'initial state is idle');

  // 2. File chooser open: status visible, progress row hidden, fraction 0, percentage cleared.
  const chooser = exportProgressPresentation({ message: 'Choose where to save the export.' });
  assert(chooser.sectionVisible, 'file chooser state must show the progress section');
  assert(!chooser.progressVisible, 'file chooser state must hide the progress row');
  assert(chooser.fraction === 0 && !chooser.pulse, 'file chooser state must reset fraction to 0');
  assert(
    !chooser.percentVisible && chooser.percentText === '',
    'file chooser state must hide and clear the percentage label',
  );
  assert(
    chooser.statusVisible &&
      chooser.statusText === 'Choose where to save the export.' &&
      !chooser.isError,
    'file chooser state must display the chooser prompt without error styling',
  );

  // 3. Indeterminate pulsing (image stages and initial preparation).
  const pulsing = exportProgressPresentation({
    fraction: null,
    message: 'Rendering image…',
    showProgress: true,
  });
  assert(
    pulsing.sectionVisible && pulsing.progressVisible && pulsing.pulse,
    'indeterminate state must show and pulse the progress bar',
  );
  assert(
    !pulsing.percentVisible && pulsing.percentText === '',
    'indeterminate state must hide the percentage label so the bar spans full width',
  );
  assert(
    pulsing.statusVisible && pulsing.statusText === 'Rendering image…',
    'indeterminate state must show the stage label',
  );

  // 4. Determinate progress (video 0% through 99%, clamping, and floor rounding).
  for (const [fraction, expectedFraction, expectedPercent] of [
    [0, 0, '0%'],
    [0.009, 0.009, '0%'],
    [0.429, 0.429, '42%'],
    [0.99, 0.99, '99%'],
    [0.999, 0.999, '99%'],
    [-0.25, 0, '0%'],
    [1.25, 1, '100%'],
  ]) {
    const determinate = exportProgressPresentation({
      fraction,
      message: 'Encoding video…',
      showProgress: true,
    });
    assert(
      determinate.sectionVisible && determinate.progressVisible && !determinate.pulse,
      `determinate fraction ${fraction} must show non-pulsing progress`,
    );
    assert(
      determinate.fraction === expectedFraction,
      `determinate fraction ${fraction} expected ${expectedFraction}, got ${determinate.fraction}`,
    );
    assert(
      determinate.percentVisible && determinate.percentText === expectedPercent,
      `determinate fraction ${fraction} expected ${expectedPercent}, got ${determinate.percentText}`,
    );
  }

  // Non-finite numbers fall back safely to indeterminate pulsing.
  const nanState = exportProgressPresentation({
    fraction: Number.NaN,
    message: 'Preparing export…',
    showProgress: true,
  });
  assert(nanState.pulse && !nanState.percentVisible, 'NaN fraction must pulse without percentage');

  // 5. Error and cancellation states.
  const cancelled = exportProgressPresentation({ message: 'Export cancelled.' });
  assert(
    cancelled.sectionVisible &&
      !cancelled.progressVisible &&
      !cancelled.percentVisible &&
      cancelled.percentText === '' &&
      cancelled.fraction === 0 &&
      cancelled.statusVisible &&
      cancelled.statusText === 'Export cancelled.' &&
      !cancelled.isError,
    'cancellation must hide progress, clear percentage, and show non-error status',
  );

  const failed = exportProgressPresentation({
    isError: true,
    message: 'Export failed. Try again.',
  });
  assert(
    failed.sectionVisible &&
      !failed.progressVisible &&
      !failed.percentVisible &&
      failed.percentText === '' &&
      failed.fraction === 0 &&
      failed.statusVisible &&
      failed.statusText === 'Export failed. Try again.' &&
      failed.isError,
    'error state must hide progress, clear percentage, and mark status as error',
  );

  // 6. Completion (fraction === 1).
  const completed = exportProgressPresentation({
    fraction: 1,
    message: 'Exported screenshot.png',
    showProgress: true,
  });
  assert(
    completed.sectionVisible &&
      completed.progressVisible &&
      !completed.pulse &&
      completed.fraction === 1 &&
      completed.percentVisible &&
      completed.percentText === '100%' &&
      completed.statusVisible &&
      completed.statusText === 'Exported screenshot.png' &&
      !completed.isError,
    'completion must display 100% inline and the exported filename below',
  );

  // Widget application walkthrough for video + image + error + retry lifecycle.
  const fake = createFakeWidgets();
  applyExportProgressPresentation(fake.widgets, initial, fake.pulseControls);
  assert(!fake.state.progressSectionVisible && !fake.state.progressRowVisible, 'starts hidden');

  applyExportProgressPresentation(fake.widgets, chooser, fake.pulseControls);
  assert(
    fake.state.progressSectionVisible &&
      !fake.state.progressRowVisible &&
      !fake.state.percentVisible &&
      fake.state.percentLabel === '' &&
      fake.state.fraction === 0 &&
      fake.state.statusVisible &&
      fake.state.statusLabel === 'Choose where to save the export.',
    'chooser state applies cleanly to widgets',
  );

  const fractionCallsBeforePulse = fake.getFractionCalls();
  applyExportProgressPresentation(fake.widgets, pulsing, fake.pulseControls);
  assert(
    fake.state.progressRowVisible &&
      fake.state.pulsing &&
      !fake.state.percentVisible &&
      fake.state.percentLabel === '' &&
      fake.getFractionCalls() === fractionCallsBeforePulse,
    'pulsing state must start pulsing without calling set_fraction()',
  );
  assert(
    fake.accessible.get(Gtk.AccessibleProperty.DESCRIPTION) === 'Rendering image…',
    'accessible progress description must track the active stage message',
  );

  applyExportProgressPresentation(
    fake.widgets,
    exportProgressPresentation({ fraction: 0.65, message: 'Encoding video…', showProgress: true }),
    fake.pulseControls,
  );
  assert(
    !fake.state.pulsing &&
      fake.state.progressRowVisible &&
      fake.state.fraction === 0.65 &&
      fake.state.percentVisible &&
      fake.state.percentLabel === '65%' &&
      fake.state.statusLabel === 'Encoding video…',
    'determinate video update stops pulsing and displays inline percentage',
  );

  applyExportProgressPresentation(fake.widgets, failed, fake.pulseControls);
  assert(
    !fake.state.progressRowVisible &&
      !fake.state.percentVisible &&
      fake.state.percentLabel === '' &&
      fake.state.fraction === 0 &&
      fake.classes.has('error') &&
      fake.state.statusLabel === 'Export failed. Try again.',
    'error state hides progress, clears percent, resets fraction, and adds error class',
  );

  applyExportProgressPresentation(fake.widgets, chooser, fake.pulseControls);
  assert(!fake.classes.has('error'), 'retrying an export must clear the error style');

  applyExportProgressPresentation(fake.widgets, completed, fake.pulseControls);
  assert(
    fake.state.progressSectionVisible &&
      fake.state.progressRowVisible &&
      fake.state.fraction === 1 &&
      fake.state.percentVisible &&
      fake.state.percentLabel === '100%' &&
      fake.state.statusVisible &&
      fake.state.statusLabel === 'Exported screenshot.png' &&
      !fake.classes.has('error'),
    'completion displays 100% inline beside the bar and status below',
  );

  // Structural checks for presentExportDialog() layout in src/window.js.
  const windowSource = sourceText(['src', 'window.js']);
  assert(
    !windowSource.includes('new Gtk.ProgressBar({ show_text: true'),
    'export progress bar must not use show_text: true (which floats text above the bar)',
  );
  assert(
    windowSource.includes('show_text: false,') &&
      windowSource.includes('hexpand: true,') &&
      windowSource.includes("css_classes: ['caption', 'dim-label', 'numeric'],") &&
      windowSource.includes('xalign: 1,'),
    'export progress row must pair an expanding bar with a right-aligned numeric caption label',
  );
  assert(
    windowSource.includes(
      "progress.update_property([Gtk.AccessibleProperty.LABEL], ['Export progress']);",
    ),
    'export progress bar must preserve its accessible label',
  );
  const rowAppendProgress = windowSource.indexOf('progressRow.append(progress);');
  const rowAppendPercent = windowSource.indexOf('progressRow.append(percent);', rowAppendProgress);
  const sectionAppendRow = windowSource.indexOf('progressSection.append(progressRow);');
  const sectionAppendStatus = windowSource.indexOf(
    'progressSection.append(status);',
    sectionAppendRow,
  );
  assert(
    rowAppendProgress >= 0 && rowAppendPercent > rowAppendProgress,
    'percentage label must appear to the right of the progress bar in the horizontal row',
  );
  assert(
    sectionAppendRow >= 0 && sectionAppendStatus > sectionAppendRow,
    'status label must appear below the progress row inside the cohesive progress section',
  );

  print('export dialog inline percentage layout and state transitions are valid');
  System.exit(0);
} catch (error) {
  printerr(error.stack ?? error.message);
  System.exit(1);
}
