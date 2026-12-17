const path = require('path');
const { randomUUID } = require('crypto');

function friendly(err) {
  if (!err) return 'Something went wrong.';
  if (err.code === 'ABORT') return 'Cancelled.';
  if (err.code === 'ENOSPC') return 'The disk is full.';
  if (err.code === 'EACCES' || err.code === 'EPERM') {
    return "Cartflip doesn't have permission to read or write there.";
  }
  if (err.code === 'ENOENT') return 'A file in this job disappeared before it finished.';
  return err.message || 'Something went wrong.';
}

function createQueue({ describe, convert, onChange, onNotice, getOptions }) {
  let jobs = [];
  let pumping = false;
  let lastEmit = 0;
  const idleWaiters = [];

  function snapshot() {
    return jobs.map((job) => ({
      id: job.id,
      name: job.name,
      inputPath: job.inputPath,
      kind: job.kind,
      label: job.label,
      status: job.status,
      bytesDone: job.bytesDone,
      bytesTotal: job.bytesTotal,
      outputPath: job.outputPath,
      warning: job.warning,
      error: job.error,
    }));
  }

  function notifyIdle() {
    if (pumping) return;
    if (jobs.some((job) => job.status === 'queued' || job.status === 'running')) return;
    const waiting = idleWaiters.splice(0);
    waiting.forEach((resolve) => resolve());
  }

  function emit(force) {
    const now = Date.now();
    if (!force && now - lastEmit < 200) return;
    lastEmit = now;
    onChange();
  }

  async function runJob(job) {
    job.status = 'running';
    job.bytesDone = 0;
    job.error = null;
    job.warning = null;
    job.outputPath = null;
    const controller = new AbortController();
    job.controller = controller;
    emit(true);
    try {
      const result = await convert(job.inputPath, {
        outputMode: job.outputMode,
        outputDir: job.outputDir,
        action: job.action,
        headerKey: job.headerKey,
        keys: job.keys,
        signal: controller.signal,
        onProgress(done, total) {
          job.bytesDone = done;
          if (total) job.bytesTotal = total;
          emit(false);
        },
      });
      if (controller.signal.aborted) {
        job.status = 'cancelled';
      } else {
        job.status = 'done';
        job.outputPath = result.outputPath;
        job.warning = result.warning;
        job.bytesDone = job.bytesTotal;
      }
    } catch (err) {
      if (err.code === 'ABORT' || controller.signal.aborted) job.status = 'cancelled';
      else {
        job.status = 'error';
        job.error = friendly(err);
      }
    } finally {
      job.controller = null;
      if (job.removeAfter) jobs = jobs.filter((item) => item.id !== job.id);
      emit(true);
    }
  }

  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      for (;;) {
        const next = jobs.find((job) => job.status === 'queued');
        if (!next) break;
        await runJob(next);
      }
    } finally {
      pumping = false;
      if (jobs.some((job) => job.status === 'queued')) pump();
      else notifyIdle();
    }
  }

  async function addPaths(inputs) {
    const rejected = [];
    let added = 0;
    for (const input of inputs) {
      try {
        const info = await describe(input);
        const busy = jobs.some((job) => (
          job.inputPath === info.inputPath
          && (job.status === 'ready' || job.status === 'queued' || job.status === 'running')
        ));
        if (busy) throw new Error('Already in the queue.');
        jobs.push({
          id: randomUUID(),
          name: info.name,
          inputPath: info.inputPath,
          kind: info.kind,
          label: info.label,
          status: 'ready',
          bytesDone: 0,
          bytesTotal: info.bytes,
          outputPath: null,
          outputMode: 'beside',
          outputDir: null,
          action: 'convert',
          headerKey: null,
          baseLabel: info.label,
          warning: null,
          error: null,
          controller: null,
          removeAfter: false,
        });
        added += 1;
      } catch (err) {
        rejected.push({
          name: path.basename(String(input || '')) || 'Item',
          reason: friendly(err),
        });
      }
    }
    if (rejected.length) onNotice(rejected);
    emit(true);
    return { added, rejected };
  }

  function currentOptions() {
    const options = typeof getOptions === 'function' ? getOptions() : {};
    const headerKey = options?.headerKey;
    return {
      outputMode: options?.outputMode === 'folder' ? 'folder' : 'beside',
      outputDir: options?.outputDir || null,
      action: options?.action === 'extract' ? 'extract' : 'convert',
      headerKey: Buffer.isBuffer(headerKey) && headerKey.length === 32 ? headerKey : null,
      keys: options?.keys && typeof options.keys.get === 'function' ? options.keys : null,
    };
  }

  function arm(job) {
    const options = currentOptions();
    job.outputMode = options.outputMode;
    job.outputDir = options.outputDir;
    job.action = options.action;
    job.headerKey = options.headerKey;
    job.keys = options.keys;
    const canExtract = job.kind === 'nsp-to-xci' || job.kind === 'xci-to-nsp';
    job.label = job.action === 'extract' && canExtract ? 'Extract' : (job.baseLabel || job.label);
    job.status = 'queued';
  }

  function start() {
    let count = 0;
    for (const job of jobs) {
      if (job.status !== 'ready') continue;
      arm(job);
      count += 1;
    }
    if (count) {
      emit(true);
      pump();
    }
    return count;
  }

  function cancel(id) {
    const job = jobs.find((item) => item.id === id);
    if (!job) return;
    if (job.status === 'running') job.controller?.abort();
    else if (job.status === 'queued') {
      job.status = 'cancelled';
      emit(true);
      notifyIdle();
    }
  }

  function cancelRunning() {
    const job = jobs.find((item) => item.status === 'running');
    if (job) cancel(job.id);
  }

  function remove(id) {
    const job = jobs.find((item) => item.id === id);
    if (!job) return;
    if (job.status === 'running') {
      job.removeAfter = true;
      job.controller?.abort();
      return;
    }
    jobs = jobs.filter((item) => item.id !== id);
    emit(true);
  }

  function retry(id) {
    const job = jobs.find((item) => item.id === id);
    if (!job || (job.status !== 'error' && job.status !== 'cancelled')) return;
    arm(job);
    job.error = null;
    job.warning = null;
    job.bytesDone = 0;
    job.outputPath = null;
    emit(true);
    pump();
  }

  function clearFinished() {
    jobs = jobs.filter((job) => (
      job.status === 'ready' || job.status === 'queued' || job.status === 'running'
    ));
    emit(true);
  }

  function whenIdle() {
    if (!pumping && !jobs.some((job) => job.status === 'queued' || job.status === 'running')) {
      return Promise.resolve();
    }
    return new Promise((resolve) => idleWaiters.push(resolve));
  }

  return {
    addPaths,
    start,
    cancel,
    cancelRunning,
    remove,
    retry,
    clearFinished,
    snapshot,
    whenIdle,
  };
}

module.exports = { createQueue, friendly };
