const fs = require('fs');
const path = require('path');
const { describe } = require('./describe');
const { inspectDump } = require('./mig');
const { desiredOutput, allocateOutput } = require('./output');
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
  listNcas,
  isNca,
  isNcz,
  assertInside,
} = require('./xci');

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
    await copyRange(
      src,
      file.source.position,
      dest,
      built.preData + file.dataOffset,
      file.size,
      signal,
      bump,
    );
    cursor = built.preData + file.dataOffset + file.size;
  }
  const tail = total - cursor;
  if (tail > 0) await writeZeros(dest, cursor, tail, signal, bump);
  if (done !== total) throw new Error('Internal error: the package size did not add up.');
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
    for (const file of pfs.entries) {
      if (isNcz(file.name)) {
        skipped.push(file.name);
        continue;
      }
      if (!isNca(file.name) || file.size <= 0) continue;
      assertInside(file, stat.size);
      const hashedSize = Math.min(MEDIA, file.size);
      const prefix = await readExact(src, file.offset, hashedSize);
      ncas.push({
        name: file.name,
        size: file.size,
        hashedSize,
        hash: sha256(prefix),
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
    const files = ncas.map((file) => ({
      name: file.name,
      size: file.size,
      source: { position: file.offset },
    }));
    const built = buildPartition('PFS0', files);
    const base = path.basename(input, path.extname(input));
    const desired = desiredOutput(input, base, '.nsp', options.outputMode, options.outputDir);
    const result = await withOutput(desired, (dest) => writePackage(dest, src, built, signal, onProgress));
    const warnings = [];
    if (result.note) warnings.push(result.note);
    if (skippedNcz.length) {
      warnings.push(`Skipped ${skippedNcz.length} compressed NCZ file${skippedNcz.length === 1 ? '' : 's'}.`);
    }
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

async function convert(inputPath, options = {}) {
  const info = await describe(inputPath);
  if (info.kind === 'nsp-to-xci') return nspToXci(info.inputPath, options);
  if (info.kind === 'xci-to-nsp') return xciToNsp(info.inputPath, options);
  return dumpToXciClean(info.inputPath, options);
}

module.exports = {
  convert,
  nspToXci,
  xciToNsp,
};
