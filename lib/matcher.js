// Matches activity text ("Rahim reacted to Karim Ahmed's post.") to the
// names of accounts you follow, using a token index so 100k+ events stay fast.

const EDGE = /^[^\p{L}\p{N}\p{M}]+|[^\p{L}\p{N}\p{M}]+$/gu;

// Words that appear in Facebook's activity templates. A followed account whose
// whole name is one of these is never matched from free text (too ambiguous).
const TEMPLATE_WORDS = new Set([
  'a', 'an', 'the', 'post', 'photo', 'photos', 'video', 'videos', 'comment', 'comments', 'link', 'page',
  'status', 'album', 'reel', 'reels', 'story', 'stories', 'life', 'event', 'own', 'his', 'her', 'their',
  'your', 'you', 'on', 'to', 'in', 'with', 'from', 'news', 'feed', 'group', 'live', 'memory', 'note',
]);

export function normName(s) {
  return (s || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[’‘`´]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export function tokenize(s) {
  const out = [];
  for (let t of normName(s).split(' ')) {
    t = t.replace(EDGE, '').replace(/'s$/, '').replace(EDGE, '');
    if (t) out.push(t);
  }
  return out;
}

export function buildIndex(norms) {
  const index = new Map();
  for (const norm of norms) {
    const tokens = tokenize(norm);
    if (!tokens.length) continue;
    if (tokens.length === 1 && TEMPLATE_WORDS.has(tokens[0])) continue;
    const list = index.get(tokens[0]) || [];
    list.push({ norm, tokens });
    index.set(tokens[0], list);
  }
  for (const list of index.values()) list.sort((a, b) => b.tokens.length - a.tokens.length);
  return index;
}

// Returns the set of followed-name norms mentioned in `text`.
export function matchText(text, index, ownerTokens = []) {
  const tokens = tokenize(text);
  const hits = new Set();
  let i = 0;
  // Skip the actor ("Rahim Uddin liked ..." / "You reacted ...") at the start.
  if (ownerTokens.length && ownerTokens.every((t, j) => tokens[j] === t)) i = ownerTokens.length;
  else if (tokens[0] === 'you') i = 1;
  for (; i < tokens.length; i++) {
    const cands = index.get(tokens[i]);
    if (!cands) continue;
    for (const c of cands) {
      let ok = true;
      for (let j = 1; j < c.tokens.length; j++) if (tokens[i + j] !== c.tokens[j]) { ok = false; break; }
      if (ok) { hits.add(c.norm); i += c.tokens.length - 1; break; }
    }
  }
  return hits;
}
