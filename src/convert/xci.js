const { sha256, readExact, writeExact, writeZeros, copyRange, throwIfAborted } = require('./io');
const { buildPartition, parsePartition } = require('./partition');

const MEDIA = 0x200;
// Root partition table sits at the same place as a trimmed retail dump.
const ROOT_OFFSET = 0xF000;

function romSizeByte(fileSize) {
  const gb = 1024 ** 3;
  if (fileSize <= 1 * gb) return 0xfa;
  if (fileSize <= 2 * gb) return 0xf8;
  if (fileSize <= 4 * gb) return 0xf0;
  if (fileSize <= 8 * gb) return 0xe0;
  if (fileSize <= 16 * gb) return 0xe1;
  return 0xe2;
}

function emptyPartition() {
  const built = buildPartition('HFS0', []);
  return {
    ...built,
    hash: sha256(built.header),
    hashedSize: built.preData,
  };
}

/**
 * Plan a trimmed XCI. NCA bytes are referenced, not copied.
 * ncas: { name, size, hash, hashedSize, source: { position } }
 */
function planXci(ncas) {
  const secure = buildPartition('HFS0', ncas);
  const update = emptyPartition();
  const normal = emptyPartition();
  const logo = emptyPartition();
  const root = buildPartition('HFS0', [
    { name: 'update', size: update.totalSize, hash: update.hash, hashedSize: update.hashedSize },
    { name: 'normal', size: normal.totalSize, hash: normal.hash, hashedSize: normal.hashedSize },
    { name: 'secure', size: secure.totalSize, hash: sha256(secure.header), hashedSize: secure.preData },
    { name: 'logo', size: logo.totalSize, hash: logo.hash, hashedSize: logo.hashedSize },
  ]);
  const totalSize = ROOT_OFFSET + root.totalSize;
  const secureAbs = ROOT_OFFSET + root.preData + root.entries[2].dataOffset;
  const header = Buffer.alloc(MEDIA);
  header.write('HEAD', 0x100, 'ascii');
  header.writeUInt32LE(Math.floor(secureAbs / MEDIA), 0x104);
  header.writeUInt32LE(0xffffffff, 0x108);
  header.writeUInt8(romSizeByte(totalSize), 0x10d);
  header.writeBigUInt64LE(BigInt(Math.floor(totalSize / MEDIA)), 0x118);
  header.writeBigUInt64LE(BigInt(ROOT_OFFSET), 0x130);
  header.writeBigUInt64LE(BigInt(root.preData), 0x138);
  sha256(root.header).copy(header, 0x140);
  // Initial data lives in the zero gap at 0x7000. Hash matches those zeros.
  sha256(Buffer.alloc(MEDIA)).copy(header, 0x160);
  header.writeUInt32LE(2, 0x184);
  header.writeUInt32LE(Math.floor(secureAbs / MEDIA), 0x18c);
  return { totalSize, header, root, update, normal, secure, logo };
}

async function copyMember(src, file, dest, destPos, signal, bump) {
  const header = file.header;
  if (!header) {
    await copyRange(src, file.source.position, dest, destPos, file.size, signal, bump);
    return;
  }
  throwIfAborted(signal);
  await writeExact(dest, header, destPos);
  bump(header.length);
  const rest = file.size - header.length;
  if (rest > 0) {
    await copyRange(
      src,
      file.source.position + header.length,
      dest,
      destPos + header.length,
      rest,
      signal,
      bump,
    );
  }
}

async function writePlanned(dest, src, image, signal, onProgress) {
  const { totalSize, header, root, update, normal, secure, logo } = image;
  let done = 0;
  const bump = (n) => {
    done += n;
    onProgress(done, totalSize);
  };
  const put = async (buffer, position) => {
    throwIfAborted(signal);
    await writeExact(dest, buffer, position);
    bump(buffer.length);
  };
  const zeros = async (position, length) => {
    await writeZeros(dest, position, length, signal, bump);
  };

  onProgress(0, totalSize);
  await put(header, 0);
  await zeros(header.length, ROOT_OFFSET - header.length);
  await put(root.header, ROOT_OFFSET);

  const dataAbs = ROOT_OFFSET + root.preData;
  const parts = [update, normal, secure, logo];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const partAbs = dataAbs + root.entries[i].dataOffset;
    await put(part.header, partAbs);
    if (part === secure) {
      let cursor = part.preData;
      for (const file of part.entries) {
        const gap = file.dataOffset - (cursor - part.preData);
        if (gap > 0) await zeros(partAbs + cursor, gap);
        const destPos = partAbs + part.preData + file.dataOffset;
        await copyMember(src, file, dest, destPos, signal, bump);
        cursor = part.preData + file.dataOffset + file.size;
      }
      const tail = part.totalSize - cursor;
      if (tail > 0) await zeros(partAbs + cursor, tail);
    } else if (part.header.length < part.totalSize) {
      await zeros(partAbs + part.header.length, part.totalSize - part.header.length);
    }
  }
  if (done !== totalSize) {
    throw new Error('Internal error: the image size did not add up.');
  }
}

function hasHead(buf) {
  if (buf.length >= 0x104 && buf.toString('ascii', 0x100, 0x104) === 'HEAD') return true;
  if (buf.length >= 0x1104 && buf.toString('ascii', 0x1100, 0x1104) === 'HEAD') return true;
  return false;
}

async function locateXci(fh, fileSize) {
  let headerAt = null;
  for (const at of [0, 0x1000]) {
    if (at + 0x200 > fileSize) continue;
    const magic = await readExact(fh, at + 0x100, 4);
    if (magic.toString('ascii') === 'HEAD') {
      headerAt = at;
      break;
    }
  }
  if (headerAt == null) throw new Error("This file isn't an XCI (missing HEAD).");
  const fieldBuf = await readExact(fh, headerAt + 0x130, 8);
  const field = Number(fieldBuf.readBigUInt64LE(0));
  const candidates = [];
  if (Number.isSafeInteger(field)) candidates.push(headerAt + field, field);
  for (const root of candidates) {
    if (root < 0 || root + 4 > fileSize) continue;
    const magic = await readExact(fh, root, 4);
    if (magic.toString('ascii') === 'HFS0') return { headerAt, root };
  }
  throw new Error("This XCI's partition table isn't where the header says it is.");
}

function isNca(name) {
  return name.toLowerCase().endsWith('.nca');
}

function isNcz(name) {
  return name.toLowerCase().endsWith('.ncz');
}

function assertInside(entry, fileSize) {
  if (entry.offset < 0 || entry.size < 0 || entry.offset + entry.size > fileSize) {
    throw new Error(`"${entry.name || 'A file'}" points outside the image.`);
  }
}

async function listNcas(fh, fileSize) {
  const { root } = await locateXci(fh, fileSize);
  const table = await parsePartition(fh, root, 'HFS0', fileSize);
  const preferred = table.entries.filter((entry) => entry.name === 'secure');
  const partitions = preferred.length ? preferred.concat(
    table.entries.filter((entry) => entry.name !== 'secure'),
  ) : table.entries;
  const ncas = [];
  const skippedNcz = [];
  for (const part of partitions) {
    let inner;
    try {
      inner = await parsePartition(fh, part.offset, 'HFS0', fileSize);
    } catch {
      continue;
    }
    const before = ncas.length;
    for (const file of inner.entries) {
      if (isNcz(file.name)) skippedNcz.push(file.name);
      else if (isNca(file.name) && file.size > 0) {
        assertInside(file, fileSize);
        ncas.push(file);
      }
    }
    if (part.name === 'secure' && ncas.length > before) break;
  }
  return { ncas, skippedNcz };
}

module.exports = {
  MEDIA,
  ROOT_OFFSET,
  romSizeByte,
  planXci,
  writePlanned,
  hasHead,
  locateXci,
  isNca,
  isNcz,
  assertInside,
  listNcas,
};
