const protocol = 'lms-classroom-lan-v1';
const timeLimit = 15 * 60 * 1000;
const maxSignal = 32768;
const maxText = 12000;
const maxMessage = 65536;
const maxFile = 4 * 1024 * 1024;
const chunkSize = 16 * 1024;
const fileTypes = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/webp']);
const ui = id => document.getElementById(id);

let connection;
let data;
let offer;
let timer;
let generation = 0;
let busy = false;
let sendingFile = false;
let incomingFile;
const receivedUrls = new Map();

function state(message) {
  ui('lan-status').textContent = message;
  ui('lan-send').querySelectorAll('button').forEach(button => { button.disabled = data?.readyState !== 'open'; });
  ui('lan-file-send').disabled = sendingFile || data?.readyState !== 'open';
  ui('lan-offer').disabled = busy || Boolean(connection);
  ui('lan-accept').disabled = busy;
}
function disconnect(message = '接続を終了しました。') {
  generation++;
  clearTimeout(timer);
  data?.close();
  connection?.close();
  data = connection = offer = undefined;
  busy = false;
  ui('lan-code').value = '';
  ui('lan-import').value = '';
  ui('lan-export').disabled = true;
  ui('lan-text').value = '';
  ui('lan-inbox').replaceChildren();
  ui('lan-outgoing-file').value = '';
  incomingFile = undefined;
  for (const url of receivedUrls.values()) URL.revokeObjectURL(url);
  receivedUrls.clear();
  state(message);
}
function openChannel(channel) {
  if (channel.label !== 'classroom') return channel.close();
  data = channel;
  channel.binaryType = 'arraybuffer';
  const connected = () => { if (data === channel) state('校内LANで接続しました。'); };
  data.onopen = connected;
  if (channel.readyState === 'open') connected();
  data.onclose = () => { if (data === channel) disconnect(); };
  data.onmessage = event => {
    if (data !== channel) return;
    if (event.data instanceof ArrayBuffer) {
      if (!incomingFile) return;
      const total = incomingFile.received + event.data.byteLength;
      if (!event.data.byteLength || event.data.byteLength > chunkSize || total > incomingFile.size) {
        incomingFile = undefined;
        return;
      }
      incomingFile.parts.push(event.data);
      incomingFile.received = total;
      return;
    }
    if (typeof event.data !== 'string' || event.data.length > maxMessage) return;
    let value;
    try { value = JSON.parse(event.data); } catch { return; }
    if (value?.kind === 'file') {
      incomingFile = undefined;
      if (typeof value.name === 'string' && /^[^/\\\u0000-\u001f]{1,150}$/u.test(value.name) &&
          fileTypes.has(value.mime) && Number.isInteger(value.size) && value.size > 0 && value.size <= maxFile) {
        incomingFile = { name: value.name, mime: value.mime, size: value.size, received: 0, parts: [] };
      }
      return;
    }
    if (value?.kind === 'file-end') {
      if (incomingFile?.received === incomingFile?.size && incomingFile) receiveLanFile(incomingFile);
      incomingFile = undefined;
      return;
    }
    if (!['note', 'help', 'ack', 'progress'].includes(value?.kind) || typeof value.text !== 'string' || value.text.length > maxText) return;
    const message = document.createElement('li');
    message.textContent = value.kind === 'help' ? '支援リクエスト' : value.kind === 'ack' ? '対応済み' : value.kind === 'progress' ? '授業の到達点　' + value.text : value.text;
    appendLanMessage(message);
  };
}
function appendLanMessage(message) {
  const inbox = ui('lan-inbox');
  inbox.append(message);
  if (inbox.children.length <= 20) return;
  const oldest = inbox.firstElementChild;
  if (receivedUrls.has(oldest)) {
    URL.revokeObjectURL(receivedUrls.get(oldest));
    receivedUrls.delete(oldest);
  }
  oldest.remove();
}

function receiveLanFile(file) {
  if (receivedUrls.size >= 5) {
    const [oldest, previousUrl] = receivedUrls.entries().next().value;
    URL.revokeObjectURL(previousUrl);
    receivedUrls.delete(oldest);
    oldest.remove();
  }
  const row = document.createElement('li');
  const link = document.createElement('a');
  // A received file is offered as a download after a deliberate click.
  const url = URL.createObjectURL(new Blob(file.parts, { type: 'application/octet-stream' }));
  receivedUrls.set(row, url);
  link.href = url;
  link.download = file.name;
  link.textContent = file.name + 'を保存';
  row.append(link);
  appendLanMessage(row);
}

function createConnection(expires) {
  const pc = new RTCPeerConnection({ iceServers: [] });
  connection = pc;
  timer = setTimeout(() => disconnect('接続の有効期限が切れました。'), Math.max(expires - Date.now(), 0));
  pc.onconnectionstatechange = () => {
    if (connection !== pc) return;
    if (pc.connectionState === 'connected' && data?.readyState === 'open') state('校内LANで接続しました。');
    if (pc.connectionState === 'failed') disconnect('接続できませんでした。校内Wi-Fiを確認してください。');
    else if (pc.connectionState === 'disconnected') state('端末間の接続が切れました。必要な場合は接続を作り直してください。');
  };
  return pc;
}
async function localSignal(pc, description, signal) {
  await pc.setLocalDescription(description);
  if (pc.iceGatheringState !== 'complete') {
    await new Promise((resolve, reject) => {
      const stop = setTimeout(() => finish(new Error('校内LANの接続情報を取得できませんでした。')), 8000);
      function finish(error) {
        clearTimeout(stop);
        pc.removeEventListener('icegatheringstatechange', check);
        if (error) reject(error);
        else resolve();
      }
      function check() {
        if (pc.iceGatheringState === 'complete') finish();
      }
      pc.addEventListener('icegatheringstatechange', check);
      check();
    });
  }
  const sdp = pc.localDescription?.sdp;
  if (!sdp || !/^a=candidate:.* typ host(?: |\r?$)/m.test(sdp)) throw new Error('利用できる校内LANの候補がありません。');
  return { protocol, id: signal.id, expires: signal.expires, type: description.type, sdp };
}
function currentSignal(input) {
  if (input.length > maxSignal) throw new Error('接続情報が大きすぎます。');
  const signal = JSON.parse(input);
  if (signal?.protocol !== protocol || !/^[a-f0-9-]{36}$/.test(signal.id) ||
      !['offer', 'answer'].includes(signal.type) || !Number.isSafeInteger(signal.expires) ||
      signal.expires <= Date.now() || signal.expires > Date.now() + timeLimit + 60000 ||
      typeof signal.sdp !== 'string' || !signal.sdp.startsWith('v=0') ||
      !/^a=candidate:.* typ host(?: |\r?$)/m.test(signal.sdp) ||
      /^a=candidate:(?!.* typ host(?: |\r?$)).*$/m.test(signal.sdp)) {
    throw new Error('接続情報または利用期限を確認してください。');
  }
  return signal;
}
function shareSignal(signal, message) {
  ui('lan-code').value = JSON.stringify(signal);
  ui('lan-export').disabled = false;
  state(message);
}

ui('lan-offer').addEventListener('click', async () => {
  disconnect('');
  const version = generation;
  busy = true;
  state('招待を作成しています…');
  try {
    offer = { id: crypto.randomUUID(), expires: Date.now() + timeLimit };
    const pc = createConnection(offer.expires);
    openChannel(pc.createDataChannel('classroom', { ordered: true }));
    const signal = await localSignal(pc, await pc.createOffer(), offer);
    if (version === generation) shareSignal(signal, '招待を相手に渡して、相手から受け取った応答を読み込んでください。');
  } catch (error) {
    if (version === generation) disconnect(error.message);
  } finally {
    if (version === generation) {
      busy = false;
      ui('lan-accept').disabled = false;
    }
  }
});
ui('lan-file').addEventListener('change', async event => {
  const file = event.currentTarget.files[0];
  event.currentTarget.value = '';
  if (!file) return;
  if (file.size > maxSignal) return state('接続ファイルが大きすぎます。');
  try { ui('lan-import').value = await file.text(); }
  catch { state('接続ファイルを読み込めませんでした。'); }
});
ui('lan-accept').addEventListener('click', async () => {
  const version = generation;
  busy = true;
  state('接続しています…');
  try {
    const signal = currentSignal(ui('lan-import').value);
    if (signal.type === 'answer') {
      if (!offer || !connection || signal.id !== offer.id || signal.expires !== offer.expires) {
        throw new Error('この招待に対応する応答を読み込んでください。');
      }
      await connection.setRemoteDescription({ type: signal.type, sdp: signal.sdp });
    } else {
      if (connection) throw new Error('別の招待を読み込む前に、現在の接続を終了してください。');
      const pc = createConnection(signal.expires);
      pc.ondatachannel = event => openChannel(event.channel);
      await pc.setRemoteDescription({ type: signal.type, sdp: signal.sdp });
      const reply = await localSignal(pc, await pc.createAnswer(), signal);
      if (version === generation) shareSignal(reply, '応答を招待元に渡してください。');
    }
    if (version === generation) ui('lan-import').value = '';
  } catch (error) {
    if (version === generation) state(error instanceof SyntaxError ? '接続情報を確認してください。' : error.message);
  } finally {
    if (version === generation) {
      busy = false;
      ui('lan-accept').disabled = false;
      ui('lan-offer').disabled = Boolean(connection);
    }
  }
});
ui('lan-export').addEventListener('click', () => {
  const link = document.createElement('a');
  const url = URL.createObjectURL(new Blob([ui('lan-code').value], { type: 'application/json' }));
  link.href = url;
  link.download = 'LMS-校内接続.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
});
ui('lan-send').addEventListener('submit', event => {
  event.preventDefault();
  if (data?.readyState !== 'open' || data.bufferedAmount > 65536) return;
  const kind = event.submitter?.value;
  if (!['note', 'help', 'ack', 'progress'].includes(kind)) return;
  const usesText = kind === 'note' || kind === 'progress';
  const text = usesText ? ui('lan-text').value.trim() : '';
  if (usesText && !text) return;
  try {
    const message = JSON.stringify({ kind, text });
    if (new TextEncoder().encode(message).byteLength > maxMessage) {
      state('記録が長すぎます。分けて送信してください。');
      return;
    }
    data.send(message);
    if (usesText) ui('lan-text').value = '';
    state('相手に送信しました。');
  } catch { state('送信できませんでした。接続を確認してください。'); }
});
ui('lan-file-send').addEventListener('click', async () => {
  const channel = data;
  const file = ui('lan-outgoing-file').files[0];
  if (sendingFile || channel?.readyState !== 'open') return;
  if (!file || !file.size || file.size > maxFile || !fileTypes.has(file.type) || file.name.length > 150) {
    state('4 MB以下のPDF・PNG・JPEG・WebPを選んでください。');
    return;
  }
  sendingFile = true;
  state('ファイルを送信しています…');
  try {
    channel.send(JSON.stringify({ kind: 'file', name: file.name, mime: file.type, size: file.size }));
    for (let offset = 0; offset < file.size; offset += chunkSize) {
      const deadline = Date.now() + 10000;
      while (channel.readyState === 'open' && channel.bufferedAmount > maxMessage && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 40));
      }
      if (channel !== data || channel.readyState !== 'open' || channel.bufferedAmount > maxMessage) throw new Error();
      channel.send(await file.slice(offset, offset + chunkSize).arrayBuffer());
    }
    channel.send(JSON.stringify({ kind: 'file-end' }));
    ui('lan-outgoing-file').value = '';
    state('ファイルを送信しました。');
  } catch {
    if (channel === data) state('ファイルの送信が中断されました。');
  } finally {
    sendingFile = false;
    ui('lan-file-send').disabled = data?.readyState !== 'open';
  }
});
ui('lan-close').addEventListener('click', () => disconnect());
window.addEventListener('pagehide', () => disconnect());
