const ENTRY_LIMIT = 200000;

function readPatchInfo(fsHeader) {
  const patch = fsHeader.subarray(0x100, 0x140);
  if (patch.toString('ascii', 0x10, 0x14) !== 'BKTR' || patch.toString('ascii', 0x30, 0x34) !== 'BKTR') {
    return null;
  }
  const relocationOffset = Number(patch.readBigUInt64LE(0));
  const relocationSize = Number(patch.readBigUInt64LE(8));
  const subsectionOffset = Number(patch.readBigUInt64LE(0x20));
  const subsectionSize = Number(patch.readBigUInt64LE(0x28));
  if (![relocationOffset, relocationSize, subsectionOffset, subsectionSize].every(Number.isSafeInteger)) {
    return null;
  }
  if (relocationSize <= 0 || relocationSize > 8 * 1024 * 1024 || subsectionSize <= 0 || subsectionSize > 8 * 1024 * 1024) {
    return null;
  }
  return { relocationOffset, relocationSize, subsectionOffset, subsectionSize };
}

function parseBuckets(buf, entrySize, readEntry) {
  if (buf.length < 0x10) throw new Error('A patch table is too small.');
  const buckets = buf.readUInt32LE(4);
  const virtualSize = buf.readBigUInt64LE(8);
  if (buckets < 1 || buckets > 64 || !Number.isSafeInteger(Number(virtualSize))) {
    throw new Error('A patch table is unreadable.');
  }
  const entries = [];
  for (let bucketIndex = 0; bucketIndex < buckets; bucketIndex += 1) {
    const at = 0x4000 * (bucketIndex + 1);
    if (at + 0x10 > buf.length) throw new Error('A patch table is cut off.');
    const count = buf.readUInt32LE(at + 4);
    if (count > 4096 || entries.length + count > ENTRY_LIMIT) {
      throw new Error('A patch table has too many entries.');
    }
    for (let i = 0; i < count; i += 1) {
      const entryAt = at + 0x10 + (i * entrySize);
      if (entryAt + entrySize > buf.length) throw new Error('A patch table is cut off.');
      entries.push(readEntry(buf, entryAt));
    }
  }
  return { entries, virtualSize };
}

function parseRelocations(buf) {
  const { entries, virtualSize } = parseBuckets(buf, 0x14, (table, at) => ({
    virt: table.readBigUInt64LE(at),
    phys: table.readBigUInt64LE(at + 8),
    patch: table.readUInt32LE(at + 16) !== 0,
  }));
  return { entries, virtualSize: Number(virtualSize) };
}

function parseSubsections(buf) {
  const { entries } = parseBuckets(buf, 0x10, (table, at) => ({
    off: table.readBigUInt64LE(at),
    ctr: table.readUInt32LE(at + 12),
  }));
  return entries;
}

function findEntry(entries, offset, field) {
  let chosen = null;
  for (const entry of entries) {
    if (entry[field] > offset) break;
    chosen = entry;
  }
  return chosen;
}

class PatchReader {
  constructor({ relocations, subsections, virtualSize, readBase, readPatch }) {
    this.relocations = relocations;
    this.subsections = subsections;
    this.virtualSize = virtualSize;
    this.readBase = readBase;
    this.readPatch = readPatch;
  }

  async read(offset, length) {
    if (length === 0) return Buffer.alloc(0);
    const out = Buffer.alloc(length);
    let done = 0;
    while (done < length) {
      const at = BigInt(offset + done);
      if (at < 0n || at >= BigInt(this.virtualSize)) {
        throw new Error('A patch section points outside its virtual RomFS.');
      }
      const relocIndex = this.relocations.findIndex((entry, index) => {
        const next = this.relocations[index + 1];
        return entry.virt <= at && (!next || next.virt > at);
      });
      const reloc = relocIndex === -1 ? null : this.relocations[relocIndex];
      if (!reloc) throw new Error('A patch section is missing a relocation.');
      const relocEnd = this.relocations[relocIndex + 1]
        ? this.relocations[relocIndex + 1].virt
        : BigInt(this.virtualSize);
      let chunk = Number(relocEnd - at);
      if (chunk > length - done) chunk = length - done;
      const phys = reloc.phys + (at - reloc.virt);
      let data;
      if (reloc.patch) {
        const sub = findEntry(this.subsections, phys, 'off');
        if (!sub) throw new Error('A patch section is missing its counter.');
        const subIndex = this.subsections.indexOf(sub);
        const subEnd = this.subsections[subIndex + 1] ? this.subsections[subIndex + 1].off : phys + BigInt(chunk);
        const subChunk = Number(subEnd - phys);
        if (subChunk < chunk) chunk = subChunk;
        data = await this.readPatch(Number(phys), chunk, sub.ctr);
      } else if (!this.readBase) {
        throw new Error('This update needs the base game next to it.');
      } else {
        data = await this.readBase(Number(phys), chunk);
      }
      if (!data || data.length < chunk) throw new Error('A patch section ended early.');
      data.copy(out, done, 0, chunk);
      done += chunk;
    }
    return out;
  }

  needsBase(offset, length) {
    let at = BigInt(offset);
    const end = at + BigInt(length);
    while (at < end) {
      const relocIndex = this.relocations.findIndex((entry, index) => {
        const next = this.relocations[index + 1];
        return entry.virt <= at && (!next || next.virt > at);
      });
      const reloc = relocIndex === -1 ? null : this.relocations[relocIndex];
      if (!reloc) return true;
      if (!reloc.patch) return true;
      const relocEnd = this.relocations[relocIndex + 1]
        ? this.relocations[relocIndex + 1].virt
        : BigInt(this.virtualSize);
      if (relocEnd <= at) return true;
      at = relocEnd;
    }
    return false;
  }
}

function baseApplicationId(titleId) {
  if (!/^[0-9a-fA-F]{16}$/.test(titleId)) return null;
  const id = BigInt(`0x${titleId}`);
  const base = id & ~0x800n;
  if (base === id) return null;
  return base.toString(16).padStart(16, '0');
}

module.exports = {
  PatchReader,
  baseApplicationId,
  parseRelocations,
  parseSubsections,
  readPatchInfo,
};
