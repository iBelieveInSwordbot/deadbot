// DeadBot client. State lives in localStorage; version research comes from /api/versions/:id.
import { arrange, splitShows, dedupeSongs } from './setlist.js';
import * as api from './api.js';
const KEY = 'deadbot.list.v1';
const SORT_KEY = 'deadbot.sort.v1';
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  for (const k of kids) if (k != null) n.append(k);
  return n;
};

let catalog = [];
let list = load();               // [{id, title, v (0-2), on}] in MANUAL order (other sorts never reorder it)
let sortMode = localStorage.getItem(SORT_KEY) || 'manual'; // manual | name | date | votes | ai
let setStats = null;             // {songs: {id: habits}} for the AI Set List
let viewOrder = [];              // ids in on-screen order; playback follows it
let suiteHeadOf = new Map();     // AI mode: joined song id -> id of the song that leads its suite
const showTracks = new Map();    // `${identifier}:${songId}` -> tracks[] | null | 'loading'
const info = new Map();          // id -> {versions} | {loading} | {error}
let library = [];                // saved shows (server, shared): [{id, name, batch, savedAt, sets:[{name, songs:[item]}]}]
let ctx = null;                  // null = my song list; otherwise the saved show being viewed
let shows = [];                  // AI mode: my list split into shows of ~15-20 songs
let skipped = [];                // AI mode: [{item, coveredBy}] songs left out because a combo already plays them
let saveState = { busy: false, msg: '' }; // survives re-renders while versions stream in
let showIdx = Number(localStorage.getItem('deadbot.showIdx')) || 0;
const items = () => (ctx ? ctx.sets.flatMap((st) => st.songs) : list);
const findItem = (id) => items().find((x) => x.id === id);
const aiView = () => !!ctx || sortMode === 'ai';
const now = { id: null, part: 0 }; // what the <audio> is playing
const audio = $('audio');

function load() { try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch { return []; } }
let saveTimer = null;
function persist() {
  if (!ctx) return localStorage.setItem(KEY, JSON.stringify(list));
  const show = ctx;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => putShow(show), 400);
}
async function putShow(show) {
  try { await api.putShow(show); } catch (e) { throw new Error(`save failed (${e.message})`); }
}

const fmtDate = (iso) => new Date(iso + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const fmtTime = (s) => (!isFinite(s) ? '0:00' : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`);
const shortDate = (iso) => { const [y, m, d] = iso.split('-'); return `${+m}/${+d}/${y.slice(2)}`; };

async function fetchVersions(id) {
  if (info.has(id) && !info.get(id).error) return;
  info.set(id, { loading: true });
  render();
  try {
    const d = await api.getVersions(id);
    info.set(id, { versions: d.versions });
  } catch (e) {
    info.set(id, { error: String(e.message || e) });
  }
  render();
}

// ---------- playlist ----------
const identOf = (v) => v?.showUrl?.split('/details/')[1] || null;

// AI mode: every song in a joined suite (China Cat > Rider) plays from ONE recording where the band
// really played them together. Candidates in order: the lead song's picked version, its other fan
// favorites, then the joined songs' own favorites. The first recording holding every song wins.
const suiteMembers = (headId) => [headId, ...[...suiteHeadOf].filter(([, h]) => h === headId).map(([id]) => id)];
function tracksIn(ident, ids) {
  const k = `${ident}:${ids.join(',')}`;
  if (!showTracks.has(k)) {
    showTracks.set(k, 'loading');
    api.getShowTracks(ident, ids).then((tr) => showTracks.set(k, tr || null))
      .catch(() => showTracks.set(k, null)).finally(render);
  }
  return showTracks.get(k);
}
function suiteShow(headId) {
  const ids = suiteMembers(headId);
  const members = ids.map(findItem);
  if (members.some((it) => !it || !info.get(it.id)?.versions)) return { loading: true };
  const cands = [];
  for (const it of members) {
    const vs = info.get(it.id).versions;
    for (const k of [it.v, ...vs.keys()]) if (vs[k] && !cands.some((c) => c.v === vs[k])) cands.push({ v: vs[k], owner: it, rank: k });
  }
  // Best: songs sit back to back on the tape (a real segue). Next best: same show, not adjacent.
  const adjacent = (tr) => ids.every((id, i) => i === 0 || tr[id][0].index === tr[ids[i - 1]].at(-1).index + 1);
  let fallback = null;
  for (const c of cands) {
    const ident = identOf(c.v);
    if (!ident) continue;
    const tr = tracksIn(ident, ids);
    if (tr === 'loading') return { loading: true };
    if (!tr || !ids.every((id) => tr[id])) continue;
    const hit = { base: c.v, owner: c.owner, rank: c.rank, tracks: tr, ids };
    if (adjacent(tr)) return hit;
    fallback ||= hit;
  }
  return fallback || { none: true };
}
function sameShow(item) {
  if (!aiView()) return null;
  const headId = suiteHeadOf.get(item.id) || ([...suiteHeadOf.values()].includes(item.id) ? item.id : null);
  if (!headId) return null;
  const head = findItem(headId);
  const ss = suiteShow(headId);
  if (!ss.base) return { head, ...ss };
  const partners = ss.ids.filter((id) => id !== item.id).map((id) => findItem(id)?.title).join(' & ');
  const own = ss.owner === item;
  return { head, v: { base: ss.base, ...ss.base, tracks: ss.tracks[item.id], own, sameAs: partners, votes: own ? ss.base.votes : null,
    note: own ? ss.base.note : '', headyUrl: own ? ss.base.headyUrl : null } };
}
// The version that actually plays for this row.
function effVersion(item) {
  const ss = sameShow(item);
  if (ss?.v) return ss.v;
  return verOf(item);
}

const sortTitle = (t) => t.replace(/^the /i, '');
// The picked version; vDate pins it to a show date so saved shows survive weekly re-ranking.
const verOf = (it) => {
  const vs = info.get(it.id)?.versions || [];
  const j = it.vDate ? vs.findIndex((x) => x.date === it.vDate) : -1;
  return vs[j >= 0 ? j : Math.min(it.v, vs.length - 1)];
};
const pickedIdx = (it) => { const vs = info.get(it.id)?.versions || []; return vs.indexOf(verOf(it)); };

// On-screen order. Returns [{item, head?, reason?, segue?}].
function view() {
  const rows = list.map((item) => ({ item }));
  if (sortMode === 'name') rows.sort((a, b) => sortTitle(a.item.title).localeCompare(sortTitle(b.item.title)));
  if (sortMode === 'date') rows.sort((a, b) => (verOf(a.item)?.date || '9999').localeCompare(verOf(b.item)?.date || '9999'));
  if (sortMode === 'votes') rows.sort((a, b) => (verOf(b.item)?.votes ?? -1) - (verOf(a.item)?.votes ?? -1));
  if (ctx) {
    suiteHeadOf = new Map(items().filter((x) => x.suiteHead).map((x) => [x.id, x.suiteHead]));
    return ctx.sets.flatMap((st) => st.songs.map((x, k) => ({ item: x, head: k === 0 ? st.name : null, reason: x.reason, segue: x.segue })));
  }
  if (sortMode === 'ai') {
    if (!setStats) return rows;
    const byId = new Map(list.map((it) => [it.id, it]));
    const { keep, dropped } = dedupeSongs(list);
    skipped = dropped;
    shows = splitShows(keep.map((it) => ({ id: it.id, title: it.title })), setStats.songs).map((sh) => arrange(sh, setStats.songs));
    showIdx = Math.min(showIdx, shows.length - 1);
    const r = shows[showIdx];
    suiteHeadOf = new Map(r.sets.flatMap((s) => s.songs.filter((x) => x.suiteHead).map((x) => [x.id, x.suiteHead])));
    return r.sets.flatMap((s) => s.songs.map((x, k) => ({ item: byId.get(x.id), head: k === 0 ? s.name : null, reason: x.reason, segue: x.segue })));
  }
  return rows;
}

async function setSort(mode) {
  sortMode = mode;
  localStorage.setItem(SORT_KEY, mode);
  if (mode === 'ai' && !setStats) {
    render();
    $('sortNote').textContent = 'Studying 1,400 real Dead setlists…';
    try { setStats = await api.getSetStats(); }
    catch (e) { $('sortNote').textContent = `Couldn't load setlist data (${e.message}).`; return; }
  }
  render();
}

function render() {
  $('count').textContent = `${list.length} song${list.length === 1 ? '' : 's'}`;
  $('libBtn').textContent = `📚 Library${library.length ? ` (${library.length})` : ''}`;
  $('empty').hidden = !!ctx || list.length > 0;
  $('sortbar').hidden = !!ctx || list.length < 2;
  $('savedbar').hidden = !ctx;
  if (ctx) {
    $('savedName').textContent = ctx.name;
    $('savedSub').textContent = `${ctx.batch ? `${ctx.batch} · ` : ''}${items().length} songs · saved ${new Date(ctx.savedAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`;
  }
  for (const b of document.querySelectorAll('#sortbar [data-sort]')) b.classList.toggle('on', b.dataset.sort === sortMode);
  $('sortNote').textContent = {
    manual: 'Your own order. Move songs from their ⓘ menu.',
    name: 'A to Z. Your own order is saved; switch back to Manual anytime.',
    date: 'Oldest show first, using the version you picked.',
    votes: 'Most fan votes first, using the version you picked.',
    ai: setStats ? `Sets, openers and segues learned from ${setStats.shows.toLocaleString()} real Dead setlists. Tap ⓘ on a song to see why it's there.` : 'Loading…',
  }[sortMode];
  const rows = view();
  viewOrder = rows.map((r) => r.item.id);
  renderShowTabs();
  const ol = $('list');
  ol.classList.toggle('manual', sortMode === 'manual');
  viewExtra.clear();
  for (const r of rows) viewExtra.set(r.item.id, { reason: r.reason, segue: r.segue });
  if (infoState && $('info').open) renderInfo();
  ol.replaceChildren(...rows.flatMap((r, i) => [
    r.head ? el('li', { className: 'sethead', textContent: r.head }) : null,
    row(r.item, i, r),
  ].filter(Boolean)));
  updatePlayer();
}

// Total length of a version ("11:35" + "15:12" -> "26:47").
function duration(v) {
  if (!v?.tracks?.length) return '';
  let sec = 0;
  for (const t of v.tracks) {
    const p = String(t.length || '').split(':').map(Number);
    if (!p.length || p.some(isNaN)) return '';
    sec += p.reduce((a, x) => a * 60 + x, 0);
  }
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), x = Math.round(sec % 60);
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`;
}
const venueShort = (venue) => String(venue || '').replace(/\s+/g, ' ').trim();

// Playlist row: number (or ▶/equalizer), title, venue · date, length, ⓘ. Tap the row to play.
function row(item, i, extra = {}) {
  const st = info.get(item.id) || { loading: true };
  const ss = sameShow(item);
  const v = effVersion(item);
  const playing = now.id === item.id;
  const li = el('li', { className: `row${item.on ? '' : ' off'}${playing ? ' playing' : ''}${v ? '' : ' nov'}` });
  li.tabIndex = 0;
  li.setAttribute('role', 'button');
  li.setAttribute('aria-label', `Play ${item.title}`);

  const num = el('div', { className: 'num' },
    el('span', { className: 'n', textContent: String(i + 1) }),
    el('span', { className: 'pl', textContent: playing && !audio.paused ? '❚❚' : '▶' }),
    playing && !audio.paused ? el('span', { className: 'eq' }, el('i'), el('i'), el('i')) : null);

  let sub;
  if (ss?.loading && !st.loading) sub = 'Finding a show where these were played together…';
  else if (st.loading && !v) sub = 'Finding the best versions…';
  else if (st.error) sub = 'Couldn’t look this one up · tap ⓘ to retry';
  else if (!v) sub = 'No playable version found';
  else sub = `${fmtDate(v.date)} · ${venueShort(v.venue)}`; // date first: Deadheads know shows by date, and it never gets cut off

  const title = el('div', { className: 'title' }, item.title,
    extra.segue ? el('span', { className: 'segue', textContent: ' →', title: 'Flows straight into the next song' }) : null);
  const body = el('div', { className: 'body' }, title,
    el('div', { className: 'sub' }, ss?.v ? el('span', { className: 'link-ic', textContent: '🔗 ', title: `Same show as ${ss.v.sameAs}` }) : null, sub));

  const infoBtn = el('button', { className: 'infobtn', textContent: 'ⓘ', title: 'Details, versions and options' });
  infoBtn.setAttribute('aria-label', `Details for ${item.title}`);
  infoBtn.onclick = (e) => { e.stopPropagation(); openInfo(item.id, extra); };

  li.append(num, body, el('div', { className: 'dur', textContent: duration(v) }), infoBtn);
  const play = () => { if (!v) return openInfo(item.id, extra); if (playing) toggle(); else start(item.id); };
  li.onclick = play;
  li.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); play(); } };
  return li;
}

// ---------- info sheet: everything that used to clutter the row ----------
let infoState = null; // {id, extra}
function openInfo(id, extra = {}) {
  infoState = { id, extra };
  renderInfo();
  if (!$('info').open) $('info').showModal();
}
function renderInfo() {
  const item = infoState && findItem(infoState.id);
  if (!item) { if ($('info').open) $('info').close(); return; }
  const extra = viewExtra.get(item.id) || infoState.extra || {};
  const st = info.get(item.id) || { loading: true };
  const vs = st.versions || [];
  const ss = sameShow(item);
  const v = effVersion(item);
  const box = $('infoBody');
  const sec = (label, ...kids) => el('section', {}, el('h4', { textContent: label }), ...kids);

  const head = el('div', { className: 'ihead' },
    el('h3', { textContent: item.title }),
    v ? el('div', { className: 'muted', textContent: `${fmtDate(v.date)} · ${venueShort(v.venue)}${duration(v) ? ` · ${duration(v)}` : ''}` }) : null);

  const parts = [head];
  if (extra.reason) parts.push(el('div', { className: 'ireason', textContent: `✨ ${extra.reason}` }));

  // Versions
  if (st.error) {
    const retry = el('button', { textContent: 'Retry' });
    retry.onclick = () => fetchVersions(item.id);
    parts.push(sec('Versions', el('p', { className: 'err', textContent: `Couldn’t look this one up (${st.error}).` }), retry));
  } else if (st.loading) parts.push(sec('Versions', el('p', { className: 'muted', textContent: 'Finding the best versions…' })));
  else if (ss?.v && !ss.v.own) {
    parts.push(sec('Version', el('p', { className: 'paired', textContent: `🔗 Plays from the same show as ${ss.v.sameAs}, where they were played back to back. Change ${ss.v.sameAs}'s version to change this one.` })));
  } else if (vs.length) {
    const list = el('div', { className: 'ivers' });
    vs.forEach((x, k) => {
      const on = ss?.v?.own ? x === ss.v.base : k === pickedIdx(item);
      const b = el('button', { className: `iver${on ? ' on' : ''}` },
        el('span', { className: 'rk', textContent: `#${k + 1}` }),
        el('span', { className: 'iv' }, el('strong', { textContent: fmtDate(x.date) }), el('small', { textContent: venueShort(x.venue) })),
        el('span', { className: 'vt', textContent: `${x.votes} votes` }));
      b.onclick = () => {
        item.v = k; item.vDate = x.date; persist();
        const linked = now.id && aiView() && (suiteHeadOf.get(now.id) === item.id || suiteHeadOf.get(item.id) === now.id || (suiteHeadOf.get(item.id) && suiteHeadOf.get(item.id) === suiteHeadOf.get(now.id)));
        if (now.id === item.id || linked) start(now.id); else render();
      };
      list.append(b);
    });
    parts.push(sec('Fan-favorite versions', list));
  }

  // This recording
  if (v) {
    parts.push(sec('This recording',
      el('div', { className: 'itags' }, el('span', { className: 'tag', textContent: v.source }),
        v.votes != null && !(v.sameAs && !v.own) ? el('span', { className: 'votes', textContent: `${v.votes} fan votes` }) : null),
      v.sameAs ? el('p', { className: 'paired', textContent: `🔗 Played together with ${v.sameAs} at this show` }) : null,
      ss?.none ? el('p', { className: 'note', textContent: 'None of the fan favorites have these songs back to back, so each plays its own show.' }) : null,
      v.note ? el('p', { className: 'note', textContent: `“${v.note}”` }) : null,
      el('div', { className: 'ilinks' },
        ...v.tracks.map((t) => el('a', { href: t.url, target: '_blank', rel: 'noopener', textContent: `♪ ${t.title}${t.length ? ` (${t.length})` : ''}` })),
        el('a', { href: v.showUrl, target: '_blank', rel: 'noopener', textContent: 'Full show on archive.org ↗' }),
        v.headyUrl ? el('a', { href: v.headyUrl, target: '_blank', rel: 'noopener', textContent: 'Fan comments on HeadyVersion ↗' }) : null)));
  }

  // Options
  const inc = el('label', { className: 'itoggle' }, el('input', { type: 'checkbox', checked: item.on }), ' Include in playback');
  inc.firstChild.onchange = (e) => { item.on = e.target.checked; persist(); render(); };
  const opts = [inc];
  if (!ctx && sortMode === 'manual') {
    const mi = list.indexOf(item);
    const up = el('button', { textContent: '↑ Move up', disabled: mi <= 0 });
    const dn = el('button', { textContent: '↓ Move down', disabled: mi < 0 || mi >= list.length - 1 });
    up.onclick = () => { [list[mi], list[mi - 1]] = [list[mi - 1], list[mi]]; persist(); render(); };
    dn.onclick = () => { [list[mi], list[mi + 1]] = [list[mi + 1], list[mi]]; persist(); render(); };
    opts.push(el('div', { className: 'irow' }, up, dn));
  }
  const del = el('button', { className: 'danger', textContent: ctx ? 'Remove from this saved show' : 'Remove from playlist' });
  del.onclick = () => {
    if (now.id === item.id) { const nx = neighbor(1); stop(); if (nx && nx !== item.id) start(nx); }
    if (ctx) for (const s2 of ctx.sets) s2.songs = s2.songs.filter((x) => x !== item);
    else list = list.filter((x) => x !== item);
    persist(); $('info').close(); render();
  };
  opts.push(del);
  parts.push(sec('Options', ...opts));
  box.replaceChildren(...parts);
  for (const b of box.querySelectorAll('button')) b.type = 'button'; // don't submit (close) the dialog form
}
const viewExtra = new Map(); // id -> {reason, segue} from the current view, so the sheet stays current

// ---------- player ----------
const playable = (it) => it.on && !!effVersion(it);
const curVersion = (id) => { const it = findItem(id); return it && effVersion(it); };
function neighbor(dir) {
  const order = viewOrder.map(findItem).filter(Boolean);
  const n = order.length;
  const i = order.findIndex((x) => x.id === now.id);
  for (let k = 1; k <= n; k++) {
    const j = i < 0 ? (dir > 0 ? k - 1 : n - k) : i + dir * k;
    if (j < 0 || j >= n) return null; // no wrap: playlist ends at the last song
    if (playable(order[j])) return order[j].id;
  }
  return null;
}
// iPhones only let a web page keep playing while locked if the next track starts straight from the
// 'ended' event, with no waiting. So: swap the src and call play() first (render afterwards), use the
// already-resolved archive.org file address when we have it, and register with the lock screen.
const resolved = new Map(); // archive.org/download URL -> final datanode URL (skips a redirect at song change)
let blocked = false;        // the phone refused to start a track in the background
function start(id, part = 0) {
  const v = curVersion(id);
  if (!v) return;
  now.id = id; now.part = part;
  const url = v.tracks[part].url;
  audio.src = resolved.get(url) || url;
  const p = audio.play();
  if (p) p.then(() => { blocked = false; }).catch((e) => { if (e.name === 'NotAllowedError') { blocked = true; updatePlayer(); } });
  updateMediaSession();
  render();
}
// The URL that will play after the current one (next part of a combo, or the next song).
function upcomingUrl() {
  const v = now.id && curVersion(now.id);
  if (!v) return null;
  if (now.part + 1 < v.tracks.length) return v.tracks[now.part + 1].url;
  const nx = neighbor(1);
  return nx ? curVersion(nx)?.tracks[0]?.url : null;
}
function prefetchNext() {
  const url = upcomingUrl();
  if (!url || resolved.has(url)) return;
  resolved.set(url, url);
  fetch(url, { method: 'HEAD' }).then((r) => { if (r.ok && r.url) resolved.set(url, r.url); }).catch(() => {});
}

// ---------- lock screen / Control Center ----------
const ms = 'mediaSession' in navigator ? navigator.mediaSession : null;
let msKey = '';
function updateMediaSession() {
  if (!ms) return;
  const it = now.id && findItem(now.id);
  const v = it && curVersion(now.id);
  ms.playbackState = !it ? 'none' : audio.paused ? 'paused' : 'playing';
  const key = it && v ? `${it.id}:${now.part}:${v.date}` : '';
  if (key === msKey) return;
  msKey = key;
  if (!key) { ms.metadata = null; return; }
  const part = v.tracks.length > 1 ? ` (${v.tracks[now.part].title.replace(/[\s>-]+$/, '')})` : '';
  const art = (f, size) => ({ src: new URL(f, location.href).href, sizes: size, type: 'image/png' });
  ms.metadata = new MediaMetadata({ title: it.title + part, artist: 'Grateful Dead', album: `${fmtDate(v.date)} · ${v.venue}`,
    artwork: [art('icon-192.png', '192x192'), art('icon-512.png', '512x512')] });
}
if (ms) {
  const on = (action, fn) => { try { ms.setActionHandler(action, fn); } catch {} };
  on('play', () => { if (now.id) audio.play().catch(() => {}); else toggle(); });
  on('pause', () => audio.pause());
  on('nexttrack', () => advanceSong());
  on('previoustrack', () => $('prev').click());
  on('seekto', (d) => { if (isFinite(d.seekTime)) audio.currentTime = d.seekTime; });
  on('seekbackward', (d) => { audio.currentTime = Math.max(0, audio.currentTime - (d.seekOffset || 15)); });
  on('seekforward', (d) => { audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + (d.seekOffset || 15)); });
}
let posAt = 0;
function updatePosition() {
  if (!ms?.setPositionState || !isFinite(audio.duration) || audio.duration <= 0) return;
  if (Date.now() - posAt < 2000) return;
  posAt = Date.now();
  try { ms.setPositionState({ duration: audio.duration, playbackRate: audio.playbackRate || 1, position: Math.min(audio.currentTime, audio.duration) }); } catch {}
}
// Next song (skipping the rest of a combo), used by the lock-screen Next button.
function advanceSong() { const nx = neighbor(1); if (nx) start(nx); }
function stop() { audio.pause(); audio.removeAttribute('src'); audio.load(); now.id = null; now.part = 0; render(); }
function toggle() {
  if (!now.id) { const first = neighbor(1); if (first) start(first); return; }
  if (audio.paused) audio.play().catch(() => {}); else audio.pause();
}
function advance() {
  const v = now.id && curVersion(now.id);
  if (v && now.part + 1 < v.tracks.length) return start(now.id, now.part + 1); // e.g. Scarlet -> Fire
  const nx = neighbor(1);
  if (nx) start(nx); else stop();
}

function updatePlayer() {
  const v = now.id && curVersion(now.id);
  const it = now.id && findItem(now.id);
  $('npTitle').textContent = it ? it.title : 'Nothing playing';
  $('npSub').textContent = v ? `${fmtDate(v.date)} · ${v.venue} · ${v.sameAs ? `with ${v.sameAs}, same show` : `version #${pickedIdx(it) + 1}`}${v.tracks.length > 1 ? ` · part ${now.part + 1}/${v.tracks.length}: ${v.tracks[now.part].title}` : ''}` : (ctx ? 'Press play to hear this show' : list.length ? 'Press play to start your playlist' : 'Add songs and press play');
  $('play').textContent = audio.paused || !now.id ? '▶' : '❚❚';
  $('play').setAttribute('aria-label', audio.paused ? 'Play' : 'Pause');
  $('player').classList.toggle('active', !!now.id);
  if (blocked && audio.paused && now.id) $('npSub').textContent = 'Your phone paused DeadBot between songs. Press play (or Next on the lock screen) to continue.';
  updateMediaSession();
}

audio.addEventListener('ended', advance);
audio.addEventListener('error', () => { if (now.id && audio.getAttribute('src')) { $('npSub').textContent = 'Track failed to load, skipping…'; setTimeout(advance, 1200); } });
for (const ev of ['play', 'pause']) audio.addEventListener(ev, render);
audio.addEventListener('playing', () => { blocked = false; prefetchNext(); });
audio.addEventListener('timeupdate', () => {
  $('cur').textContent = fmtTime(audio.currentTime);
  $('dur').textContent = fmtTime(audio.duration);
  updatePosition();
  if (!seeking) $('bar').value = audio.duration ? Math.round((audio.currentTime / audio.duration) * 1000) : 0;
});
let seeking = false;
$('bar').addEventListener('input', () => { seeking = true; });
$('bar').addEventListener('change', () => { if (audio.duration) audio.currentTime = ($('bar').value / 1000) * audio.duration; seeking = false; });
$('play').onclick = toggle;
$('next').onclick = advanceSong;
$('prev').onclick = () => {
  if (audio.currentTime > 5) { audio.currentTime = 0; return; }
  const pv = neighbor(-1); if (pv) start(pv);
};
document.addEventListener('keydown', (e) => {
  if ($('picker').open || e.target.matches('input, button')) return;
  if (e.code === 'Space') { e.preventDefault(); toggle(); }
  if (e.shiftKey && e.code === 'ArrowRight') $('next').click();
  if (e.shiftKey && e.code === 'ArrowLeft') $('prev').click();
});

// ---------- shows + library ----------
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const openerCloser = (sets) => { const a = sets.flatMap((st) => st.songs); return a.length ? `${a[0].title} … ${a.at(-1).title}` : ''; };

function renderShowTabs() {
  const box = $('showtabs');
  const on = !ctx && sortMode === 'ai' && setStats && list.length > 1;
  box.hidden = !on;
  if (!on) return;
  const tabs = shows.length > 1 ? shows.map((sh, i) => {
    const b = el('button', { className: i === showIdx ? 'on' : '', textContent: `Show ${i + 1}`, title: `${sh.order.length} songs` },
      el('small', { textContent: ` · ${sh.order.length}` }));
    b.onclick = () => { saveState.msg = ''; showIdx = i; localStorage.setItem('deadbot.showIdx', i); window.scrollTo({ top: 0 }); render(); };
    return b;
  }) : [];
  const saveOne = el('button', { className: 'save', disabled: saveState.busy, textContent: shows.length > 1 ? `💾 Save show ${showIdx + 1}` : '💾 Save show' });
  saveOne.onclick = () => saveShows([showIdx]);
  const saveAll = shows.length > 1 ? el('button', { className: 'save', disabled: saveState.busy, textContent: `Save all ${shows.length}` }) : null;
  if (saveAll) saveAll.onclick = () => saveShows(shows.map((_, i) => i));
  const played = shows.reduce((a, sh) => a + sh.order.length, 0);
  const summary = [
    shows.length > 1 ? `${played} songs → ${shows.length} shows of ~15–20` : null,
    skipped.length ? `${skipped.length} not repeated` : null,
  ].filter(Boolean).join(' · ');
  const more = skipped.length ? el('details', { className: 'skipnote' }, el('summary', { textContent: summary }),
    el('ul', {}, ...skipped.map((d) => el('li', { textContent: `${d.item.title}: already in ${d.coveredBy.title}` })))) : summary ? el('div', { className: 'tabnote', textContent: summary }) : null;
  box.replaceChildren(
    el('div', { className: 'tabs' }, ...tabs),
    el('div', { className: 'saves' }, saveOne, saveAll, more, el('span', { className: 'savemsg', textContent: saveState.msg })));
}

async function saveShows(idxs) {
  if (saveState.busy) return;
  saveState = { busy: true, msg: 'Saving…' };
  render();
  const byId = new Map(list.map((it) => [it.id, it]));
  const when = new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  const batch = idxs.length > 1 ? `Run of ${idxs.length} shows · saved ${when}` : `Saved ${when}`;
  const saved = idxs.map((i) => {
    const sets = shows[i].sets.map((st) => ({ name: st.name, songs: st.songs.map((x) => {
      const it = byId.get(x.id);
      return { id: x.id, title: it.title, v: it.v, vDate: verOf(it)?.date || null, on: it.on, segue: x.segue, reason: x.reason, suiteHead: x.suiteHead || null };
    }) }));
    return { id: uid(), name: shows.length > 1 ? `Night ${i + 1}: ${sets[0]?.songs[0]?.title || ''}` : `Show: ${sets[0]?.songs[0]?.title || ''}`, batch, savedAt: new Date().toISOString(), sets };
  });
  try {
    await Promise.all(saved.map(putShow));
    library.push(...saved);
    saveState = { busy: false, msg: `Saved ${saved.length} show${saved.length > 1 ? 's' : ''} to the library ✓` };
  } catch (e) { saveState = { busy: false, msg: `Couldn't save: ${e.message}` }; }
  render();
}

async function loadLibrary() {
  try { library = await api.listShows(); } catch { library = []; }
  render();
}

function renderLibrary() {
  const ul = $('libList');
  if (!library.length) { ul.replaceChildren(el('li', { className: 'muted libempty', textContent: 'No saved shows yet. Switch to ✨ AI Set List and press 💾 Save.' })); return; }
  const sorted = library.slice().sort((a, b) => b.savedAt.localeCompare(a.savedAt) || a.name.localeCompare(b.name, 'en', { numeric: true }));
  let lastBatch = null;
  ul.replaceChildren(...sorted.flatMap((sh) => {
    const head = sh.batch !== lastBatch ? el('li', { className: 'libbatch', textContent: sh.batch || 'Saved shows' }) : null;
    lastBatch = sh.batch;
    const n = sh.sets.reduce((a, st) => a + st.songs.length, 0);
    const open = el('button', { type: 'button', className: 'primary', textContent: 'Open' });
    open.onclick = () => openSaved(sh.id);
    const ren = el('button', { type: 'button', textContent: 'Rename' });
    ren.onclick = () => renameShow(sh);
    const del = el('button', { type: 'button', className: 'danger', textContent: 'Delete' });
    del.onclick = async () => {
      if (!confirm(`Delete "${sh.name}" from the library?`)) return;
      await api.deleteShow(sh.id);
      library = library.filter((x) => x !== sh);
      if (ctx?.id === sh.id) closeSaved();
      renderLibrary(); render();
    };
    return [head, el('li', { className: 'libitem' },
      el('div', { className: 'libtext' }, el('strong', { textContent: sh.name }),
        el('small', { textContent: `${n} songs · ${sh.sets.map((st) => st.name).join(' / ')} · ${openerCloser(sh.sets)}` })),
      el('div', { className: 'libbtns' }, open, ren, del))].filter(Boolean);
  }));
}

async function renameShow(sh) {
  const name = prompt('Name this show', sh.name);
  if (!name || !name.trim()) return;
  sh.name = name.trim().slice(0, 120);
  await putShow(sh);
  renderLibrary(); render();
}

function openSaved(id) {
  const sh = library.find((x) => x.id === id);
  if (!sh) return;
  if (now.id) stop();
  ctx = sh;
  $('library').close();
  for (const it of items()) fetchVersions(it.id);
  window.scrollTo({ top: 0 });
  render();
}
function closeSaved() { if (now.id) stop(); ctx = null; render(); }

if (api.STATIC) $('libNote').textContent = 'Saved AI set lists. They are kept in this browser on this device.';
$('libBtn').onclick = async () => { renderLibrary(); $('library').showModal(); await loadLibrary(); renderLibrary(); };
$('library').addEventListener('click', (e) => { if (e.target === $('library')) $('library').close(); });
$('backBtn').onclick = closeSaved;
$('renameBtn').onclick = () => ctx && renameShow(ctx);

// ---------- song picker ----------
function renderPicker() {
  const q = $('search').value.trim().toLowerCase();
  const sort = document.querySelector('input[name=sort]:checked').value;
  const chosen = new Set(list.map((x) => x.id));
  let songs = catalog.filter((s) => s.title.toLowerCase().includes(q));
  if (sort === 'az') songs = songs.slice().sort((a, b) => a.title.localeCompare(b.title));
  $('songs').replaceChildren(...songs.map((s) => {
    const on = chosen.has(s.id);
    const b = el('button', { type: 'button', className: on ? 'on' : '' },
      el('span', { className: 'mark', textContent: on ? '✓' : '+' }),
      el('span', { className: 'st', textContent: s.title }),
      el('span', { className: 'sv', textContent: `${s.versions} versions` }));
    b.onclick = () => {
      if (on) list = list.filter((x) => x.id !== s.id);
      else { list.push({ id: s.id, title: s.title, v: 0, on: true }); fetchVersions(s.id); }
      persist(); render(); renderPicker();
    };
    return el('li', {}, b);
  }));
  $('pickCount').textContent = `${list.length} picked`;
  $('pickMsg').textContent = list.length ? `${list.length} song${list.length === 1 ? '' : 's'} in your list` : 'Pick as many as you like';
}
async function openPicker() {
  if (ctx) closeSaved();
  $('picker').showModal();
  if (!catalog.length) {
    $('songs').replaceChildren(el('li', { className: 'muted', textContent: 'Loading songs…' }));
    try { catalog = await api.getSongs(); }
    catch { $('songs').replaceChildren(el('li', { className: 'err', textContent: 'Could not load the song list.' })); return; }
  }
  renderPicker();
  $('search').focus();
}
$('addBtn').onclick = openPicker;
$('emptyAdd').onclick = openPicker;
$('search').addEventListener('input', renderPicker);
for (const r of document.querySelectorAll('input[name=sort]')) r.addEventListener('change', renderPicker);
$('picker').addEventListener('click', (e) => { if (e.target === $('picker')) $('picker').close(); });
$('info').addEventListener('click', (e) => { if (e.target === $('info')) $('info').close(); });
$('info').addEventListener('close', () => { infoState = null; });

for (const b of document.querySelectorAll('#sortbar [data-sort]')) b.onclick = () => { if (now.id && !viewOrder.includes(now.id)) stop(); setSort(b.dataset.sort); };
loadLibrary();
setSort(sortMode);
for (const it of list) fetchVersions(it.id);
