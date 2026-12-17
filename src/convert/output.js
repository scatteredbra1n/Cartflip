const path = require('path');
const fs = require('fs');
const { exists, isDirectory } = require('./io');

function sanitizeBase(name) {
  const cleaned = path.basename(name).replace(/[<>:"|?*\u0000]/g, '').replace(/[. ]+$/g, '').trim();
  return cleaned || 'game';
}

function outputDirectory(inputPath, outputMode, outputDir) {
  if (outputMode === 'folder' && outputDir) return outputDir;
  return path.dirname(inputPath);
}

function desiredOutput(inputPath, baseName, extension, outputMode, outputDir) {
  const dir = outputDirectory(inputPath, outputMode, outputDir);
  return path.join(dir, `${sanitizeBase(baseName)}${extension}`);
}

function withSuffix(file, suffix) {
  const ext = path.extname(file);
  const base = ext ? file.slice(0, -ext.length) : file;
  return `${base}${suffix}${ext}`;
}

async function uniquePath(filePath) {
  if (!(await exists(filePath))) return filePath;
  const dir = path.dirname(filePath);
  const ext = path.extname(filePath);
  const base = path.basename(filePath, ext);
  for (let n = 2; n < 1000; n += 1) {
    const candidate = path.join(dir, `${base} (${n})${ext}`);
    if (!(await exists(candidate))) return candidate;
  }
  throw new Error("Couldn't find a free name for the new file.");
}

async function ensureDirectory(dir) {
  try {
    const st = await fs.promises.stat(dir);
    if (!st.isDirectory()) throw new Error("The output location isn't a folder.");
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    await fs.promises.mkdir(dir, { recursive: true });
  }
}

async function allocateOutput(desired) {
  await ensureDirectory(path.dirname(desired));
  let candidate = desired;
  if (await isDirectory(candidate)) candidate = withSuffix(desired, '.joined');
  const finalPath = await uniquePath(candidate);
  const note = path.basename(finalPath) === path.basename(desired)
    ? null
    : `Saved as ${path.basename(finalPath)} so it wouldn't overwrite ${path.basename(desired)}.`;
  return { path: finalPath, note };
}

async function allocateDirectory(desired) {
  await ensureDirectory(path.dirname(desired));
  const finalPath = await uniquePath(desired);
  const note = path.basename(finalPath) === path.basename(desired)
    ? null
    : `Saved as ${path.basename(finalPath)} so it wouldn't overwrite ${path.basename(desired)}.`;
  return { path: finalPath, note };
}

module.exports = {
  sanitizeBase,
  desiredOutput,
  allocateOutput,
  allocateDirectory,
  outputDirectory,
};
