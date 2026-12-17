const crypto = require('crypto');

const NCA_HEADER = 0xC00;
const SECTOR = 0x200;

function mulX(tweak) {
  let carry = 0;
  for (let i = 0; i < 16; i += 1) {
    const next = tweak[i] >> 7;
    tweak[i] = ((tweak[i] << 1) | carry) & 0xff;
    carry = next;
  }
  if (carry) tweak[0] ^= 0x87;
}

function xtsSector(key, sector, data, decrypt) {
  // Electron's crypto has no AES-XTS, so this is the IEEE 1619 construction on AES-ECB.
  // Switchbrew reverses the tweak's endianness from a normal sector number.
  if (data.length === 0 || data.length % 16 !== 0) {
    throw new Error('An NCA sector was an unexpected size.');
  }
  const iv = Buffer.alloc(16);
  iv.writeBigUInt64LE(BigInt(sector), 0);
  iv.reverse();
  const dataKey = key.subarray(0, 16);
  const tweakKey = key.subarray(16, 32);
  const tweak = aes128Ecb(tweakKey, iv, false);
  const out = Buffer.alloc(data.length);
  const mixed = Buffer.alloc(16);
  for (let offset = 0; offset < data.length; offset += 16) {
    for (let i = 0; i < 16; i += 1) mixed[i] = data[offset + i] ^ tweak[i];
    const block = aes128Ecb(dataKey, mixed, decrypt);
    for (let i = 0; i < 16; i += 1) out[offset + i] = block[i] ^ tweak[i];
    mulX(tweak);
  }
  return out;
}

function aes128Ecb(key, block, decrypt) {
  const cipher = decrypt
    ? crypto.createDecipheriv('aes-128-ecb', key, Buffer.alloc(0))
    : crypto.createCipheriv('aes-128-ecb', key, Buffer.alloc(0));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(block), cipher.final()]);
}

function aesCtr(key, iv, data) {
  const cipher = crypto.createDecipheriv('aes-128-ctr', key, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

function ctrCounter(prefix8, offset) {
  const iv = Buffer.alloc(16);
  prefix8.copy(iv, 0, 0, 8);
  iv.writeBigUInt64BE(BigInt(offset) >> 4n, 8);
  return iv;
}

function bktrCounter(prefix8, ctrValue, offset) {
  const iv = ctrCounter(prefix8, offset);
  iv.writeUInt32BE(ctrValue >>> 0, 4);
  return iv;
}

function cryptHeader(header, key, decrypt) {
  if (header.length !== NCA_HEADER || key.length !== 32) {
    throw new Error('An NCA header was an unexpected size.');
  }
  const out = Buffer.alloc(NCA_HEADER);
  for (let sector = 0; sector < NCA_HEADER / SECTOR; sector += 1) {
    const start = sector * SECTOR;
    xtsSector(key, sector, header.subarray(start, start + SECTOR), decrypt).copy(out, start);
  }
  return out;
}

/**
 * Decrypt the NCA header with header_key, set the distribution type, and
 * encrypt it again. The signature is left as it was. Returns ok: false when
 * the key does not reveal an NCA2 or NCA3 header, and the caller should copy
 * the original bytes.
 */
function cryptSectors(src, key, decrypt, magic) {
  const out = Buffer.alloc(NCA_HEADER);
  xtsSector(key, 0, src.subarray(0, SECTOR), decrypt).copy(out, 0);
  xtsSector(key, 1, src.subarray(SECTOR, SECTOR * 2), decrypt).copy(out, SECTOR);
  const nca3 = magic === 'NCA3';
  for (let sector = 2; sector < NCA_HEADER / SECTOR; sector += 1) {
    const start = sector * SECTOR;
    const tweak = nca3 ? sector : 0;
    xtsSector(key, tweak, src.subarray(start, start + SECTOR), decrypt).copy(out, start);
  }
  return out;
}

function decryptHeader(encrypted, key) {
  try {
    if (encrypted.length !== NCA_HEADER || !key || key.length !== 32) return { ok: false };
    const head = Buffer.alloc(0x400);
    xtsSector(key, 0, encrypted.subarray(0, SECTOR), true).copy(head, 0);
    xtsSector(key, 1, encrypted.subarray(SECTOR, 0x400), true).copy(head, SECTOR);
    const magic = head.toString('ascii', 0x200, 0x204);
    if (!/^NCA[0-3]$/.test(magic)) return { ok: false };
    const rest = cryptSectors(encrypted, key, true, magic);
    head.copy(rest, 0, 0, 0x400);
    return { ok: true, header: rest, magic };
  } catch {
    return { ok: false };
  }
}

function encryptHeader(plain, key) {
  const magic = plain.toString('ascii', 0x200, 0x204);
  return cryptSectors(plain, key, false, magic);
}

function rewriteDistribution(encrypted, key, distribution) {
  try {
    const plain = cryptHeader(encrypted, key, true);
    const magic = plain.toString('ascii', 0x200, 0x204);
    if (!/^NCA[0-3]$/.test(magic)) return { ok: false };
    plain[0x204] = distribution;
    return { ok: true, header: cryptHeader(plain, key, false) };
  } catch {
    return { ok: false };
  }
}

module.exports = {
  NCA_HEADER,
  SECTOR,
  cryptHeader,
  rewriteDistribution,
  decryptHeader,
  encryptHeader,
  aes128Ecb,
  aesCtr,
  ctrCounter,
  bktrCounter,
  xtsSector,
};
