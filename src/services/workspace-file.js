import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';

import { normalizeImageWorkspace } from '../editor/workspace.js';
import {
  hasWorkspaceMagic,
  hasWorkspaceMagicBytes,
  WORKSPACE_MAGIC_TEXT,
} from '../model/workspace.js';
import { normalizeVideoWorkspace } from '../video/workspace.js';
import { hasZeroCopyGLibBytesSlice, sliceGLibBytes } from './glib-bytes.js';

export { hasWorkspaceMagic, WORKSPACE_MAGIC_TEXT };
export const MAX_WORKSPACE_FILE_BYTES = 192 * 1024 * 1024;
export const MAX_WORKSPACE_PAYLOAD_BYTES = 256 * 1024 * 1024;

const MAGIC = new TextEncoder().encode(WORKSPACE_MAGIC_TEXT);
const CHUNK_SIZE = 512 * 1024;
const GZIP_LEVEL = 1;

function requireLocalPath(path) {
  const normalized = String(path ?? '').trim();
  if (!normalized || !GLib.path_is_absolute(normalized))
    throw new Error('Choose a local Bolas workspace file.');
  if (normalized.includes('\0')) throw new Error('The workspace path is invalid.');
  return normalized;
}

function toUint8Array(value) {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value))
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError('Workspace file contents must be bytes.');
}

function gzipWithMagic(bytes) {
  const memory = Gio.MemoryOutputStream.new_resizable();
  const compressor = new Gio.ZlibCompressor({
    format: Gio.ZlibCompressorFormat.GZIP,
    level: GZIP_LEVEL,
  });
  let output = null;

  try {
    memory.write_all(MAGIC, null);
    output = new Gio.ConverterOutputStream({ base_stream: memory, converter: compressor });
    output.set_close_base_stream(false);
    output.write_all(bytes, null);
    output.close(null);
    memory.close(null);
    return memory.steal_as_bytes();
  } finally {
    try {
      if (output && !output.is_closed()) output.close(null);
    } catch {
      // Preserve the compression error.
    }
    try {
      if (!memory.is_closed()) memory.close(null);
    } catch {
      // Preserve the compression error.
    }
  }
}

function gunzip(glibBytes) {
  const input = Gio.MemoryInputStream.new_from_bytes(glibBytes);
  const decompressor = new Gio.ZlibDecompressor({ format: Gio.ZlibCompressorFormat.GZIP });
  const stream = new Gio.ConverterInputStream({ base_stream: input, converter: decompressor });
  const output = Gio.MemoryOutputStream.new_resizable();
  let totalLength = 0;

  try {
    while (true) {
      const part = stream.read_bytes(CHUNK_SIZE, null);
      const length = part.get_size();
      if (length === 0) break;
      totalLength += length;
      if (totalLength > MAX_WORKSPACE_PAYLOAD_BYTES)
        throw new Error('The workspace expands beyond the safe size limit.');
      output.write_bytes(part, null);
    }
    output.close(null);
  } catch (error) {
    if (String(error.message ?? '').includes('safe size limit')) throw error;
    throw new Error(`The workspace payload is damaged: ${error.message}`);
  } finally {
    try {
      stream.close(null);
    } catch {
      // The converter may already be closed after malformed input.
    }
    try {
      if (!output.is_closed()) output.close(null);
    } catch {
      // Preserve the decompression error.
    }
  }

  return output.steal_as_bytes().toArray();
}

const hasMagic = hasWorkspaceMagicBytes;

function normalizeWorkspace(workspace) {
  if (workspace?.kind === 'image') return normalizeImageWorkspace(workspace);
  if (workspace?.kind === 'video') return normalizeVideoWorkspace(workspace);
  throw new Error('This Bolas workspace uses an unsupported project kind.');
}

function encodeNormalizedWorkspaceBytes(normalized) {
  const json = JSON.stringify(normalized);
  const payload = new TextEncoder().encode(json);
  if (payload.length > MAX_WORKSPACE_PAYLOAD_BYTES)
    throw new Error('The workspace is too large to save safely.');

  const encoded = gzipWithMagic(payload);
  if (encoded.get_size() > MAX_WORKSPACE_FILE_BYTES)
    throw new Error('The compressed workspace is too large to save safely.');
  return encoded;
}

export function encodeWorkspace(workspace) {
  return encodeNormalizedWorkspaceBytes(normalizeWorkspace(workspace)).toArray();
}

export function decodeWorkspace(value) {
  let compressedBytes;
  if (value instanceof GLib.Bytes) {
    const size = value.get_size();
    if (size > MAX_WORKSPACE_FILE_BYTES)
      throw new Error('The workspace file is too large to open safely.');
    if (size < MAGIC.length) throw new Error('The selected file is not a Bolas workspace.');
    if (hasZeroCopyGLibBytesSlice(value)) {
      const header = sliceGLibBytes(value, 0, MAGIC.length).toArray();
      if (!hasMagic(header)) throw new Error('The selected file is not a Bolas workspace.');
      compressedBytes = sliceGLibBytes(value, MAGIC.length, size - MAGIC.length);
    } else {
      const bytesArray = value.toArray();
      if (!hasMagic(bytesArray.subarray(0, MAGIC.length)))
        throw new Error('The selected file is not a Bolas workspace.');
      compressedBytes = new GLib.Bytes(bytesArray.subarray(MAGIC.length));
    }
  } else {
    const bytesArray = toUint8Array(value);
    const size = bytesArray.byteLength;
    if (size > MAX_WORKSPACE_FILE_BYTES)
      throw new Error('The workspace file is too large to open safely.');
    if (size < MAGIC.length) throw new Error('The selected file is not a Bolas workspace.');
    if (!hasMagic(bytesArray.subarray(0, MAGIC.length)))
      throw new Error('The selected file is not a Bolas workspace.');
    compressedBytes = new GLib.Bytes(bytesArray.subarray(MAGIC.length));
  }

  const payload = gunzip(compressedBytes);
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload));
  } catch (error) {
    throw new Error(`The workspace manifest is damaged: ${error.message}`);
  }
  return normalizeWorkspace(parsed);
}

export function encodeImageWorkspace(workspace) {
  return encodeNormalizedWorkspaceBytes(normalizeImageWorkspace(workspace)).toArray();
}

export function decodeImageWorkspace(value) {
  const workspace = decodeWorkspace(value);
  if (workspace.kind !== 'image') throw new Error('This Bolas workspace is not an image project.');
  return workspace;
}

function fileEtag(file) {
  return file
    .query_info(Gio.FILE_ATTRIBUTE_ETAG_VALUE, Gio.FileQueryInfoFlags.NONE, null)
    .get_etag();
}

function secureWorkspaceFiles(path) {
  for (const candidate of [path, `${path}~`]) {
    if (!GLib.file_test(candidate, GLib.FileTest.EXISTS)) continue;
    if (GLib.chmod(candidate, 0o600) !== 0)
      throw new Error('The saved workspace could not be restricted to private permissions.');
  }
}

function replaceFileBytes(file, bytes, options = {}) {
  const glibBytes = bytes instanceof GLib.Bytes ? bytes : new GLib.Bytes(bytes);
  return new Promise((resolve, reject) => {
    file.replace_contents_bytes_async(
      glibBytes,
      options.etag ?? null,
      Boolean(options.backup),
      Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION,
      options.cancellable ?? null,
      (source, result) => {
        try {
          const [success, etag] = source.replace_contents_finish(result);
          if (!success) throw new Error('The workspace could not be written.');
          resolve(etag ?? fileEtag(source));
        } catch (error) {
          reject(error);
        }
      },
    );
  });
}

export function readWorkspace(path, { cancellable = null } = {}) {
  const localPath = requireLocalPath(path);
  const file = Gio.File.new_for_path(localPath);

  return new Promise((resolve, reject) => {
    file.load_bytes_async(cancellable, (source, result) => {
      try {
        const [bytes, etag] = source.load_bytes_finish(result);
        resolve({ etag, path: localPath, workspace: decodeWorkspace(bytes) });
      } catch (error) {
        reject(error);
      }
    });
  });
}

async function writeNormalizedWorkspace(
  path,
  normalized,
  { cancellable = null, etag = null, replaceExisting = false } = {},
) {
  const localPath = requireLocalPath(path);
  const target = Gio.File.new_for_path(localPath);
  const bytes = encodeNormalizedWorkspaceBytes(normalized);

  if (replaceExisting) {
    if (!target.query_exists(cancellable))
      throw new Error('The workspace was moved or deleted before it could be saved.');
    const expectedEtag = etag ?? fileEtag(target);
    await replaceFileBytes(target, bytes, {
      backup: true,
      cancellable,
      etag: expectedEtag,
    });
    secureWorkspaceFiles(localPath);
    return { etag: fileEtag(target), path: localPath };
  }

  if (target.query_exists(cancellable))
    throw new Error('A file with that name already exists. Choose a new workspace name.');

  const directory = GLib.path_get_dirname(localPath);
  if (GLib.mkdir_with_parents(directory, 0o700) !== 0)
    throw new Error('The workspace directory could not be created.');
  const temporaryPath = GLib.build_filenamev([
    directory,
    `.${GLib.path_get_basename(localPath)}.${GLib.uuid_string_random()}.tmp`,
  ]);
  const temporary = Gio.File.new_for_path(temporaryPath);

  try {
    await replaceFileBytes(temporary, bytes, { cancellable });
    temporary.move(target, Gio.FileCopyFlags.NONE, cancellable, null);
    secureWorkspaceFiles(localPath);
    return { etag: fileEtag(target), path: localPath };
  } finally {
    if (temporary.query_exists(null)) {
      try {
        temporary.delete(null);
      } catch {
        // The successful atomic move already removed the temporary path.
      }
    }
  }
}

export async function writeWorkspace(path, workspace, options = {}) {
  return writeNormalizedWorkspace(path, normalizeWorkspace(workspace), options);
}

export async function readImageWorkspace(path, options = {}) {
  const loaded = await readWorkspace(path, options);
  if (loaded.workspace.kind !== 'image')
    throw new Error('This Bolas workspace is not an image project.');
  return loaded;
}

export function writeImageWorkspace(path, workspace, options = {}) {
  return writeNormalizedWorkspace(path, normalizeImageWorkspace(workspace), options);
}
