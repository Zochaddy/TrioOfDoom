// Squad stats server: proxies the HenrikDev Valorant API (keeps the key server-side),
// aggregates competitive stats per player, and serves the static frontend.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

// --- tiny .env loader (no dependencies) ---
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const API_KEY = process.env.HENRIK_API_KEY;
const PORT = Number(process.env.PORT) || 3000;
const API = 'https://api.henrikdev.xyz/valorant';
const loadConfig = () => JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));

if (!API_KEY) console.warn('⚠  HENRIK_API_KEY is not set — copy .env.example to .env and add your key.');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function henrik(urlPath, attempt = 0) {
  const res = await fetch(API + urlPath, { headers: { Authorization: API_KEY || '' } });
  // Rate limited: wait for the reset (capped at 20s) and retry up to twice.
  if (res.status === 429 && attempt < 2) {
    const wait = Math.min(Number(res.headers.get('retry-after') || res.headers.get('x-ratelimit-reset')) || 10, 20);
    await sleep(wait * 1000);
    return henrik(urlPath, attempt + 1);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = body?.errors?.[0]?.message || body?.message || res.statusText;
    throw new Error(`${res.status} ${msg} (${urlPath})`);
  }
  return body.data;
}

const enc = encodeURIComponent;

async function getRank(region, platform, name, tag) {
  try {
    const d = await henrik(`/v3/mmr/${region}/${platform}/${enc(name)}/${enc(tag)}`);
    return {
      current: d?.current?.tier?.name ?? 'Unrated',
      tierId: d?.current?.tier?.id ?? 0,
      rr: d?.current?.rr ?? null,
      lastChange: d?.current?.last_change ?? null,
      peak: d?.peak?.tier?.name ?? null,
    };
  } catch {
    const d = await henrik(`/v2/mmr/${region}/${enc(name)}/${enc(tag)}`);
    return {
      current: d?.current_data?.currenttierpatched ?? 'Unrated',
      tierId: d?.current_data?.currenttier ?? 0,
      rr: d?.current_data?.ranking_in_tier ?? null,
      lastChange: d?.current_data?.mmr_change_to_last_game ?? null,
      peak: d?.highest_rank?.patched_tier ?? null,
    };
  }
}

function aggregate(matches) {
  const t = { matches: 0, wins: 0, losses: 0, draws: 0, kills: 0, deaths: 0, assists: 0,
    score: 0, rounds: 0, dmg: 0, head: 0, body: 0, leg: 0 };
  const agents = {}, maps = {}, recent = [];

  for (const m of matches) {
    const s = m.stats || {};
    const red = m.teams?.red, blue = m.teams?.blue;
    if (red == null || blue == null) continue;
    const team = String(s.team || '').toLowerCase();
    const mine = team === 'red' ? red : blue, theirs = team === 'red' ? blue : red;
    const result = mine > theirs ? 'W' : mine < theirs ? 'L' : 'D';
    const rounds = red + blue;

    t.matches++;
    t[result === 'W' ? 'wins' : result === 'L' ? 'losses' : 'draws']++;
    t.kills += s.kills || 0; t.deaths += s.deaths || 0; t.assists += s.assists || 0;
    t.score += s.score || 0; t.rounds += rounds; t.dmg += s.damage?.made || 0;
    t.head += s.shots?.head || 0; t.body += s.shots?.body || 0; t.leg += s.shots?.leg || 0;

    const agent = s.character?.name || 'Unknown';
    const a = (agents[agent] ||= { name: agent, matches: 0, wins: 0, kills: 0, deaths: 0 });
    a.matches++; a.wins += result === 'W'; a.kills += s.kills || 0; a.deaths += s.deaths || 0;

    const mapName = m.meta?.map?.name || 'Unknown';
    const mp = (maps[mapName] ||= { name: mapName, matches: 0, wins: 0 });
    mp.matches++; mp.wins += result === 'W';

    if (recent.length < 10) recent.push({ result, map: mapName, agent, score: `${mine}-${theirs}`,
      kda: `${s.kills || 0}/${s.deaths || 0}/${s.assists || 0}`, date: m.meta?.started_at });
  }

  const shots = t.head + t.body + t.leg;
  const r = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
  return {
    matches: t.matches, wins: t.wins, losses: t.losses, draws: t.draws,
    winRate: t.matches ? r((t.wins / t.matches) * 100, 1) : 0,
    kd: r(t.kills / Math.max(t.deaths, 1)),
    kda: r((t.kills + t.assists) / Math.max(t.deaths, 1)),
    avgKills: t.matches ? r(t.kills / t.matches, 1) : 0,
    avgDeaths: t.matches ? r(t.deaths / t.matches, 1) : 0,
    avgAssists: t.matches ? r(t.assists / t.matches, 1) : 0,
    acs: t.rounds ? Math.round(t.score / t.rounds) : 0,
    adr: t.rounds ? Math.round(t.dmg / t.rounds) : 0,
    hsPct: shots ? r((t.head / shots) * 100, 1) : 0,
    agents: Object.values(agents).sort((a, b) => b.matches - a.matches),
    maps: Object.values(maps).sort((a, b) => b.matches - a.matches),
    recent,
  };
}

const seasonOf = (m) => m?.meta?.season?.short || m?.meta?.season?.id || null;
const PAGE_SIZE = 50;

// Fetch competitive history, paging until we've passed the newest match's act
// (capped by maxPages to respect the free-tier rate limit).
async function getMatches(cfg, name, tag) {
  const base = `/v1/stored-matches/${cfg.region}/${enc(name)}/${enc(tag)}?mode=competitive`;
  const all = [];
  for (let page = 1; page <= (cfg.maxPages || 5); page++) {
    const batch = (await henrik(`${base}&size=${PAGE_SIZE}&page=${page}`)) || [];
    all.push(...batch);
    const newest = seasonOf(all[0]);
    if (batch.length < PAGE_SIZE || !newest || batch.some((m) => seasonOf(m) !== newest)) break;
  }
  return all;
}

// Convert a full v4 match into the same shape as a stored match, from this player's point of view.
function fromV4(m, account) {
  const md = m.metadata || {};
  const me = (m.players || []).find((pl) => pl.puuid === account?.puuid)
    || (m.players || []).find((pl) => pl.name?.toLowerCase() === account?.name?.toLowerCase() && pl.tag?.toLowerCase() === account?.tag?.toLowerCase());
  if (!me) return null;
  const rounds = (team) => (m.teams || []).find((t) => String(t.team_id).toLowerCase() === team)?.rounds?.won;
  const st = me.stats || {};
  return {
    source: 'v4',
    meta: { id: md.match_id, map: { name: md.map?.name }, started_at: md.started_at, season: md.season },
    stats: {
      team: me.team_id, kills: st.kills, deaths: st.deaths, assists: st.assists, score: st.score,
      damage: { made: st.damage?.dealt }, shots: { head: st.headshots, body: st.bodyshots, leg: st.legshots },
      character: { name: me.agent?.name },
    },
    teams: { red: rounds('red'), blue: rounds('blue') },
  };
}

// Latest 10 competitive games straight from the match endpoint. Picks up games HenrikDev hasn't
// stored yet (and asking for them should prompt HenrikDev to store them). Failure here is non-fatal.
async function getLatest(cfg, name, tag, account) {
  try {
    const list = await henrik(`/v4/matches/${cfg.region}/${cfg.platform || 'pc'}/${enc(name)}/${enc(tag)}?mode=competitive&size=10`);
    return (list || []).map((m) => fromV4(m, account)).filter(Boolean);
  } catch (err) {
    console.warn(`latest matches failed for ${name}#${tag}: ${err.message}`);
    return [];
  }
}

function mergeMatches(stored, latest) {
  const seen = new Set(stored.map((m) => m.meta?.id).filter(Boolean));
  const extra = latest.filter((m) => m.meta?.id && !seen.has(m.meta.id));
  const all = [...extra, ...stored].sort((a, b) => new Date(b.meta?.started_at) - new Date(a.meta?.started_at));
  return { all, added: extra.length };
}

async function getPlayer(cfg, { name, tag }) {
  try {
    const account = await henrik(`/v1/account/${enc(name)}/${enc(tag)}`);
    const rank = await getRank(cfg.region, cfg.platform || 'pc', name, tag);
    const latest = await getLatest(cfg, name, tag, account);
    const stored = await getMatches(cfg, name, tag);
    const { all: matches, added } = mergeMatches(stored, latest);
    return {
      name: account?.name || name, tag: account?.tag || tag,
      level: account?.account_level ?? null,
      card: account?.card?.small || null,
      banner: account?.card?.wide || null,
      rank, matches, latestFetched: latest.length, latestAdded: added,
    };
  } catch (err) {
    return { name, tag, error: err.message };
  }
}

let cache = { at: 0, data: null };
async function getAll(force) {
  const cfg = loadConfig();
  const ttl = (cfg.cacheMinutes ?? 5) * 60_000;
  const age = Date.now() - cache.at;
  // Forced refreshes are throttled to once a minute so a public URL can't burn the API rate limit.
  if (cache.data && (force ? age < 60_000 : age < ttl)) return cache.data;

  const raw = [];
  for (const p of cfg.players) raw.push(await getPlayer(cfg, p)); // sequential = gentle on rate limits

  // The current act is the act of the most recent match played by anyone in the squad.
  // Decide the act from stored matches only, so an oddly-labelled v4 match can't hijack it.
  const newest = raw.flatMap((p) => p.matches?.filter((m) => m.source !== 'v4').slice(0, 1) || [])
    .sort((a, b) => new Date(b.meta?.started_at) - new Date(a.meta?.started_at))[0];
  const act = seasonOf(newest);

  // If a player fails this time (e.g. rate limit) but loaded before, keep their last good stats.
  const prev = Object.fromEntries((cache.data?.players || []).filter((p) => !p.error).map((p) => [`${p.name}#${p.tag}`.toLowerCase(), p]));
  const players = raw.map(({ matches, latestFetched, latestAdded, ...p }) => p.error
    ? (prev[`${p.name}#${p.tag}`.toLowerCase()] ? { ...prev[`${p.name}#${p.tag}`.toLowerCase()], stale: true } : p)
    : {
    ...p, stats: aggregate(matches.filter((m) => seasonOf(m) === act)),
    // Diagnostics: what the API returned, so gaps vs other trackers can be traced.
    debug: {
      fetched: matches.length, latestFetched, latestAdded,
      latestSeasons: [...new Set(matches.filter((m) => m.source === 'v4').map(seasonOf))],
      seasons: matches.reduce((acc, m) => { const k = seasonOf(m) ?? 'none'; acc[k] = (acc[k] || 0) + 1; return acc; }, {}),
      newest: matches[0]?.meta?.started_at ?? null,
      oldest: matches.at(-1)?.meta?.started_at ?? null,
      oldestInAct: matches.filter((m) => seasonOf(m) === act).at(-1)?.meta?.started_at ?? null,
    },
  });
  cache = { at: Date.now(), data: { updatedAt: new Date().toISOString(), act, players } };
  return cache.data;
}

const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml' };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api/stats') {
    try {
      const data = await getAll(url.searchParams.has('refresh'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }
  const file = path.join(__dirname, 'public', url.pathname === '/' ? 'index.html' : path.normalize(url.pathname));
  if (!file.startsWith(path.join(__dirname, 'public'))) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
}).listen(PORT, () => console.log(`Squad stats running at http://localhost:${PORT}`));
