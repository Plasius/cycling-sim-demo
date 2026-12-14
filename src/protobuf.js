// Minimal protobuf encoding and decoding, enough for the Zwift device protocol (varints and nested messages).

// Unsigned varint. Uses arithmetic rather than bit operators so values above 2^31 stay correct.
export function varint(n) {
  const out = [];
  n = Math.max(0, Math.floor(n));
  while (n > 0x7f) { out.push((n % 128) | 0x80); n = Math.floor(n / 128); }
  out.push(n);
  return out;
}

const zigzag = (n) => (n >= 0 ? n * 2 : -n * 2 - 1);

// Field encoders: each returns the bytes of one field, tag included.
export const field = {
  uint: (no, v) => [no << 3, ...varint(v)],
  sint: (no, v) => [no << 3, ...varint(zigzag(Math.round(v)))],
  msg: (no, bytes) => [(no << 3) | 2, ...varint(bytes.length), ...bytes],
};

// Decodes a message into { fieldNumber: [values] }. Varints become numbers, length-delimited fields Uint8Arrays.
export function decode(bytes, from = 0, to = bytes.length) {
  const out = {};
  let i = from;
  const readVarint = () => {
    let value = 0, scale = 1;
    while (i < to) {
      const b = bytes[i++];
      value += (b & 0x7f) * scale;
      if (!(b & 0x80)) break;
      scale *= 128;
    }
    return value;
  };
  while (i < to) {
    const tag = readVarint(), no = Math.floor(tag / 8), type = tag % 8;
    let value;
    if (type === 0) value = readVarint();
    else if (type === 2) { const len = readVarint(); value = bytes.slice(i, i + len); i += len; }
    else if (type === 5) { value = bytes.slice(i, i + 4); i += 4; }
    else if (type === 1) { value = bytes.slice(i, i + 8); i += 8; }
    else break; // unknown wire type: stop rather than misread
    (out[no] ||= []).push(value);
  }
  return out;
}

export const bytesOf = (dv) => new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
export const hex = (dv) => [...bytesOf(dv)].map((b) => b.toString(16).padStart(2, '0')).join(' ');
