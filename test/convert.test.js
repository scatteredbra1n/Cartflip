const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { buildPartition, parsePartition } = require('../src/convert/partition');
const { readExact, sha256 } = require('../src/convert/io');
const { locateXci } = require('../src/convert/xci');
const { convert } = require('../src/convert/convert');
const { collectTitleKeys } = require('../src/convert/unpack');
const { parseProdKeys } = require('../src/convert/keys');
const { cryptHeader, NCA_HEADER, SECTOR, encryptHeader, aes128Ecb, aesCtr, ctrCounter, bktrCounter } = require('../src/convert/nca');
const { PatchReader, baseApplicationId } = require('../src/convert/bktr');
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

function sampleHeaderKey() {
  const key = Buffer.alloc(32);
  for (let i = 0; i < key.length; i += 1) key[i] = i + 1;
  return key;
}

function encryptedNca(key, distribution) {
  const plain = Buffer.alloc(NCA_HEADER, 0x5a);
  plain.write('NCA3', 0x200, 'ascii');
  plain[0x204] = distribution;
  const body = Buffer.from('PAYLOAD-BYTES');
  return Buffer.concat([cryptHeader(plain, key, false), body]);
}

async function firstNca(xciPath) {
  const st = await fs.promises.stat(xciPath);
  const fh = await fs.promises.open(xciPath, 'r');
  try {
    const located = await locateXci(fh, st.size);
    const root = await parsePartition(fh, located.root, 'HFS0', st.size);
    const secure = root.entries.find((entry) => entry.name === 'secure');
    const part = await parsePartition(fh, secure.offset, 'HFS0', st.size);
    const nca = part.entries.find((entry) => entry.name.endsWith('.nca'));
    return readExact(fh, nca.offset, nca.size);
  } finally {
    await fh.close();
  }
}

test('prod.keys supplies header_key and ignores comments', () => {
  const parsed = parseProdKeys(`
    # comment
    header_key = 00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff
    something_else = zz
    titlekek_00 = ab
  `);
  assert.equal(parsed.headerKey.toString('hex'), '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff');
  assert.throws(() => parseProdKeys('header_key = aabb'), /32 bytes/);
});

test('header_key sets the distribution type and a wrong key leaves the NCA alone', async () => {
  const dir = await tempDir();
  const key = sampleHeaderKey();
  const original = encryptedNca(key, 0);
  const nsp = path.join(dir, 'Keyed.nsp');
  writeNspSync(nsp, [{ name: 'main.nca', data: original }]);

  const wrong = await convert(nsp, { headerKey: Buffer.alloc(32, 9) });
  assert.match(wrong.warning, /didn't unlock/);
  assert.deepEqual(await firstNca(wrong.outputPath), original);

  const xci = await convert(nsp, { headerKey: key, outputMode: 'folder', outputDir: path.join(dir, 'card') });
  assert.equal(xci.warning, null);
  const fromCard = await firstNca(xci.outputPath);
  const cardHeader = cryptHeader(fromCard.subarray(0, NCA_HEADER), key, true);
  assert.equal(cardHeader[0x204], 1);
  assert.equal(fromCard.subarray(NCA_HEADER).toString(), 'PAYLOAD-BYTES');

  const back = await convert(xci.outputPath, { headerKey: key });
  const entries = await readEntries(back.outputPath);
  const restored = entries.get('main.nca');
  const downloadHeader = cryptHeader(restored.subarray(0, NCA_HEADER), key, true);
  assert.equal(downloadHeader[0x204], 0);
  assert.equal(restored.subarray(NCA_HEADER).toString(), 'PAYLOAD-BYTES');
});

test('extract writes a folder named after the NSP or XCI', async () => {
  const dir = await tempDir();
  const nsp = path.join(dir, 'Harbor.nsp');
  const nca = Buffer.alloc(32, 0x41);
  const ticket = Buffer.from('ticket-bytes');
  writeNspSync(nsp, [
    { name: 'main.nca', data: nca },
    { name: 'title.tik', data: ticket },
  ]);
  const extracted = await convert(nsp, { action: 'extract' });
  assert.equal(extracted.kind, 'extract');
  assert.equal(extracted.outputPath, path.join(dir, 'Harbor'));
  assert.deepEqual(fs.readFileSync(path.join(dir, 'Harbor', 'main.nca')), nca);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'Harbor', 'title.tik')), ticket);

  const xci = await convert(nsp);
  const picked = path.join(dir, 'out');
  const fromCard = await convert(xci.outputPath, { action: 'extract', outputMode: 'folder', outputDir: picked });
  assert.equal(fromCard.outputPath, path.join(picked, 'Harbor'));
  assert.deepEqual(fs.readFileSync(path.join(fromCard.outputPath, 'main.nca')), nca);
});

function keySet(pairs) {
  const map = new Map(pairs);
  return {
    headerKey: map.get('header_key') || null,
    get(name) { return map.get(String(name).toLowerCase()) || null; },
  };
}

function paddedSection(body) {
  const blocks = Math.ceil(body.length / SECTOR) || 1;
  const padded = Buffer.alloc(blocks * SECTOR);
  body.copy(padded);
  return padded;
}

test('extract with prod.keys decrypts ExeFS and RomFS', async () => {
  const dir = await tempDir();
  const headerKey = sampleHeaderKey();
  const areaKey = Buffer.alloc(16, 0x21);
  const ctrKey = Buffer.alloc(16, 0x43);
  const prefix = Buffer.from('0000000000000001', 'hex');
  const hello = Buffer.from('hello');
  const built = buildPartition('PFS0', [{ name: 'hello.txt', size: hello.length }]);
  const pfs = Buffer.alloc(built.totalSize);
  built.header.copy(pfs, 0);
  hello.copy(pfs, built.preData + built.entries[0].dataOffset);
  const exefs = paddedSection(pfs);
  const exefsStart = 6 * SECTOR;
  const ivPrefix = Buffer.from(prefix).reverse();
  const exefsCipher = aesCtr(ctrKey, ctrCounter(ivPrefix, exefsStart), exefs);

  const rom = Buffer.alloc(0x94 + hello.length);
  rom.writeBigUInt64LE(0x50n, 0);
  rom.writeBigUInt64LE(0x50n, 0x18);
  rom.writeBigUInt64LE(0x18n, 0x20);
  rom.writeBigUInt64LE(0x68n, 0x38);
  rom.writeBigUInt64LE(0x2cn, 0x40);
  rom.writeBigUInt64LE(0x94n, 0x48);
  const dirAt = 0x50;
  rom.writeUInt32LE(0xffffffff, dirAt + 4);
  rom.writeUInt32LE(0xffffffff, dirAt + 8);
  rom.writeUInt32LE(0, dirAt + 0x0c);
  rom.writeUInt32LE(0xffffffff, dirAt + 0x10);
  const fileAt = 0x68;
  rom.writeUInt32LE(0xffffffff, fileAt + 4);
  rom.writeBigUInt64LE(0n, fileAt + 8);
  rom.writeBigUInt64LE(BigInt(hello.length), fileAt + 16);
  rom.writeUInt32LE(0xffffffff, fileAt + 0x18);
  rom.writeUInt32LE(9, fileAt + 0x1c);
  rom.write('hello.txt', fileAt + 0x20, 'ascii');
  hello.copy(rom, 0x94);
  const romfs = paddedSection(rom);
  const romStartByte = exefsStart + exefs.length;
  const romCipher = aesCtr(ctrKey, ctrCounter(ivPrefix, romStartByte), romfs);

  const plain = Buffer.alloc(NCA_HEADER);
  plain.write('NCA3', 0x200, 'ascii');
  plain.writeBigUInt64LE(BigInt(NCA_HEADER + exefs.length + romfs.length), 0x208);
  plain.writeUInt32LE(6, 0x240);
  plain.writeUInt32LE(6 + (exefs.length / SECTOR), 0x244);
  const romStart = 6 + (exefs.length / SECTOR);
  plain.writeUInt32LE(romStart, 0x250);
  plain.writeUInt32LE(romStart + (romfs.length / SECTOR), 0x254);

  function fsHeader(kind, regionSize) {
    const header = Buffer.alloc(SECTOR);
    header.writeUInt16LE(2, 0);
    header[2] = kind === 'romfs' ? 0 : 1;
    header[3] = kind === 'romfs' ? 3 : 2;
    header[4] = 3;
    prefix.copy(header, 0x140);
    if (kind === 'romfs') {
      header.write('IVFC', 0x8, 'ascii');
      header.writeUInt32LE(6, 0x8 + 0x0c);
      const level = 0x8 + 0x10 + (5 * 0x18);
      header.writeBigUInt64LE(0n, level);
      header.writeBigUInt64LE(BigInt(rom.length), level + 8);
    } else {
      header.writeBigUInt64LE(0n, 0x40);
      header.writeBigUInt64LE(BigInt(pfs.length), 0x48);
    }
    return header;
  }
  const exefsHeader = fsHeader('pfs');
  const romHeader = fsHeader('romfs');
  exefsHeader.copy(plain, 0x400);
  romHeader.copy(plain, 0x600);
  sha256(exefsHeader).copy(plain, 0x280);
  sha256(romHeader).copy(plain, 0x2a0);
  aes128Ecb(areaKey, ctrKey, false).copy(plain, 0x320);

  const nca = Buffer.concat([encryptHeader(plain, headerKey), exefsCipher, romCipher]);
  const nsp = path.join(dir, 'Harbor.nsp');
  writeNspSync(nsp, [{ name: 'main.nca', data: nca }]);
  const keys = keySet([
    ['header_key', headerKey],
    ['key_area_key_application_00', areaKey],
  ]);
  const extracted = await convert(nsp, { action: 'extract', keys });
  assert.equal(extracted.warning, null);
  assert.equal(fs.readFileSync(path.join(extracted.outputPath, 'exefs', 'hello.txt')).toString(), 'hello');
  assert.equal(fs.readFileSync(path.join(extracted.outputPath, 'romfs', 'hello.txt')).toString(), 'hello');
  assert.equal(fs.existsSync(path.join(extracted.outputPath, 'main.nca')), false);
});

test('a patch reader stitches base and update bytes', async () => {
  const base = Buffer.from('AAAAA-BASE!!');
  const patch = Buffer.from('PATCHDATA');
  const reader = new PatchReader({
    relocations: [
      { virt: 0n, phys: 0n, patch: false },
      { virt: 5n, phys: 0n, patch: true },
      { virt: 10n, phys: 5n, patch: false },
    ],
    subsections: [{ off: 0n, ctr: 1 }, { off: 4n, ctr: 2 }],
    virtualSize: 16,
    readBase: async (offset, length) => base.subarray(offset, offset + length),
    readPatch: async (offset, length, ctrValue) => {
      assert.equal(ctrValue, offset < 4 ? 1 : 2);
      return patch.subarray(offset, offset + length);
    },
  });
  assert.equal((await reader.read(0, 12)).toString(), 'AAAAAPATCH-B');
  assert.equal(reader.needsBase(5, 5), false);
  assert.equal(reader.needsBase(0, 5), true);
  assert.equal(reader.needsBase(8, 4), true);
  assert.equal(baseApplicationId('01007ef00011e800'), '01007ef00011e000');
  assert.equal(baseApplicationId('01007ef00011e000'), null);
  const prefix = Buffer.from('000000020000000b', 'hex');
  const iv = bktrCounter(prefix, 11, 0x20);
  assert.equal(iv.subarray(0, 4).toString('hex'), '00000002');
  assert.equal(iv.readUInt32BE(4), 11);
  assert.equal(iv.readBigUInt64BE(8), 2n);
});

test('a common ticket unlocks with titlekek', () => {
  const titleKey = Buffer.alloc(16, 0xab);
  const kek = Buffer.alloc(16, 0xcd);
  const ticket = Buffer.alloc(0x400);
  ticket.writeUInt32LE(0x010004, 0);
  const body = 0x140;
  aes128Ecb(kek, titleKey, false).copy(ticket, body + 0x40);
  ticket[body + 0x145] = 3;
  const rights = Buffer.alloc(16, 0x11);
  rights.copy(ticket, body + 0x160);
  const found = collectTitleKeys([ticket], keySet([
    ['titlekek_02', kek],
    ['titlekek_03', Buffer.alloc(16, 0xee)],
    [rights.toString('hex'), Buffer.alloc(16, 0x22)],
  ]));
  assert.equal(found.notes.length, 0);
  assert.deepEqual(found.map.get(rights.toString('hex')), titleKey);
});

test('cancel removes a partial extract folder', async () => {
  const dir = await tempDir();
  const nsp = path.join(dir, 'Pile.nsp');
  writeNspSync(nsp, [{ name: 'main.nca', data: Buffer.alloc(64, 1) }]);
  const controller = new AbortController();
  await assert.rejects(
    () => convert(nsp, {
      action: 'extract',
      signal: controller.signal,
      onProgress() { controller.abort(); },
    }),
    (err) => err.code === 'ABORT',
  );
  const names = fs.readdirSync(dir);
  assert.deepEqual(names, ['Pile.nsp']);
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
