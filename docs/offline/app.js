import { allowedLmsOrigins } from '../config.js';
import {
  clearLibrary, deleteMaterial, getVault, listMaterials, openLibrary, prepareVault,
  readAttachment, readMaterial, readNotebook, saveMaterial, saveNotebook, unlockVault
} from './store.js';

const ui = id => document.getElementById(id);
const status = message => { ui('status').textContent = message; };
const passphraseInput = ui('unlock-form').elements.passphrase;
const saveButton = ui('import-form').querySelector('button');
const date = new Intl.DateTimeFormat('ja', { dateStyle: 'medium', timeStyle: 'short' });
const protocol = 'lms-offline-v1';
const channel = new BroadcastChannel('lms-offline-library');
const day = 86400000;
let db;
let vault;
let unlocked;
let bridge;
let work;
let shellReady = false;
let lockTimer;
let expiryTimer;
let objectUrl;
let displayed;
let viewVersion = 0;
let notebook;
let automaticRefresh;
let requestedMaterial = new URLSearchParams(location.hash.slice(1)).get('material');

function connectionStatus() {
  ui('connection-status').hidden = navigator.onLine;
}

window.addEventListener('offline', connectionStatus);
window.addEventListener('online', () => {
  connectionStatus();
  if (automaticRefresh && unlocked) importMaterials(automaticRefresh.days, '');
});
connectionStatus();

function updateControls() {
  const canImport = Boolean(db && bridge && Date.now() < bridge.expires);
  ui('import-panel').hidden = !canImport;
  saveButton.disabled = !shellReady || Boolean(work);
  ui('unlock-panel').hidden = !db || Boolean(unlocked) || !(vault || canImport);
  ui('setup').hidden = Boolean(vault);
  ui('unlock-form').querySelector('button').hidden = !vault;
  ui('lock').hidden = !unlocked;
  ui('library').hidden = !unlocked;
  ui('notebook').hidden = !unlocked;
  ui('erase').hidden = !vault && !unlocked;
}

async function installReader() {
  const registration = await navigator.serviceWorker.register('./sw.js');
  if (!registration.active || registration.active.state !== 'activated') {
    const worker = registration.installing || registration.waiting || registration.active;
    if (!worker) throw new Error('Service Worker unavailable');
    await new Promise((resolve, reject) => {
      const check = () => {
        if (!['activated', 'redundant'].includes(worker.state)) return;
        worker.removeEventListener('statechange', check);
        if (worker.state === 'activated') resolve();
        else reject(new Error('Offline reader could not be installed'));
      };
      worker.addEventListener('statechange', check);
      check();
    });
  }
  shellReady = true;
  updateControls();
}

function closeReader() {
  viewVersion++;
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = undefined;
  displayed = undefined;
  ui('reader').replaceChildren();
  ui('reader').hidden = true;
}

function lockLibrary() {
  unlocked = undefined;
  notebook = undefined;
  ui('notes').value = '';
  ui('notes').disabled = true;
  ui('notes-status').textContent = '';
  work = undefined;
  passphraseInput.value = '';
  closeReader();
  clearTimeout(lockTimer);
  clearTimeout(expiryTimer);
  ui('items').replaceChildren();
  updateControls();
}

function keepUnlocked() {
  if (!unlocked) return;
  clearTimeout(lockTimer);
  lockTimer = setTimeout(lockLibrary, 15 * 60 * 1000);
}

function button(label, action) {
  const control = document.createElement('button');
  control.type = 'button';
  control.textContent = label;
  control.addEventListener('click', action);
  return control;
}

async function renderLibrary() {
  const active = unlocked;
  const items = await listMaterials(db);
  if (active !== unlocked || !active) return;
  const rows = await Promise.all(items.map(async item => {
    try {
      const material = await readMaterial(active.key, item);
      const row = document.createElement('li');
      const open = button(material.title, () => showMaterial(active, item, material));
      const subtitle = document.createElement('small');
      subtitle.textContent = material.classroom + ' ／ ' +
        (material.lessonDay ? material.lessonDay.replaceAll('-', '/') + 'の授業 ／ ' : '') + date.format(item.expires) + 'まで';
      open.append(subtitle);
      const remove = button('削除', async () => {
        try {
          await deleteMaterial(db, item.id);
          if (displayed?.id === item.id) closeReader();
          channel.postMessage('changed');
          await renderLibrary();
        } catch { status('教材を削除できませんでした。'); }
      });
      remove.setAttribute('aria-label', material.title + 'を削除');
      row.append(open, remove);
      return { row, item, material };
    } catch { return null; }
  }));
  if (active !== unlocked) return;
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date());
  const upcoming = row => row.material.lessonDay >= today ? row.material.lessonDay : '';
  const visible = rows.filter(row => row && row.item.expires > Date.now()).sort((a, b) =>
    (upcoming(a) || '9999').localeCompare(upcoming(b) || '9999') || b.item.expires - a.item.expires);
  if (requestedMaterial) {
    const match = visible.find(entry => entry.item.id === requestedMaterial);
    requestedMaterial = null;
    if (match) showMaterial(active, match.item, match.material);
    else status('この教材はこの端末に保存されていません。');
  }
  ui('items').replaceChildren(...visible.map(({ row }) => row));
  if (!visible.length) {
    const empty = document.createElement('li');
    empty.textContent = '保存済みの教材はありません。';
    ui('items').append(empty);
  }
  if (displayed && !visible.some(({ item }) => item.id === displayed.id)) closeReader();
  clearTimeout(expiryTimer);
  if (visible.length) {
    const soonest = Math.min(...visible.map(({ item }) => item.expires));
    expiryTimer = setTimeout(() => renderLibrary().catch(() => lockLibrary()), Math.max(0, soonest - Date.now()) + 50);
  }
}

async function showMaterial(active, item, material) {
  if (active !== unlocked || item.expires <= Date.now()) {
    status('教材の保存期限が切れました。');
    return;
  }
  closeReader();
  const version = viewVersion;
  const reader = ui('reader');
  const heading = document.createElement('h2');
  heading.textContent = material.title;
  heading.tabIndex = -1;
  const body = document.createElement('p');
  body.textContent = material.body;
  reader.append(heading);
  if (material.body) reader.append(body);
  displayed = item;
  reader.hidden = false;
  heading.focus();
  const note = button('この教材のノート', () => loadNotebook('material:' + item.id, material.title));
  reader.append(note);
  if (!material.file) return;
  try {
    const blob = await readAttachment(db, active.key, item, material.file.mime);
    if (unlocked !== active || version !== viewVersion || item.expires <= Date.now()) return;
    objectUrl = URL.createObjectURL(blob);
    const pdf = material.file.mime === 'application/pdf';
    const preview = document.createElement(pdf ? 'iframe' : 'img');
    if (pdf) preview.title = material.file.name;
    else preview.alt = material.file.name;
    preview.src = objectUrl;
    const file = document.createElement('a');
    file.href = objectUrl;
    file.target = '_blank';
    file.rel = 'noopener';
    file.textContent = material.file.name + 'を開く';
    reader.append(file, preview);
  } catch {
    if (version === viewVersion) status('添付ファイルを開けませんでした。');
  }
}

function send(type, payload) {
  bridge.source.postMessage({ protocol, nonce: bridge.nonce, type, payload }, bridge.origin);
}

function validMaterial(value, days) {
  const allowed = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];
  const file = value?.file;
  return value && typeof value.owner === 'string' && value.owner.length === 44 &&
    typeof value.id === 'string' && value.id.length <= 100 && typeof value.title === 'string' &&
    typeof value.classroom === 'string' && typeof value.body === 'string' &&
    Number.isSafeInteger(value.saved) && Number.isSafeInteger(value.expires) &&
    value.expires > Date.now() && value.expires - value.saved <= (days === 'schedule' ? 14 : days) * day &&
    (!file || (allowed.includes(file.mime) && typeof file.name === 'string' && Number.isSafeInteger(file.size) &&
      file.size > 0 && file.size <= 4 * 1024 * 1024 && typeof file.base64 === 'string' &&
      file.base64.length === Math.ceil(file.size / 3) * 4));
}

window.addEventListener('message', async event => {
  const msg = event.data;
  if (!window.opener || event.source !== window.opener || !allowedLmsOrigins.includes(event.origin) ||
      msg?.protocol !== protocol || typeof msg.nonce !== 'string' || !/^[a-f0-9-]{36}$/.test(msg.nonce)) return;
  if (!bridge && msg.type === 'init' && Number.isSafeInteger(msg.payload?.expires) && msg.payload.expires > Date.now() &&
      Number.isInteger(msg.payload.count) && msg.payload.count > 0 && msg.payload.count <= 100) {
    bridge = { source: event.source, origin: event.origin, nonce: msg.nonce, expires: msg.payload.expires, count: msg.payload.count };
    ui('import-count').textContent = bridge.count + '件';
    send('ready');
    setTimeout(() => {
      if (work) status('LMSとの接続が切れました。教材を開き直してください。');
      work = undefined;
      updateControls();
    }, Math.max(0, bridge.expires - Date.now()));
    updateControls();
    return;
  }
  if (!work || !bridge || bridge.nonce !== msg.nonce || bridge.origin !== event.origin || bridge.expires <= Date.now()) return;
  const request = work;
  if (msg.payload?.index !== request.index || request.received || !['error', 'material'].includes(msg.type)) return;
  request.received = true;
  const material = msg.payload.data;
  let continuing = false;
  try {
    if (msg.type === 'error') throw new Error('教材の利用権限または通信状況を確認してください。');
    if (!validMaterial(material, request.days)) throw new Error('教材データを確認できませんでした。');
    if (vault && vault.owner !== material.owner) throw new Error('別のLMSアカウントの教材庫です。');
    const access = unlocked || (vault ? await unlockVault(vault, request.passphrase).catch(() => {
      throw new Error('パスフレーズを確認してください。');
    }) : await prepareVault(material.owner, request.passphrase));
    if (request !== work) return;
    await saveMaterial(db, access, material);
    vault = access.vault;
    if (request !== work) return;
    if (!unlocked) {
      unlocked = { ...access, existing: true };
      await loadNotebook();
    }
    keepUnlocked();
    navigator.storage?.persist?.().catch(() => {});
    channel.postMessage('changed');
    await renderLibrary();
    if (request !== work) return;
    if (++request.index < bridge.count) {
      request.received = false;
      request.passphrase = '';
      status(request.index + ' / ' + bridge.count + '件を保存しました。');
      continuing = true;
      send('request', { days: request.days, index: request.index });
      return;
    }
    automaticRefresh = { days: request.days };
    status('保存しました。このページをブックマークするとオフラインでも開けます。');
  } catch (error) {
    status(error.name === 'QuotaExceededError' ? '端末の空き容量が不足しています。' : error.message || '教材を保存できませんでした。');
  } finally {
    if (!continuing && request === work) work = undefined;
    request.passphrase = '';
    updateControls();
  }
});

ui('unlock-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!vault || work) return;
  try {
    unlocked = await unlockVault(vault, passphraseInput.value);
    await loadNotebook();
    keepUnlocked();
    status('');
    await renderLibrary();
  } catch { status('パスフレーズを確認してください。'); }
  finally {
    passphraseInput.value = '';
    updateControls();
  }
});

ui('import-form').addEventListener('submit', event => {
  event.preventDefault();
  if (work || !shellReady || !bridge || bridge.expires <= Date.now()) return;
  if (!unlocked && !passphraseInput.reportValidity()) return;
  const selected = new FormData(event.currentTarget).get('days');
  importMaterials(selected === 'schedule' ? selected : Number(selected), passphraseInput.value);
});

function importMaterials(days, passphrase) {
  if (work || !shellReady || !bridge || bridge.expires <= Date.now() || !navigator.onLine) return;
  work = { days, index: 0, passphrase };
  passphraseInput.value = '';
  updateControls();
  status('教材を保存しています…');
  send('request', { days, index: 0 });
}

async function loadNotebook(id = 'observation', title = '観察ノート') {
  const access = unlocked;
  const previous = notebook;
  const state = { id, access, revision: '', pending: Promise.resolve() };
  notebook = state;
  ui('notes').disabled = true;
  await previous?.pending;
  if (!access || state !== notebook || access !== unlocked) return;
  ui('notes').value = '';
  ui('notebook-title').textContent = title;
  ui('notes-status').textContent = '';
  try {
    const saved = await readNotebook(db, access, id);
    if (state !== notebook || access !== unlocked) return;
    state.revision = saved.revision;
    ui('notes').value = saved.text;
    ui('notes').disabled = false;
  } catch { ui('notes-status').textContent = '保存済みの記録を読み込めませんでした。'; }
}

ui('notes').addEventListener('input', () => {
  const state = notebook;
  if (!state) return;
  const text = ui('notes').value;
  ui('notes-status').textContent = 'この端末に保存しています…';
  state.pending = state.pending.then(async () => {
    try {
      state.revision = await saveNotebook(db, state.access, text, state.revision, state.id);
      if (state === notebook && ui('notes').value === text) ui('notes-status').textContent = 'この端末に保存済み';
    } catch (error) {
      if (state === notebook) ui('notes-status').textContent = error.message || '記録を保存できませんでした。';
    }
  });
});

ui('general-notes').addEventListener('click', () => loadNotebook());
ui('prepare-lan-notes').addEventListener('click', () => {
  const text = ui('notes').value.trim();
  if (!text) return;
  ui('lan-text').value = text;
  const panel = ui('lan-text').closest('details');
  panel.open = true;
  ui('lan-text').focus();
});
ui('export-notes').addEventListener('click', () => {
  const url = URL.createObjectURL(new Blob([ui('notes').value], { type: 'text/plain;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = '観察ノート.txt';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
});

ui('lock').addEventListener('click', lockLibrary);
ui('erase').addEventListener('click', async () => {
  if (!confirm('この端末に保存した教材をすべて削除しますか？')) return;
  lockLibrary();
  try {
    await clearLibrary(db);
    vault = undefined;
    channel.postMessage('cleared');
    status('保存済みの教材を削除しました。');
  } catch { status('教材庫を削除できませんでした。'); }
  updateControls();
});
channel.addEventListener('message', async event => {
  if (event.data === 'cleared') lockLibrary();
  try {
    vault = await getVault(db);
    if (unlocked && unlocked.vault.id !== vault?.id) lockLibrary();
    if (unlocked) await renderLibrary();
    updateControls();
  } catch { lockLibrary(); }
});
window.addEventListener('pagehide', lockLibrary);
for (const event of ['pointerdown', 'keydown']) window.addEventListener(event, keepUnlocked, { passive: true });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && unlocked) renderLibrary().catch(lockLibrary);
});

try {
  db = await openLibrary();
  vault = await getVault(db);
  await listMaterials(db);
  updateControls();
  if (!vault && !bridge && !window.opener) status('LMSで教材を保存すると、ここから開けます。');
  installReader().catch(() => {
    if (bridge) status('オフライン教材庫を準備できません。ブラウザの保存設定を確認してください。');
  });
} catch { status('このブラウザでは教材を保存できません。'); }
