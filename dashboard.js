import { listZip, readZipEntryText } from './lib/zip.js';
import { DyiParser, classifyPath, classifyTitle } from './lib/dyi.js';
import { normName, tokenize, buildIndex, matchText } from './lib/matcher.js';
import { fbScrapeProfiles, fbScrapeActivity, fbUnfollowHere } from './lib/fb-scripts.js';

// ---------------------------------------------------------------- state ---
const DEFAULT_LABELS = {
  following: ['following'],
  friends: ['friends'],
  liked: ['liked'],
  follow: ['follow', 'follow back'],
  unfollow: ['unfollow'],
  unfriend: ['unfriend'],
  confirm: ['unfollow', 'confirm'],
};
const DEFAULT_SETTINGS = {
  delayMin: 8, delayMax: 16, batchSize: 25, batchPauseMin: 5, dailyCap: 150,
  countFollowDate: true, includeGroupChats: false, showWorkerTab: false,
  labels: DEFAULT_LABELS,
};
const S = {
  entries: {},                                   // scanned accounts: key -> {key,name,url,addedAt}
  dyi: { following: {}, friends: {}, ownerName: null, importedAt: null, filesRead: 0 },
  events: [],                                    // [ts, kind, text, direct, group]
  flags: {},                                     // key -> {keep,status,error,at}
  meta: {},
  settings: { ...DEFAULT_SETTINGS },
  queue: null,
};
const UI = {
  bucket: 'all', search: '', status: 'following', hideFriends: false, hideKept: true,
  sort: { key: 'last', dir: 'asc' }, selected: new Set(),
};
const BUCKETS = [
  { id: 'all', label: 'All' },
  { id: '90', label: '3 months+', days: 90 },
  { id: '180', label: '6 months+', days: 180 },
  { id: '365', label: '1 year+', days: 365 },
  { id: '730', label: '2 years+', days: 730 },
  { id: '1095', label: '3 years+', days: 1095 },
  { id: 'never', label: 'Never interacted' },
];
const DAY = 86400;
let rowsCache = null;
let workerTabId = null;

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nowS = () => Math.floor(Date.now() / 1000);

async function load() {
  const d = await chrome.storage.local.get(['entries', 'dyi', 'events', 'flags', 'meta', 'settings', 'queue']);
  Object.assign(S, {
    entries: d.entries || {},
    dyi: d.dyi || S.dyi,
    events: d.events || [],
    flags: d.flags || {},
    meta: d.meta || {},
    settings: { ...DEFAULT_SETTINGS, ...(d.settings || {}), labels: { ...DEFAULT_LABELS, ...(d.settings?.labels || {}) } },
    queue: d.queue || null,
  });
  if (S.queue) S.queue.running = false;
}
const save = (...keys) => chrome.storage.local.set(Object.fromEntries(keys.map((k) => [k, S[k]])));
const invalidate = () => { rowsCache = null; };

// ----------------------------------------------------------- build rows ---
function buildRows() {
  if (rowsCache) return rowsCache;
  const dyiFollow = new Map(Object.entries(S.dyi.following || {}).map(([n, ts]) => [normName(n), { name: n, ts }]));
  const dyiFriends = new Set(Object.keys(S.dyi.friends || {}).map(normName));
  const byNorm = new Map();
  const rows = [];
  const addRow = (r) => {
    rows.push(r);
    const list = byNorm.get(r.norm) || [];
    list.push(r);
    byNorm.set(r.norm, list);
  };

  for (const e of Object.values(S.entries)) {
    const norm = normName(e.name);
    addRow({ key: e.key, name: e.name, url: e.url, norm, followedAt: dyiFollow.get(norm)?.ts || 0, isFriend: dyiFriends.has(norm) });
  }
  // Accounts from the data download that weren't found by the scan (no link yet).
  for (const [norm, f] of dyiFollow) {
    if (byNorm.has(norm)) continue;
    addRow({ key: 'n:' + norm, name: f.name, url: null, norm, followedAt: f.ts || 0, isFriend: dyiFriends.has(norm) });
  }

  for (const r of rows) {
    r.last = 0; r.lastKind = null; r.lastText = ''; r.count = 0; r.ambiguous = byNorm.get(r.norm).length > 1;
    const f = S.flags[r.key] || {};
    r.keep = !!f.keep; r.status = f.status || null; r.error = f.error || ''; r.statusAt = f.at || 0;
  }

  const index = buildIndex(byNorm.keys());
  const ownerNorm = normName(S.dyi.ownerName || '');
  const ownerTokens = tokenize(ownerNorm);
  for (const ev of S.events) {
    const [ts, kind, text, direct, group] = ev;
    if (group && !S.settings.includeGroupChats) continue;
    let norms;
    if (direct) { const n = normName(text); norms = byNorm.has(n) ? [n] : []; }
    else norms = matchText(text, index, ownerTokens);
    for (const n of norms) {
      if (n === ownerNorm) continue;
      for (const r of byNorm.get(n)) {
        r.count++;
        if (ts > r.last) { r.last = ts; r.lastKind = kind; r.lastText = direct ? kindLabel(kind) : text; }
      }
    }
  }
  for (const r of rows) r.ref = Math.max(r.last, S.settings.countFollowDate ? r.followedAt : 0);
  rowsCache = rows;
  return rows;
}

const STATUS_GROUP = { null: 'following', failed: 'following', unfollowed: 'unfollowed', already: 'unfollowed', gone: 'unfollowed' };
function baseFilter(r) {
  const g = STATUS_GROUP[r.status] || 'following';
  if (UI.status === 'following' && g !== 'following') return false;
  if (UI.status === 'unfollowed' && g !== 'unfollowed') return false;
  if (UI.status === 'failed' && r.status !== 'failed') return false;
  if (UI.hideFriends && r.isFriend) return false;
  if (UI.hideKept && r.keep) return false;
  return true;
}
function bucketFilter(r, id) {
  if (id === 'all') return true;
  if (id === 'never') return r.last === 0;
  const days = BUCKETS.find((b) => b.id === id).days;
  return !r.ref || r.ref < nowS() - days * DAY;
}
const selectable = (r) => r.url && (STATUS_GROUP[r.status] || 'following') === 'following' && !r.keep;

function visibleRows() {
  const q = normName(UI.search);
  const out = buildRows().filter((r) => baseFilter(r) && bucketFilter(r, UI.bucket) && (!q || r.norm.includes(q)));
  const { key, dir } = UI.sort;
  const m = dir === 'asc' ? 1 : -1;
  const val = {
    name: (r) => r.norm, last: (r) => r.ref, count: (r) => r.count,
    followed: (r) => r.followedAt || 0, status: (r) => r.status || '',
  }[key];
  out.sort((a, b) => { const x = val(a), y = val(b); return (x < y ? -1 : x > y ? 1 : 0) * m || a.norm.localeCompare(b.norm); });
  return out;
}

// ---------------------------------------------------------------- render ---
function kindLabel(k) {
  return { reaction: 'Reaction', comment: 'Comment', share: 'Share', tag: 'Tag', message: 'Message', post: 'Post' }[k] || 'Activity';
}
function fmtDate(ts) {
  return new Date(ts * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}
function ago(ts) {
  const d = (nowS() - ts) / DAY;
  if (d < 1) return 'today';
  if (d < 31) return `${Math.floor(d)} day${d >= 2 ? 's' : ''} ago`;
  if (d < 365) { const m = Math.floor(d / 30.4); return `${m} month${m > 1 ? 's' : ''} ago`; }
  const y = Math.floor(d / 365.25);
  const m = Math.floor((d - y * 365.25) / 30.4);
  return `${y} year${y > 1 ? 's' : ''}${m ? ` ${m} mo` : ''} ago`;
}
function fmtDur(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function renderStats() {
  const rows = buildRows();
  const following = rows.filter((r) => (STATUS_GROUP[r.status] || 'following') === 'following');
  const cards = [
    [following.length, 'Following'],
    [following.filter((r) => r.url).length, 'With profile link'],
    [following.filter((r) => r.count > 0).length, 'Matched to activity'],
    [S.events.length.toLocaleString(), 'Activity records'],
    [rows.filter((r) => r.status === 'unfollowed').length, 'Unfollowed so far'],
  ];
  $('stats').innerHTML = cards.map(([n, l]) => `<div class="stat"><b>${n}</b><span>${l}</span></div>`).join('');
  $('b1').textContent = S.dyi.importedAt ? `✓ ${Object.keys(S.dyi.following).length} follows, ${S.events.length.toLocaleString()} records` : '';
  $('b2').textContent = S.meta.followingScannedAt ? `✓ ${Object.keys(S.entries).length} accounts` : '';
  $('b3').textContent = S.meta.activityScannedAt ? `✓ scanned ${fmtDate(S.meta.activityScannedAt)}` : '';
}

function renderChips() {
  const rows = buildRows().filter(baseFilter);
  $('chips').innerHTML = BUCKETS.map((b) => {
    const n = rows.filter((r) => bucketFilter(r, b.id)).length;
    return `<button class="chip ${UI.bucket === b.id ? 'active' : ''}" data-bucket="${b.id}">${b.label}<span>${n}</span></button>`;
  }).join('');
}

function renderTable() {
  const rows = visibleRows();
  document.querySelectorAll('th[data-sort]').forEach((th) => {
    th.classList.toggle('asc', th.dataset.sort === UI.sort.key && UI.sort.dir === 'asc');
    th.classList.toggle('desc', th.dataset.sort === UI.sort.key && UI.sort.dir === 'desc');
  });
  const html = rows.map((r) => {
    const can = selectable(r);
    const sel = UI.selected.has(r.key);
    const name = r.url
      ? `<a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.name)}</a>`
      : esc(r.name);
    const subs = [];
    if (r.isFriend) subs.push('Friend');
    if (r.ambiguous) subs.push('Same name as another account; check before unfollowing');
    const last = r.last
      ? `<b title="${esc(r.lastText)}">${fmtDate(r.last)}</b><span class="sub">${ago(r.last)} · ${kindLabel(r.lastKind)}</span>`
      : '<span class="never">Never</span>';
    let status;
    if (!r.url && !r.status) status = '<span class="pill nolink" title="Run step 2 so the extension knows this account\'s link">No link</span>';
    else if (r.status === 'unfollowed') status = `<span class="pill ok" title="${esc(r.error)}">Unfollowed</span>`;
    else if (r.status === 'already') status = '<span class="pill">Not following</span>';
    else if (r.status === 'gone') status = '<span class="pill">Gone</span>';
    else if (r.status === 'failed') status = `<span class="pill bad" title="${esc(r.error)}">Failed</span>`;
    else status = '<span class="pill">Following</span>';
    return `<tr data-key="${esc(r.key)}" class="${sel ? 'sel' : ''}">
      <td class="c-check"><input type="checkbox" class="rowcheck" ${sel ? 'checked' : ''} ${can ? '' : 'disabled'}></td>
      <td class="name">${name}${subs.length ? `<span class="sub">${esc(subs.join(' · '))}</span>` : ''}</td>
      <td class="when">${last}</td>
      <td class="num-col">${r.count || ''}</td>
      <td class="when">${r.followedAt ? fmtDate(r.followedAt) : '<span class="muted">—</span>'}</td>
      <td>${status}</td>
      <td class="c-keep"><button class="keep-btn ${r.keep ? 'on' : ''}" title="${r.keep ? 'Kept' : 'Keep (protect from unfollowing)'}">★</button></td>
    </tr>`;
  }).join('');
  $('tbody').innerHTML = html;
  const empty = !buildRows().length
    ? 'Nothing here yet. Import your data download (step 1) and scan your Following list (step 2).'
    : !rows.length ? 'No accounts match these filters.' : '';
  $('empty').textContent = empty;
  const selVisible = rows.filter(selectable);
  $('selectAll').checked = selVisible.length > 0 && selVisible.every((r) => UI.selected.has(r.key));
  renderActionBar();
}

function renderActionBar() {
  const n = UI.selected.size;
  $('actionbar').hidden = n === 0 || !!S.queue?.running;
  $('selCount').textContent = `${n} selected`;
}

function render() { renderStats(); renderChips(); renderTable(); }

function setStatus(id, text, cls = '') {
  const el = $(id);
  el.textContent = text;
  el.className = 'status ' + cls;
}

// --------------------------------------------------------- data import ---
async function importFiles(files) {
  files = [...files];
  if (!files.length) return;
  const parser = new DyiParser();
  setStatus('s1', 'Reading…');
  try {
    let done = 0;
    for (const file of files) {
      const lower = file.name.toLowerCase();
      if (lower.endsWith('.zip')) {
        const entries = (await listZip(file)).filter((e) => classifyPath('/' + e.name));
        for (const e of entries) {
          try { parser.addFile('/' + e.name, JSON.parse(await readZipEntryText(file, e))); } catch (err) { console.warn(e.name, err); }
          if (++done % 10 === 0) setStatus('s1', `Reading ${file.name}: ${done} files…`);
        }
      } else if (lower.endsWith('.json')) {
        const path = '/' + (file.webkitRelativePath || file.name);
        if (!classifyPath(path)) continue;
        try { parser.addFile(path, JSON.parse(await file.text())); } catch (err) { console.warn(path, err); }
        if (++done % 10 === 0) setStatus('s1', `Reading files: ${done}…`);
      }
    }
    const res = parser.finish();
    if (!res.filesRead) {
      setStatus('s1', "No Facebook activity files found. Make sure you picked the JSON download (not HTML).", 'err');
      return;
    }
    if (Object.keys(res.following).length) S.dyi.following = res.following;
    if (Object.keys(res.friends).length) S.dyi.friends = res.friends;
    S.dyi.ownerName = res.ownerName || S.dyi.ownerName;
    S.dyi.importedAt = nowS();
    S.dyi.filesRead = res.filesRead;
    const before = S.events.length;
    mergeEvents(res.events);
    await save('dyi', 'events');
    invalidate();
    render();
    setStatus('s1', `Done. Read ${res.filesRead} files${res.ownerName ? ` for ${res.ownerName}` : ''}: ` +
      `${Object.keys(res.following).length} follows, ${Object.keys(res.friends).length} friends, ` +
      `${(S.events.length - before).toLocaleString()} new activity records.`, 'ok');
  } catch (err) {
    console.error(err);
    setStatus('s1', 'Could not read the file: ' + err.message, 'err');
  }
}

function mergeEvents(list) {
  const seen = new Set(S.events.map((e) => `${e[0]}|${e[1]}|${e[2]}`));
  for (const e of list) {
    const k = `${e[0]}|${e[1]}|${e[2]}`;
    if (!seen.has(k)) { seen.add(k); S.events.push(e); }
  }
}

// --------------------------------------------------- tab helpers ---
function navigate(tabId, url, timeout = 30000) {
  return new Promise((resolve) => {
    let sawLoading = false, done = false;
    const finish = () => { if (done) return; done = true; chrome.tabs.onUpdated.removeListener(onUpd); clearTimeout(t); resolve(); };
    const onUpd = (id, info) => {
      if (id !== tabId) return;
      if (info.status === 'loading') sawLoading = true;
      if (info.status === 'complete' && sawLoading) finish();
    };
    chrome.tabs.onUpdated.addListener(onUpd);
    const t = setTimeout(finish, timeout);
    if (url) chrome.tabs.update(tabId, { url }).catch(finish);
  });
}
async function openTab(url, active) {
  const tab = await chrome.tabs.create({ url: 'about:blank', active });
  await navigate(tab.id, url);
  return tab.id;
}
async function run(tabId, func, args = []) {
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  return res?.result;
}
async function findFacebookTab(predicate = () => true) {
  const tabs = await chrome.tabs.query({ url: ['https://www.facebook.com/*', 'https://web.facebook.com/*'] });
  return tabs.filter(predicate).sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0] || null;
}

let progressHandler = null;
chrome.runtime.onMessage.addListener((msg) => { if (msg?.type === 'fc-progress' && progressHandler) progressHandler(msg); });

// ----------------------------------------------------- scan following ---
async function scanProfiles(tabId) {
  const btns = [$('scanFollowingBtn'), $('scanTabBtn')];
  btns.forEach((b) => (b.disabled = true));
  progressHandler = (m) => setStatus('s2', `Scrolling… found ${m.count} accounts so far. Keep the Facebook tab open.`);
  try {
    await sleep(3000);
    const res = await run(tabId, fbScrapeProfiles, [{}]);
    if (!res?.ok) { setStatus('s2', res?.error || 'Scan failed.', 'err'); return; }
    let added = 0;
    for (const it of res.items) {
      if (!S.entries[it.key]) added++;
      S.entries[it.key] = { key: it.key, name: it.name, url: it.url, addedAt: S.entries[it.key]?.addedAt || nowS() };
    }
    S.meta.followingScannedAt = nowS();
    await save('entries', 'meta');
    invalidate();
    render();
    if (res.items.length < 5) {
      setStatus('s2', `Only found ${res.items.length} accounts on ${res.page}.\nIf this isn't your Following list, open your profile → Friends → Following on Facebook, then click "Scan the current Facebook tab".`, 'err');
    } else {
      setStatus('s2', `Done. Found ${res.items.length} accounts (${added} new). You can close the Facebook tab.`, 'ok');
    }
  } catch (err) {
    console.error(err);
    setStatus('s2', 'Scan failed: ' + err.message, 'err');
  } finally {
    progressHandler = null;
    btns.forEach((b) => (b.disabled = false));
  }
}

$('scanFollowingBtn').onclick = async () => {
  setStatus('s2', 'Opening your Following list…');
  const tabId = await openTab('https://www.facebook.com/me/following', true);
  await scanProfiles(tabId);
};
$('scanTabBtn').onclick = async () => {
  const tab = await findFacebookTab();
  if (!tab) { setStatus('s2', 'No Facebook tab is open. Open the list you want to scan first.', 'err'); return; }
  await chrome.tabs.update(tab.id, { active: true });
  setStatus('s2', `Scanning ${tab.url}…`);
  await scanProfiles(tab.id);
};

// ------------------------------------------------------ scan activity ---
$('scanActivityBtn').onclick = async () => {
  const btn = $('scanActivityBtn');
  const days = +$('activityRange').value;
  const stopTs = nowS() - days * DAY;
  btn.disabled = true;
  try {
    let tab = await findFacebookTab((t) => /allactivity/.test(t.url));
    let tabId;
    if (tab) { tabId = tab.id; await chrome.tabs.update(tabId, { active: true }); }
    else { setStatus('s3', 'Opening your Activity Log…'); tabId = await openTab('https://www.facebook.com/me/allactivity?category_key=ALL', true); }
    progressHandler = (m) => setStatus('s3', `Scrolling… ${m.count} interactions found` + (m.oldest ? `, back to ${fmtDate(m.oldest / 1000)}` : '') + '. Keep the Facebook tab open.');
    await sleep(3500);
    const res = await run(tabId, fbScrapeActivity, [{ stopTs }]);
    if (!res?.ok) { setStatus('s3', res?.error || 'Scan failed.', 'err'); return; }
    if (!res.events.length) {
      setStatus('s3', 'No interactions found on that page. On Facebook open your profile → ⋯ → Activity log, pick "Your activity across Facebook → Interactions", then click Scan again.', 'err');
      return;
    }
    const before = S.events.length;
    mergeEvents(res.events.map((e) => [e.ts, classifyTitle(e.text), e.text, 0, 0]));
    S.meta.activityScannedAt = nowS();
    await save('events', 'meta');
    invalidate();
    render();
    setStatus('s3', `Done. ${res.events.length} interactions found, ${S.events.length - before} new.` +
      (res.oldest && res.oldest / 1000 > stopTs + 7 * DAY ? ` The log only went back to ${fmtDate(res.oldest / 1000)}.` : ''), 'ok');
  } catch (err) {
    console.error(err);
    setStatus('s3', 'Scan failed: ' + err.message, 'err');
  } finally {
    progressHandler = null;
    btn.disabled = false;
  }
};

// ------------------------------------------------------------ queue ---
function qLog(text, cls = '') {
  const li = document.createElement('li');
  li.textContent = text;
  li.className = cls;
  $('qLog').prepend(li);
  while ($('qLog').children.length > 200) $('qLog').lastChild.remove();
}
function renderQueue() {
  const q = S.queue;
  $('queue').hidden = !q;
  if (!q) return;
  const done = q.pos;
  $('qBar').style.width = `${(done / q.keys.length) * 100}%`;
  $('qTitle').textContent = q.pos >= q.keys.length ? 'Finished' : q.running ? 'Unfollowing…' : 'Paused';
  $('qPause').hidden = !q.running;
  $('qResume').hidden = q.running || q.pos >= q.keys.length;
  $('qStop').textContent = q.pos >= q.keys.length ? 'Close' : 'Stop';
}
const qText = (t) => { $('qText').textContent = t; };

async function waitQueue(ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!S.queue?.running) return false;
    qText(`${label} ${fmtDur(end - Date.now())}`);
    await sleep(500);
  }
  return true;
}

async function getWorkerTab() {
  if (workerTabId !== null) {
    try { await chrome.tabs.get(workerTabId); return workerTabId; } catch { workerTabId = null; }
  }
  const tab = await chrome.tabs.create({ url: 'about:blank', active: !!S.settings.showWorkerTab });
  workerTabId = tab.id;
  return workerTabId;
}

async function runQueue() {
  const q = S.queue;
  if (!q || q.running) return;
  q.running = true;
  await save('queue');
  renderQueue(); renderActionBar();
  let consecutiveErrors = 0;
  const rowsByKey = new Map(buildRows().map((r) => [r.key, r]));

  while (S.queue?.running && q.pos < q.keys.length) {
    const today = new Date().toDateString();
    if (q.day !== today) { q.day = today; q.dayCount = 0; }
    if (q.dayCount >= S.settings.dailyCap) {
      qLog(`Daily limit of ${S.settings.dailyCap} reached. Resume tomorrow.`, 'bad');
      q.running = false;
      break;
    }
    const key = q.keys[q.pos];
    const row = rowsByKey.get(key);
    if (!row || !row.url || (S.flags[key]?.status && S.flags[key].status !== 'failed')) { q.pos++; continue; }

    qText(`${q.pos + 1} of ${q.keys.length}: ${row.name}`);
    let res;
    try {
      const tabId = await getWorkerTab();
      await navigate(tabId, row.url);
      res = await run(tabId, fbUnfollowHere, [S.settings.labels]);
    } catch (err) {
      res = { status: 'error', reason: err.message };
    }
    res = res || { status: 'error', reason: 'No response from the page.' };

    if (res.status === 'stop') {
      qLog(`Stopped: ${res.reason}`, 'bad');
      q.running = false;
      break;
    }
    const flag = S.flags[key] || {};
    if (res.status === 'error') {
      flag.status = 'failed'; flag.error = res.reason; consecutiveErrors++;
      qLog(`✗ ${row.name}: ${res.reason}`, 'bad');
    } else {
      flag.status = res.status; flag.error = res.reason || ''; consecutiveErrors = 0;
      if (res.status === 'unfollowed') q.dayCount++;
      qLog(`${res.status === 'unfollowed' ? '✓' : '•'} ${row.name}${res.reason ? ` (${res.reason})` : ''}`, res.status === 'unfollowed' ? 'ok' : '');
    }
    flag.at = nowS();
    S.flags[key] = flag;
    UI.selected.delete(key);
    q.pos++;
    await save('flags', 'queue');
    invalidate();
    renderQueue(); renderStats(); renderChips(); renderTable();

    if (consecutiveErrors >= 3) {
      qLog('3 failures in a row, pausing. Check the Facebook tab (layout change, language, or a block).', 'bad');
      q.running = false;
      break;
    }
    if (q.pos >= q.keys.length) break;
    const s = S.settings;
    if (q.pos % s.batchSize === 0 && s.batchPauseMin > 0) {
      if (!(await waitQueue(s.batchPauseMin * 60000, 'Batch done, resting'))) break;
    } else {
      const ms = (s.delayMin + Math.random() * Math.max(0, s.delayMax - s.delayMin)) * 1000;
      if (!(await waitQueue(ms, 'Next in'))) break;
    }
  }
  if (S.queue) {
    S.queue.running = false;
    if (S.queue.pos >= S.queue.keys.length) {
      const ok = S.queue.keys.filter((k) => S.flags[k]?.status === 'unfollowed').length;
      qText(`Done. Unfollowed ${ok} of ${S.queue.keys.length}.`);
      if (workerTabId !== null) { chrome.tabs.remove(workerTabId).catch(() => {}); workerTabId = null; }
    } else if (!$('qText').textContent.startsWith('Paused')) {
      qText(`Paused at ${S.queue.pos} of ${S.queue.keys.length}.`);
    }
    await save('queue');
  }
  renderQueue(); renderActionBar();
}

$('unfollowBtn').onclick = async () => {
  const rows = buildRows().filter((r) => UI.selected.has(r.key) && selectable(r));
  if (!rows.length) return;
  const s = S.settings;
  const avg = (s.delayMin + s.delayMax) / 2 + 6;
  const est = rows.length * avg + Math.floor(rows.length / s.batchSize) * s.batchPauseMin * 60;
  const days = Math.ceil(rows.length / s.dailyCap);
  if (!confirm(`Unfollow ${rows.length} account${rows.length > 1 ? 's' : ''}?\n\n` +
    `Estimated time: about ${fmtDur(est * 1000)}${days > 1 ? ` over ${days} days (daily limit ${s.dailyCap})` : ''}.\n` +
    `Keep this page open. You can pause any time. Unfollows can only be undone by following again manually.`)) return;
  S.queue = { keys: rows.map((r) => r.key), pos: 0, running: false, day: S.queue?.day, dayCount: S.queue?.dayCount || 0, startedAt: nowS() };
  $('qLog').innerHTML = '';
  await save('queue');
  runQueue();
};
$('qPause').onclick = async () => { if (S.queue) { S.queue.running = false; qText('Paused.'); await save('queue'); renderQueue(); renderActionBar(); } };
$('qResume').onclick = () => runQueue();
$('qStop').onclick = async () => {
  if (S.queue?.running && !confirm('Stop and clear the rest of the queue?')) return;
  S.queue = null;
  await save('queue');
  if (workerTabId !== null) { chrome.tabs.remove(workerTabId).catch(() => {}); workerTabId = null; }
  renderQueue(); renderActionBar();
};

// --------------------------------------------------------- table events ---
$('chips').onclick = (e) => {
  const b = e.target.closest('[data-bucket]');
  if (!b) return;
  UI.bucket = b.dataset.bucket;
  renderChips(); renderTable();
};
$('search').oninput = (e) => { UI.search = e.target.value; renderTable(); };
$('statusFilter').onchange = (e) => { UI.status = e.target.value; renderChips(); renderTable(); };
$('hideFriends').onchange = (e) => { UI.hideFriends = e.target.checked; renderChips(); renderTable(); };
$('hideKept').onchange = (e) => { UI.hideKept = e.target.checked; renderChips(); renderTable(); };
document.querySelectorAll('th[data-sort]').forEach((th) => {
  th.onclick = () => {
    const k = th.dataset.sort;
    UI.sort = UI.sort.key === k ? { key: k, dir: UI.sort.dir === 'asc' ? 'desc' : 'asc' } : { key: k, dir: k === 'name' || k === 'last' ? 'asc' : 'desc' };
    renderTable();
  };
});
$('selectAll').onchange = (e) => {
  const rows = visibleRows().filter(selectable);
  for (const r of rows) e.target.checked ? UI.selected.add(r.key) : UI.selected.delete(r.key);
  renderTable();
};
$('tbody').onclick = async (e) => {
  const tr = e.target.closest('tr[data-key]');
  if (!tr) return;
  const key = tr.dataset.key;
  if (e.target.classList.contains('rowcheck')) {
    e.target.checked ? UI.selected.add(key) : UI.selected.delete(key);
    tr.classList.toggle('sel', e.target.checked);
    renderActionBar();
  } else if (e.target.classList.contains('keep-btn')) {
    const f = S.flags[key] || {};
    f.keep = !f.keep;
    S.flags[key] = f;
    if (f.keep) UI.selected.delete(key);
    await save('flags');
    invalidate();
    renderChips(); renderTable();
  }
};
$('clearSel').onclick = () => { UI.selected.clear(); renderTable(); };

// -------------------------------------------------------- drop & files ---
$('dyiFiles').onchange = (e) => { importFiles(e.target.files); e.target.value = ''; };
$('dyiFolder').onchange = (e) => { importFiles(e.target.files); e.target.value = ''; };
const drop = $('drop');
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); importFiles(e.dataTransfer.files); });

// ------------------------------------------------------------- export ---
$('exportBtn').onclick = () => {
  const rows = buildRows();
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [['Name', 'Profile link', 'Last interaction', 'Last interaction type', 'Interactions', 'Following since', 'Friend', 'Status', 'Kept'].map(cell).join(',')];
  for (const r of rows) {
    lines.push([r.name, r.url || '', r.last ? new Date(r.last * 1000).toISOString().slice(0, 10) : '', r.last ? kindLabel(r.lastKind) : '',
      r.count, r.followedAt ? new Date(r.followedAt * 1000).toISOString().slice(0, 10) : '', r.isFriend ? 'yes' : '',
      r.status || 'following', r.keep ? 'yes' : ''].map(cell).join(','));
  }
  const blob = new Blob(['﻿' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `follow-cleaner-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
};

// ----------------------------------------------------------- settings ---
const form = $('settingsForm');
$('settingsBtn').onclick = () => {
  const s = S.settings;
  for (const k of ['delayMin', 'delayMax', 'batchSize', 'batchPauseMin', 'dailyCap']) form.elements[k].value = s[k];
  for (const k of ['countFollowDate', 'includeGroupChats', 'showWorkerTab']) form.elements[k].checked = !!s[k];
  form.elements.labels.value = JSON.stringify(s.labels, null, 2);
  $('settingsDlg').showModal();
};
$('saveSettings').onclick = async (e) => {
  let labels;
  try {
    labels = JSON.parse(form.elements.labels.value);
    for (const k of Object.keys(DEFAULT_LABELS)) {
      if (!Array.isArray(labels[k])) throw new Error(`"${k}" must be a list`);
      labels[k] = labels[k].map((x) => String(x).toLowerCase().trim()).filter(Boolean);
    }
  } catch (err) {
    e.preventDefault();
    alert('Button labels are not valid: ' + err.message);
    return;
  }
  const num = (k, min) => Math.max(min, +form.elements[k].value || DEFAULT_SETTINGS[k]);
  S.settings = {
    delayMin: num('delayMin', 3), delayMax: num('delayMax', 3), batchSize: num('batchSize', 1),
    batchPauseMin: Math.max(0, +form.elements.batchPauseMin.value || 0), dailyCap: num('dailyCap', 1),
    countFollowDate: form.elements.countFollowDate.checked,
    includeGroupChats: form.elements.includeGroupChats.checked,
    showWorkerTab: form.elements.showWorkerTab.checked,
    labels,
  };
  if (S.settings.delayMax < S.settings.delayMin) S.settings.delayMax = S.settings.delayMin;
  await save('settings');
  invalidate();
  render();
};
$('resetBtn').onclick = async () => {
  if (!confirm('Delete everything this extension has stored (imported data, scanned list, unfollow history)?')) return;
  await chrome.storage.local.clear();
  location.reload();
};

// --------------------------------------------------------------- init ---
await load();
render();
renderQueue();
if (S.queue && S.queue.pos < S.queue.keys.length) qText(`Paused at ${S.queue.pos} of ${S.queue.keys.length}. Click Resume to continue.`);
