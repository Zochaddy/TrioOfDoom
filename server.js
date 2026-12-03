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
  const agents = {}, maps = {}, recent = [], games = [];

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

    games.push({ id: m.meta?.id, result, map: mapName, agent, date: m.meta?.started_at, rounds,
      kills: s.kills || 0, deaths: s.deaths || 0, assists: s.assists || 0, score: s.score || 0,
      dmg: s.damage?.made || 0, head: s.shots?.head || 0, shots: (s.shots?.head || 0) + (s.shots?.body || 0) + (s.shots?.leg || 0) });

    if (recent.length < 10) recent.push({ id: m.meta?.id, result, map: mapName, agent, score: `${mine}-${theirs}`,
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
    form: { last10: summarize(games.slice(0, 10)), all: summarize(games) },
    records: records(games),
    games, // used server-side for "games together"; stripped before sending
  };
}

const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

// Headline numbers for any subset of games.
function summarize(list) {
  const sum = (k) => list.reduce((a, g) => a + g[k], 0);
  const rounds = sum('rounds'), shots = sum('shots'), n = list.length;
  return {
    games: n,
    wins: list.filter((g) => g.result === 'W').length,
    losses: list.filter((g) => g.result === 'L').length,
    winRate: n ? round((list.filter((g) => g.result === 'W').length / n) * 100, 1) : 0,
    kd: round(sum('kills') / Math.max(sum('deaths'), 1)),
    acs: rounds ? Math.round(sum('score') / rounds) : 0,
    adr: rounds ? Math.round(sum('dmg') / rounds) : 0,
    hsPct: shots ? round((sum('head') / shots) * 100, 1) : 0,
  };
}

// Best single games and streaks within the window (games are newest-first).
function records(games) {
  if (!games.length) return null;
  const pick = (score) => games.reduce((best, g) => (score(g) > score(best) ? g : best));
  const brief = (g, value) => ({ value, map: g.map, agent: g.agent, date: g.date, id: g.id, kda: `${g.kills}/${g.deaths}/${g.assists}` });
  const acs = (g) => (g.rounds ? g.score / g.rounds : 0);
  const kd = (g) => g.kills / Math.max(g.deaths, 1);
  let longW = 0, longL = 0, run = 0, prev = null;
  for (const g of [...games].reverse()) {
    run = g.result === prev ? run + 1 : 1; prev = g.result;
    if (g.result === 'W') longW = Math.max(longW, run);
    if (g.result === 'L') longL = Math.max(longL, run);
  }
  let cur = 0;
  while (cur < games.length && games[cur].result === games[0].result) cur++;
  return {
    mostKills: brief(pick((g) => g.kills), pick((g) => g.kills).kills),
    bestAcs: brief(pick(acs), Math.round(acs(pick(acs)))),
    bestKd: brief(pick(kd), round(kd(pick(kd)))),
    longestWin: longW, longestLoss: longL,
    current: { result: games[0].result, length: cur },
  };
}

// Rolling window: each player's most recent N competitive matches (default 50).
const windowSize = (cfg) => cfg.matchCount || 50;

async function getMatches(cfg, name, tag) {
  return (await henrik(`/v1/stored-matches/${cfg.region}/${enc(name)}/${enc(tag)}?mode=competitive&size=${windowSize(cfg)}`)) || [];
}

// The next page of match IDs. Only used to spot shared games that fall just outside a friend's
// window (e.g. if one of you plays more solo than the others). Failure is non-fatal.
async function getOlderIds(cfg, name, tag) {
  try {
    const list = await henrik(`/v1/stored-matches/${cfg.region}/${enc(name)}/${enc(tag)}?mode=competitive&size=${windowSize(cfg)}&page=2`);
    return (list || []).map((m) => m.meta?.id).filter(Boolean);
  } catch { return []; }
}

// Recent ranked games with RR change, oldest first. Tries v2, falls back to v1. Failure is non-fatal.
async function getRankHistory(cfg, name, tag) {
  try {
    const d = await henrik(`/v2/mmr-history/${cfg.region}/${cfg.platform || 'pc'}/${enc(name)}/${enc(tag)}`);
    return (d?.history || []).map((h) => ({ id: h.match_id, date: h.date, tier: h.tier?.name, tierId: h.tier?.id,
      rr: h.rr, change: h.last_change, elo: h.elo, map: h.map?.name })).reverse();
  } catch {
    try {
      const d = await henrik(`/v1/mmr-history/${cfg.region}/${enc(name)}/${enc(tag)}`);
      return (d || []).map((h) => ({ id: h.match_id, date: h.date_raw ? new Date(h.date_raw * 1000).toISOString() : h.date,
        tier: h.currenttierpatched, tierId: h.currenttier, rr: h.ranking_in_tier, change: h.mmr_change_to_last_game,
        elo: h.elo, map: h.map?.name })).reverse();
    } catch { return []; }
  }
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
    const { all: matches } = mergeMatches(stored, latest);
    const olderIds = await getOlderIds(cfg, name, tag);
    const rankHistory = await getRankHistory(cfg, name, tag);
    return {
      name: account?.name || name, tag: account?.tag || tag,
      level: account?.account_level ?? null,
      card: account?.card?.small || null,
      banner: account?.card?.wide || null,
      rank, matches, olderIds, rankHistory,
    };
  } catch (err) {
    return { name, tag, error: err.message };
  }
}

// For each player, split their games by which friends were also in them (matched by game ID).
function addTogether(players) {
  const ok = players.filter((p) => !p.error);
  for (const p of ok) {
    const others = ok.filter((o) => o !== p);
    const groups = { solo: [], trio: [] };
    for (const o of others) groups[o.name] = [];
    for (const g of p.stats.games) {
      const with_ = others.filter((o) => o.ids.has(g.id));
      if (with_.length === 0) groups.solo.push(g);
      else if (with_.length === others.length && others.length > 1) groups.trio.push(g);
      else for (const o of with_) groups[o.name].push(g);
    }
    p.stats.together = [
      { label: 'Solo', kind: 'solo', ...summarize(groups.solo) },
      ...others.map((o) => ({ label: `Duo with ${o.name}`, kind: 'duo', with: o.name, ...summarize(groups[o.name]) })),
      ...(others.length > 1 ? [{ label: 'Full trio', kind: 'trio', ...summarize(groups.trio) }] : []),
    ];
  }
}

// Games all three played together, counted once.
function trioSummary(players) {
  const ok = players.filter((p) => !p.error);
  if (ok.length < 3) return null;
  // Union across everyone's window, so the total doesn't depend on whose history reaches back furthest.
  const byId = new Map();
  for (const p of ok) for (const g of p.stats.games)
    if (g.id && !byId.has(g.id) && ok.every((o) => o.ids.has(g.id))) byId.set(g.id, g);
  const shared = [...byId.values()];
  return { games: shared.length, wins: shared.filter((g) => g.result === 'W').length,
    losses: shared.filter((g) => g.result === 'L').length };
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

  const windowN = windowSize(cfg);
  const built = raw.map(({ matches, olderIds, ...p }) => p.error ? p : {
    ...p, stats: aggregate(matches.slice(0, windowN)),
    ids: new Set([...matches.map((m) => m.meta?.id), ...olderIds].filter(Boolean)),
  });
  addTogether(built);

  // If a player fails this time (e.g. rate limit) but loaded before, keep their last good stats.
  const key = (p) => `${p.name}#${p.tag}`.toLowerCase();
  const prev = Object.fromEntries((cache.data?.players || []).filter((p) => !p.error).map((p) => [key(p), p]));
  const players = built.map(({ ids, ...p }) => {
    if (p.error) return prev[key(p)] ? { ...prev[key(p)], stale: true } : p;
    const { games, ...stats } = p.stats;
    return { ...p, stats };
  });
  cache = { at: Date.now(), data: { updatedAt: new Date().toISOString(), window: windowN, trio: trioSummary(built), players } };
  return cache.data;
}

// Full scoreboard for one match (for the popup). Matches never change, so cache them;
// cap uncached lookups so visitors clicking around can't burn the API rate limit.
const matchCache = new Map();
let lookups = [];
async function getMatchDetail(id) {
  if (matchCache.has(id)) return matchCache.get(id);
  lookups = lookups.filter((t) => Date.now() - t < 60_000);
  if (lookups.length >= 8) throw Object.assign(new Error('Too many match lookups right now, try again in a minute.'), { status: 429 });
  lookups.push(Date.now());
  const cfg = loadConfig();
  const m = await henrik(`/v4/match/${cfg.region}/${enc(id)}`);
  const won = (team) => (m.teams || []).find((t) => String(t.team_id).toLowerCase() === team)?.rounds?.won ?? 0;
  const rounds = won('red') + won('blue') || 1;
  const detail = {
    id, map: m.metadata?.map?.name, date: m.metadata?.started_at,
    score: { red: won('red'), blue: won('blue') },
    players: (m.players || []).map((pl) => {
      const st = pl.stats || {}, shots = (st.headshots || 0) + (st.bodyshots || 0) + (st.legshots || 0);
      return { name: pl.name, tag: pl.tag, team: String(pl.team_id).toLowerCase(), agent: pl.agent?.name,
        tierId: pl.tier?.id, tier: pl.tier?.name, kills: st.kills, deaths: st.deaths, assists: st.assists,
        acs: Math.round((st.score || 0) / rounds), adr: Math.round((st.damage?.dealt || 0) / rounds),
        hsPct: shots ? Math.round(((st.headshots || 0) / shots) * 100) : 0 };
    }).sort((a, b) => b.acs - a.acs),
  };
  if (matchCache.size > 300) matchCache.delete(matchCache.keys().next().value);
  matchCache.set(id, detail);
  return detail;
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
  const mm = url.pathname.match(/^\/api\/match\/([0-9a-f-]{36})$/i);
  if (mm) {
    try {
      const data = await getMatchDetail(mm[1]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    } catch (e) {
      res.writeHead(e.status || 502, { 'Content-Type': 'application/json' });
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
