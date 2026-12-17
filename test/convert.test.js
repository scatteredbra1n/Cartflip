const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { buildPartition, parsePartition } = require('../src/convert/partition');
const { readExact, sha256 } = require('../src/convert/io');
const { locateXci } = require('../src/convert/xci');
const { convert } = require('../src/convert/convert');
const { createQueue } = require('../src/main/queue');

async function tempDir() {
  return fs.promises.mkdtemp(path.join(os.tmpdir(), 'cartflip-'));
}

function writeNspSync(filePath, files) {
  const built = buildPartition('PFS0', files.map((file) => ({
    name: file.name,
    size: file.data.length,
  })));
  const out = Buffer.alloc(built.totalSize);
  built.header.copy(out, 0);
  built.entries.forEach((entry, index) => {
    files[index].data.copy(out, built.preData + entry.dataOffset);
  });
  fs.writeFileSync(filePath, out);
  return built;
}

async function readEntries(filePath) {
  const st = await fs.promises.stat(filePath);
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const part = await parsePartition(fh, 0, 'PFS0', st.size);
    const map = new Map();
    for (const entry of part.entries) {
      map.set(entry.name, await readExact(fh, entry.offset, entry.size));
    }
    return map;
  } finally {
    await fh.close();
  }
}

test('NSP to XCI and back keeps NCA bytes and hashes', async () => {
  const dir = await tempDir();
  const nsp = path.join(dir, 'Summer.nsp');
  const a = Buffer.alloc(100, 0x11);
  const b = Buffer.alloc((1024 * 1024) + 50, 0x22);
  writeNspSync(nsp, [
    { name: 'program.nca', data: a },
    { name: 'control.cnmt.nca', data: b },
    { name: 'title.tik', data: Buffer.from('ticket') },
  ]);

  const xci = await convert(nsp);
  assert.equal(xci.kind, 'nsp-to-xci');
  assert.equal(xci.warning, null);
  const image = fs.readFileSync(xci.outputPath);
  assert.equal(image.toString('ascii', 0x100, 0x104), 'HEAD');
  assert.equal(image.readUInt8(0x10d), 0xfa);
  assert.equal(image.toString('ascii', 0xf000, 0xf004), 'HFS0');

  const fh = await fs.promises.open(xci.outputPath, 'r');
  try {
    const located = await locateXci(fh, image.length);
    const header = await readExact(fh, 0, 0x200);
    const headerSize = Number(header.readBigUInt64LE(0x138));
    const rootHash = sha256(await readExact(fh, located.root, headerSize));
    assert.deepEqual(rootHash, header.subarray(0x140, 0x160));
    const root = await parsePartition(fh, located.root, 'HFS0', image.length);
    const secure = root.entries.find((entry) => entry.name === 'secure');
    const secureBytes = await readExact(fh, secure.offset, secure.hashedSize);
    assert.deepEqual(sha256(secureBytes), secure.hash);
    assert.ok(root.entries.some((entry) => entry.name === 'logo'));
  } finally {
    await fh.close();
  }

  const back = await convert(xci.outputPath);
  const entries = await readEntries(back.outputPath);
  assert.deepEqual(entries.get('program.nca'), a);
  assert.deepEqual(entries.get('control.cnmt.nca'), b);
  assert.equal(entries.has('title.tik'), false);

  const fullPath = path.join(dir, 'full.xci');
  fs.writeFileSync(fullPath, Buffer.concat([Buffer.alloc(0x1000), image]));
  const fromFull = await convert(fullPath, { outputMode: 'folder', outputDir: dir });
  const fullEntries = await readEntries(fromFull.outputPath);
  assert.deepEqual(fullEntries.get('program.nca'), a);
  assert.deepEqual(fullEntries.get('control.cnmt.nca'), b);
});

test('joins a MIG folder, skips certificate bins, and avoids the folder name', async () => {
  const dir = await tempDir();
  const nsp = path.join(dir, 'Source.nsp');
  const payload = Buffer.alloc(3000, 0x7e);
  writeNspSync(nsp, [{ name: 'main.nca', data: payload }]);
  const made = await convert(nsp);
  const image = fs.readFileSync(made.outputPath);
  const folder = path.join(dir, 'Quest.xci');
  fs.mkdirSync(folder);
  const mid = Math.ceil(image.length / 2);
  fs.writeFileSync(path.join(folder, '00'), image.subarray(0, mid));
  fs.writeFileSync(path.join(folder, '01'), image.subarray(mid));
  fs.writeFileSync(path.join(folder, 'Quest (Certificate).bin'), Buffer.from('cert'));

  const joined = await convert(folder);
  assert.equal(path.basename(joined.outputPath), 'Quest.joined.xci');
  assert.deepEqual(fs.readFileSync(joined.outputPath), image);
  assert.match(joined.warning, /Quest\.joined\.xci/);

  const nested = path.join(dir, 'outer');
  const inner = path.join(nested, 'Quest.xci');
  fs.mkdirSync(inner, { recursive: true });
  fs.writeFileSync(path.join(inner, '00'), image.subarray(0, mid));
  fs.writeFileSync(path.join(inner, '01'), image.subarray(mid));
  fs.writeFileSync(path.join(nested, 'Quest (Initial Data).bin'), Buffer.from('init'));
  const fromOuter = await convert(nested, { outputMode: 'folder', outputDir: path.join(dir, 'picked') });
  assert.equal(path.dirname(fromOuter.outputPath), path.join(dir, 'picked'));
  assert.deepEqual(fs.readFileSync(fromOuter.outputPath), image);
  assert.equal(fromOuter.warning, null);
});

test('joins xc0 parts and warns when the bytes are not an XCI', async () => {
  const dir = await tempDir();
  const parts = path.join(dir, 'parts');
  fs.mkdirSync(parts);
  fs.writeFileSync(path.join(parts, 'Hades.xc0'), Buffer.from('AAA'));
  fs.writeFileSync(path.join(parts, 'Hades.xc1'), Buffer.from('BBB'));
  const joined = await convert(parts);
  assert.equal(path.basename(joined.outputPath), 'Hades.xci');
  assert.equal(fs.readFileSync(joined.outputPath).toString(), 'AAABBB');
  assert.match(joined.warning, /doesn't look like an XCI/);
});

test('rejects a dump that skips a part number', async () => {
  const dir = await tempDir();
  const folder = path.join(dir, 'Broken.xci');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, '00'), Buffer.from('a'));
  fs.writeFileSync(path.join(folder, '02'), Buffer.from('c'));
  await assert.rejects(() => convert(folder), /incomplete or out of sequence/);
});

test('cancel removes the partial file', async () => {
  const dir = await tempDir();
  const nsp = path.join(dir, 'Big.nsp');
  writeNspSync(nsp, [{ name: 'main.nca', data: Buffer.alloc(64, 1) }]);
  const controller = new AbortController();
  await assert.rejects(
    () => convert(nsp, {
      signal: controller.signal,
      onProgress() { controller.abort(); },
    }),
    (err) => err.code === 'ABORT',
  );
  const names = fs.readdirSync(dir);
  assert.equal(names.some((name) => name.endsWith('.partial') || name.endsWith('.xci')), false);
});

test('queue runs one conversion at a time', async () => {
  let active = 0;
  let maxActive = 0;
  const notices = [];
  const queue = createQueue({
    async describe(input) {
      if (input === 'nope') throw new Error('Drop an NSP, an XCI, or a MIG dump folder.');
      return {
        inputPath: input,
        kind: 'nsp-to-xci',
        label: 'NSP → XCI',
        name: input,
        bytes: 10,
      };
    },
    async convert() {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => { setTimeout(resolve, 40); });
      active -= 1;
      return { outputPath: path.join(os.tmpdir(), 'out.xci'), warning: null };
    },
    onChange() {},
    onNotice(items) { notices.push(...items); },
    getOptions() { return {}; },
  });
  await queue.addPaths(['a', 'b', 'a', 'nope']);
  assert.equal(queue.snapshot().every((job) => job.status === 'ready'), true);
  assert.equal(maxActive, 0);
  queue.start();
  await queue.whenIdle();
  assert.equal(maxActive, 1);
  const jobs = queue.snapshot();
  assert.equal(jobs.length, 2);
  assert.equal(jobs.every((job) => job.status === 'done'), true);
  assert.equal(notices.length, 2);
  assert.match(notices[0].reason, /Already in the queue/);
  assert.match(notices[1].reason, /Drop an NSP/);
});
