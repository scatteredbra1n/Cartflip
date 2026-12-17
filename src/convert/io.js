const fs = require('fs');

const CHUNK = 1024 * 1024;

function throwIfAborted(signal) {
  if (signal?.aborted) {
    const err = new Error('Cancelled.');
    err.code = 'ABORT';
    throw err;
  }
}

function sha256(buffer) {
  const crypto = require('crypto');
  return crypto.createHash('sha256').update(buffer).digest();
}

async function readExact(fh, position, length) {
  const buf = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const { bytesRead } = await fh.read(buf, got, length - got, position + got);
    if (bytesRead === 0) {
      throw new Error('The file ended earlier than its header claimed.');
    }
    got += bytesRead;
  }
  return buf;
}

async function writeExact(fh, buffer, position, length = buffer.length) {
  let wrote = 0;
  while (wrote < length) {
    const { bytesWritten } = await fh.write(buffer, wrote, length - wrote, position + wrote);
    if (bytesWritten === 0) throw new Error('The disk write stopped early.');
    wrote += bytesWritten;
  }
}

async function writeZeros(fh, position, length, signal, onChunk) {
  if (length <= 0) return;
  const buf = Buffer.alloc(Math.min(CHUNK, length));
  let left = length;
  let pos = position;
  while (left > 0) {
    throwIfAborted(signal);
    const n = Math.min(buf.length, left);
    await writeExact(fh, buf, pos, n);
    pos += n;
    left -= n;
    if (onChunk) onChunk(n);
  }
}

async function copyRange(src, srcPos, dest, destPos, length, signal, onChunk) {
  const buf = Buffer.allocUnsafe(CHUNK);
  let left = length;
  let from = srcPos;
  let to = destPos;
  while (left > 0) {
    throwIfAborted(signal);
    const want = Math.min(buf.length, left);
    const { bytesRead } = await src.read(buf, 0, want, from);
    if (bytesRead === 0) throw new Error('The file ended earlier than expected.');
    await writeExact(dest, buf, to, bytesRead);
    from += bytesRead;
    to += bytesRead;
    left -= bytesRead;
    if (onChunk) onChunk(bytesRead);
  }
}

async function exists(filePath) {
  try {
    await fs.promises.stat(filePath);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

async function isDirectory(filePath) {
  try {
    const st = await fs.promises.stat(filePath);
    return st.isDirectory();
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

module.exports = {
  CHUNK,
  throwIfAborted,
  sha256,
  readExact,
  writeExact,
  writeZeros,
  copyRange,
  exists,
  isDirectory,
};
