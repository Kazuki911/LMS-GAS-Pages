const encoder = new TextEncoder();
const decoder = new TextDecoder();
const stores = ['vault', 'materials', 'attachments'];
const databaseStores = [...stores, 'notes'];
const maxBytes = 48 * 1024 * 1024;
const maxEntries = 100;

export function openLibrary() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('lms-offline-materials', 2);
    request.onupgradeneeded = () => {
      for (const name of databaseStores) {
        if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name);
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  });
}

function result(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function completed(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error);
  });
}

export function getVault(db) {
  return result(db.transaction('vault').objectStore('vault').get('local'));
}

async function deriveKey(passphrase, salt) {
  const input = await crypto.subtle.importKey('raw', encoder.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 600000, hash: 'SHA-256' },
    input, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

async function seal(key, data, context) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(context) }, key, data);
  return { iv, bytes };
}

function unseal(key, value, context) {
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv: value.iv, additionalData: encoder.encode(context) }, key, value.bytes);
}

export async function unlockVault(vault, passphrase) {
  const key = await deriveKey(passphrase, vault.salt);
  await unseal(key, vault.check, 'lms-vault:' + vault.owner);
  return { key, vault, existing: true };
}

export async function prepareVault(owner, passphrase) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await deriveKey(passphrase, salt);
  const check = await seal(key, encoder.encode('LMS'), 'lms-vault:' + owner);
  return { key, vault: { id: crypto.randomUUID(), owner, salt, check } };
}

function recordContext(item, kind) {
  return JSON.stringify([item.id, item.expires, kind]);
}

export async function saveMaterial(db, unlocked, material) {
  const { key, vault } = unlocked;
  const { id, expires, classroom, title, body, file, lessonDay } = material;
  const record = { id, expires, size: file?.size || 0 };
  record.text = await seal(key, encoder.encode(JSON.stringify({
    classroom, title, body, lessonDay, file: file ? { name: file.name, mime: file.mime } : null
  })), recordContext(record, 'text'));
  const attachment = file ? await seal(key, Uint8Array.from(atob(file.base64), char => char.charCodeAt(0)),
    recordContext(record, 'file')) : null;

  const transaction = db.transaction(stores, 'readwrite');
  const done = completed(transaction);
  const library = transaction.objectStore('materials');
  const files = transaction.objectStore('attachments');
  const vaults = transaction.objectStore('vault');
  const [current, items] = await Promise.all([result(vaults.get('local')), result(library.getAll())]).catch(async error => {
    await done.catch(() => {});
    throw error;
  });
  if ((current && current.id !== vault.id) || (!current && unlocked.existing)) {
    throw new Error('教材庫が別のタブで変更されました。開き直してください。');
  }
  const active = items.filter(item => item.expires > Date.now() && item.id !== id);
  if (expires <= Date.now()) throw new Error('この教材の保存期限が切れています。');
  if (active.length >= maxEntries || active.reduce((total, item) => total + item.size, record.size) > maxBytes) {
    throw new Error('教材庫の容量に達しました。保存済みの教材を削除してください。');
  }
  for (const item of items) {
    if (item.expires <= Date.now()) {
      library.delete(item.id);
      files.delete(item.id);
    }
  }
  vaults.put(vault, 'local');
  library.put(record, id);
  if (attachment) files.put(attachment, id);
  else files.delete(id);
  await done;
}

export async function listMaterials(db) {
  const transaction = db.transaction(['materials', 'attachments'], 'readwrite');
  const done = completed(transaction);
  const materials = transaction.objectStore('materials');
  const attachments = transaction.objectStore('attachments');
  const items = await result(materials.getAll()).catch(async error => {
    await done.catch(() => {});
    throw error;
  });
  const active = items.filter(item => item.expires > Date.now());
  for (const item of items) {
    if (item.expires <= Date.now()) {
      materials.delete(item.id);
      attachments.delete(item.id);
    }
  }
  await done;
  return active;
}

export async function readMaterial(key, item) {
  if (item.expires <= Date.now()) throw new Error('教材の保存期限が切れました。');
  const data = await unseal(key, item.text, recordContext(item, 'text'));
  return JSON.parse(decoder.decode(data));
}

export async function readAttachment(db, key, item, mime) {
  const value = await result(db.transaction('attachments').objectStore('attachments').get(item.id));
  if (!value || item.expires <= Date.now()) throw new Error('教材の添付を開けません。');
  const bytes = await unseal(key, value, recordContext(item, 'file'));
  return new Blob([bytes], { type: mime });
}

export async function deleteMaterial(db, id) {
  const transaction = db.transaction(['materials', 'attachments'], 'readwrite');
  const done = completed(transaction);
  transaction.objectStore('materials').delete(id);
  transaction.objectStore('attachments').delete(id);
  await done;
}

export async function clearLibrary(db) {
  const transaction = db.transaction(databaseStores, 'readwrite');
  const done = completed(transaction);
  databaseStores.forEach(name => transaction.objectStore(name).clear());
  await done;
}

export async function readNotebook(db, access, id = 'observation') {
  const entry = await result(db.transaction('notes').objectStore('notes').get(id));
  if (!entry) return { text: '', revision: '' };
  const bytes = await unseal(access.key, entry.value, 'notebook:' + access.vault.id + (id === 'observation' ? '' : ':' + id) + ':' + entry.revision);
  return { text: decoder.decode(bytes), revision: entry.revision };
}

export async function saveNotebook(db, access, text, previousRevision, id = 'observation') {
  const revision = crypto.randomUUID();
  const value = await seal(access.key, encoder.encode(text), 'notebook:' + access.vault.id + (id === 'observation' ? '' : ':' + id) + ':' + revision);
  const transaction = db.transaction(['vault', 'notes'], 'readwrite');
  const done = completed(transaction);
  const notes = transaction.objectStore('notes');
  const [current, saved] = await Promise.all([
    result(transaction.objectStore('vault').get('local')),
    result(notes.get(id))
  ]).catch(async error => {
    await done.catch(() => {});
    throw error;
  });
  if (current?.id !== access.vault.id || (saved?.revision || '') !== previousRevision) {
    throw new Error('別の画面で記録が更新されました。この画面の記録はテキストとして書き出せます。');
  }
  notes.put({ revision, value }, id);
  await done;
  return revision;
}
