// Parser for Facebook's "Download your information" export (JSON format).
// It walks the JSON loosely instead of relying on exact key names, because
// Facebook renames keys (following_v2 -> following_v3 etc.) every so often.

// Facebook writes UTF-8 text as Latin-1 escapes ("Ã\u0083Â©"). Undo that so
// Bangla and other non-English names come out right.
export function fixText(s) {
  if (typeof s !== 'string' || !/[\u0080-ÿ]/.test(s)) return s;
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c > 255) return s;
    bytes[i] = c;
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return s; }
}

export function classifyPath(path) {
  const p = path.toLowerCase().replace(/\\/g, '/');
  if (!p.endsWith('.json')) return null;
  if (/\/messages\/(inbox|archived_threads|e2ee_cutover|filtered_threads|message_requests)\/[^/]+\/message_\d+\.json$/.test(p)) return 'messages';
  if (/(who_you('|_)?ve_followed|who_you_follow|pages_you_follow|pages_you('|_)?ve_liked|pages_you_like|followed_pages|following)\.json$/.test(p)) return 'following';
  if (/(your_friends|\/friends)\.json$/.test(p)) return 'friends';
  if (/profile_information\.json$/.test(p)) return 'profile';
  if (/(comments_and_reactions|likes_and_reactions|\/comments\/|\/posts\/|your_posts|group_posts_and_comments|\/reactions)/.test(p)) return 'events';
  return null;
}

export function classifyTitle(t) {
  const s = (t || '').toLowerCase();
  if (/(reacted|liked|loved|cared|laughed|wow)/.test(s)) return 'reaction';
  if (/(commented|replied|comment)/.test(s)) return 'comment';
  if (/shared/.test(s)) return 'share';
  if (/(tagged| is with | was with |mentioned)/.test(s)) return 'tag';
  if (/(wrote on|posted on|posted to)/.test(s)) return 'post';
  return 'post';
}

function walk(node, fn, depth = 0) {
  if (depth > 40 || node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const x of node) walk(x, fn, depth + 1); return; }
  fn(node);
  for (const k in node) {
    const v = node[k];
    if (v && typeof v === 'object') walk(v, fn, depth + 1);
  }
}

export class DyiParser {
  constructor() {
    this.ownerName = null;
    this.following = new Map(); // name -> earliest timestamp (s)
    this.friends = new Map();
    this.events = new Map();    // dedupe key -> [ts, kind, text, direct, group]
    this.threads = [];          // { participants, lastTs }
    this.filesRead = 0;
  }

  addFile(path, json) {
    const kind = classifyPath(path);
    if (!kind) return;
    this.filesRead++;
    if (kind === 'profile') return this._profile(json);
    if (kind === 'following') return this._people(json, this.following);
    if (kind === 'friends') return this._people(json, this.friends);
    if (kind === 'messages') return this._messages(json);
    if (kind === 'events') return this._events(json);
  }

  _profile(json) {
    walk(json, (o) => {
      if (!this.ownerName && o.name && typeof o.name === 'object' && typeof o.name.full_name === 'string') {
        this.ownerName = fixText(o.name.full_name);
      }
    });
  }

  _people(json, map) {
    const put = (name, ts) => {
      name = fixText(name || '').trim();
      if (!name) return;
      const prev = map.get(name);
      if (prev === undefined || (ts && (!prev || ts < prev))) map.set(name, ts || prev || 0);
    };
    walk(json, (o) => {
      const ts = typeof o.timestamp === 'number' ? o.timestamp : null;
      if (typeof o.name === 'string' && ts !== null) put(o.name, ts);
      else if (ts !== null && Array.isArray(o.data)) {
        let found = false;
        for (const d of o.data) if (d && typeof d.name === 'string') { put(d.name, ts); found = true; }
        if (!found && typeof o.title === 'string' && o.data.length === 0) put(o.title, ts);
      } else if (ts !== null && typeof o.title === 'string' && !o.data) put(o.title, ts);
    });
  }

  _addEvent(ts, kind, text, direct = 0, group = 0) {
    if (!ts || !text) return;
    const key = `${ts}|${kind}|${text}`;
    if (!this.events.has(key)) this.events.set(key, [ts, kind, text, direct, group]);
  }

  _events(json) {
    walk(json, (o) => {
      const ts = typeof o.timestamp === 'number' ? o.timestamp : null;
      if (ts === null) return;
      if (typeof o.title === 'string' && o.title.trim()) {
        const title = fixText(o.title.trim());
        this._addEvent(ts, classifyTitle(title), title, 0, 0);
      }
      if (Array.isArray(o.tags)) {
        for (const t of o.tags) {
          const n = typeof t === 'string' ? t : t && t.name;
          if (n) this._addEvent(ts, 'tag', fixText(n), 1, 0);
        }
      }
    });
  }

  _messages(json) {
    if (!json || !Array.isArray(json.participants)) return;
    const participants = json.participants.map((p) => fixText(p.name || '')).filter(Boolean);
    let lastTs = 0;
    for (const m of json.messages || []) {
      const t = m.timestamp_ms || (m.timestamp ? m.timestamp * 1000 : 0);
      if (t > lastTs) lastTs = t;
    }
    if (lastTs) this.threads.push({ participants, lastTs: Math.floor(lastTs / 1000) });
  }

  finish() {
    // Work out who "you" are if profile_information.json wasn't included.
    if (!this.ownerName && this.threads.length) {
      const freq = new Map();
      for (const t of this.threads) for (const p of new Set(t.participants)) freq.set(p, (freq.get(p) || 0) + 1);
      this.ownerName = [...freq.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
    }
    if (!this.ownerName) {
      const freq = new Map();
      for (const [, , text, direct] of this.events.values()) {
        if (direct) continue;
        const m = text.match(/^(.+?)\s+(liked|reacted|commented|replied|shared|loved|wrote|posted|updated|added|was|is)\b/);
        if (m) freq.set(m[1], (freq.get(m[1]) || 0) + 1);
      }
      this.ownerName = [...freq.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
    }
    // Merge message threads, keeping only the latest message per thread.
    for (const t of this.threads) {
      const others = t.participants.filter((p) => p !== this.ownerName);
      const group = others.length > 1 ? 1 : 0;
      for (const o of others) this._addEvent(t.lastTs, 'message', o, 1, group);
    }
    return {
      ownerName: this.ownerName,
      following: Object.fromEntries(this.following),
      friends: Object.fromEntries(this.friends),
      events: [...this.events.values()],
      filesRead: this.filesRead,
    };
  }
}
