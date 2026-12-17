const fs = require('fs');
const path = require('path');

const JUNK = new Set(['.ds_store', 'desktop.ini', 'thumbs.db']);

function isJunk(name) {
  const lower = name.toLowerCase();
  return lower.startsWith('.') || JUNK.has(lower);
}

function contiguous(found) {
  if (!found.length) return null;
  const indexes = found.map((part) => part.index).sort((a, b) => a - b);
  if (indexes[0] !== 0) return null;
  if (new Set(indexes).size !== indexes.length) return null;
  for (let i = 0; i < indexes.length; i += 1) {
    if (indexes[i] !== i) return null;
  }
  return found.slice().sort((a, b) => a.index - b.index);
}

/**
 * Find a MIG / nxdumptool split set.
 * Accepts 00, 01, … inside a folder named *.xci, plus name.xci.00 and name.xc0.
 */
function findParts(dir, files) {
  const dirName = path.basename(dir);
  const patterns = [
    {
      re: /^(\d+)$/,
      allow: (count) => count >= 2 || /\.xci$/i.test(dirName),
    },
    { re: /^(.*)\.xci\.(\d+)$/i, stem: 1, index: 2, allow: () => true },
    { re: /^(.*)\.xc(\d+)$/i, stem: 1, index: 2, allow: () => true },
  ];

  let sawBroken = false;
  for (const pattern of patterns) {
    const found = [];
    for (const file of files) {
      const match = file.name.match(pattern.re);
      if (!match) continue;
      const index = Number(match[pattern.index || 1]);
      if (!Number.isInteger(index)) continue;
      found.push({
        name: file.name,
        path: file.path,
        index,
        stem: pattern.stem ? match[pattern.stem] : null,
      });
    }
    if (!found.length || !pattern.allow(found.length)) continue;
    const ordered = contiguous(found);
    if (ordered) return ordered;
    sawBroken = true;
  }
  if (sawBroken) {
    throw new Error('These parts look incomplete or out of sequence. They should start at 00 and not skip a number.');
  }
  return null;
}

async function readDirFiles(dir) {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  const files = [];
  const subdirs = [];
  for (const entry of entries) {
    if (isJunk(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      subdirs.push({ name: entry.name, path: full });
      continue;
    }
    if (!entry.isFile()) continue;
    files.push({ name: entry.name, path: full });
  }
  return { files, subdirs };
}

function baseFromParts(dir, parts) {
  const stems = parts.map((part) => part.stem).filter(Boolean);
  if (stems.length === parts.length && new Set(stems).size === 1) return stems[0];
  return path.basename(dir).replace(/\.xci$/i, '') || 'game';
}

async function sumSizes(parts) {
  let bytes = 0;
  for (const part of parts) {
    const st = await fs.promises.stat(part.path);
    part.size = st.size;
    bytes += st.size;
  }
  return bytes;
}

async function inspectDirectory(dir, allowNested) {
  const { files, subdirs } = await readDirFiles(dir);
  const parts = findParts(dir, files);
  if (parts) {
    const bytes = await sumSizes(parts);
    return {
      kind: 'join-xci',
      dir,
      parts,
      baseName: baseFromParts(dir, parts),
      bytes,
    };
  }

  const xcis = files.filter((file) => file.name.toLowerCase().endsWith('.xci'));
  if (xcis.length === 1) {
    const st = await fs.promises.stat(xcis[0].path);
    return {
      kind: 'copy-xci',
      dir,
      file: xcis[0].path,
      baseName: path.basename(xcis[0].name, path.extname(xcis[0].name)),
      bytes: st.size,
    };
  }
  if (xcis.length > 1) {
    throw new Error('This folder has several XCI files. Drop one file, or one folder of split parts.');
  }

  if (!allowNested) return null;
  const dumps = subdirs.filter((sub) => sub.name.toLowerCase().endsWith('.xci'));
  if (dumps.length > 1) {
    throw new Error('This folder contains more than one .xci dump. Drop one dump at a time.');
  }
  if (dumps.length === 1) {
    const inner = await inspectDirectory(dumps[0].path, false);
    if (inner) return inner;
  }
  return null;
}

async function inspectDump(inputPath) {
  const found = await inspectDirectory(inputPath, true);
  if (!found) {
    throw new Error('No split dump found. Expected numbered parts (00, 01, …) or a single .xci file inside this folder.');
  }
  return found;
}

function isSplitFileName(name) {
  return /^\d+$/.test(name) || /\.xci\.\d+$/i.test(name) || /\.xc\d+$/i.test(name);
}

module.exports = {
  findParts,
  inspectDump,
  isSplitFileName,
  readDirFiles,
};
