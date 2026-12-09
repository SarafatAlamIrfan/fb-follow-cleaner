// Functions injected into facebook.com tabs with chrome.scripting.executeScript.
// Each one must be fully self-contained (no outside variables), because only
// its source text is sent to the page.

// ---------------------------------------------------------------------------
// 1. Scan the "Following" list (or any list of profiles/pages in the tab).
// ---------------------------------------------------------------------------
export async function fbScrapeProfiles(opts) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const send = (m) => { try { chrome.runtime.sendMessage({ type: 'fc-progress', task: 'following', ...m }); } catch (e) {} };
  const BAD = /^(photo|photos|photo\.php|groups|events|watch|reel|reels|stories|story\.php|marketplace|gaming|hashtag|notifications|messages|settings|help|policies|privacy|bookmarks|friends|pages|ads|business|login|login\.php|recover|saved|memories|search|l\.php|share|sharer|sharer\.php|permalink\.php|media|video\.php|posts|live|fundraisers|games|jobs|weather|offers|me|home\.php|checkpoint|privacy_center|legal|terms|allactivity|composer|dialog|ajax|feeds|explore|lists|onthisday|places|pg|tv|business_help)$/i;

  if (/\/login|checkpoint/.test(location.href) || document.querySelector('input[name="pass"]')) {
    return { ok: false, error: 'You are not logged in to Facebook in this browser.' };
  }

  // The owner's own profile key, so we don't list ourselves.
  const here = new URL(location.href);
  const selfKey = here.pathname === '/profile.php'
    ? 'id:' + here.searchParams.get('id')
    : 'u:' + (here.pathname.split('/').filter(Boolean)[0] || '').toLowerCase();

  function keyFor(href) {
    let u;
    try { u = new URL(href, location.href); } catch { return null; }
    if (!/(^|\.)facebook\.com$/.test(u.hostname)) return null;
    if (u.pathname === '/profile.php') {
      const id = u.searchParams.get('id');
      if (!id || u.searchParams.get('sk')) return null;
      return { key: 'id:' + id, url: 'https://www.facebook.com/profile.php?id=' + id };
    }
    const segs = u.pathname.split('/').filter(Boolean);
    if (segs[0] === 'people' && segs.length >= 3 && /^\d+$/.test(segs[2])) {
      return { key: 'id:' + segs[2], url: 'https://www.facebook.com/profile.php?id=' + segs[2] };
    }
    if (segs.length !== 1 || u.searchParams.get('sk')) return null;
    const user = segs[0];
    if (BAD.test(user) || !/^[\p{L}\p{N}.\-_]+$/u.test(user)) return null;
    if (/^\d+$/.test(user)) return { key: 'id:' + user, url: 'https://www.facebook.com/profile.php?id=' + user };
    return { key: 'u:' + user.toLowerCase(), url: 'https://www.facebook.com/' + user };
  }

  const found = new Map();
  function collect() {
    const root = document.querySelector('[role="main"]') || document.body;
    for (const a of root.querySelectorAll('a[href]')) {
      if (a.closest('[role="navigation"],[role="banner"],[role="tablist"]')) continue;
      const k = keyFor(a.getAttribute('href'));
      if (!k || k.key === selfKey) continue;
      const text = (a.innerText || a.getAttribute('aria-label') || '').trim().split('\n')[0].trim();
      const goodName = text && text.length <= 100 && !/^\d+\s+mutual|^(follow|following|friends|message|add friend|see all)$/i.test(text);
      const prev = found.get(k.key);
      if (!prev) found.set(k.key, { ...k, name: goodName ? text : '' });
      else if (!prev.name && goodName) prev.name = text;
    }
  }

  let stable = 0;
  let last = -1;
  const maxRounds = opts.maxRounds || 800;
  for (let round = 0; round < maxRounds; round++) {
    collect();
    const named = [...found.values()].filter((x) => x.name).length;
    send({ count: named, round });
    if (named === last) {
      const loading = document.querySelector('[role="progressbar"]');
      stable = loading ? Math.max(0, stable - 1) : stable + 1;
      if (stable >= (opts.stableRounds || 8)) break;
    } else { stable = 0; last = named; }
    window.scrollTo(0, document.documentElement.scrollHeight);
    await sleep(1200 + Math.random() * 1200);
  }
  collect();
  return { ok: true, items: [...found.values()].filter((x) => x.name), page: location.href };
}

// ---------------------------------------------------------------------------
// 2. Scan the Activity Log for reactions/comments/shares with dates.
// ---------------------------------------------------------------------------
export async function fbScrapeActivity(opts) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const send = (m) => { try { chrome.runtime.sendMessage({ type: 'fc-progress', task: 'activity', ...m }); } catch (e) {} };
  if (/\/login|checkpoint/.test(location.href) || document.querySelector('input[name="pass"]')) {
    return { ok: false, error: 'You are not logged in to Facebook in this browser.' };
  }
  const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  const MON_RE = MONTHS.join('|');
  const reA = new RegExp(`^(${MON_RE})\\s+(\\d{1,2})(?:,?\\s+(\\d{4}))?$`, 'i');
  const reB = new RegExp(`^(\\d{1,2})\\s+(${MON_RE})(?:,?\\s+(\\d{4}))?$`, 'i');
  const ACT = /\b(liked|loved|reacted to|commented on|replied to|shared|wrote on|tagged|was tagged|cared about|laughed at|is with|was with|mentioned)\b/i;
  const now = new Date();
  const dayStart = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

  function parseDate(line) {
    const l = line.trim();
    if (/^today$/i.test(l)) return dayStart(now);
    if (/^yesterday$/i.test(l)) return dayStart(new Date(now.getTime() - 864e5));
    let m = l.match(reA), mon, day, year;
    if (m) { mon = MONTHS.indexOf(m[1].toLowerCase()); day = +m[2]; year = m[3] ? +m[3] : null; }
    else if ((m = l.match(reB))) { mon = MONTHS.indexOf(m[2].toLowerCase()); day = +m[1]; year = m[3] ? +m[3] : null; }
    else return null;
    if (day < 1 || day > 31) return null;
    let d = new Date(year || now.getFullYear(), mon, day);
    if (!year && d.getTime() > now.getTime()) d = new Date(now.getFullYear() - 1, mon, day);
    return d.getTime();
  }

  const events = new Map();
  let oldest = Infinity;
  function collect() {
    const root = document.querySelector('[role="main"]') || document.body;
    let current = null;
    for (const raw of root.innerText.split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      const d = parseDate(line);
      if (d !== null) { current = d; continue; }
      if (current === null || line.length > 300 || !ACT.test(line)) continue;
      const ts = Math.floor(current / 1000);
      const key = ts + '|' + line;
      if (!events.has(key)) events.set(key, { ts, text: line });
      if (current < oldest) oldest = current;
    }
  }

  let stable = 0, last = -1;
  const stopMs = opts.stopTs * 1000;
  for (let round = 0; round < (opts.maxRounds || 3000); round++) {
    collect();
    send({ count: events.size, oldest: oldest === Infinity ? null : oldest, round });
    if (oldest < stopMs) break;
    if (events.size === last) {
      const loading = document.querySelector('[role="progressbar"]');
      stable = loading ? Math.max(0, stable - 1) : stable + 1;
      if (stable >= 10) break;
    } else { stable = 0; last = events.size; }
    window.scrollTo(0, document.documentElement.scrollHeight);
    await sleep(1000 + Math.random() * 1000);
  }
  collect();
  const list = [...events.values()].filter((e) => e.ts * 1000 >= stopMs);
  return { ok: true, events: list, oldest: oldest === Infinity ? null : oldest };
}

// ---------------------------------------------------------------------------
// 3. Unfollow the profile/page open in this tab.
// ---------------------------------------------------------------------------
export async function fbUnfollowHere(labels) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const labelOf = (el) => norm(el.getAttribute('aria-label') || el.innerText || '');
  const matches = (l, list) => list.some((x) => l === x || l.startsWith(x + ' '));
  async function waitFor(fn, timeout = 10000, step = 300) {
    const t = Date.now();
    while (Date.now() - t < timeout) { const v = fn(); if (v) return v; await sleep(step); }
    return null;
  }
  const blocked = () => /temporarily blocked|can't use this feature right now|you're temporarily restricted|try again later/i
    .test(document.body ? document.body.innerText.slice(0, 20000) : '');

  if (/\/login|checkpoint/.test(location.href) || document.querySelector('input[name="pass"]')) {
    return { status: 'stop', reason: 'Logged out of Facebook or a security checkpoint appeared.' };
  }
  const main = await waitFor(() => document.querySelector('[role="main"]'), 15000);
  if (!main) return { status: 'error', reason: 'Page did not load.' };
  await sleep(800);
  if (/this content isn't available|this page isn't available|content not found/i.test(main.innerText.slice(0, 3000))) {
    return { status: 'gone', reason: 'Profile or page no longer exists.' };
  }

  // Only consider buttons in the profile header (top of the page).
  const headerButtons = () => [...main.querySelectorAll('[role="button"],button')]
    .filter((b) => visible(b) && b.getBoundingClientRect().top + window.scrollY < 900);
  const find = (list) => headerButtons().find((b) => matches(labelOf(b), list));

  const first = await waitFor(() => {
    const b = find([...labels.following, ...labels.friends, ...labels.liked]);
    if (b) return { b };
    if (find(labels.follow)) return { already: true };
    return null;
  }, 12000);
  if (!first) return { status: 'error', reason: 'Could not find the Following / Friends button.' };
  if (first.already) return { status: 'already', reason: 'You are not following this account.' };

  const isFriend = matches(labelOf(first.b), labels.friends);
  first.b.click();

  const item = await waitFor(() => {
    const els = [...document.querySelectorAll('[role="menuitem"],[role="menuitemradio"],[role="option"],[role="menu"] [role="button"],[role="dialog"] [role="button"],[role="dialog"] [role="radio"]')]
      .filter(visible);
    return els.find((el) => {
      const l = labelOf(el);
      return labels.unfollow.some((x) => l.startsWith(x)) && !labels.unfriend.some((x) => l.startsWith(x));
    });
  }, 6000);
  if (!item) {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    if (blocked()) return { status: 'stop', reason: 'Facebook says this action is temporarily blocked.' };
    return { status: 'error', reason: 'The Unfollow option did not appear in the menu.' };
  }
  item.click();
  await sleep(1500);

  // Some layouts ask for confirmation.
  const confirmBtn = [...document.querySelectorAll('[role="dialog"] [role="button"],[role="dialog"] button')]
    .filter(visible).find((b) => matches(labelOf(b), labels.confirm));
  if (confirmBtn) { confirmBtn.click(); await sleep(1500); }

  if (blocked()) return { status: 'stop', reason: 'Facebook says this action is temporarily blocked.' };
  if (isFriend) return { status: 'unfollowed', reason: 'Unfollowed (still friends).' };
  const ok = await waitFor(() => find(labels.follow), 6000);
  return ok ? { status: 'unfollowed' } : { status: 'unfollowed', reason: 'Clicked Unfollow, but could not confirm the button changed.' };
}
