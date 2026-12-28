// Data layer. Two modes, same app:
//  - server (tailnet): the Node server's /api endpoints, shared library.
//  - static (GitHub Pages, <meta name="deadbot-mode" content="static">): pre-researched JSON in data/,
//    archive.org read directly from the browser, library kept in this browser's localStorage.
export const STATIC = document.querySelector('meta[name="deadbot-mode"]')?.content === 'static';
const LIB_KEY = 'deadbot.library.v1';

async function json(url, opts) {
  const r = await fetch(url, opts);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || r.status);
  return d;
}

export const getSongs = () => json(STATIC ? 'data/songs.json' : 'api/songs');
export const getSetStats = () => json(STATIC ? 'data/setstats.json' : 'api/setstats');

export async function getVersions(id) {
  if (!STATIC) return json(`api/versions/${id}`);
  try { return await json(`data/versions/${id}.json`); } catch { return { versions: [] }; }
}

// {songId: tracks[] | null} for songs inside one archive.org recording.
let catalogP = null;
const metaCache = new Map();
export async function getShowTracks(ident, ids) {
  if (!STATIC) return (await json(`api/showtracks?id=${encodeURIComponent(ident)}&songs=${ids.join(',')}`)).tracks;
  const { findTracks } = await import('./parse.mjs');
  catalogP ||= getSongs();
  const catalog = await catalogP;
  if (!metaCache.has(ident)) metaCache.set(ident, json(`https://archive.org/metadata/${encodeURIComponent(ident)}`));
  const md = await metaCache.get(ident);
  const out = {};
  for (const id of ids) {
    const song = catalog.find((s) => s.id === id);
    const tr = song && md.files && findTracks(md.files, song.title);
    out[id] = tr ? tr.map((t) => ({ ...t, url: `https://archive.org/download/${ident}/${encodeURIComponent(t.file)}` })) : null;
  }
  return out;
}

const localLib = () => { try { return JSON.parse(localStorage.getItem(LIB_KEY)) || []; } catch { return []; } };
export async function listShows() { return STATIC ? localLib() : json('api/library'); }
export async function putShow(show) {
  if (!STATIC) return json(`api/library/${show.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(show) });
  const lib = localLib().filter((x) => x.id !== show.id);
  lib.push(show);
  localStorage.setItem(LIB_KEY, JSON.stringify(lib));
}
export async function deleteShow(id) {
  if (!STATIC) return json(`api/library/${id}`, { method: 'DELETE' });
  localStorage.setItem(LIB_KEY, JSON.stringify(localLib().filter((x) => x.id !== id)));
}
