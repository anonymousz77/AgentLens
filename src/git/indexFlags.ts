/**
 * Reads git's index file (versions 2–4) just far enough to tell whether any
 * entry is marked assume-unchanged, so a snapshot can skip listing every
 * entry through `git ls-files` in the common case where none is.
 *
 * Format: Documentation/gitformat-index.txt in the git sources.
 */

const ASSUME_VALID = 0x8000;
const EXTENDED = 0x4000;
const HASH_SIZES = [20, 32] as const; // SHA-1, SHA-256

/** True or false when the index could be read in full; null when it cannot be told from this file alone. */
export function indexHasAssumeUnchanged(buf: Buffer): boolean | null {
  if (buf.length < 12 || buf.toString("latin1", 0, 4) !== "DIRC") return null;
  const version = buf.readUInt32BE(4);
  if (version < 2 || version > 4) return null;
  const count = buf.readUInt32BE(8);
  for (const hashSize of HASH_SIZES) {
    const result = scan(buf, version, count, hashSize);
    if (result !== null) return result;
  }
  return null;
}

function scan(buf: Buffer, version: number, count: number, hashSize: number): boolean | null {
  let pos = 12;
  let marked = false;
  for (let i = 0; i < count; i++) {
    const start = pos;
    pos += 40 + hashSize; // stat data, object id
    if (pos + 2 > buf.length) return null;
    const flags = buf.readUInt16BE(pos);
    pos += 2;
    if (flags & ASSUME_VALID) marked = true;
    if (flags & EXTENDED) {
      if (version < 3) return null;
      pos += 2;
    }
    if (version === 4) {
      // Prefix-compressed path: a varint, then the NUL-terminated suffix.
      while (pos < buf.length && buf[pos]! & 0x80) pos++;
      pos++;
    }
    const nul = buf.indexOf(0, pos);
    if (nul < 0) return null;
    pos = nul + 1;
    if (version !== 4) {
      // 1–8 NULs pad the entry to a multiple of eight bytes.
      pos = start + Math.ceil((nul - start + 1) / 8) * 8;
    }
    if (pos > buf.length) return null;
  }
  // Extensions, then the checksum: the walk must end exactly on it.
  const end = buf.length - hashSize;
  while (pos < end) {
    if (pos + 8 > end) return null;
    const signature = buf.toString("latin1", pos, pos + 4);
    // A split index keeps most entries in a shared index file.
    if (signature === "link") return null;
    pos += 8 + buf.readUInt32BE(pos + 4);
  }
  return pos === end ? marked : null;
}
