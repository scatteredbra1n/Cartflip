const fs = require('fs');
const path = require('path');
const { describe } = require('./describe');
const { inspectDump } = require('./mig');
const { desiredOutput, allocateOutput, allocateDirectory } = require('./output');
const { parsePartition, buildPartition } = require('./partition');
const {
  readExact,
  writeExact,
  writeZeros,
  copyRange,
  sha256,
  throwIfAborted,
} = require('./io');
const {
  MEDIA,
  planXci,
  writePlanned,
  hasHead,
  locateXci,
  listNcas,
  isNca,
  isNcz,
  assertInside,
} = require('./xci');
const { NCA_HEADER, rewriteDistribution } = require('./nca');
const { extractDecrypted } = require('./unpack');

async function publish(dest, partial, finalPath) {
  await dest.sync();
  await dest.close();
  await fs.promises.rename(partial, finalPath);
}

async function withOutput(desired, writeBody) {
  const allocated = await allocateOutput(desired);
  const partial = `${allocated.path}.partial`;
  await fs.promises.rm(partial, { force: true });
  const dest = await fs.promises.open(partial, 'w+');
  let published = false;
  try {
    const extra = await writeBody(dest, allocated);
    await publish(dest, partial, allocated.path);
    published = true;
    return { outputPath: allocated.path, note: allocated.note, extra };
  } catch (err) {
    if (!published) await dest.close().catch(() => {});
    await fs.promises.rm(partial, { force: true });
    throw err;
  }
}

async function writePackage(dest, src, built, signal, onProgress) {
  const total = built.totalSize;
  let done = 0;
  const bump = (n) => {
    done += n;
    onProgress(done, total);
  };
  onProgress(0, total);
  throwIfAborted(signal);
  await writeExact(dest, built.header, 0);
  bump(built.header.length);
  let cursor = built.preData;
  for (const file of built.entries) {
    const gap = file.dataOffset - (cursor - built.preData);
    if (gap > 0) await writeZeros(dest, cursor, gap, signal, bump);
    await copyMember(src, file, dest, built.preData + file.dataOffset, signal, bump);
    cursor = built.preData + file.dataOffset + file.size;
  }
  const tail = total - cursor;
  if (tail > 0) await writeZeros(dest, cursor, tail, signal, bump);
  if (done !== total) throw new Error('Internal error: the package size did not add up.');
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

async function prepareNca(src, offset, size, distribution, headerKey) {
  const hashedSize = Math.min(MEDIA, size);
  const prefix = await readExact(src, offset, headerKey && size >= NCA_HEADER ? NCA_HEADER : hashedSize);
  if (!headerKey || size < NCA_HEADER) {
    return { hash: sha256(prefix.subarray(0, hashedSize)), hashedSize, header: null, unlocked: !headerKey };
  }
  const result = rewriteDistribution(prefix, headerKey, distribution);
  if (!result.ok) {
    return { hash: sha256(prefix.subarray(0, hashedSize)), hashedSize, header: null, unlocked: false };
  }
  return {
    hash: sha256(result.header.subarray(0, hashedSize)),
    hashedSize,
    header: result.header,
    unlocked: true,
  };
}

function headerWarning(headerKey, locked, total) {
  if (!headerKey || locked === 0) return null;
  if (locked === total) return "header_key didn't unlock the NCA headers, so they were copied unchanged.";
  return `Couldn't unlock ${locked} NCA header${locked === 1 ? '' : 's'}, so those were copied unchanged.`;
}

function safeLeaf(name) {
  if (!name || name === '.' || name === '..' || /[\0/\\]/.test(name)) {
    throw new Error("A file inside this package has a name Cartflip can't safely extract.");
  }
}

async function nspToXci(input, options) {
  const { signal, onProgress = () => {} } = options;
  throwIfAborted(signal);
  const stat = await fs.promises.stat(input);
  const src = await fs.promises.open(input, 'r');
  try {
    const pfs = await parsePartition(src, 0, 'PFS0', stat.size);
    const skipped = [];
    const ncas = [];
    let locked = 0;
    for (const file of pfs.entries) {
      if (isNcz(file.name)) {
        skipped.push(file.name);
        continue;
      }
      if (!isNca(file.name) || file.size <= 0) continue;
      assertInside(file, stat.size);
      const prepared = await prepareNca(src, file.offset, file.size, 1, options.headerKey);
      if (options.headerKey && !prepared.unlocked) locked += 1;
      ncas.push({
        name: file.name,
        size: file.size,
        hashedSize: prepared.hashedSize,
        hash: prepared.hash,
        header: prepared.header,
        source: { position: file.offset },
      });
    }
    if (!ncas.length) {
      throw new Error(skipped.length
        ? 'This NSP only has compressed NCZ files. Cartflip repacks uncompressed NCA data.'
        : "This NSP doesn't contain any NCA files.");
    }
    const image = planXci(ncas);
    const base = path.basename(input, path.extname(input));
    const desired = desiredOutput(input, base, '.xci', options.outputMode, options.outputDir);
    const result = await withOutput(desired, (dest) => writePlanned(dest, src, image, signal, onProgress));
    const warnings = [];
    if (result.note) warnings.push(result.note);
    if (skipped.length) {
      warnings.push(`Skipped ${skipped.length} compressed NCZ file${skipped.length === 1 ? '' : 's'}.`);
    }
    const headerNote = headerWarning(options.headerKey, locked, ncas.length);
    if (headerNote) warnings.push(headerNote);
    return {
      outputPath: result.outputPath,
      warning: warnings.join(' ') || null,
      kind: 'nsp-to-xci',
    };
  } finally {
    await src.close();
  }
}

async function xciToNsp(input, options) {
  const { signal, onProgress = () => {} } = options;
  throwIfAborted(signal);
  const stat = await fs.promises.stat(input);
  const src = await fs.promises.open(input, 'r');
  try {
    const { ncas, skippedNcz } = await listNcas(src, stat.size);
    if (!ncas.length) {
      throw new Error(skippedNcz.length
        ? 'This XCI only has compressed NCZ files. Cartflip repacks uncompressed NCA data.'
        : "This XCI doesn't have a partition with NCA files.");
    }
    let locked = 0;
    const files = [];
    for (const file of ncas) {
      const prepared = await prepareNca(src, file.offset, file.size, 0, options.headerKey);
      if (options.headerKey && !prepared.unlocked) locked += 1;
      files.push({
        name: file.name,
        size: file.size,
        header: prepared.header,
        source: { position: file.offset },
      });
    }
    const built = buildPartition('PFS0', files);
    const base = path.basename(input, path.extname(input));
    const desired = desiredOutput(input, base, '.nsp', options.outputMode, options.outputDir);
    const result = await withOutput(desired, (dest) => writePackage(dest, src, built, signal, onProgress));
    const warnings = [];
    if (result.note) warnings.push(result.note);
    if (skippedNcz.length) {
      warnings.push(`Skipped ${skippedNcz.length} compressed NCZ file${skippedNcz.length === 1 ? '' : 's'}.`);
    }
    const headerNote = headerWarning(options.headerKey, locked, files.length);
    if (headerNote) warnings.push(headerNote);
    return {
      outputPath: result.outputPath,
      warning: warnings.join(' ') || null,
      kind: 'xci-to-nsp',
    };
  } finally {
    await src.close();
  }
}

async function copyFileToOutput(file, desired, options) {
  const { signal, onProgress = () => {} } = options;
  const srcStat = await fs.promises.stat(file);
  const src = await fs.promises.open(file, 'r');
  try {
    let done = 0;
    const result = await withOutput(desired, async (dest) => {
      onProgress(0, srcStat.size);
      await copyRange(src, 0, dest, 0, srcStat.size, signal, (n) => {
        done += n;
        onProgress(done, srcStat.size);
      });
      const probe = await readExact(dest, 0, Math.min(0x1200, srcStat.size));
      return { head: hasHead(probe) };
    });
    const warnings = [];
    if (result.note) warnings.push(result.note);
    if (!result.extra.head) {
      warnings.push("Copied the file, but it doesn't look like an XCI.");
    }
    return {
      outputPath: result.outputPath,
      warning: warnings.join(' ') || null,
      kind: 'copy-xci',
    };
  } finally {
    await src.close();
  }
}

async function joinDump(dump, desired, options) {
  const { signal, onProgress = () => {} } = options;
  const total = dump.parts.reduce((sum, part) => sum + part.size, 0);
  const result = await withOutput(desired, async (dest) => {
    let done = 0;
    let offset = 0;
    onProgress(0, total);
    for (const part of dump.parts) {
      throwIfAborted(signal);
      const src = await fs.promises.open(part.path, 'r');
      try {
        await copyRange(src, 0, dest, offset, part.size, signal, (n) => {
          done += n;
          onProgress(done, total);
        });
      } finally {
        await src.close();
      }
      offset += part.size;
    }
    const probe = await readExact(dest, 0, Math.min(0x1200, total));
    return { head: hasHead(probe) };
  });
  const warnings = [];
  if (result.note) warnings.push(result.note);
  if (!result.extra.head) {
    warnings.push("Joined the parts, but the result doesn't look like an XCI. The parts may not be a game dump.");
  }
  return {
    outputPath: result.outputPath,
    warning: warnings.join(' ') || null,
    kind: 'join-xci',
  };
}

async function dumpToXciClean(input, options) {
  throwIfAborted(options.signal);
  const dump = await inspectDump(input);
  const desired = desiredOutput(dump.dir, dump.baseName, '.xci', options.outputMode, options.outputDir);
  if (dump.kind === 'copy-xci') return copyFileToOutput(dump.file, desired, options);
  return joinDump(dump, desired, options);
}

async function membersOf(src, fileSize, kind) {
  if (kind === 'nsp-to-xci') {
    const pfs = await parsePartition(src, 0, 'PFS0', fileSize);
    return pfs.entries
      .filter((file) => file.size > 0)
      .map((file) => {
        assertInside(file, fileSize);
        safeLeaf(file.name);
        return { name: file.name, offset: file.offset, size: file.size };
      });
  }
  const { root } = await locateXci(src, fileSize);
  const table = await parsePartition(src, root, 'HFS0', fileSize);
  const found = [];
  for (const part of table.entries) {
    safeLeaf(part.name);
    let inner;
    try {
      inner = await parsePartition(src, part.offset, 'HFS0', fileSize);
    } catch {
      continue;
    }
    for (const file of inner.entries) {
      if (file.size <= 0) continue;
      assertInside(file, fileSize);
      safeLeaf(file.name);
      found.push({ partition: part.name, name: file.name, offset: file.offset, size: file.size });
    }
  }
  const counts = new Map();
  for (const file of found) counts.set(file.name, (counts.get(file.name) || 0) + 1);
  return found.map((file) => ({
    name: counts.get(file.name) > 1 ? path.join(file.partition, file.name) : file.name,
    offset: file.offset,
    size: file.size,
  }));
}

async function extractContainer(info, options) {
  const { signal, onProgress = () => {} } = options;
  throwIfAborted(signal);
  const stat = await fs.promises.stat(info.inputPath);
  const src = await fs.promises.open(info.inputPath, 'r');
  try {
    const members = await membersOf(src, stat.size, info.kind);
    if (!members.length) throw new Error("This file doesn't contain any files to extract.");
    const decrypting = Boolean(options.keys && options.keys.headerKey);
    const total = decrypting ? 1 : members.reduce((sum, file) => sum + file.size, 0);
    const base = path.basename(info.inputPath, path.extname(info.inputPath));
    const desired = desiredOutput(info.inputPath, base, '', options.outputMode, options.outputDir);
    const allocated = await allocateDirectory(desired);
    const partial = `${allocated.path}.partial`;
    await fs.promises.rm(partial, { recursive: true, force: true });
    await fs.promises.mkdir(partial, { recursive: true });
    let published = false;
    let extractWarning = null;
    try {
      let warning = allocated.note;
      if (decrypting) {
        const decrypted = await extractDecrypted({
          src,
          members,
          root: partial,
          keys: options.keys,
          signal,
          onProgress,
          sourcePath: info.inputPath,
        });
        warning = [allocated.note, decrypted].filter(Boolean).join(' ') || null;
      } else {
        let done = 0;
        onProgress(0, total);
        throwIfAborted(signal);
        const encrypted = members.some((file) => file.name.toLowerCase().endsWith('.nca'));
        if (encrypted) {
          warning = [warning, 'No prod.keys, so the NCA files were copied still encrypted.'].filter(Boolean).join(' ');
        }
        for (const file of members) {
          const destPath = path.join(partial, file.name);
          if (path.dirname(destPath) !== partial) await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
          const dest = await fs.promises.open(destPath, 'w');
          try {
            await copyRange(src, file.offset, dest, 0, file.size, signal, (n) => {
              done += n;
              onProgress(done, total);
            });
          } finally {
            await dest.close();
          }
        }
      }
      await fs.promises.rename(partial, allocated.path);
      published = true;
      extractWarning = warning;
    } catch (err) {
      if (!published) await fs.promises.rm(partial, { recursive: true, force: true });
      throw err;
    }
    return {
      outputPath: allocated.path,
      warning: extractWarning,
      kind: 'extract',
    };
  } finally {
    await src.close();
  }
}

async function convert(inputPath, options = {}) {
  const info = await describe(inputPath);
  const extractable = info.kind === 'nsp-to-xci' || info.kind === 'xci-to-nsp';
  if (options.action === 'extract' && extractable) return extractContainer(info, options);
  if (info.kind === 'nsp-to-xci') return nspToXci(info.inputPath, options);
  if (info.kind === 'xci-to-nsp') return xciToNsp(info.inputPath, options);
  return dumpToXciClean(info.inputPath, options);
}

module.exports = {
  convert,
  nspToXci,
  xciToNsp,
};
