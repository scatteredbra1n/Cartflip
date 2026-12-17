const fs = require('fs');
const path = require('path');

const MAX_KEYS_BYTES = 1024 * 1024;

function parseProdKeys(text) {
  if (text.includes('\0')) throw new Error("That doesn't look like a prod.keys file.");
  const keys = new Map();
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim().toLowerCase();
    let hex = trimmed.slice(eq + 1).trim().replace(/\s+/g, '');
    if (hex.startsWith('0x') || hex.startsWith('0X')) hex = hex.slice(2);
    if (!name || !/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2 !== 0) continue;
    keys.set(name, Buffer.from(hex, 'hex'));
  }
  const headerKey = keys.get('header_key') || null;
  if (headerKey && headerKey.length !== 32) {
    throw new Error('header_key in that file is not 32 bytes.');
  }
  return {
    headerKey,
    get(name) {
      return keys.get(String(name).toLowerCase()) || null;
    },
  };
}

function loadProdKeys(filePath) {
  let st;
  try {
    st = fs.statSync(filePath);
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error('That keys file is no longer there.');
    throw err;
  }
  if (!st.isFile()) throw new Error('Choose the prod.keys file itself.');
  if (st.size > MAX_KEYS_BYTES) throw new Error('That keys file is unexpectedly large.');
  const text = fs.readFileSync(filePath, 'utf8');
  const titlePath = path.join(path.dirname(filePath), 'title.keys');
  let titleText = '';
  try {
    const titleStat = fs.statSync(titlePath);
    if (titleStat.isFile() && titleStat.size <= MAX_KEYS_BYTES) titleText = `\n${fs.readFileSync(titlePath, 'utf8')}`;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  return parseProdKeys(`${titleText}\n${text}`);
}

module.exports = { parseProdKeys, loadProdKeys };
