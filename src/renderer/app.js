const api = window.cartflip;

const hero = document.getElementById('hero');
const hint = document.getElementById('hint');
const jobsEl = document.getElementById('jobs');
const summaryEl = document.getElementById('summary');
const clearBtn = document.getElementById('clear');
const toastEl = document.getElementById('toast');
const startbar = document.getElementById('startbar');
const saveLabel = document.getElementById('save-label');
const chooseFolderBtn = document.getElementById('choose-folder');
const saveBesideBtn = document.getElementById('save-beside');
const startBtn = document.getElementById('start');
const convertBtn = document.getElementById('mode-convert');
const extractBtn = document.getElementById('mode-extract');
const keysBtn = document.getElementById('keys');
const shell = document.querySelector('.shell');

const seen = new Set();
const previous = new Map();
const samples = new Map();
let lastSig = '';
let toastTimer = 0;
let latest = null;

document.getElementById('open-files').addEventListener('click', () => api.openFiles());
document.getElementById('open-folder').addEventListener('click', () => api.openFolder());
chooseFolderBtn.addEventListener('click', () => api.pickOutputDir());
saveBesideBtn.addEventListener('click', () => api.saveBeside());
startBtn.addEventListener('click', () => api.start());
convertBtn.addEventListener('click', () => api.setAction('convert'));
extractBtn.addEventListener('click', () => api.setAction('extract'));
keysBtn.addEventListener('click', () => api.pickKeys());
clearBtn.addEventListener('click', () => api.clearFinished());

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = n / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  const digits = value >= 10 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[index]}`;
}

function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  if (seconds < 8) return 'Almost done';
  if (seconds < 60) return `${Math.round(seconds)}s left`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min left`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m left`;
}

function shortPath(filePath) {
  if (!filePath) return 'Choose folder';
  const parts = filePath.split(/[/\\]/).filter(Boolean);
  if (parts.length <= 2) return filePath;
  const sep = filePath.includes('\\') ? '\\' : '/';
  return `…${sep}${parts.slice(-2).join(sep)}`;
}

function revealTitle(platform) {
  if (platform === 'darwin') return 'Show in Finder';
  if (platform === 'win32') return 'Show in Explorer';
  return 'Show in folder';
}

function savingPhrase() {
  if (latest?.outputMode === 'folder' && latest.outputDir) return `To ${shortPath(latest.outputDir)}`;
  return 'Next to each file';
}

function speedFor(job) {
  const now = Date.now();
  const prev = samples.get(job.id);
  let speed = prev?.speed || 0;
  if (prev && now > prev.t && job.bytesDone >= prev.bytes) {
    const instant = ((job.bytesDone - prev.bytes) * 1000) / (now - prev.t);
    speed = speed ? speed * 0.65 + instant * 0.35 : instant;
  }
  samples.set(job.id, { t: now, bytes: job.bytesDone, speed });
  return speed;
}

function shownLabel(job) {
  const extractable = job.kind === 'nsp-to-xci' || job.kind === 'xci-to-nsp';
  if (job.status === 'ready' && latest?.action === 'extract' && extractable) return 'Extract';
  return job.label;
}

function meta(job) {
  if (job.status === 'error') return job.error || 'Something went wrong.';
  if (job.status === 'cancelled') return 'Cancelled';
  if (job.status === 'done') {
    const name = job.outputPath ? job.outputPath.split(/[/\\]/).pop() : 'Saved';
    return `Done · ${name}`;
  }
  if (job.status === 'running') {
    if (!job.bytesTotal) return 'Starting…';
    const speed = speedFor(job);
    const bits = [`${formatBytes(job.bytesDone)} of ${formatBytes(job.bytesTotal)}`];
    if (speed > 256 * 1024) {
      bits.push(`${formatBytes(speed)}/s`);
      const left = (job.bytesTotal - job.bytesDone) / speed;
      const eta = formatEta(left);
      if (eta) bits.push(eta);
    }
    return bits.join(' · ');
  }
  if (job.status === 'ready') return `${shownLabel(job)} · ${formatBytes(job.bytesTotal)}`;
  if (job.status === 'queued') return `Up next · ${shownLabel(job)}`;
  return job.label;
}

function summary(jobs) {
  const running = jobs.filter((job) => job.status === 'running').length;
  const ready = jobs.filter((job) => job.status === 'ready').length;
  const waiting = jobs.filter((job) => job.status === 'queued').length;
  const failed = jobs.filter((job) => job.status === 'error').length;
  if (!jobs.length) return 'Nothing queued';
  if (running || ready || waiting) {
    const bits = [];
    if (running) bits.push(`${running} running`);
    if (waiting) bits.push(`${waiting} up next`);
    if (ready) bits.push(`${ready} ready`);
    return bits.join(' · ');
  }
  if (failed) return failed === 1 ? 'Finished with an error' : `Finished with ${failed} errors`;
  if (jobs.every((job) => job.status === 'done')) return 'All caught up';
  return 'Finished';
}

function actionButton(label, title, onClick) {
  const button = el('button', null, label);
  button.type = 'button';
  if (title) button.title = title;
  button.addEventListener('click', onClick);
  return button;
}

function buildRow(job) {
  const row = el('li', 'job');
  row.dataset.id = job.id;
  row.classList.add(`is-${job.status}`);
  if (!seen.has(job.id)) {
    seen.add(job.id);
    row.classList.add('is-new');
  }
  const prior = previous.get(job.id);
  if (job.status === 'done' && prior && prior.status !== 'done') row.classList.add('just-done');
  row.title = job.inputPath;

  const mini = el('div', 'mini');
  mini.append(el('div', 'mini-notch'), el('div', 'mini-fill'));
  const pct = job.bytesTotal ? Math.min(1, job.bytesDone / job.bytesTotal) : 0;
  mini.style.setProperty('--p', String(job.status === 'done' ? 1 : pct));

  const text = el('div', 'job-text');
  text.append(el('div', 'job-name', job.name), el('p', 'job-meta', meta(job)));
  if (job.warning) text.append(el('p', 'job-warn', job.warning));

  const actions = el('div', 'job-actions');
  if (job.status === 'running') {
    actions.append(actionButton('Cancel', 'Cancel this conversion', () => api.cancel(job.id)));
  } else if (job.status === 'ready' || job.status === 'queued') {
    actions.append(actionButton('Remove', 'Remove from the queue', () => api.remove(job.id)));
  } else {
    if (job.status === 'done') {
      actions.append(actionButton('Show', revealTitle(latest.platform), () => api.show(job.id)));
    }
    if (job.status === 'error' || job.status === 'cancelled') {
      actions.append(actionButton('Retry', 'Run this again', () => api.retry(job.id)));
    }
    actions.append(actionButton('Remove', 'Remove from the list', () => api.remove(job.id)));
  }

  row.append(mini, text, actions);
  if (job.status === 'running' || job.status === 'done') {
    const bar = el('div', 'bar');
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');
    bar.setAttribute('aria-label', job.label);
    const fill = el('div', 'bar-fill');
    const shown = job.status === 'done' ? 100 : Math.round(pct * 100);
    fill.style.width = `${shown}%`;
    bar.setAttribute('aria-valuenow', String(shown));
    bar.append(fill);
    row.append(bar);
  }
  return row;
}

function paint(row, job) {
  const pct = job.bytesTotal ? Math.min(1, job.bytesDone / job.bytesTotal) : 0;
  const shown = job.status === 'done' ? 100 : Math.round(pct * 100);
  row.querySelector('.mini').style.setProperty('--p', String(job.status === 'done' ? 1 : pct));
  row.querySelector('.job-meta').textContent = meta(job);
  const fill = row.querySelector('.bar-fill');
  const bar = row.querySelector('.bar');
  if (!fill || !bar) return;
  fill.style.width = `${shown}%`;
  bar.setAttribute('aria-valuenow', String(shown));
}

function render(state) {
  latest = state;
  document.documentElement.dataset.platform = state.platform;
  const readyCount = state.jobs.filter((job) => job.status === 'ready').length;
  const folder = state.outputMode === 'folder' && state.outputDir;
  startbar.hidden = readyCount === 0;
  saveLabel.textContent = savingPhrase();
  saveLabel.title = folder ? state.outputDir : 'Each new file is saved next to the original';
  saveBesideBtn.hidden = !folder;
  startBtn.textContent = readyCount > 1 ? `Start ${readyCount}` : 'Start';
  startBtn.title = state.platform === 'darwin' ? 'Start (⌘↩)' : 'Start (Ctrl+Enter)';
  convertBtn.classList.toggle('is-on', state.action !== 'extract');
  extractBtn.classList.toggle('is-on', state.action === 'extract');
  const keys = state.keys || {};
  if (!keys.fileName) {
    keysBtn.textContent = 'Add prod.keys…';
    keysBtn.title = 'Choose your prod.keys file. Extract then decrypts the files inside each NCA. The key stays in that file.';
  } else if (keys.ready) {
    keysBtn.textContent = keys.fileName;
    keysBtn.title = `${keys.fileName} is loaded. Extract decrypts RomFS and ExeFS. A title.keys file next to it supplies title keys.`;
  } else {
    keysBtn.textContent = 'Keys need attention';
    keysBtn.title = keys.detail || 'Could not use that keys file.';
  }

  const hasJobs = state.jobs.length > 0;
  hero.hidden = hasJobs;
  hint.hidden = !hasJobs;

  const sig = `${state.action}|${state.jobs.map((job) => `${job.id}:${job.status}:${job.label}:${job.warning || ''}:${job.error || ''}`).join('|')}`;
  if (sig !== lastSig) {
    lastSig = sig;
    jobsEl.replaceChildren(...state.jobs.map(buildRow));
  } else {
    for (const job of state.jobs) {
      const row = jobsEl.querySelector(`[data-id="${CSS.escape(job.id)}"]`);
      if (row) paint(row, job);
    }
  }
  for (const id of [...samples.keys()]) {
    if (!state.jobs.some((job) => job.id === id)) samples.delete(id);
  }
  previous.clear();
  for (const job of state.jobs) previous.set(job.id, { status: job.status });

  const text = summary(state.jobs);
  if (text === 'All caught up' && summaryEl.textContent !== text) {
    summaryEl.classList.remove('pop');
    void summaryEl.offsetWidth;
    summaryEl.classList.add('pop');
  }
  summaryEl.textContent = text;
  clearBtn.disabled = !state.jobs.some((job) => job.status !== 'queued' && job.status !== 'running');
}

function showNotice(notice) {
  const rejected = notice?.rejected || [];
  if (!rejected.length) return;
  const text = rejected.length === 1
    ? `${rejected[0].name}: ${rejected[0].reason}`
    : `${rejected.length} items couldn't be added. ${rejected[0].reason}`;
  toastEl.textContent = text;
  toastEl.classList.add('show');
  shell.classList.remove('shake');
  void shell.offsetWidth;
  shell.classList.add('shake');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 4200);
}

api.onState(render);
api.onNotice(showNotice);
api.getState().then(render);
