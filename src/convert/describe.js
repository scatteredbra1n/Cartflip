const fs = require('fs');
const path = require('path');
const { inspectDump, isSplitFileName } = require('./mig');

const LABELS = {
  'nsp-to-xci': 'NSP → XCI',
  'xci-to-nsp': 'XCI → NSP',
  'join-xci': 'Join to XCI',
  'copy-xci': 'Copy XCI',
};

function fileInfo(inputPath, name, kind, bytes) {
  return {
    inputPath,
    kind,
    label: LABELS[kind],
    name,
    bytes,
  };
}

async function describe(inputPath) {
  const resolved = path.resolve(inputPath);
  let st;
  try {
    st = await fs.promises.stat(resolved);
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error('That file is no longer there.');
    throw err;
  }
  if (st.isDirectory()) {
    const dump = await inspectDump(resolved);
    return fileInfo(dump.dir, path.basename(resolved), dump.kind, dump.bytes);
  }
  if (!st.isFile()) throw new Error('Drop a file or a dump folder.');
  const base = path.basename(resolved);
  const ext = path.extname(resolved).toLowerCase();
  if (ext === '.nsp') return fileInfo(resolved, base, 'nsp-to-xci', st.size);
  if (ext === '.xci') return fileInfo(resolved, base, 'xci-to-nsp', st.size);
  if (isSplitFileName(base)) {
    const dump = await inspectDump(path.dirname(resolved));
    return fileInfo(dump.dir, path.basename(dump.dir), dump.kind, dump.bytes);
  }
  throw new Error('Drop an NSP, an XCI, or a MIG dump folder.');
}

module.exports = { describe, LABELS };
