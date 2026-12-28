// Pure parsing + matching helpers (no network). Used by server.mjs and tests.

const ENTITIES = { '&amp;': '&', '&#39;': "'", '&quot;': '"', '&gt;': '>', '&lt;': '<', '&nbsp;': ' ', '&#x27;': "'" };
export const decode = (s) => s.replace(/&(amp|#39|quot|gt|lt|nbsp|#x27);/g, (m) => ENTITIES[m]).trim();

// HeadyVersion "all songs" table -> [{id, slug, title, versions}]
export function parseSongList(html) {
  const out = [];
  const re = /<a href='\/song\/(\d+)\/grateful-dead\/([^/']+)\/'>([^<]+)<\/a><\/div>\s*<\/td>\s*<td>\s*(\d+) versions?/g;
  for (let m; (m = re.exec(html));) out.push({ id: Number(m[1]), slug: m[2], title: decode(m[3]), versions: Number(m[4]) });
  return out;
}

// HeadyVersion song page -> submissions in page order (already sorted by votes, best first).
export function parseSongPage(html) {
  const out = [];
  const blocks = html.split('<div class="row s2s_submission').slice(1);
  for (const b of blocks) {
    const score = Number((b.match(/class="score"[^>]*>\s*(-?\d+)/) || [])[1]);
    const showId = Number((b.match(/href="\/show\/(\d+)\/grateful-dead\//) || [])[1]);
    const date = (b.match(/href="\/submission\/\d+\/[^"]*-(\d{4}-\d{2}-\d{2})\/"/) || [])[1];
    const sub = Number((b.match(/href="\/submission\/(\d+)\//) || [])[1]);
    const label = decode(((b.match(/class="plain_text">([\s\S]*?)<\/a>/) || [])[1] || '').replace(/\s+/g, ' '));
    const venue = label.includes(' - ') ? label.slice(label.indexOf(' - ') + 3) : '';
    const description = decode(((b.match(/class="show_description">([\s\S]*?)<\/div>/) || [])[1] || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' '));
    if (showId && date) out.push({ submission: sub, showId, date, venue, score: score || 0, description });
  }
  return out;
}

// Archive.org track titles vary ("Playin' in the Band >", "That's It For The Other One", "GDTRFB").
const ALIASES = [
  [/\bthats it for the other one\b/, 'the other one'],
  [/\bgdtrfb\b/, 'goin down the road feeling bad'],
  [/\bgoing down the road feelin(g)? bad\b/, 'goin down the road feeling bad'],
  [/\bsaint stephen\b/, 'st stephen'],
];
export function norm(s) {
  let t = String(s || '').toLowerCase()
    .replace(/&/g, ' and ').replace(/[’'`.]/g, '')
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/->|>|\*|#|%/g, ' ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\bplaying\b/g, 'playin').replace(/\bfeelin\b/g, 'feeling').replace(/\bgoing\b/g, 'goin')
    .replace(/\s+/g, ' ').trim();
  for (const [re, to] of ALIASES) t = t.replace(re, to);
  return t.replace(/^the /, '').trim();
}

// "Scarlet Begonias -> Fire On The Mountain" -> ["Scarlet Begonias", "Fire On The Mountain"]
export const splitParts = (title) => title.split(/\s*-+>\s*|\s+>\s+/).map((s) => s.trim()).filter(Boolean);

function titleMatches(trackTitle, part) {
  const t = norm(trackTitle), p = norm(part);
  if (!t || !p) return false;
  if (t === p) return true;
  // Track title may carry extras ("dark star jam", "bird song > "), but must start with the song,
  // and should not be a different song that merely contains it ("dark star" vs "dark star tuning" ok).
  if (t.startsWith(p + ' ') && !/ reprise$/.test(t.slice(p.length))) return true;
  return false;
}

// files: archive.org metadata files. Returns ordered mp3 tracks covering every part, or null.
export function findTracks(files, songTitle) {
  const mp3s = files.filter((f) => /\.mp3$/i.test(f.name) && f.title);
  // Prefer the VBR MP3 derivative set when an item has several mp3 encodings.
  const vbr = mp3s.filter((f) => f.format === 'VBR MP3');
  const pool = (vbr.length ? vbr : mp3s).slice().sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
  const parts = splitParts(songTitle);
  const tracks = [];
  let from = 0;
  for (const part of parts) {
    const i = pool.findIndex((f, idx) => idx >= from && titleMatches(f.title || '', part));
    if (i < 0) return null;
    tracks.push({ file: pool[i].name, title: pool[i].title, length: pool[i].length || '', index: i });
    from = i + 1;
  }
  return tracks;
}
