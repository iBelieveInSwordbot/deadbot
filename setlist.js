// AI Set List: arrange songs into Dead-style sets using habits mined from real setlists.
// stats[id] = {n, set1, set2, enc, open1, open2, close1, close2, pos, segue, years, next:{id: share}}
// Pure: used by app.js and tested in node.

const pct = (x) => `${Math.round(x * 100)}%`;
const MAX_SUITE = 3;
const CHAIN_MIN = 0.25; // A -> B joins into one suite when B followed A in at least this share of A's shows
export const SHOW_SIZE = 18;  // real shows ran ~15-20 songs
export const SHOW_MAX = 22;   // lists up to this size stay one show

// Suites + per-unit habits. Shared by arrange() and splitShows().
function buildUnits(items, stats) {
  const S = (id) => stats[id] || null;
  const title = new Map(items.map((it) => [it.id, it.title]));

  // 1. Suites: link strong "almost always followed by" pairs (China Cat -> Rider, Estimated -> Eyes).
  const pairs = [];
  for (const a of items) for (const b of items) {
    const p = S(a.id)?.next?.[b.id] || 0;
    if (a.id !== b.id && p >= CHAIN_MIN) pairs.push([p, a.id, b.id]);
  }
  pairs.sort((x, y) => y[0] - x[0]);
  const nextOf = new Map(), prevOf = new Map(), why = new Map();
  const headOf = (id) => { while (prevOf.has(id)) id = prevOf.get(id); return id; };
  const lenFrom = (id) => { let n = 1; while (nextOf.has(id)) { id = nextOf.get(id); n++; } return n; };
  for (const [p, a, b] of pairs) {
    if (nextOf.has(a) || prevOf.has(b) || headOf(a) === b) continue;
    // Keep suites to 3 songs so one long chain can't drag Drums or the ballads to the top of a set.
    if (lenFrom(headOf(a)) + lenFrom(b) > MAX_SUITE) continue;
    nextOf.set(a, b); prevOf.set(b, a);
    why.set(b, `Followed ${title.get(a)} in ${pct(p)} of shows`);
  }
  const units = items.filter((it) => !prevOf.has(it.id)).map((it) => {
    const ids = [it.id];
    while (nextOf.has(ids.at(-1))) ids.push(nextOf.get(ids.at(-1)));
    const h = S(ids[0]), t = S(ids.at(-1));
    return {
      ids, h, t,
      d: h ? h.set2 - h.set1 : -0.01, // >0 leans second set
      enc: h ? h.enc : 0,
      // A suite sits where its songs sit on average, so Eyes > Drums lands mid-set, not at the top.
      pos: ids.reduce((a, id) => a + (S(id)?.pos ?? 0.5), 0) / ids.length,
    };
  });
  return { units, why };
}
const size = (us) => us.reduce((a, u) => a + u.ids.length, 0);

export function arrange(items, stats) {
  const { units, why } = buildUnits(items, stats);

  // 2. Encore: songs the band mostly saved for the encore (up to 2 suites).
  const total = size(units);
  const encore = units.filter((u) => u.ids.length === 1 && u.enc >= 0.3).sort((a, b) => b.enc - a.enc).slice(0, 2);
  if (!encore.length && total >= 6) {
    const best = units.filter((u) => u.ids.length === 1).sort((a, b) => b.enc - a.enc)[0];
    if (best && best.enc >= 0.08) encore.push(best);
  }
  let rest = units.filter((u) => !encore.includes(u));

  // 3. First half vs second half, balanced to roughly 45/55 like a real show.
  const set1 = rest.filter((u) => u.d <= 0), set2 = rest.filter((u) => u.d > 0);
  const target1 = Math.round(size(rest) * 0.45);
  const byD = (a, b) => a.d - b.d;
  while (size(set1) > target1 + 2 && set1.length > 1) { set1.sort(byD); set2.push(set1.pop()); }
  while (size(set2) > size(rest) - target1 + 2 && set2.length > 1) { set2.sort(byD); set1.push(set2.shift()); }

  // 4. Order each set: best opener first, best closer last, the rest by where the song usually sat.
  const order = (us, open, close) => {
    const left = us.slice().sort((a, b) => a.pos - b.pos);
    const out = { open: null, close: null, mid: left };
    const pickMax = (f) => left.reduce((best, u) => (!best || f(u) > f(best) ? u : best), null);
    const o = pickMax((u) => u.h?.[open] || 0);
    if (o && (o.h?.[open] || 0) >= 0.05) { out.open = o; left.splice(left.indexOf(o), 1); }
    const c = close && pickMax((u) => u.t?.[close] || 0);
    if (c && (c.t?.[close] || 0) >= 0.05) { out.close = c; left.splice(left.indexOf(c), 1); }
    return out;
  };

  const sets = [];
  const total1 = size(set1), total2 = size(set2);
  const three = total >= 30 && set2.length >= 4; // marathon '70-'72 style show
  const halves = [{ name: 'Set 1', units: set1, n: 1 }];
  if (three) {
    const sorted = set2.slice().sort((a, b) => a.pos - b.pos);
    const cut = Math.ceil(sorted.length / 2);
    halves.push({ name: 'Set 2', units: sorted.slice(0, cut), n: 2 }, { name: 'Set 3', units: sorted.slice(cut), n: 2, last: true });
  } else halves.push({ name: 'Set 2', units: set2, n: 2, last: true });

  for (const h of halves) {
    if (!h.units.length) continue;
    const closeKey = h.n === 1 ? 'close1' : h.last ? 'close2' : null;
    const { open, close, mid } = order(h.units, `open${h.n}`, closeKey);
    const seq = [open, ...mid, close].filter(Boolean);
    sets.push({
      name: h.name,
      songs: seq.flatMap((u) => u.ids.map((id, k) => ({
        id, segue: k < u.ids.length - 1, suiteHead: k > 0 ? u.ids[0] : null,
        reason: k > 0 ? why.get(id) : reasonFor(u, u === open ? `open${h.n}` : u === close ? closeKey : null, h),
      }))),
    });
  }
  if (encore.length) {
    sets.push({ name: 'Encore', songs: encore.flatMap((u) => u.ids.map((id) => ({ id, segue: false, reason: u.h ? `Encore in ${pct(u.enc)} of its ${u.h.n} shows` : 'Encore' }))) });
  }
  return { sets, order: sets.flatMap((s) => s.songs.map((x) => x.id)), counts: { set1: total1, set2: total2 } };
}

function reasonFor(u, role, h) {
  const s = u.h;
  if (!s) return `No setlist data, so it sits in ${h.name.toLowerCase()}`;
  const n = `${s.n} shows`;
  if (role === 'open1') return `Opened set 1 in ${pct(s.open1)} of its ${n}`;
  if (role === 'open2') return `Opened set 2 in ${pct(s.open2)} of its ${n}`;
  if (role === 'close1') return `Closed set 1 in ${pct(u.t.close1)} of its shows`;
  if (role === 'close2') return `Closed the show in ${pct(u.t.close2)} of its shows`;
  const share = h.n === 1 ? s.set1 : s.set2;
  return `${h.n === 1 ? 'First' : 'Second'}-set song in ${pct(share)} of its ${n}`;
}

// Big list -> several shows of ~15-20 songs. Scarce roles (set-2 openers, show closers, set-1
// openers, encores, Drums/Space) are dealt out first so every show gets its share; joined suites
// never split. Returns arrays of items, one per show.
export function splitShows(items, stats, size = SHOW_SIZE) {
  const n = items.length;
  if (n <= SHOW_MAX) return [items];
  const k = Math.max(Math.round(n / size), Math.ceil(n / SHOW_MAX));
  const cap = Math.ceil(n / k) + 1;
  const { units } = buildUnits(items, stats);
  const byId = new Map(items.map((it) => [it.id, it]));
  const isDrums = (u) => u.ids.some((id) => /^(drums|space)\b/i.test(byId.get(id).title));
  const ROLES = ['open2', 'close2', 'open1', 'close1'];
  for (const u of units) {
    const r = ROLES.map((role) => [role, (role.startsWith('close') ? u.t : u.h)?.[role] || 0]).sort((a, b) => b[1] - a[1])[0];
    if (isDrums(u)) u.role = 'drums';
    else if (u.ids.length === 1 && u.enc >= 0.3) u.role = 'enc', u.strength = u.enc;
    else if (r[1] >= 0.2) u.role = r[0], u.strength = r[1];
    else u.role = u.d > 0 ? 'set2' : 'set1', u.strength = Math.abs(u.d);
  }
  const shows = Array.from({ length: k }, () => ({ units: [], n: 0, roles: {}, half: { set1: 0, set2: 0 } }));
  const ORDER = ['open2', 'close2', 'open1', 'close1', 'enc', 'drums', 'set2', 'set1'];
  const sorted = units.slice().sort((a, b) => ORDER.indexOf(a.role) - ORDER.indexOf(b.role) || (b.strength || 0) - (a.strength || 0) || b.ids.length - a.ids.length);
  for (const u of sorted) {
    const half = u.d > 0 ? 'set2' : 'set1';
    const open = shows.filter((s) => s.n + u.ids.length <= cap);
    const pool = open.length ? open : shows;
    const key = (s) => (u.role === 'set1' || u.role === 'set2') ? [s.half[half], s.n] : [s.roles[u.role] || 0, s.n];
    const best = pool.reduce((b, s) => { const [x1, x2] = key(s), [y1, y2] = key(b); return x1 < y1 || (x1 === y1 && x2 < y2) ? s : b; });
    best.units.push(u); best.n += u.ids.length;
    best.roles[u.role] = (best.roles[u.role] || 0) + 1;
    best.half[half] += u.ids.length;
  }
  // Keep the person's own order inside each show (arrange() reorders anyway), drop empty shows.
  const pos = new Map(items.map((it, i) => [it.id, i]));
  return shows.filter((s) => s.n).map((s) => s.units.flatMap((u) => u.ids).sort((a, b) => pos.get(a) - pos.get(b)).map((id) => byId.get(id)));
}

// No song twice in a show or a run of shows. Catalog entries overlap ("Scarlet Begonias" and
// "Scarlet Begonias -> Fire On The Mountain"), so compare the individual songs inside each title.
// Checked songs beat unchecked ones, then bigger combos win (they carry the real segue);
// a covered entry is dropped with the reason.
const partKey = (p) => p.toLowerCase().replace(/&/g, 'and').replace(/^saint /, 'st ').replace(/[^a-z0-9]+/g, ' ').replace(/^the /, '').trim();
export const songParts = (title) => title.split(/\s*-+>\s*|\s+>\s+/).map(partKey).filter(Boolean);
export function dedupeSongs(items) {
  const ranked = items.map((it, i) => ({ it, i, parts: songParts(it.title) }))
    .sort((a, b) => (b.it.on !== false) - (a.it.on !== false) || b.parts.length - a.parts.length || a.i - b.i); // checked songs first
  const taken = new Map(); // part -> item that plays it
  const keep = new Set(), dropped = [];
  for (const r of ranked) {
    const clash = r.parts.map((p) => taken.get(p)).find(Boolean);
    if (clash) { dropped.push({ item: r.it, coveredBy: clash }); continue; }
    keep.add(r.it);
    for (const p of r.parts) taken.set(p, r.it);
  }
  return { keep: items.filter((it) => keep.has(it)), dropped };
}
