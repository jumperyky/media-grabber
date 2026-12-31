// 拡張機能本体（manifest / background）の検証。
// chrome API をスタブ化して background.js を読み込み、実際の呼ばれ方を確認する。
// 使い方: node test/test-extension.js
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.join(here, '..', 'extension');

let passed = 0;
let failed = 0;

function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log('  PASS  ' + name);
  } else {
    failed += 1;
    console.log('  FAIL  ' + name + (detail ? '  -> ' + detail : ''));
  }
}

function section(title) {
  console.log('\n=== ' + title + ' ===');
}

// ---------------------------------------------------------------------------
section('1. manifest とファイル構成');

const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
check('manifest_version が 3', manifest.manifest_version === 3);
check('Service Worker が module 形式', manifest.background.type === 'module');

const referenced = [
  manifest.background.service_worker,
  manifest.action.default_popup,
  ...Object.values(manifest.icons),
  ...manifest.content_scripts.flatMap((cs) => cs.js),
  'offscreen/offscreen.html',
  'offscreen/offscreen.js',
  'popup/popup.css',
  'popup/popup.js',
  'lib/util.js',
  'lib/m3u8.js',
  'lib/mpd.js',
  'lib/xml.js',
  'lib/downloader.js',
];
const missing = referenced.filter((rel) => !fs.existsSync(path.join(extDir, rel)));
check('参照している全ファイルが存在する', missing.length === 0, missing.join(', '));

const needed = ['webRequest', 'downloads', 'storage', 'tabs', 'offscreen', 'declarativeNetRequestWithHostAccess'];
check('必要な権限が揃っている', needed.every((p) => manifest.permissions.includes(p)));

// 全 JS ファイルの構文チェック
const jsFiles = [];
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name.endsWith('.js')) jsFiles.push(full);
  }
})(extDir);

const syntaxErrors = [];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-syntax-'));
for (const file of jsFiles) {
  const copy = path.join(tmp, path.basename(file) + '.mjs');
  fs.writeFileSync(copy, fs.readFileSync(file));
  try {
    execFileSync(process.execPath, ['--check', copy], { stdio: 'pipe' });
  } catch (err) {
    syntaxErrors.push(path.basename(file) + ': ' + String(err.stderr || err.message).split('\n')[0]);
  }
}
fs.rmSync(tmp, { recursive: true, force: true });
check('全 JS ファイルが構文エラーなし (' + jsFiles.length + ' 件)', syntaxErrors.length === 0, syntaxErrors.join(' | '));

// ---------------------------------------------------------------------------
section('2. background.js の動作（chrome API スタブ）');

const calls = { downloads: [], badges: [], offscreenCreated: 0, dnrRules: [], notifications: [] };
/** downloadId -> 保存された絶対パス */
const savedPaths = {};
// パス区切りはソースにバックスラッシュを直接書かずに組み立てる
const SEP = String.fromCharCode(92);
const DOWNLOAD_ROOT = ['C:', 'Users', 'test', 'Downloads', ''].join(SEP);
let headersListener = null;
let messageListener = null;
let tabUpdatedListener = null;
let tabRemovedListener = null;

function listenerSlot(assign) {
  return { addListener: (fn) => assign(fn) };
}

let offscreenResponder = async () => ({ ok: false, error: 'stub 未設定' });
/** 登録中の onDeterminingFilename リスナー（実際の Chrome と同じく重複は 1 つにまとまる） */
const filenameListeners = new Set();
/** ダウンロードの URL -> 名前を決めるときに名乗られた内容 */
const suggestedByUrl = new Map();
/** 名前がまだ決まらない URL。応答の遅いサーバーを再現する */
const slowUrls = new Set();
/** 保存ダイアログを出す URL -> 入力した名前で保存を確定する関数 */
const dialogs = new Map();

function askFilename(item) {
  let suggested = 'NOT_CALLED';
  for (const fn of filenameListeners) fn(item, (s2) => { suggested = s2; });
  return suggested;
}

globalThis.chrome = {
  runtime: {
    id: 'mediagrabber-test-id',
    onMessage: listenerSlot((fn) => { messageListener = fn; }),
    sendMessage: async (msg) => {
      if (msg && msg.target === 'offscreen') return offscreenResponder(msg);
      calls.notifications.push(msg);
      return undefined;
    },
    getContexts: async () => (calls.offscreenCreated ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : []),
  },
  storage: {
    local: {
      _data: {},
      async get(key) { return key in this._data ? { [key]: this._data[key] } : {}; },
      async set(obj) { Object.assign(this._data, obj); },
    },
  },
  action: {
    setBadgeText: async (o) => { calls.badges.push(o); },
    setBadgeBackgroundColor: async () => {},
  },
  webRequest: { onHeadersReceived: listenerSlot((fn) => { headersListener = fn; }) },
  tabs: {
    onUpdated: listenerSlot((fn) => { tabUpdatedListener = fn; }),
    onRemoved: listenerSlot((fn) => { tabRemovedListener = fn; }),
    get: async (id) => ({ id, title: 'タブのタイトル', url: 'https://example.com/watch' }),
  },
  downloads: {
    download: async (opts) => {
      calls.downloads.push(opts);
      const id = calls.downloads.length;
      const settle = () => {
        suggestedByUrl.set(opts.url, askFilename({
          byExtensionId: chrome.runtime.id, url: opts.url, finalUrl: opts.url,
        }));
        savedPaths[id] = DOWNLOAD_ROOT + opts.filename.split('/').join(SEP);
      };
      if (dialogs.has(opts.url)) {
        dialogs.set(opts.url, (name) => { savedPaths[id] = DOWNLOAD_ROOT + name; });
      } else if (slowUrls.has(opts.url)) setTimeout(settle, 600);
      else settle();
      return id;
    },
    // 保存後のファイル名・保存先を引く。実際の Chrome と同じく絶対パスを返す。
    search: async ({ id }) => (savedPaths[id] ? [{ id, filename: savedPaths[id] }] : []),
    onDeterminingFilename: {
      addListener: (fn) => filenameListeners.add(fn),
      removeListener: (fn) => filenameListeners.delete(fn),
    },
  },
  offscreen: {
    createDocument: async () => { calls.offscreenCreated += 1; },
  },
  declarativeNetRequest: {
    updateSessionRules: async (o) => { calls.dnrRules.push(o); },
  },
};

await import(pathToFileURL(path.join(extDir, 'background.js')).href);

check('webRequest リスナーを登録した', typeof headersListener === 'function');
check('メッセージリスナーを登録した', typeof messageListener === 'function');
check('起動しただけではファイル名の決定に割り込まない', filenameListeners.size === 0);

/** background にメッセージを送って応答を受け取る。 */
function sendToBackground(msg, sender = {}) {
  return new Promise((resolve) => {
    messageListener(msg, sender, resolve);
  });
}

function fireHeaders(url, contentType, contentLength, tabId = 1) {
  headersListener({
    tabId,
    url,
    responseHeaders: [
      { name: 'Content-Type', value: contentType },
      { name: 'Content-Length', value: String(contentLength) },
    ],
  });
}

const TAB = 1;
await sendToBackground({ type: 'PAGE_INFO', title: 'サンプル動画のページ', url: 'https://example.com/watch' },
  { tab: { id: TAB }, frameId: 0 });
await sendToBackground({
  type: 'PAGE_MEDIA',
  title: 'サンプル動画のページ',
  url: 'https://example.com/watch',
  thumbnail: 'data:image/jpeg;base64,AAAA',
  duration: 754,
}, { tab: { id: TAB }, frameId: 0 });

fireHeaders('https://cdn.example.com/master.m3u8', 'application/vnd.apple.mpegurl', 1200);
fireHeaders('https://cdn.example.com/movie.mp4', 'video/mp4', 50 * 1024 * 1024);
fireHeaders('https://cdn.example.com/tiny.mp4', 'video/mp4', 4096);
fireHeaders('https://cdn.example.com/seg1.ts', 'video/mp2t', 900000);
fireHeaders('https://cdn.example.com/logo.png', 'image/png', 20000);
fireHeaders('https://cdn.example.com/manifest.mpd', 'application/dash+xml', 3000);
fireHeaders('https://cdn.example.com/master.m3u8', 'application/vnd.apple.mpegurl', 1200); // 重複

const listed = await sendToBackground({ type: 'LIST', tabId: TAB });
const kinds = listed.items.map((i) => i.kind).sort();
check('HLS / DASH / 直リンクの 3 件のみ検出', listed.items.length === 3,
  JSON.stringify(listed.items.map((i) => i.url)));
check('種別が正しい', JSON.stringify(kinds) === JSON.stringify(['dash', 'direct', 'hls']), JSON.stringify(kinds));
check('同一 URL は重複登録しない', listed.items.filter((i) => i.url.endsWith('master.m3u8')).length === 1);
check('セグメント(.ts)と画像は除外', !listed.items.some((i) => /seg1\.ts|logo\.png/.test(i.url)));
check('小さすぎる mp4 は除外', !listed.items.some((i) => i.url.includes('tiny.mp4')));
check('ページのタイトルを保持', listed.page.title === 'サンプル動画のページ');
check('ネットワーク検出の項目にもページのサムネイルが付く',
  listed.items.every((i) => i.thumbnail === 'data:image/jpeg;base64,AAAA'));
check('再生時間もページから補完される', listed.items.every((i) => i.duration === 754));
check('再生リストのサイズは動画サイズと別扱い',
  listed.items.find((i) => i.kind === 'hls').size === 1200);
check('バッジに件数を表示', calls.badges.at(-1).text === '3', JSON.stringify(calls.badges.at(-1)));

// ---------------------------------------------------------------------------
section('3. 直リンクのダウンロード');

await sendToBackground({
  type: 'SAVE_SETTINGS',
  settings: { subfolder: 'MediaGrabber', saveAs: false, concurrency: 6 },
});

const directItem = listed.items.find((i) => i.kind === 'direct');
const r1 = await sendToBackground({ type: 'START_DOWNLOAD', tabId: TAB, itemId: directItem.id });
check('ダウンロード開始が成功を返す', r1.ok === true, JSON.stringify(r1));
await new Promise((r) => setTimeout(r, 50));

const dl = calls.downloads.at(-1);
check('chrome.downloads.download を呼ぶ', !!dl);
check('元 URL をそのまま渡す（大容量でもメモリを使わない）', dl.url === 'https://cdn.example.com/movie.mp4');
check('サブフォルダとページタイトルからファイル名を決める',
  dl.filename === 'MediaGrabber/サンプル動画のページ.mp4', dl.filename);
check('重複時は自動連番', dl.conflictAction === 'uniquify');

// ---------------------------------------------------------------------------
section('4. HLS のダウンロード（offscreen 連携）');

let offscreenRequest = null;
offscreenResponder = async (msg) => {
  if (msg.type === 'DOWNLOAD_STREAM') {
    offscreenRequest = msg;
    return {
      ok: true,
      parts: [
        { role: 'video', ext: 'mp4', bytes: 1000, blobUrl: 'blob:chrome-extension://x/v' },
        { role: 'audio', ext: 'mp4', bytes: 200, blobUrl: 'blob:chrome-extension://x/a' },
      ],
    };
  }
  return { ok: true };
};

const hlsItem = listed.items.find((i) => i.kind === 'hls');
calls.downloads.length = 0;
await sendToBackground({ type: 'START_DOWNLOAD', tabId: TAB, itemId: hlsItem.id, variantIndex: 1 });
await new Promise((r) => setTimeout(r, 100));

check('offscreen ドキュメントを作成した', calls.offscreenCreated === 1);
check('offscreen に種別と URL を渡した',
  offscreenRequest && offscreenRequest.kind === 'hls' && offscreenRequest.url.endsWith('master.m3u8'));
check('選択した画質を渡した', offscreenRequest.variantIndex === 1);
check('Referer を付与する DNR ルールを追加した',
  calls.dnrRules.some((r) => (r.addRules || []).some((x) => x.action.requestHeaders.some((h) => h.header === 'referer'))));
check('ダウンロード後に DNR ルールを削除した',
  calls.dnrRules.at(-1).removeRuleIds && !calls.dnrRules.at(-1).addRules);
check('映像と音声を 2 ファイルとして保存し、.bat を加えて 3 件になる',
  calls.downloads.length === 3, calls.downloads.map((d) => d.filename).join(' | '));
check('映像ファイル名に .video を付与',
  calls.downloads[0].filename === 'MediaGrabber/サンプル動画のページ.video.mp4', calls.downloads[0].filename);
check('音声ファイル名に .audio を付与',
  calls.downloads[1].filename === 'MediaGrabber/サンプル動画のページ.audio.mp4', calls.downloads[1].filename);

const afterJobs = await sendToBackground({ type: 'LIST', tabId: TAB });
const doneJob = afterJobs.jobs.find((j) => j.state === 'done');
check('ジョブが完了状態になる', !!doneJob, JSON.stringify(afterJobs.jobs.map((j) => j.state + ':' + (j.error || ''))));
check('MP4 化用の .bat も保存する',
  calls.downloads.length === 3 && calls.downloads[2].filename.endsWith('.結合.bat'),
  calls.downloads.map((d) => d.filename).join(' | '));
check('.bat は data URL で渡す', calls.downloads[2].url.startsWith('data:'));
check('実際の保存先を控える',
  doneJob && doneJob.savedDir === DOWNLOAD_ROOT + 'MediaGrabber', doneJob && doneJob.savedDir);

// ---------------------------------------------------------------------------
// 他の拡張機能が onDeterminingFilename を聞いていると、download() に渡した
// filename が捨てられ、blob URL の UUID や "ダウンロード" で保存されてしまう。
// 自分の分は名乗り返しつつ、こちらが他の拡張機能の名前を消さないか。
section('4b. ファイル名を奪われず、奪いもしないこと');

const videoDl = calls.downloads[0];
const suggestedVideo = suggestedByUrl.get(videoDl.url);
check('自分のダウンロードには希望のファイル名を名乗る',
  suggestedVideo && suggestedVideo.filename === 'MediaGrabber/サンプル動画のページ.video.mp4',
  JSON.stringify(suggestedVideo));
check('重複時の扱いも併せて指定する',
  suggestedVideo && suggestedVideo.conflictAction === 'uniquify');

const batDl = calls.downloads[2];
check('.bat（data URL）でも名乗る', suggestedByUrl.get(batDl.url)?.filename === batDl.filename);
check('名前が決まったら割り込みをやめる', filenameListeners.size === 0);

// 応答の遅い直リンクを待つ間に、別の保存が先に終わる場合
slowUrls.add(directItem.url);
suggestedByUrl.clear();
await sendToBackground({ type: 'START_DOWNLOAD', tabId: TAB, itemId: directItem.id });
await sendToBackground({ type: 'START_DOWNLOAD', tabId: TAB, itemId: hlsItem.id });
await new Promise((r) => setTimeout(r, 200));
check('先に終わった保存があっても、名前を待つ保存があれば割り込みを続ける', filenameListeners.size === 1);
check('待っている間も、他の拡張機能のダウンロードには名乗らない',
  askFilename({ byExtensionId: 'other-extension', url: directItem.url, finalUrl: directItem.url }) === 'NOT_CALLED');
check('覚えのない URL には名乗らない',
  askFilename({ byExtensionId: chrome.runtime.id, url: 'blob:unknown', finalUrl: 'blob:unknown' }) === 'NOT_CALLED');
await new Promise((r) => setTimeout(r, 900));
check('遅れて決まる直リンクにも名乗る',
  suggestedByUrl.get(directItem.url)?.filename === 'MediaGrabber/サンプル動画のページ.mp4',
  JSON.stringify(suggestedByUrl.get(directItem.url)));
check('すべて決まったら割り込みをやめる', filenameListeners.size === 0);
slowUrls.clear();

// ---------------------------------------------------------------------------
// 保存ダイアログで名前を変えられたとき、.bat が変えたあとの名前を指すこと
section('4c. 保存ダイアログの入力に時間がかかる場合');

await sendToBackground({
  type: 'SAVE_SETTINGS',
  settings: { subfolder: 'MediaGrabber', saveAs: true, concurrency: 6 },
});
const dialogUrls = ['blob:chrome-extension://x/v', 'blob:chrome-extension://x/a'];
dialogUrls.forEach((url) => dialogs.set(url, null));
calls.downloads.length = 0;
for (const id of Object.keys(savedPaths)) delete savedPaths[id];

const realNow = Date.now;
const dialogJob = await sendToBackground({ type: 'START_DOWNLOAD', tabId: TAB, itemId: hlsItem.id });
await new Promise((r) => setTimeout(r, 200));
// 入力に 1 分かかったことにする（実際には待たない）
Date.now = () => realNow() + 60 * 1000;
await new Promise((r) => setTimeout(r, 400));
check('入力が終わるまで .bat を保存しない', calls.downloads.length === 2,
  calls.downloads.map((d) => d.filename).join(' | '));
dialogs.get(dialogUrls[0])?.('renamed-v.mp4');
dialogs.get(dialogUrls[1])?.('renamed-a.mp4');
await new Promise((r) => setTimeout(r, 600));
Date.now = realNow;

const dialogBat = calls.downloads.find((d) => d.url.startsWith('data:'));
const dialogBatText = dialogBat ? Buffer.from(dialogBat.url.split(',')[1], 'base64').toString('latin1') : '';
check('.bat に変えたあとの名前が入る',
  dialogBatText.includes('renamed-v.mp4') && dialogBatText.includes('renamed-a.mp4'),
  dialogBat && dialogBat.filename);
const dialogDone = (await sendToBackground({ type: 'LIST', tabId: TAB })).jobs.find((j) => j.id === dialogJob.jobId);
check('自分で変えた名前を「書き換えられた」と警告しない',
  dialogDone?.state === 'done' && !dialogDone.warning, JSON.stringify(dialogDone));

dialogs.clear();
await sendToBackground({
  type: 'SAVE_SETTINGS',
  settings: { subfolder: 'MediaGrabber', saveAs: false, concurrency: 6 },
});

// ---------------------------------------------------------------------------
section('5. エラーと後片付け');

offscreenResponder = async () => ({ ok: false, error: '暗号化されたストリームには対応していません' });
calls.downloads.length = 0;
await sendToBackground({ type: 'START_DOWNLOAD', tabId: TAB, itemId: hlsItem.id });
await new Promise((r) => setTimeout(r, 100));
const jobsAfterError = await sendToBackground({ type: 'LIST', tabId: TAB });
check('失敗したジョブがエラーとして残る',
  jobsAfterError.jobs.some((j) => j.state === 'error' && j.error.includes('暗号化')));
check('失敗時はファイルを保存しない', calls.downloads.length === 0);

// ---------------------------------------------------------------------------
// ダウンロードはタブと無関係に続くので、移動・別タブ・タブを閉じた後も見失わないこと
section('6. ページを移動してもダウンロード中のものを確認できること');

const OTHER_TAB = 2;
let finishStream = null;
let abortStream = null;
const streamParts = { ok: true, parts: [{ role: 'video', ext: 'ts', blobUrl: 'blob:stream', bytes: 10 }] };
// 実際の offscreen と同じく、ABORT を受けると取得中の要求がエラーで返る
offscreenResponder = async (msg) => {
  if (msg.type === 'DOWNLOAD_STREAM') {
    return new Promise((resolve) => {
      finishStream = () => resolve(streamParts);
      abortStream = () => resolve({ ok: false, error: '中断しました' });
    });
  }
  if (msg.type === 'ABORT' && abortStream) abortStream();
  return { ok: true };
};
const started = await sendToBackground({ type: 'START_DOWNLOAD', tabId: TAB, itemId: hlsItem.id });
await new Promise((r) => setTimeout(r, 50));
const runningId = started.jobId;
const findJob = (res, id) => res.jobs.find((j) => j.id === id);

let res = await sendToBackground({ type: 'LIST', tabId: OTHER_TAB });
check('別のタブのポップアップにもダウンロード中のものが出る',
  findJob(res, runningId)?.state === 'running', JSON.stringify(res.jobs.map((j) => j.id + ':' + j.state)));
check('別のタブで始めたものとして印が付く', findJob(res, runningId)?.fromOtherTab === true);
check('元のページの URL を持っている', findJob(res, runningId)?.pageUrl === 'https://example.com/watch');
res = await sendToBackground({ type: 'LIST', tabId: TAB });
check('始めたタブでは印が付かない', findJob(res, runningId)?.fromOtherTab === false);

tabUpdatedListener(TAB, { url: 'https://example.com/next' });
res = await sendToBackground({ type: 'LIST', tabId: TAB });
check('同じタブでページを移動しても残る', findJob(res, runningId)?.state === 'running');

tabRemovedListener(TAB);
res = await sendToBackground({ type: 'LIST', tabId: OTHER_TAB });
check('元のタブを閉じても残る', findJob(res, runningId)?.state === 'running');

const errorJobsBefore = res.jobs.filter((j) => j.state === 'error').length;
await sendToBackground({ type: 'CLEAR', tabId: OTHER_TAB });
res = await sendToBackground({ type: 'LIST', tabId: OTHER_TAB });
check('消去してもダウンロード中のものは残る', findJob(res, runningId)?.state === 'running');
check('消去で終わったものは消える', errorJobsBefore > 0 && res.jobs.every((j) => j.state !== 'error'),
  errorJobsBefore + ' -> ' + JSON.stringify(res.jobs.map((j) => j.state)));

await sendToBackground({ type: 'JOB_PROGRESS', jobId: runningId, progress: { completed: 1, total: 4, bytes: 5 } });
res = await sendToBackground({ type: 'LIST', tabId: OTHER_TAB });
check('進捗が反映される', findJob(res, runningId)?.progress?.completed === 1);

finishStream();
await new Promise((r) => setTimeout(r, 100));
res = await sendToBackground({ type: 'LIST', tabId: OTHER_TAB });
check('タブを閉じた後でも完了まで進む', findJob(res, runningId)?.state === 'done',
  JSON.stringify(findJob(res, runningId)));
check('完了時刻を記録する', typeof findJob(res, runningId)?.finishedAt === 'number');

// 中断した直後に進捗が届いても「取得中」に戻らないこと
fireHeaders('https://cdn2.example.com/live.m3u8', 'application/vnd.apple.mpegurl', 1200, OTHER_TAB);
const otherItem = (await sendToBackground({ type: 'LIST', tabId: OTHER_TAB })).items.find((i) => i.kind === 'hls');
const startedCancel = await sendToBackground({ type: 'START_DOWNLOAD', tabId: OTHER_TAB, itemId: otherItem.id });
await new Promise((r) => setTimeout(r, 50));
await sendToBackground({ type: 'CANCEL', jobId: startedCancel.jobId });
await sendToBackground({ type: 'JOB_PROGRESS', jobId: startedCancel.jobId, progress: { completed: 2, total: 4, bytes: 9 } });
res = await sendToBackground({ type: 'LIST', tabId: OTHER_TAB });
check('中断後に届いた進捗で取得中に戻らない', findJob(res, startedCancel.jobId)?.state === 'error',
  JSON.stringify(findJob(res, startedCancel.jobId)));

// 後続の確認のため、元のタブの検出結果を戻しておく
tabUpdatedListener(TAB, { url: 'https://example.com/other' });
const afterNav = await sendToBackground({ type: 'LIST', tabId: TAB });
check('ページ遷移で検出結果をリセット', afterNav.items.length === 0);
check('リセット時にバッジを消す', calls.badges.at(-1).text === '');

// ---------------------------------------------------------------------------
console.log('\n===================================');
console.log('  成功 ' + passed + ' / 失敗 ' + failed);
console.log('===================================');
process.exit(failed === 0 ? 0 : 1);
