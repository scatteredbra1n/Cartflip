const NONE = 0xffffffff;

function align4(value) {
  return (value + 3) & ~3;
}

function readName(buf, offset, length) {
  if (offset < 0 || length < 0 || offset + length > buf.length) {
    throw new Error('A file name in this RomFS is out of range.');
  }
  return buf.toString('utf8', offset, offset + length);
}

function walkFiles(files, start, parts, out) {
  const seen = new Set();
  let offset = start;
  while (offset !== NONE) {
    if (seen.has(offset) || offset + 0x20 > files.length) {
      throw new Error('This RomFS file table loops or is cut off.');
    }
    seen.add(offset);
    const sibling = files.readUInt32LE(offset + 4);
    const dataOffset = Number(files.readBigUInt64LE(offset + 8));
    const dataSize = Number(files.readBigUInt64LE(offset + 16));
    const nameLen = files.readUInt32LE(offset + 0x1c);
    const name = readName(files, offset + 0x20, nameLen);
    out.push({ parts: parts.concat(name), offset: dataOffset, size: dataSize });
    offset = sibling;
  }
}

function walkDirs(dirs, files, offset, parts, out, seen) {
  if (offset === NONE) return;
  if (seen.has(offset) || offset + 0x18 > dirs.length) {
    throw new Error('This RomFS directory table loops or is cut off.');
  }
  seen.add(offset);
  const sibling = dirs.readUInt32LE(offset + 4);
  const childDir = dirs.readUInt32LE(offset + 8);
  const childFile = dirs.readUInt32LE(offset + 0xc);
  const nameLen = dirs.readUInt32LE(offset + 0x14);
  const name = nameLen ? readName(dirs, offset + 0x18, nameLen) : '';
  const next = name ? parts.concat(name) : parts;
  if (childFile !== NONE) walkFiles(files, childFile, next, out);
  if (childDir !== NONE) walkDirs(dirs, files, childDir, next, out, seen);
  if (sibling !== NONE) walkDirs(dirs, files, sibling, parts, out, seen);
  return align4(nameLen);
}

function listRomfsTables(dirs, files) {
  const found = [];
  if (dirs.length >= 0x18) walkDirs(dirs, files, 0, [], found, new Set());
  return found;
}

function listRomfs(image) {
  if (image.length < 0x50) throw new Error('This RomFS is too small to read.');
  const take = (at) => {
    const value = Number(image.readBigUInt64LE(at));
    if (!Number.isSafeInteger(value) || value < 0) throw new Error('This RomFS has a size Cartflip cannot read.');
    return value;
  };
  const dirMetaOff = take(0x18);
  const dirMetaSize = take(0x20);
  const fileMetaOff = take(0x38);
  const fileMetaSize = take(0x40);
  const dataOff = take(0x48);
  const end = Math.max(dirMetaOff + dirMetaSize, fileMetaOff + fileMetaSize);
  if (end > image.length) throw new Error('This RomFS table points past the section.');
  return {
    dataOff,
    files: listRomfsTables(
      image.subarray(dirMetaOff, dirMetaOff + dirMetaSize),
      image.subarray(fileMetaOff, fileMetaOff + fileMetaSize),
    ),
  };
}

module.exports = { listRomfs, listRomfsTables };
