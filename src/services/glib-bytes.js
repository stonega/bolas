import GLib from 'gi://GLib?version=2.0';

export function hasZeroCopyGLibBytesSlice(bytes, glibBytesClass = GLib.Bytes) {
  return (
    typeof glibBytesClass?.new_from_bytes === 'function' ||
    typeof bytes?.new_from_bytes === 'function'
  );
}

export function sliceGLibBytes(bytes, offset, length, { glibBytesClass = GLib.Bytes } = {}) {
  const total = bytes.get_size();
  if (offset < 0 || length < 0 || offset + length > total) {
    throw new RangeError(
      `Invalid GLib.Bytes slice [${offset}, ${offset + length}) for size ${total}.`,
    );
  }

  if (offset === 0 && length === total) return bytes;
  if (length === 0) return new GLib.Bytes(new Uint8Array(0));

  if (typeof glibBytesClass?.new_from_bytes === 'function')
    return glibBytesClass.new_from_bytes(bytes, offset, length);
  if (typeof bytes?.new_from_bytes === 'function') return bytes.new_from_bytes(offset, length);

  return new GLib.Bytes(bytes.toArray().subarray(offset, offset + length));
}
