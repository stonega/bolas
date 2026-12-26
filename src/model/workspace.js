import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';

export const WORKSPACE_SCHEMA = 'io.github.stonega.Bolas.workspace';
export const WORKSPACE_MAGIC_TEXT = 'BOLASWS\0';
export const MAX_WORKSPACE_ASSET_BYTES = 128 * 1024 * 1024;

const WORKSPACE_MAGIC = new TextEncoder().encode(WORKSPACE_MAGIC_TEXT);

export function hasWorkspaceMagicBytes(bytes) {
  if (!bytes || bytes.length < WORKSPACE_MAGIC.length) return false;
  for (let index = 0; index < WORKSPACE_MAGIC.length; index++) {
    if (bytes[index] !== WORKSPACE_MAGIC[index]) return false;
  }
  return true;
}

export function hasWorkspaceMagic(path) {
  const localPath = String(path ?? '').trim();
  if (!localPath || !GLib.path_is_absolute(localPath))
    throw new Error('Choose a local Bolas workspace file.');
  if (localPath.includes('\0')) throw new Error('The workspace path is invalid.');
  const stream = Gio.File.new_for_path(localPath).read(null);
  try {
    return hasWorkspaceMagicBytes(stream.read_bytes(WORKSPACE_MAGIC.length, null).toArray());
  } finally {
    stream.close(null);
  }
}

// Verified asset metadata keyed by object identity. Any mutation to encoding,
// data, sha256, or size invalidates the cache entry and triggers full decoding
// and SHA-256 verification.
const VERIFIED_ASSETS = new WeakMap();

export function workspaceObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${label} must be an object.`);
  return value;
}

export function workspacePositiveInteger(value, label) {
  const number = Math.round(Number(value));
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`${label} is invalid.`);
  return number;
}

export function workspaceCleanString(value, fallback = '', maximumLength = 1024) {
  const normalized = String(value ?? fallback)
    .replaceAll('\0', '')
    .trim();
  return normalized.slice(0, maximumLength) || fallback;
}

function bytesArray(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof GLib.Bytes) return value.toArray();
  if (ArrayBuffer.isView(value))
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError('Workspace asset data must be bytes.');
}

function checksumForGLibBytes(glibBytes) {
  return GLib.compute_checksum_for_bytes(GLib.ChecksumType.SHA256, glibBytes);
}

function checksum(bytes) {
  return checksumForGLibBytes(new GLib.Bytes(bytes));
}

function getVerifiedAssetEntry(asset) {
  const entry = VERIFIED_ASSETS.get(asset);
  if (
    entry &&
    entry.encoding === asset.encoding &&
    entry.data === asset.data &&
    entry.sha256 === asset.sha256 &&
    entry.size === asset.size
  ) {
    return entry;
  }
  return null;
}

function rememberVerifiedAsset(asset, entry) {
  VERIFIED_ASSETS.set(asset, entry);
  return asset;
}

export function createWorkspaceAsset(bytes, options = {}) {
  const data = bytesArray(bytes);
  if (data.length < 1) throw new Error('Workspace assets cannot be empty.');
  if (data.length > MAX_WORKSPACE_ASSET_BYTES)
    throw new Error('The workspace source media is too large to save safely.');

  const glibBytes = new GLib.Bytes(data);
  const sha256 = checksumForGLibBytes(glibBytes);
  const encoded = GLib.base64_encode(data);
  const asset = {
    encoding: 'base64',
    mediaType: workspaceCleanString(options.mediaType, 'application/octet-stream', 255),
    sha256,
    size: data.length,
    data: encoded,
  };

  return rememberVerifiedAsset(asset, {
    bytes: null,
    data: encoded,
    encoding: 'base64',
    glibBytes,
    sha256,
    size: data.length,
  });
}

export function decodeWorkspaceAsset(value, label = 'Workspace asset') {
  const asset = workspaceObject(value, label);
  const verified = getVerifiedAssetEntry(asset);
  if (verified) {
    return verified.bytes ?? verified.glibBytes.toArray();
  }

  if (asset.encoding !== 'base64') throw new Error(`${label} uses an unsupported encoding.`);

  const size = workspacePositiveInteger(asset.size, `${label} size`);
  if (size > MAX_WORKSPACE_ASSET_BYTES) throw new Error(`${label} is too large to open safely.`);
  if (typeof asset.data !== 'string' || asset.data.length > MAX_WORKSPACE_ASSET_BYTES * 2)
    throw new Error(`${label} data is invalid.`);

  let bytes;
  try {
    bytes = GLib.base64_decode(asset.data);
  } catch {
    throw new Error(`${label} is not valid base64 data.`);
  }

  if (bytes.length !== size) throw new Error(`${label} size does not match its manifest.`);
  const expectedChecksum = workspaceCleanString(asset.sha256, '', 64).toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expectedChecksum) || checksum(bytes) !== expectedChecksum)
    throw new Error(`${label} checksum verification failed.`);

  rememberVerifiedAsset(asset, {
    bytes,
    data: asset.data,
    encoding: 'base64',
    glibBytes: null,
    sha256: asset.sha256,
    size: asset.size,
  });

  return bytes;
}

export function normalizeWorkspaceAsset(value, label) {
  const asset = workspaceObject(value, label);
  const verified = getVerifiedAssetEntry(asset);
  if (verified) {
    const normalized = {
      encoding: 'base64',
      mediaType: workspaceCleanString(asset.mediaType, 'application/octet-stream', 255),
      sha256: verified.sha256.toLowerCase(),
      size: verified.size,
      data: verified.data,
    };
    return rememberVerifiedAsset(normalized, {
      ...verified,
      sha256: normalized.sha256,
    });
  }

  const bytes = decodeWorkspaceAsset(asset, label);
  const normalized = {
    encoding: 'base64',
    mediaType: workspaceCleanString(asset.mediaType, 'application/octet-stream', 255),
    sha256: workspaceCleanString(asset.sha256, '', 64).toLowerCase(),
    size: bytes.length,
    data: asset.data,
  };
  return rememberVerifiedAsset(normalized, {
    bytes,
    data: normalized.data,
    encoding: 'base64',
    glibBytes: null,
    sha256: normalized.sha256,
    size: normalized.size,
  });
}
