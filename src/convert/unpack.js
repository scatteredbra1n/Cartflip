const fs = require('fs');
const path = require('path');
const { readExact, sha256, throwIfAborted } = require('./io');
const { listRomfsTables } = require('./romfs');
const {
  NCA_HEADER,
  SECTOR,
  decryptHeader,
  aes128Ecb,
  aesCtr,
  bktrCounter,
  ctrCounter,
  xtsSector,
} = require('./nca');
const { PatchReader, baseApplicationId, parseRelocations, parseSubsections, readPatchInfo } = require('./bktr');
const { parsePartition } = require('./partition');
const { locateXci } = require('./xci');

const CHUNK = 1024 * 1024;
const META_LIMIT = 64 * 1024 * 1024;
const AREAS = ['application', 'ocean', 'system'];
const SIG_BODY = {
  0x010000: 0x240,
  0x010001: 0x140,
  0x010002: 0x80,
  0x010003: 0x240,
  0x010004: 0x140,
  0x010005: 0x80,
  0x010006: 0x40,
};

function hexRev(value) {
  return (value & 0xff).toString(16).padStart(2, '0');
}

function alignDown(value, boundary) {
  return value - (value % boundary);
}

async function readBktrPatch(src, ncaOffset, sectionStart, key, prefix, sectionOffset, length, ctrValue) {
  const absolute = sectionStart + sectionOffset;
  const start = alignDown(absolute, 16);
  const skip = absolute - start;
  const cipher = await readExact(src, ncaOffset + start, length + skip);
  return aesCtr(key, bktrCounter(prefix, ctrValue, start), cipher).subarray(skip, skip + length);
}

function alignUp(value, boundary) {
  const rem = value % boundary;
  return rem === 0 ? value : value + (boundary - rem);
}

function masterKeyRevision(oldGen, newGen) {
  const gen = Math.max(oldGen & 0xff, newGen & 0xff);
  return gen <= 1 ? 0 : gen - 1;
}

function keyNamed(keys, name) {
  if (!keys || typeof keys.get !== 'function') return null;
  const found = keys.get(name.toLowerCase());
  return Buffer.isBuffer(found) ? found : null;
}

function sectionFolder(contentType, index) {
  if (contentType === 0) return ['exefs', 'romfs', 'logo'][index] || `section${index}`;
  const bases = ['program', 'meta', 'control', 'legal', 'data', 'public'];
  const base = bases[contentType] || `type${contentType}`;
  return index === 0 ? base : `${base}-${index}`;
}

function safeParts(parts) {
  return parts.map((part) => {
    const cleaned = String(part).replace(/[<>:"|?*\u0000]/g, '_').replace(/[. ]+$/g, '');
    if (!cleaned || cleaned === '.' || cleaned === '..' || /[/\\]/.test(cleaned)) {
      throw new Error("A decrypted file has a name Cartflip can't safely write.");
    }
    return cleaned;
  });
}

function outputFile(root, parts) {
  const target = path.resolve(root, ...safeParts(parts));
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error("A decrypted file has a name Cartflip can't safely write.");
  }
  return target;
}

function readTicket(buf, keys) {
  if (buf.length < 4) return null;
  const bodyAt = SIG_BODY[buf.readUInt32LE(0)];
  if (bodyAt == null || buf.length < bodyAt + 0x170) return null;
  const body = buf.subarray(bodyAt);
  const rights = Buffer.from(body.subarray(0x160, 0x170));
  const listed = keyNamed(keys, rights.toString('hex'));
  if (body[0x141] !== 0) {
    return listed && listed.length === 16 ? { rights, titleKey: listed } : { rights, personalized: true };
  }
  const generation = body[0x145];
  const revision = generation <= 1 ? 0 : generation - 1;
  const kek = keyNamed(keys, `titlekek_${hexRev(revision)}`);
  if (kek && kek.length === 16) {
    return { rights, titleKey: aes128Ecb(kek, body.subarray(0x40, 0x50), true) };
  }
  if (listed && listed.length === 16) return { rights, titleKey: listed };
  return { rights, missingKek: true };
}

function collectTitleKeys(ticketBufs, keys) {
  const map = new Map();
  const notes = [];
  for (const buf of ticketBufs) {
    const ticket = readTicket(buf, keys);
    if (!ticket) continue;
    if (ticket.titleKey) map.set(ticket.rights.toString('hex'), ticket.titleKey);
    else if (ticket.personalized) notes.push('A ticket is personalized, so its title key needs a title.keys file next to prod.keys.');
    else if (ticket.missingKek) notes.push('A ticket needs a titlekek that is not in prod.keys.');
  }
  return { map, notes };
}

class SectionReader {
  constructor(src, ncaOffset, sectionStart, mode, key, ctrPrefix) {
    this.src = src;
    this.ncaOffset = ncaOffset;
    this.sectionStart = sectionStart;
    this.mode = mode;
    this.key = key;
    this.ctrPrefix = ctrPrefix;
  }

  async read(sectionOffset, length) {
    if (length === 0) return Buffer.alloc(0);
    const filePos = this.ncaOffset + this.sectionStart + sectionOffset;
    if (this.mode === 'none') return readExact(this.src, filePos, length);
    if (this.mode === 'ctr') {
      // The counter is the offset from the start of the NCA, not the section.
      const absolute = this.sectionStart + sectionOffset;
      const start = alignDown(absolute, 16);
      const skip = absolute - start;
      const cipher = await readExact(this.src, this.ncaOffset + start, length + skip);
      return aesCtr(this.key, ctrCounter(this.ctrPrefix, start), cipher).subarray(skip, skip + length);
    }
    const start = alignDown(sectionOffset, SECTOR);
    const skip = sectionOffset - start;
    const rawLen = alignUp(length + skip, SECTOR);
    const cipher = await readExact(this.src, this.ncaOffset + this.sectionStart + start, rawLen);
    const plain = Buffer.alloc(cipher.length);
    const first = (this.sectionStart + start) / SECTOR;
    for (let i = 0; i < cipher.length; i += SECTOR) {
      xtsSector(this.key, first + (i / SECTOR), cipher.subarray(i, i + SECTOR), true).copy(plain, i);
    }
    return plain.subarray(skip, skip + length);
  }
}

function pfsRegion(hashData) {
  const at = 0x38;
  return {
    offset: Number(hashData.readBigUInt64LE(at)),
    size: Number(hashData.readBigUInt64LE(at + 8)),
  };
}

function ivfcDataLevel(hashData) {
  if (hashData.toString('ascii', 0, 4) !== 'IVFC') {
    throw new Error('This RomFS section is missing its IVFC header.');
  }
  const maxLayers = Math.min(hashData.readUInt32LE(0x0c) || 6, 6);
  let chosen = null;
  for (let i = 0; i < maxLayers; i += 1) {
    const at = 0x0c + 4 + (i * 0x18);
    const level = {
      offset: Number(hashData.readBigUInt64LE(at)),
      size: Number(hashData.readBigUInt64LE(at + 8)),
    };
    if (level.size > 0) chosen = level;
  }
  if (!chosen) throw new Error('This RomFS section has no data.');
  return chosen;
}

async function readPfsEntries(reader, offset, size) {
  const head = await reader.read(offset, 0x10);
  if (head.toString('ascii', 0, 4) !== 'PFS0') throw new Error("An ExeFS section isn't a PFS0.");
  const count = head.readUInt32LE(4);
  const stringTableSize = head.readUInt32LE(8);
  if (count > 100000 || stringTableSize > 32 * 1024 * 1024) {
    throw new Error('An ExeFS section is unreasonably large.');
  }
  const tableBytes = count * 0x18 + stringTableSize;
  if (0x10 + tableBytes > size) throw new Error('An ExeFS section is cut off.');
  const rest = tableBytes ? await reader.read(offset + 0x10, tableBytes) : Buffer.alloc(0);
  const strings = rest.subarray(count * 0x18);
  const dataStart = offset + 0x10 + tableBytes;
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    const entry = rest.subarray(i * 0x18, (i + 1) * 0x18);
    const dataOffset = Number(entry.readBigUInt64LE(0));
    const fileSize = Number(entry.readBigUInt64LE(8));
    const nameAt = entry.readUInt32LE(16);
    let end = nameAt;
    while (end < strings.length && strings[end] !== 0) end += 1;
    const name = strings.toString('utf8', nameAt, end);
    if (!Number.isSafeInteger(dataOffset) || !Number.isSafeInteger(fileSize) || fileSize < 0) {
      throw new Error('An ExeFS file entry is unreadable.');
    }
    entries.push({ name, offset: dataStart + dataOffset, size: fileSize });
  }
  return entries;
}

async function writeStream(reader, offset, size, destPath, signal, bump) {
  await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
  const dest = await fs.promises.open(destPath, 'w');
  try {
    let pos = 0;
    while (pos < size) {
      throwIfAborted(signal);
      const n = Math.min(CHUNK, size - pos);
      const chunk = await reader.read(offset + pos, n);
      let wrote = 0;
      while (wrote < chunk.length) {
        const { bytesWritten } = await dest.write(chunk, wrote, chunk.length - wrote, pos + wrote);
        if (bytesWritten === 0) throw new Error('The disk write stopped early.');
        wrote += bytesWritten;
      }
      pos += n;
      if (bump) bump(n);
    }
  } finally {
    await dest.close();
  }
}

function describeSection(fsHeader, sectionSize) {
  const fsType = fsHeader[2];
  const hashType = fsHeader[3];
  const encryption = fsHeader[4];
  const hashData = fsHeader.subarray(0x8, 0x100);
  const sparseSize = Number(fsHeader.readBigUInt64LE(0x150));
  const compressedSize = Number(fsHeader.readBigUInt64LE(0x180));
  if (sparseSize > 0) return { skip: 'sparse sections are not extracted' };
  if (compressedSize > 0) return { skip: 'compressed sections are not extracted' };
  const ctr = fsHeader.subarray(0x140, 0x148);
  if (encryption === 4 || encryption === 6) {
    const patch = readPatchInfo(fsHeader);
    if (!patch) return { skip: 'patch sections are not decrypted' };
    return { kind: 'bktr', encryption, region: ivfcDataLevel(hashData), ctr, patch };
  }
  if (encryption !== 1 && encryption !== 2 && encryption !== 3) {
    return { skip: 'this encryption is not supported' };
  }
  let region = { offset: 0, size: sectionSize };
  if (fsType === 0 || hashType === 3 || hashData.toString('ascii', 0, 4) === 'IVFC') {
    region = ivfcDataLevel(hashData);
    return { kind: 'romfs', encryption, region, ctr };
  }
  if (hashType === 2) region = pfsRegion(hashData);
  return { kind: 'pfs0', encryption, region, ctr };
}

async function openSections(src, member, keys, titleKeys) {
  if (member.size < NCA_HEADER) return { note: `${member.name} is too small to be an NCA.` };
  const opened = decryptHeader(await readExact(src, member.offset, NCA_HEADER), keys.headerKey);
  if (!opened.ok) return { note: `${member.name} didn't unlock with header_key.` };
  const header = opened.header;
  const rights = header.subarray(0x230, 0x240);
  const hasRights = rights.some((byte) => byte !== 0);
  const revision = masterKeyRevision(header[0x206], header[0x220]);
  const areaName = AREAS[header[0x207]] || 'application';
  let keyArea = null;
  if (!hasRights) {
    const kak = keyNamed(keys, `key_area_key_${areaName}_${hexRev(revision)}`);
    if (!kak || kak.length !== 16) {
      return { note: `${member.name} needs key_area_key_${areaName}_${hexRev(revision)}.` };
    }
    keyArea = Buffer.alloc(0x40);
    for (let i = 0; i < 4; i += 1) {
      aes128Ecb(kak, header.subarray(0x300 + (i * 16), 0x310 + (i * 16)), true).copy(keyArea, i * 16);
    }
  }
  const titleKey = hasRights ? titleKeys.get(rights.toString('hex')) : null;
  if (hasRights && !titleKey) {
    return { note: `${member.name} needs a title key. A common ticket uses titlekek; a personalized one needs title.keys.` };
  }

  const contentType = header[0x205];
  const notes = [];
  const sections = [];
  for (let index = 0; index < 4; index += 1) {
    const entry = header.subarray(0x240 + (index * 0x10), 0x250 + (index * 0x10));
    const start = entry.readUInt32LE(0);
    const end = entry.readUInt32LE(4);
    if (end <= start) continue;
    const fsHeader = header.subarray(0x400 + (index * SECTOR), 0x400 + ((index + 1) * SECTOR));
    const expected = header.subarray(0x280 + (index * 0x20), 0x2a0 + (index * 0x20));
    if (!sha256(fsHeader).equals(expected)) {
      notes.push(`${member.name} section ${index} failed its header check.`);
      continue;
    }
    const sectionSize = (end - start) * SECTOR;
    let described;
    try {
      described = describeSection(fsHeader, sectionSize);
    } catch (err) {
      notes.push(`${member.name} section ${index}: ${err.message}`);
      continue;
    }
    if (described.skip) {
      notes.push(`${member.name} section ${index}: ${described.skip}.`);
      continue;
    }
    let mode = 'none';
    let key = null;
    if (described.encryption === 3 || described.encryption === 4 || described.encryption === 6) {
      mode = 'ctr';
      key = hasRights ? titleKey : keyArea.subarray(0x20, 0x30);
    } else if (described.encryption === 2) {
      if (hasRights) {
        notes.push(`${member.name} section ${index} uses XTS with a title key, which Cartflip does not decrypt.`);
        continue;
      }
      mode = 'xts';
      key = keyArea.subarray(0, 0x20);
    }
    const ctr = Buffer.from(described.ctr);
    ctr.reverse();
    sections.push({
      index,
      described,
      sectionStart: start * SECTOR,
      key,
      ctr,
      reader: new SectionReader(src, member.offset, start * SECTOR, mode, key, ctr),
    });
  }
  return { notes, contentType, sections };
}

async function planRomfs(reader, region, folder, planned) {
  const head = await reader.read(region.offset, 0x50);
  const take = (at) => Number(head.readBigUInt64LE(at));
  const dirOff = take(0x18);
  const dirSize = take(0x20);
  const fileOff = take(0x38);
  const fileSize = take(0x40);
  const dataOff = take(0x48);
  if (dirSize > META_LIMIT || fileSize > META_LIMIT) {
    throw new Error('its RomFS table is larger than Cartflip will load');
  }
  const dirs = await reader.read(region.offset + dirOff, dirSize);
  const fileTable = await reader.read(region.offset + fileOff, fileSize);
  for (const file of listRomfsTables(dirs, fileTable)) {
    planned.push({
      parts: folder.concat(file.parts),
      offset: region.offset + dataOff + file.offset,
      size: file.size,
      reader,
    });
  }
}

async function extractNca(src, member, keys, titleKeys, signal, baseReaders) {
  const opened = await openSections(src, member, keys, titleKeys);
  if (!opened.sections) return { note: opened.note, files: [] };
  const notes = [...opened.notes];
  const planned = [];
  for (const section of opened.sections) {
    throwIfAborted(signal);
    const { described, reader } = section;
    const folder = [sectionFolder(opened.contentType, section.index)];
    try {
      if (described.kind === 'pfs0') {
        const entries = await readPfsEntries(reader, described.region.offset, described.region.size);
        for (const file of entries) {
          planned.push({
            parts: folder.concat(file.name),
            offset: file.offset,
            size: file.size,
            reader,
          });
        }
      } else if (described.kind === 'bktr') {
        const relocation = parseRelocations(await reader.read(described.patch.relocationOffset, described.patch.relocationSize));
        const subsections = parseSubsections(await reader.read(described.patch.subsectionOffset, described.patch.subsectionSize));
        const base = baseReaders && baseReaders.get(opened.contentType);
        const virtual = new PatchReader({
          relocations: relocation.entries,
          subsections,
          virtualSize: relocation.virtualSize,
          readBase: base ? (offset, length) => base.reader.read(offset, length) : null,
          readPatch: (offset, length, ctrValue) => readBktrPatch(
            src,
            member.offset,
            section.sectionStart,
            section.key,
            section.ctr,
            offset,
            length,
            ctrValue,
          ),
        });
        const before = planned.length;
        await planRomfs(virtual, described.region, folder, planned);
        if (!base) {
          const added = planned.splice(before);
          let skipped = 0;
          for (const file of added) {
            if (virtual.needsBase(file.offset, file.size)) skipped += 1;
            else planned.push(file);
          }
          if (skipped) {
            notes.push(`${member.name} left ${skipped} unchanged files out. Put the base NSP or XCI in the same folder to include them.`);
          }
        }
      } else {
        await planRomfs(reader, described.region, folder, planned);
      }
    } catch (err) {
      notes.push(`${member.name} section ${section.index}: ${err.message}`);
    }
  }
  if (!planned.length && !notes.length) notes.push(`${member.name} had no files to extract.`);
  return { note: notes.filter(Boolean).join(' '), files: planned, contentType: opened.contentType };
}

async function collectRomfsBases(src, ncas, keys, titleKeys, signal) {
  const bases = new Map();
  for (const nca of ncas) {
    throwIfAborted(signal);
    const opened = await openSections(src, nca, keys, titleKeys);
    if (!opened.sections) continue;
    for (const section of opened.sections) {
      if (section.described.kind !== 'romfs') continue;
      const prev = bases.get(opened.contentType);
      if (!prev || section.described.region.size > prev.size) {
        bases.set(opened.contentType, { reader: section.reader, size: section.described.region.size });
      }
    }
  }
  return bases;
}

async function copyMember(src, member, dest, signal, bump) {
  const { copyRange } = require('./io');
  const file = await fs.promises.open(dest, 'w');
  try {
    await copyRange(src, member.offset, file, 0, member.size, signal, bump);
  } finally {
    await file.close();
  }
}

function titleIdInName(name) {
  const found = String(name).toLowerCase().match(/\[([0-9a-f]{16})\]/);
  return found ? found[1] : null;
}

function findBasePackages(sourcePath) {
  const titleId = titleIdInName(path.basename(sourcePath));
  const baseId = titleId ? baseApplicationId(titleId) : null;
  if (!baseId) return [];
  let names = [];
  try {
    names = fs.readdirSync(path.dirname(sourcePath));
  } catch {
    return [];
  }
  const matches = names.filter((name) => {
    if (name.startsWith('.') || !/\.(nsp|xci)$/i.test(name)) return false;
    const full = path.join(path.dirname(sourcePath), name);
    if (full === sourcePath) return false;
    const ids = [...name.toLowerCase().matchAll(/\[([0-9a-f]{16})\]/g)].map((match) => match[1]);
    return ids.includes(baseId);
  });
  matches.sort((left, right) => {
    const count = (name) => (name.match(/\[([0-9a-f]{16})\]/gi) || []).length;
    if (count(left) !== count(right)) return count(left) - count(right);
    const nsp = (name) => (name.toLowerCase().endsWith('.nsp') ? 0 : 1);
    return nsp(left) - nsp(right);
  });
  return matches.map((name) => path.join(path.dirname(sourcePath), name));
}

async function listContainer(src, fileSize, filePath) {
  if (filePath.toLowerCase().endsWith('.xci')) {
    const { root } = await locateXci(src, fileSize);
    const table = await parsePartition(src, root, 'HFS0', fileSize);
    const found = [];
    for (const part of table.entries) {
      let inner;
      try {
        inner = await parsePartition(src, part.offset, 'HFS0', fileSize);
      } catch {
        continue;
      }
      for (const file of inner.entries) {
        if (file.size > 0 && file.name && !/[\0/\\]/.test(file.name)) {
          found.push({ name: file.name, offset: file.offset, size: file.size });
        }
      }
    }
    return found;
  }
  const pfs = await parsePartition(src, 0, 'PFS0', fileSize);
  return pfs.entries
    .filter((file) => file.size > 0 && file.name && !/[\0/\\]/.test(file.name))
    .map((file) => ({ name: file.name, offset: file.offset, size: file.size }));
}

async function adoptBasePackage(sourcePath, bases, keys, titleKeys, signal) {
  if (!sourcePath || bases.has(0)) return null;
  for (const sibling of findBasePackages(sourcePath)) {
    throwIfAborted(signal);
    const src = await fs.promises.open(sibling, 'r');
    try {
      const stat = await fs.promises.stat(sibling);
      const members = await listContainer(src, stat.size, sibling);
      const ticketBufs = [];
      for (const file of members) {
        if (!file.name.toLowerCase().endsWith('.tik')) continue;
        ticketBufs.push(await readExact(src, file.offset, Math.min(file.size, 0x400)));
      }
      const merged = new Map(titleKeys);
      for (const [rights, key] of collectTitleKeys(ticketBufs, keys).map) merged.set(rights, key);
      const ncas = members.filter((file) => file.name.toLowerCase().endsWith('.nca'));
      const found = await collectRomfsBases(src, ncas, keys, merged, signal);
      const reader = found.get(0);
      if (!reader) {
        await src.close();
        continue;
      }
      bases.set(0, reader);
      return { src, name: path.basename(sibling) };
    } catch (err) {
      await src.close();
      throw err;
    }
  }
  return null;
}

async function extractDecrypted({ src, members, root, keys, signal, onProgress, sourcePath }) {
  const tickets = [];
  const ncas = [];
  const others = [];
  for (const member of members) {
    const lower = member.name.toLowerCase();
    if (lower.endsWith('.nca')) ncas.push(member);
    else if (lower.endsWith('.tik')) tickets.push(member);
    else if (!lower.endsWith('.ncz')) others.push(member);
  }
  const ticketBufs = [];
  for (const ticket of tickets) {
    throwIfAborted(signal);
    ticketBufs.push(await readExact(src, ticket.offset, Math.min(ticket.size, 0x400)));
  }
  const titleKeys = collectTitleKeys(ticketBufs, keys);
  const warnings = [...titleKeys.notes];
  const planned = [];
  const taken = new Set();
  const baseReaders = await collectRomfsBases(src, ncas, keys, titleKeys.map, signal);
  const adopted = await adoptBasePackage(sourcePath, baseReaders, keys, titleKeys.map, signal);
  if (adopted) warnings.push(`Applied this update onto ${adopted.name}.`);
  try {
  for (const nca of ncas) {
    throwIfAborted(signal);
    let result;
    try {
      result = await extractNca(src, nca, keys, titleKeys.map, signal, baseReaders);
    } catch (err) {
      warnings.push(`${nca.name}: ${err.message}`);
      result = { files: [], note: '' };
    }
    if (result.note) warnings.push(result.note);
    const base = path.basename(nca.name, path.extname(nca.name));
    const files = result.files || [];
    const tops = new Set(files.map((file) => file.parts[0]));
    const clash = [...tops].some((top) => taken.has(top));
    if (files.length) {
      for (const file of files) {
        planned.push({ ...file, parts: clash ? [base, ...file.parts] : file.parts });
      }
      if (clash) taken.add(base);
      else tops.forEach((top) => taken.add(top));
    } else {
      planned.push({ raw: nca, parts: ['encrypted', path.basename(nca.name)] });
      if (!result.note) warnings.push(`${nca.name} stayed encrypted.`);
    }
  }
  for (const member of members) {
    if (member.name.toLowerCase().endsWith('.ncz')) {
      planned.push({ raw: member, parts: ['encrypted', path.basename(member.name)] });
      warnings.push(`${member.name} is compressed and was not decrypted.`);
    }
  }
  for (const member of others) {
    planned.push({ raw: member, parts: safeParts([path.basename(member.name)]) });
  }
  const total = planned.reduce((sum, file) => sum + (file.raw ? file.raw.size : file.size), 0) || 1;
  let done = 0;
  const bump = (n) => {
    done += n;
    onProgress(done, total);
  };
  onProgress(0, total);
  for (const file of planned) {
    const dest = outputFile(root, file.parts);
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    if (file.raw) await copyMember(src, file.raw, dest, signal, bump);
    else await writeStream(file.reader, file.offset, file.size, dest, signal, bump);
  }
  return warnings.filter(Boolean).join(' ') || null;
  } finally {
    if (adopted) await adopted.src.close();
  }
}

module.exports = {
  collectRomfsBases,
  collectTitleKeys,
  extractDecrypted,
  extractNca,
  readTicket,
  sectionFolder,
};
