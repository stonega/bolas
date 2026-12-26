import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';

import {
  autoFocusSampleRate,
  detectFrameInputActivity,
  inputFocusSegmentsFromActivities,
} from '../video/auto-focus.js';

const SAMPLE_WIDTH = 320;
const STREAM_CHUNK_BYTES = 65_536;
const PGM_HEADER_DECODER = new TextDecoder();

function secondsArgument(microseconds) {
  return (Math.max(0, Number(microseconds) || 0) / 1_000_000).toFixed(6);
}

function analysisThreadCount() {
  return Math.min(4, Math.max(1, Math.floor(Number(GLib.get_num_processors?.()) || 1)));
}

function cancellationError() {
  const error = new Error('Automatic input focus analysis was cancelled.');
  error.cancelled = true;
  return error;
}

export function isVideoAutoFocusCancellation(error) {
  return Boolean(error?.cancelled);
}

export function buildVideoAutoFocusArguments(
  sourcePath,
  outputPattern,
  { endUs, ffmpegPath = 'ffmpeg', startUs = 0 } = {},
) {
  const firstUs = Math.max(0, Number(startUs) || 0);
  const lastUs = Math.max(firstUs, Number(endUs) || 0);
  const durationUs = lastUs - firstUs;
  const sampleRate = autoFocusSampleRate(durationUs);
  const streaming = outputPattern === 'pipe:1' || outputPattern === '-';
  const args = [
    ffmpegPath,
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-threads',
    String(analysisThreadCount()),
    '-ss',
    secondsArgument(firstUs),
    '-i',
    sourcePath,
    '-t',
    secondsArgument(durationUs),
    '-map',
    '0:v:0',
    '-frames:v',
    '480',
    '-vf',
    `fps=${sampleRate.toFixed(6)},scale=${SAMPLE_WIDTH}:-2:force_original_aspect_ratio=decrease:flags=fast_bilinear,format=gray`,
    '-an',
    '-sn',
    '-dn',
    '-map_metadata',
    '-1',
  ];
  if (streaming) {
    args.push('-f', 'image2pipe', '-vcodec', 'pgm', outputPattern);
  } else {
    args.push('-start_number', '0', '-f', 'image2', '-vcodec', 'pgm', '-n', outputPattern);
  }
  return { args, sampleRate };
}

export class PgmStreamParser {
  constructor() {
    this._buffer = new Uint8Array(0);
    this._readOffset = 0;
    this._writeOffset = 0;
  }

  push(chunk) {
    if (!chunk?.length) return [];
    const available = this._writeOffset - this._readOffset;
    const required = available + chunk.length;
    if (this._buffer.length - this._writeOffset < chunk.length) {
      if (this._buffer.length >= required) {
        this._buffer.copyWithin(0, this._readOffset, this._writeOffset);
        this._writeOffset = available;
        this._readOffset = 0;
      } else {
        let capacity = Math.max(STREAM_CHUNK_BYTES, this._buffer.length * 2);
        while (capacity < required) capacity *= 2;
        const grown = new Uint8Array(capacity);
        if (available > 0) grown.set(this._buffer.subarray(this._readOffset, this._writeOffset), 0);
        this._buffer = grown;
        this._writeOffset = available;
        this._readOffset = 0;
      }
    }
    this._buffer.set(chunk, this._writeOffset);
    this._writeOffset += chunk.length;

    const frames = [];
    while (true) {
      const frame = this._tryParseNext();
      if (!frame) break;
      frames.push(frame);
    }
    if (this._readOffset === this._writeOffset) {
      this._readOffset = 0;
      this._writeOffset = 0;
    }
    return frames;
  }

  finish() {
    if (this._writeOffset > this._readOffset) {
      let cursor = this._readOffset;
      while (cursor < this._writeOffset && this._buffer[cursor] <= 32) cursor++;
      if (cursor < this._writeOffset)
        throw new Error('FFmpeg returned an incomplete analysis frame.');
    }
    this._readOffset = 0;
    this._writeOffset = 0;
  }

  _tryParseNext() {
    const buf = this._buffer;
    const end = this._writeOffset;
    let cursor = this._readOffset;

    const readToken = () => {
      while (cursor < end) {
        if (buf[cursor] === 35) {
          while (cursor < end && buf[cursor] !== 10) cursor++;
          if (cursor >= end) return null;
          cursor++;
        } else if (buf[cursor] <= 32) {
          cursor++;
        } else {
          break;
        }
      }
      if (cursor >= end) return null;
      const start = cursor;
      while (cursor < end && buf[cursor] > 32) cursor++;
      if (cursor >= end) return null;
      return PGM_HEADER_DECODER.decode(buf.subarray(start, cursor));
    };

    const magic = readToken();
    if (magic === null) return null;
    if (magic !== 'P5') throw new Error('FFmpeg returned an unsupported analysis frame.');

    const widthToken = readToken();
    if (widthToken === null) return null;
    const heightToken = readToken();
    if (heightToken === null) return null;
    const maximumToken = readToken();
    if (maximumToken === null) return null;

    const width = Number(widthToken);
    const height = Number(heightToken);
    const maximum = Number(maximumToken);
    if (
      !Number.isInteger(width) ||
      width < 1 ||
      !Number.isInteger(height) ||
      height < 1 ||
      maximum !== 255
    )
      throw new Error('FFmpeg returned an invalid analysis frame.');

    if (buf[cursor] === 13) {
      if (cursor + 1 >= end) return null;
      cursor += buf[cursor + 1] === 10 ? 2 : 1;
    } else if (buf[cursor] <= 32) {
      cursor++;
    } else {
      throw new Error('FFmpeg returned an invalid analysis frame.');
    }

    const byteCount = width * height;
    if (end - cursor < byteCount) return null;

    const data = buf.slice(cursor, cursor + byteCount);
    this._readOffset = cursor + byteCount;
    return { data, height, width };
  }
}

async function readErrorTail(stream) {
  let tail = '';
  const decoder = new TextDecoder();
  try {
    while (true) {
      const bytes = await new Promise((resolve, reject) => {
        stream.read_bytes_async(4096, GLib.PRIORITY_DEFAULT, null, (source, result) => {
          try {
            resolve(source.read_bytes_finish(result).toArray());
          } catch (error) {
            reject(error);
          }
        });
      });
      if (!bytes.length) return tail;
      tail = (tail + decoder.decode(bytes)).slice(-2048);
    }
  } finally {
    try {
      stream.close(null);
    } catch {
      // Stream may already be closed after cancellation.
    }
  }
}

async function streamAndAnalyzeFrames(stream, sampleRate, startUs, endUs, cancellable) {
  const parser = new PgmStreamParser();
  const observations = [];
  let previous = null;
  let frameIndex = 0;

  try {
    while (true) {
      if (cancellable?.is_cancelled()) throw cancellationError();
      const chunk = await new Promise((resolve, reject) => {
        stream.read_bytes_async(
          STREAM_CHUNK_BYTES,
          GLib.PRIORITY_DEFAULT_IDLE,
          cancellable,
          (source, result) => {
            try {
              resolve(source.read_bytes_finish(result).toArray());
            } catch (error) {
              reject(cancellable?.is_cancelled() ? cancellationError() : error);
            }
          },
        );
      });
      if (!chunk.length) break;

      for (const parsed of parser.push(chunk)) {
        if (cancellable?.is_cancelled()) throw cancellationError();
        const timestampUs = Math.min(
          endUs,
          startUs + Math.round((frameIndex / sampleRate) * 1_000_000),
        );
        frameIndex++;
        const current = {
          data: parsed.data,
          height: parsed.height,
          timestampUs,
          width: parsed.width,
        };
        if (previous) {
          observations.push({
            activity: detectFrameInputActivity(previous, current),
            endUs: current.timestampUs,
            startUs: previous.timestampUs,
          });
        }
        previous = current;
      }
    }
    parser.finish();
  } finally {
    try {
      stream.close(null);
    } catch {
      // Stream may already be closed after cancellation.
    }
  }

  return { frameCount: frameIndex, observations };
}

export async function analyzeVideoInputFocus({
  cancellable = null,
  endUs,
  ffmpegPath = 'ffmpeg',
  sourcePath,
  startUs = 0,
}) {
  const inputPath = String(sourcePath ?? '');
  const firstUs = Math.max(0, Number(startUs) || 0);
  const lastUs = Math.max(firstUs, Number(endUs) || 0);
  if (!inputPath || !GLib.path_is_absolute(inputPath))
    throw new Error('Choose a local video for automatic input focus.');
  if (lastUs - firstUs < 400_000)
    throw new Error('Choose at least 0.4 seconds for automatic input focus.');
  if (cancellable?.is_cancelled()) throw cancellationError();
  if (!Gio.File.new_for_path(inputPath).query_exists(cancellable))
    throw new Error('The source video is no longer available.');

  const { args, sampleRate } = buildVideoAutoFocusArguments(inputPath, 'pipe:1', {
    endUs: lastUs,
    ffmpegPath,
    startUs: firstUs,
  });

  let process;
  try {
    process = Gio.Subprocess.new(
      args,
      Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
    );
  } catch (_error) {
    throw new Error('FFmpeg is unavailable for automatic input focus.');
  }

  const stop = () => {
    try {
      process.force_exit();
    } catch (_error) {
      // The process may have exited between cancellation and this callback.
    }
  };
  const cancelId = cancellable?.connect(stop) ?? 0;
  const guard = (promise) =>
    promise.catch((error) => {
      stop();
      throw error;
    });

  try {
    const results = await Promise.allSettled([
      guard(
        streamAndAnalyzeFrames(process.get_stdout_pipe(), sampleRate, firstUs, lastUs, cancellable),
      ),
      guard(readErrorTail(process.get_stderr_pipe())),
      new Promise((resolve, reject) => {
        process.wait_async(null, (subprocess, result) => {
          try {
            resolve(subprocess.wait_finish(result));
          } catch (error) {
            reject(error);
          }
        });
      }),
    ]);

    if (cancellable?.is_cancelled()) throw cancellationError();

    const stderrText = results[1].status === 'fulfilled' ? results[1].value : '';
    if (!process.get_successful()) {
      const detail = String(stderrText ?? '')
        .trim()
        .split('\n')
        .slice(-3)
        .join(' ');
      throw new Error(
        detail
          ? `Could not analyze the video: ${detail}`
          : 'FFmpeg could not sample frames for automatic input focus.',
      );
    }

    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
    }

    const { frameCount, observations } = results[0].value;
    if (frameCount < 2) return [];
    return inputFocusSegmentsFromActivities(observations, {
      trimEndUs: lastUs,
      trimStartUs: firstUs,
    });
  } finally {
    if (cancelId) cancellable.disconnect(cancelId);
  }
}
