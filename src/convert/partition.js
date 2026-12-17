const { readExact } = require('./io');

const ENTRY_SIZE = { PFS0: 0x18, HFS0: 0x40 };
const ALIGN = { PFS0: 0x10, HFS0: 0x200 };

function align(value, boundary) {
  const rem = value % boundary;
  return rem === 0 ? value : value + (boundary - rem);
}

function readCString(buf, offset) {
  if (offset < 0 || offset >= buf.length) {
    throw new Error('A file name in this package is out of range.');
  }
  let end = offset;
  while (end < buf.length && buf[end] !== 0) end += 1;
  return buf.toString('utf8', offset, end);
}

function assertSafeName(name) {
  if (!name || name.length > 1024 || /[\0/\\]/.test(name)) {
    throw new Error("A file inside this package has a name Cartflip can't safely repack.");
  }
}

/**
 * Build a PFS0 or HFS0 header. File offsets are relative to the byte after
 * the string table. Alignment padding is stored in the string table so
 * readers that follow the spec still land on the file data.
 *
 * files: { name, size, hash?, hashedSize?, source? }
 */
function buildPartition(kind, files) {
  const entrySize = ENTRY_SIZE[kind];
  const boundary = ALIGN[kind];
  if (!entrySize) throw new Error(`Unknown partition type ${kind}.`);

  const names = files.map((file) => {
    assertSafeName(file.name);
    return Buffer.from(`${file.name}\0`, 'utf8');
  });
  const nameBytes = names.length ? Buffer.concat(names) : Buffer.alloc(0);
  const raw = 0x10 + files.length * entrySize + nameBytes.length;
  const preData = align(Math.max(raw, 0x10), boundary);
  const stringTableSize = preData - 0x10 - files.length * entrySize;
  const header = Buffer.alloc(preData);
  header.write(kind, 0, 'ascii');
  header.writeUInt32LE(files.length, 4);
  header.writeUInt32LE(stringTableSize, 8);

  const entries = [];
  let cursor = 0;
  let nameOffset = 0;
  files.forEach((file, index) => {
    const dataOffset = align(cursor, boundary);
    const at = 0x10 + index * entrySize;
    header.writeBigUInt64LE(BigInt(dataOffset), at);
    header.writeBigUInt64LE(BigInt(file.size), at + 8);
    header.writeUInt32LE(nameOffset, at + 16);
    if (kind === 'HFS0') {
      if (!file.hash || file.hash.length !== 32) {
        throw new Error(`Missing hash for ${file.name}.`);
      }
      header.writeUInt32LE(file.hashedSize >>> 0, at + 20);
      file.hash.copy(header, at + 32);
    }
    if (nameBytes.length) {
      names[index].copy(header, 0x10 + files.length * entrySize + nameOffset);
    }
    nameOffset += names[index].length;
    entries.push({
      name: file.name,
      size: file.size,
      dataOffset,
      hashedSize: file.hashedSize || 0,
      hash: file.hash || null,
      source: file.source || null,
      header: file.header || null,
    });
    cursor = dataOffset + file.size;
  });

  const totalSize = align(preData + cursor, boundary);
  return { header, preData, totalSize, entries };
}

async function parsePartition(fh, base, kind, fileSize) {
  const entrySize = ENTRY_SIZE[kind];
  if (!entrySize) throw new Error(`Unknown partition type ${kind}.`);
  if (base < 0 || base + 0x10 > fileSize) {
    throw new Error('This package header points past the end of the file.');
  }
  const head = await readExact(fh, base, 0x10);
  const magic = head.toString('ascii', 0, 4);
  if (magic !== kind) {
    throw new Error(
      kind === 'PFS0'
        ? "This file isn't an NSP package (missing PFS0)."
        : "This image is missing an HFS0 partition table.",
    );
  }
  const count = head.readUInt32LE(4);
  const stringTableSize = head.readUInt32LE(8);
  if (count > 100000 || stringTableSize > 32 * 1024 * 1024) {
    throw new Error('This package header is unreasonably large.');
  }
  const tableBytes = count * entrySize + stringTableSize;
  const rest = tableBytes ? await readExact(fh, base + 0x10, tableBytes) : Buffer.alloc(0);
  const strings = rest.subarray(count * entrySize);
  const dataStart = base + 0x10 + tableBytes;
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    const entry = rest.subarray(i * entrySize, (i + 1) * entrySize);
    const dataOffset = Number(entry.readBigUInt64LE(0));
    const size = Number(entry.readBigUInt64LE(8));
    if (!Number.isSafeInteger(dataOffset) || !Number.isSafeInteger(size) || size < 0 || dataOffset < 0) {
      throw new Error('This package has a file entry Cartflip cannot read.');
    }
    const name = readCString(strings, entry.readUInt32LE(16));
    const item = {
      name,
      size,
      dataOffset,
      offset: dataStart + dataOffset,
    };
    if (kind === 'HFS0') {
      item.hashedSize = entry.readUInt32LE(20);
      item.hash = Buffer.from(entry.subarray(32, 64));
    }
    entries.push(item);
  }
  return { entries, preData: 0x10 + tableBytes, dataStart };
}

module.exports = {
  align,
  buildPartition,
  parsePartition,
};
