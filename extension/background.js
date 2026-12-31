// Service Worker: メディア検出・状態管理・ダウンロード指示を担当する。
import { classifyMedia, suggestFilename, isActiveJob, visibleJobs, FINISHED_JOB_TTL_MS } from './lib/util.js';
import { buildMergeBat, buildConvertBat, mp4NameFor } from './lib/batch.js';
import { encodeCp932, encodeBatchFile } from './lib/cp932.js';

/** タブ ID -> 検出したメディア項目の Map */
const mediaByTab = new Map();
/** 実行中／完了したジョブ */
const jobs = new Map();
/** タブ ID -> ページ情報 */
const pageInfoByTab = new Map();

let nextItemId = 1;
let nextJobId = 1;
// 画質確認用の DNR ルール ID。ジョブ用の ID と衝突しない範囲を使う。
let nextProbeRuleId = 1000000;

const MAX_ITEMS_PER_TAB = 150;
const DEFAULT_SETTINGS = { subfolder: 'MediaGrabber', saveAs: false, concurrency: 6, saveHelperBat: true };

async function getSettings() {
  const stored = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
}

// ---------------------------------------------------------------------------
// メディア検出
// ---------------------------------------------------------------------------

function getTabItems(tabId) {
  if (!mediaByTab.has(tabId)) mediaByTab.set(tabId, []);
  return mediaByTab.get(tabId);
}

function updateBadge(tabId) {
  const count = (mediaByTab.get(tabId) || []).length;
  chrome.action.setBadgeText({ tabId, text: count > 0 ? String(count) : '' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#2563eb' }).catch(() => {});
}

function addItem(tabId, item) {
  if (tabId < 0) return null;
  const items = getTabItems(tabId);
  const existing = items.find((x) => x.url === item.url);
  if (existing) {
    // 後から判明した情報（サイズなど）で補完する
    if (item.size && !existing.size) existing.size = item.size;
    if (item.title && !existing.title) existing.title = item.title;
    return existing;
  }
  if (items.length >= MAX_ITEMS_PER_TAB) return null;
  const record = { id: nextItemId += 1, foundAt: Date.now(), ...item };
  items.push(record);
  updateBadge(tabId);
  return record;
}

function clearTab(tabId) {
  mediaByTab.delete(tabId);
  pageInfoByTab.delete(tabId);
  updateBadge(tabId);
}

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const headers = details.responseHeaders || [];
    const get = (name) => {
      const h = headers.find((x) => x.name.toLowerCase() === name);
      return h ? h.value : '';
    };
    const contentType = get('content-type');
    const kind = classifyMedia(details.url, contentType);
    if (!kind) return;

    // 極端に小さい応答（エラーページ等）は無視する
    const size = Number(get('content-length')) || 0;
    if (kind === 'direct' && size > 0 && size < 32 * 1024) return;

    addItem(details.tabId, {
      url: details.url,
      kind,
      size,
      contentType: contentType.split(';')[0].trim(),
      source: 'network',
      title: pageInfoByTab.get(details.tabId)?.title || '',
    });
  },
  { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other', 'object'] },
  ['responseHeaders'],
);

// ページ遷移で検出結果をリセットする
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) clearTab(tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => clearTab(tabId));

// ---------------------------------------------------------------------------
// Offscreen ドキュメント（Blob 生成のため）
// ---------------------------------------------------------------------------

let offscreenReady = null;

async function ensureOffscreen() {
  if (offscreenReady) return offscreenReady;
  offscreenReady = (async () => {
    const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (existing.length > 0) return;
    await chrome.offscreen.createDocument({
      url: 'offscreen/offscreen.html',
      reasons: ['BLOBS'],
      justification: 'ストリーミング動画のセグメントを結合して保存用の Blob を作成するため',
    });
  })().catch((err) => {
    offscreenReady = null;
    throw err;
  });
  return offscreenReady;
}

// ---------------------------------------------------------------------------
// Referer 付与（CDN が Referer を要求する場合の対策）
// ---------------------------------------------------------------------------

async function setRefererRule(ruleId, mediaUrl, pageUrl) {
  if (!pageUrl) return;
  let host;
  try {
    host = new URL(mediaUrl).hostname;
  } catch {
    return;
  }
  let origin;
  try {
    origin = new URL(pageUrl).origin + '/';
  } catch {
    return;
  }
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId],
      addRules: [{
        id: ruleId,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          requestHeaders: [
            { header: 'referer', operation: 'set', value: origin },
            { header: 'origin', operation: 'set', value: new URL(pageUrl).origin },
          ],
        },
        condition: {
          requestDomains: [host],
          resourceTypes: ['xmlhttprequest'],
          tabIds: [-1],
        },
      }],
    });
  } catch {
    // ルール追加に失敗しても本体のダウンロードは続行する
  }
}

async function clearRefererRule(ruleId) {
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] });
  } catch { /* 失敗しても無視 */ }
}

// ---------------------------------------------------------------------------
// ダウンロード
// ---------------------------------------------------------------------------

function buildPath(subfolder, filename) {
  const folder = String(subfolder || '').replace(/^[/\\]+|[/\\]+$/g, '');
  return folder ? folder + '/' + filename : filename;
}

/**
 * 自分が開始したダウンロードに付けたいファイル名。{ url, filename } の集まり。
 *
 * chrome.downloads.download() に渡す filename は「提案」でしかなく、
 * 他の拡張機能が downloads.onDeterminingFilename を聞いていると破棄され、
 * ブラウザ既定の名前（blob URL なら UUID、data URL なら "ダウンロード"）で
 * 保存されてしまう。自分の分は自分で名乗り返すことで取り戻す。
 *
 * 聞いているだけで（suggest() を呼ばなくても）相手の名前を消してしまうため、
 * 常駐させず、自分の保存の名前が決まるまでの間だけ登録する。
 */
const pendingNames = new Set();

function onDeterminingFilename(item, suggest) {
  if (item.byExtensionId !== chrome.runtime.id) return;
  const pending = [...pendingNames].find((p) => p.url === item.url || p.url === item.finalUrl);
  if (pending) suggest({ filename: pending.filename, conflictAction: 'uniquify' });
}

/** 名前を名乗れるようにしたうえで chrome.downloads.download を呼ぶ。 */
async function startSave(options) {
  const pending = { url: options.url, filename: options.filename };
  const release = () => {
    pendingNames.delete(pending);
    // ほかに名前を待っている保存があるうちは外さない
    if (!pendingNames.size) chrome.downloads.onDeterminingFilename.removeListener(onDeterminingFilename);
  };

  pendingNames.add(pending);
  chrome.downloads.onDeterminingFilename.addListener(onDeterminingFilename);
  try {
    const downloadId = await chrome.downloads.download(options);
    // 直リンクはサーバーの応答が来るまで名前が決まらない。呼び出し元は待たせない
    resolveSavedPath(downloadId, 60000).catch(() => null).then(release);
    return downloadId;
  } catch (err) {
    release();
    throw err;
  }
}

function notifyPopup(message) {
  chrome.runtime.sendMessage(message).catch(() => { /* ポップアップが閉じている場合は無視 */ });
}

function setJob(jobId, patch) {
  const job = jobs.get(jobId) || { id: jobId };
  Object.assign(job, patch);
  if (!isActiveJob(job) && job.state !== undefined && !job.finishedAt) job.finishedAt = Date.now();
  jobs.set(jobId, job);
  notifyPopup({ type: 'JOB_UPDATE', job });
  return job;
}

/** 直リンクは Chrome のダウンローダに任せる（メモリを消費せず、大きなファイルも扱える）。 */
async function downloadDirect(item, settings) {
  const ext = (() => {
    try {
      const m = new URL(item.url).pathname.match(/\.([a-z0-9]{1,5})$/i);
      if (m) return m[1].toLowerCase();
    } catch { /* URL 解析失敗時は Content-Type から決める */ }
    if (item.contentType && item.contentType.includes('/')) {
      const sub = item.contentType.split('/')[1];
      if (sub === 'quicktime') return 'mov';
      if (sub === 'x-matroska') return 'mkv';
      return sub.replace(/^x-/, '');
    }
    return 'mp4';
  })();

  const filename = suggestFilename({ title: item.title, url: item.url, ext });
  const downloadId = await startSave({
    url: item.url,
    filename: buildPath(settings.subfolder, filename),
    saveAs: settings.saveAs,
    conflictAction: 'uniquify',
  });
  return { downloadId, filename };
}

/** HLS / DASH は offscreen 側で全セグメントを取得して結合する。 */
async function downloadStreamJob(jobId, item, settings, variantIndex) {
  await ensureOffscreen();
  await setRefererRule(jobId, item.url, item.pageUrl);

  // 準備中に中断された場合は始めない（「取得中」に戻さない）
  if (!isActiveJob(jobs.get(jobId))) {
    await clearRefererRule(jobId);
    throw new Error('中断しました');
  }
  setJob(jobId, { state: 'running', progress: { completed: 0, total: 0, bytes: 0 } });

  const result = await chrome.runtime.sendMessage({
    target: 'offscreen',
    type: 'DOWNLOAD_STREAM',
    jobId,
    kind: item.kind,
    url: item.url,
    variantIndex,
    concurrency: settings.concurrency,
  });

  await clearRefererRule(jobId);

  if (!result || !result.ok) {
    throw new Error(result?.error || '不明なエラー');
  }

  const files = [];
  const multi = result.parts.length > 1;
  for (const part of result.parts) {
    const suffix = multi ? (part.role === 'audio' ? '.audio' : '.video') : '';
    const base = suggestFilename({ title: item.title, url: item.url, ext: part.ext });
    const filename = base.replace(/\.([a-z0-9]+)$/i, suffix + '.$1');
    const downloadId = await startSave({
      url: part.blobUrl,
      filename: buildPath(settings.subfolder, filename),
      saveAs: settings.saveAs,
      conflictAction: 'uniquify',
    });
    files.push({ downloadId, filename, role: part.role, bytes: part.bytes });
  }

  // 保存が始まったら Blob URL を解放する
  chrome.runtime.sendMessage({ target: 'offscreen', type: 'RELEASE', jobId }).catch(() => {});

  if (settings.saveHelperBat) {
    const helper = await saveHelperBat(files, settings);
    if (helper) files.push(helper);
  }
  return files;
}

/**
 * 保存された実際のファイルの絶対パスを取得する。
 * 同名ファイルがあると Chrome が「(1)」を付けるため、その結果を見てから .bat を作る。
 */
async function resolveSavedPath(downloadId, timeoutMs = 8000) {
  const startedAt = Date.now();
  for (;;) {
    const [entry] = await chrome.downloads.search({ id: downloadId });
    if (entry && entry.filename) return entry.filename;
    // 保存ダイアログを閉じた（取り消した）場合はいくら待っても決まらない
    if (entry && entry.state === 'interrupted') return null;
    if (Date.now() - startedAt > timeoutMs) return null;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

/** 保存された実際のファイル名（フォルダーを除く）。 */
async function resolveSavedName(downloadId, timeoutMs) {
  const full = await resolveSavedPath(downloadId, timeoutMs);
  return full ? full.split(/[\\/]/).pop() : null;
}

/** 保存先フォルダーの絶対パス。設定した場所と食い違っていないか確認するために表示する。 */
async function resolveSavedDir(downloadId) {
  const full = await resolveSavedPath(downloadId);
  if (!full) return null;
  const parts = full.split(/[\\/]/);
  parts.pop();
  return parts.join('\\');
}

/** バイト列を chrome.downloads で保存できる data URL にする。 */
function bytesToDataUrl(bytes) {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return 'data:application/octet-stream;base64,' + btoa(binary);
}

/**
 * ffmpeg を呼ぶだけの .bat を動画と同じ場所に保存する。
 * 映像と音声が分かれていれば結合用、.ts 1 本なら MP4 変換用。
 */
async function saveHelperBat(files, settings) {
  const video = files.find((f) => f.role === 'video');
  const audio = files.find((f) => f.role === 'audio');

  // 保存ダイアログを出す設定のときは、利用者が名前を入力し終えるまで待つ必要がある。
  // ここで待ち切れないと、.bat の中身が入力前の名前のままになってしまう。
  const wait = settings.saveAs ? 10 * 60 * 1000 : 8000;

  let content = null;
  let batName = null;

  if (video && audio) {
    const videoName = await resolveSavedName(video.downloadId, wait) || video.filename.split('/').pop();
    const audioName = await resolveSavedName(audio.downloadId, wait) || audio.filename.split('/').pop();
    content = buildMergeBat({ videoFile: videoName, audioFile: audioName });
    // CP932 で書けない文字がファイル名に含まれる場合は名前を埋め込まない。
    // .bat 自身の名前から元ファイルを辿れるので、これでも動く。
    if (!encodeCp932(content)) content = buildMergeBat({ videoFile: null, audioFile: null });
    batName = mp4NameFor(videoName).replace(/\.mp4$/i, '') + '.結合.bat';
  } else if (video && /\.ts$/i.test(video.filename)) {
    const inputName = await resolveSavedName(video.downloadId, wait) || video.filename.split('/').pop();
    content = buildConvertBat({ inputFile: inputName });
    if (!encodeCp932(content)) content = buildConvertBat({ inputFile: null });
    batName = mp4NameFor(inputName).replace(/\.mp4$/i, '') + '.変換.bat';
  }

  if (!content) return null;

  try {
    const dataUrl = bytesToDataUrl(encodeBatchFile(content));
    const downloadId = await startSave({
      url: dataUrl,
      filename: buildPath(settings.subfolder, batName),
      saveAs: false,
      conflictAction: 'uniquify',
    });
    return { downloadId, filename: batName, role: 'helper', bytes: encodeBatchFile(content).length };
  } catch {
    // .bat の保存に失敗しても動画本体の保存は成功しているので、そのまま続ける
    return null;
  }
}

/**
 * 希望した名前で保存できたかを確かめる。
 * onDeterminingFilename は「最後にインストールされた拡張機能」の提案が通るため、
 * あとからダウンロード系の拡張機能を入れると、こちらの名前が負けることがある。
 * そのときに「なぜか変な名前になる」で終わらせないための検知。
 */
async function detectRenamed(files) {
  // 同名ファイルがあると Chrome が "名前 (1).ts" にする。これは書き換えではない。
  const stripSerial = (name) => String(name).replace(/ \((\d+)\)(?=\.[^.]*$|$)/, '');
  for (const f of files) {
    const want = String(f.filename || '').split('/').pop();
    const got = await resolveSavedName(f.downloadId);
    if (!want || !got || stripSerial(got) === stripSerial(want)) continue;
    return 'ファイル名が「' + got + '」に書き換えられました。'
      + 'ダウンロード系の拡張機能（Video Download Helper など）が有効だと、'
      + 'そちらの指定が優先されることがあります。'
      + '無効にするか、chrome://extensions でこの拡張機能を読み込み直してください。';
  }
  return null;
}

async function startDownload({ tabId, itemId, variantIndex }) {
  const items = mediaByTab.get(tabId) || [];
  const item = items.find((x) => x.id === itemId);
  if (!item) throw new Error('対象のメディアが見つかりません');

  const settings = await getSettings();
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const enriched = {
    ...item,
    title: item.title || pageInfoByTab.get(tabId)?.title || tab?.title || '',
    pageUrl: pageInfoByTab.get(tabId)?.url || tab?.url || '',
  };

  const jobId = nextJobId += 1;
  setJob(jobId, {
    id: jobId,
    tabId,
    itemId,
    kind: item.kind,
    url: item.url,
    title: enriched.title,
    pageUrl: enriched.pageUrl,
    state: 'starting',
    startedAt: Date.now(),
  });

  (async () => {
    try {
      let files;
      if (item.kind === 'direct') {
        files = [await downloadDirect(enriched, settings)];
      } else {
        files = await downloadStreamJob(jobId, enriched, settings, variantIndex);
      }
      // 実際の保存先を控えて、設定した場所と食い違っていないか確認できるようにする
      const savedDir = files.length ? await resolveSavedDir(files[0].downloadId) : null;
      // 保存ダイアログでは利用者が自由に名前を変えられるので、ダイアログを出さない .bat だけを確かめる
      const warning = await detectRenamed(settings.saveAs ? files.filter((f) => f.role === 'helper') : files);
      setJob(jobId, { state: 'done', files, savedDir, warning });
    } catch (err) {
      await clearRefererRule(jobId);
      setJob(jobId, { state: 'error', error: err?.message || String(err) });
    }
  })();

  return { jobId };
}

// ---------------------------------------------------------------------------
// メッセージ処理
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // offscreen 宛のメッセージはここでは扱わない
  if (msg && msg.target === 'offscreen') return false;

  (async () => {
    switch (msg?.type) {
      case 'PAGE_INFO': {
        const tabId = sender.tab?.id;
        if (tabId !== undefined && sender.frameId === 0) {
          const prev = pageInfoByTab.get(tabId) || {};
          pageInfoByTab.set(tabId, { ...prev, title: msg.title, url: msg.url });
        }
        sendResponse({ ok: true });
        break;
      }

      case 'PAGE_MEDIA': {
        // ページの代表サムネイルと再生時間。ネットワークから検出したストリームの表示に使う。
        const tabId = sender.tab?.id;
        if (tabId !== undefined && sender.frameId === 0) {
          const prev = pageInfoByTab.get(tabId) || {};
          pageInfoByTab.set(tabId, {
            ...prev,
            title: msg.title || prev.title,
            url: msg.url || prev.url,
            // 動画のコマを取れた場合はそちらを優先する（OGP 画像より内容に忠実）
            thumbnail: msg.thumbnail || prev.thumbnail || null,
            duration: msg.duration || prev.duration || 0,
          });
        }
        sendResponse({ ok: true });
        break;
      }

      case 'MEDIA_FOUND': {
        const tabId = sender.tab?.id;
        if (tabId === undefined) { sendResponse({ ok: false }); break; }
        for (const found of msg.items || []) {
          const kind = classifyMedia(found.url, found.contentType || '');
          if (!kind) continue;
          addItem(tabId, {
            url: found.url,
            kind,
            size: 0,
            contentType: found.contentType || '',
            source: 'dom',
            title: msg.title || '',
            width: found.width || null,
            height: found.height || null,
            duration: found.duration || 0,
            thumbnail: found.thumbnail || null,
          });
        }
        sendResponse({ ok: true });
        break;
      }

      case 'LIST': {
        const tabId = msg.tabId;
        const page = pageInfoByTab.get(tabId) || {};
        // 個別に取れていない項目は、ページの代表サムネイル／再生時間で補う
        const items = (mediaByTab.get(tabId) || []).slice()
          .sort((a, b) => b.foundAt - a.foundAt)
          .map((item) => ({
            ...item,
            // マニフェストの取得がタイトル通知より先に来ることがあるため、ここでも補う
            title: item.title || page.title || '',
            thumbnail: item.thumbnail || page.thumbnail || null,
            duration: item.duration || page.duration || 0,
          }));
        // 表示期間を過ぎた終了済みジョブは捨てる（記録が増え続けないように）
        const now = Date.now();
        for (const [id, job] of jobs) {
          if (!isActiveJob(job) && now - (job.finishedAt || job.startedAt || 0) >= FINISHED_JOB_TTL_MS) jobs.delete(id);
        }
        // ダウンロードはタブと無関係に続くので、別のタブで始めたものも表示する
        const tabJobs = visibleJobs(jobs.values(), tabId, now);
        sendResponse({
          ok: true,
          items,
          jobs: tabJobs,
          page: pageInfoByTab.get(tabId) || null,
          settings: await getSettings(),
        });
        break;
      }

      case 'START_DOWNLOAD': {
        try {
          sendResponse({ ok: true, ...(await startDownload(msg)) });
        } catch (err) {
          sendResponse({ ok: false, error: err?.message || String(err) });
        }
        break;
      }

      case 'PROBE': {
        // 画質確認もマニフェストの取得を伴うため、ダウンロードと同じく Referer を付ける
        const ruleId = nextProbeRuleId += 1;
        try {
          const items = mediaByTab.get(msg.tabId) || [];
          const item = items.find((x) => x.id === msg.itemId);
          if (!item) throw new Error('対象のメディアが見つかりません');
          const pageUrl = pageInfoByTab.get(msg.tabId)?.url || '';
          await ensureOffscreen();
          await setRefererRule(ruleId, item.url, pageUrl);
          const res = await chrome.runtime.sendMessage({
            target: 'offscreen', type: 'PROBE_STREAM', kind: item.kind, url: item.url,
          });
          sendResponse(res);
        } catch (err) {
          sendResponse({ ok: false, error: err?.message || String(err) });
        } finally {
          await clearRefererRule(ruleId);
        }
        break;
      }

      case 'CANCEL': {
        chrome.runtime.sendMessage({ target: 'offscreen', type: 'ABORT', jobId: msg.jobId }).catch(() => {});
        setJob(msg.jobId, { state: 'error', error: '中断しました' });
        sendResponse({ ok: true });
        break;
      }

      case 'CLEAR': {
        clearTab(msg.tabId);
        // 途中のダウンロードは消さない（表示から消えても裏では続くため、見失わないように）。
        // 終わったものはどのタブで始めたものでも一緒に表示しているので、まとめて消す。
        for (const [id, job] of jobs) if (!isActiveJob(job)) jobs.delete(id);
        sendResponse({ ok: true });
        break;
      }

      case 'SAVE_SETTINGS': {
        await chrome.storage.local.set({ settings: { ...DEFAULT_SETTINGS, ...msg.settings } });
        sendResponse({ ok: true });
        break;
      }

      case 'JOB_PROGRESS': {
        const job = jobs.get(msg.jobId);
        // 中断した直後に届いた進捗で「取得中」に戻さない
        if (job && isActiveJob(job)) setJob(msg.jobId, { progress: msg.progress, state: 'running' });
        sendResponse({ ok: true });
        break;
      }

      default:
        sendResponse({ ok: false, error: '未対応のメッセージです' });
    }
  })();

  return true; // 非同期応答
});
