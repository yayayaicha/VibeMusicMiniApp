const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');

// Lightweight .env loader
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  const rawEnv = fs.readFileSync(envPath, 'utf8');
  for (const line of rawEnv.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim();
      if (!(k in process.env)) process.env[k] = v;
    }
  }
}

const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = (process.env.BOT_TOKEN || '').trim();
let detectedPublicUrl = (
  process.env.PUBLIC_URL ||
  process.env.RENDER_EXTERNAL_URL ||
  (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '') ||
  ''
).trim().replace(/\/+$/, '');

const DATA_DIR = path.join(__dirname, 'data', 'users');
fs.mkdirSync(DATA_DIR, { recursive: true });

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

let cachedScClientId = null;
const transcodingCache = new Map();
const streamCache = new Map();
const lyricsCache = new Map();
const canvasCache = new Map();
const progressiveAudioCache = new Map(); // trackId -> { buf: Buffer, contentType: string, at: number }
const progressiveAudioInflight = new Map();

// -------------------- Telegram InitData Verification & Persistence --------------------
function verifyTelegramInitData(initData) {
  if (!initData || typeof initData !== 'string' || !BOT_TOKEN) return null;
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) return null;

    const entries = [];
    for (const [key, val] of params.entries()) {
      if (key !== 'hash') entries.push([key, val]);
    }
    entries.sort((a, b) => a[0].localeCompare(b[0]));
    const dataCheckString = entries.map(([k, v]) => `${k}=${v}`).join('\n');

    const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    const calculatedHex = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

    const bufA = Buffer.from(calculatedHex, 'hex');
    const bufB = Buffer.from(hash, 'hex');
    if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) return null;

    const userRaw = params.get('user');
    if (!userRaw) return null;
    const user = JSON.parse(userRaw);
    return {
      verified: true,
      id: String(user.id),
      firstName: user.first_name || 'Слушатель',
      lastName: user.last_name || '',
      username: user.username || '',
      photoUrl: user.photo_url || '',
      languageCode: user.language_code || 'ru',
      isPremium: Boolean(user.is_premium)
    };
  } catch {
    return null;
  }
}

function defaultUserState() {
  return {
    theme: 'violet',
    glass: { enabled: true, transparency: 0.45, blurPx: 28 },
    canvasEnabled: true,
    eqEnabled: true,
    eqPreset: 'clean',
    eqBands: [0, 0, 0, 0, 0],
    favorites: [],
    playlists: [],
    taste: { artists: {}, genres: {}, tokens: {}, skipped: [] },
    lyricSync: {},
    playbackRate: 1.0,
    pitchMode: false
  };
}

function getUserFilePath(userId) {
  const safeId = String(userId).replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(DATA_DIR, `${safeId}.json`);
}

function loadUserData(userId) {
  const def = defaultUserState();
  const fp = getUserFilePath(userId);
  try {
    if (fs.existsSync(fp)) {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
      return {
        ...def,
        ...parsed,
        glass: { ...def.glass, ...(parsed.glass || {}) },
        taste: { ...def.taste, ...(parsed.taste || {}) }
      };
    }
  } catch {}
  return def;
}

function saveUserData(userId, data) {
  fs.writeFileSync(getUserFilePath(userId), JSON.stringify(data, null, 2), 'utf8');
}

// -------------------- SoundCloud & Audius Engine --------------------
async function getSoundCloudClientId(forceRefresh = false) {
  if (!forceRefresh && cachedScClientId) return cachedScClientId;
  const homeRes = await fetch('https://soundcloud.com', { headers: { 'User-Agent': UA } });
  if (!homeRes.ok) throw new Error(`SoundCloud HTTP ${homeRes.status}`);
  const html = await homeRes.text();
  const assetMatches = [...html.matchAll(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"'\s]+\.js/g)]
    .map((m) => m[0])
    .reverse();

  for (const jsUrl of [...new Set(assetMatches)].slice(0, 8)) {
    try {
      const jsRes = await fetch(jsUrl, { headers: { 'User-Agent': UA } });
      if (!jsRes.ok) continue;
      const body = await jsRes.text();
      const cidMatch = body.match(/client_id\s*[:=]\s*"([a-zA-Z0-9]{20,40})"/);
      if (cidMatch) {
        cachedScClientId = cidMatch[1];
        return cachedScClientId;
      }
    } catch {}
  }
  throw new Error('Could not resolve SoundCloud client_id');
}

async function fetchSoundCloudJson(urlBuilder) {
  let cid = await getSoundCloudClientId(false);
  let res = await fetch(urlBuilder(cid), { headers: { 'User-Agent': UA } });
  if (res.status === 401 || res.status === 403 || res.status === 404) {
    cid = await getSoundCloudClientId(true);
    res = await fetch(urlBuilder(cid), { headers: { 'User-Agent': UA } });
  }
  if (!res.ok) throw new Error(`SoundCloud API ${res.status}`);
  return res.json();
}

function upgradeArtwork(url) {
  if (!url) return '';
  return url
    .replace('-large.jpg', '-t500x500.jpg')
    .replace('-large.png', '-t500x500.png')
    .replace('-t300x300.', '-t500x500.');
}

function parseSoundCloudTrack(obj) {
  if (!obj || !obj.id) return null;
  const duration = Number(obj.duration || 0);
  const fullDur = Number(obj.full_duration || duration);
  if (duration < 15000) return null;
  if (obj.policy === 'SNIP' || (duration <= 31000 && fullDur > 45000)) return null;

  const transcodings = obj.media?.transcodings || [];
  const playable = transcodings.filter((t) => {
    const proto = t?.format?.protocol || '';
    return !t.snipped && t.url && (proto === 'progressive' || proto === 'hls');
  });
  if (playable.length === 0) return null;

  const id = `sc_${obj.id}`;
  transcodingCache.set(id, playable);
  const artist = obj.user?.username || 'SoundCloud';
  const rawArt = obj.artwork_url || obj.user?.avatar_url || '';

  return {
    id,
    title: obj.title || 'Без названия',
    artist,
    artworkUrl: upgradeArtwork(rawArt),
    durationMs: duration,
    sourceUrl: obj.permalink_url || id,
    formatInfo: 'SoundCloud',
    genre: obj.genre || '',
    popularityScore: Number(obj.playback_count || 0) + Number(obj.likes_count || 0) * 5
  };
}

async function searchSoundCloud(query, limit = 24) {
  const enc = encodeURIComponent(query);
  const j = await fetchSoundCloudJson((cid) => `https://api-v2.soundcloud.com/search/tracks?q=${enc}&client_id=${cid}&limit=${limit}`);
  return (j.collection || []).map(parseSoundCloudTrack).filter(Boolean);
}

async function searchMusic(query) {
  const q = (query || 'Phonk').trim() || 'Phonk';
  const enc = encodeURIComponent(q);

  const [scTracks, audiusTracks] = await Promise.all([
    searchSoundCloud(q, 24).catch(() => []),
    fetch(`https://api.audius.co/v1/tracks/search?query=${enc}&app_name=VibeMusic`, { headers: { 'User-Agent': UA } })
      .then((r) => (r.ok ? r.json() : { data: [] }))
      .then((j) => (j.data || []).slice(0, 8).map((item) => {
        if (!item?.id || Number(item.duration || 0) < 15) return null;
        const art = item.artwork?.['480x480'] || item.artwork?.['1000x1000'] || item.artwork?.['150x150'] || '';
        const streamUrl = `https://api.audius.co/v1/tracks/${item.id}/stream?app_name=VibeMusic`;
        streamCache.set(`au_${item.id}`, {
          url: streamUrl,
          isHls: false,
          format: 'Audius • MP3 320k',
          expiresAt: Date.now() + 15 * 60 * 1000
        });
        return {
          id: `au_${item.id}`,
          title: item.title || 'Без названия',
          artist: item.user?.name || 'Audius',
          artworkUrl: art,
          durationMs: Number(item.duration) * 1000,
          formatInfo: 'Audius • MP3 320k',
          genre: item.genre || '',
          popularityScore: Number(item.play_count || 0) + Number(item.favorite_count || 0) * 5
        };
      }).filter(Boolean))
      .catch(() => [])
  ]);

  const seen = new Set();
  const out = [];
  for (const t of [...scTracks, ...audiusTracks]) {
    if (!seen.has(t.id)) {
      seen.add(t.id);
      out.push(t);
    }
  }
  return out;
}

async function resolveTrackStream(trackId, titleHint = '', artistHint = '') {
  const now = Date.now();
  const cached = streamCache.get(trackId);
  if (cached && cached.expiresAt > now) return cached;

  if (trackId.startsWith('au_')) {
    const rawId = trackId.slice(3);
    const entry = {
      url: `https://api.audius.co/v1/tracks/${rawId}/stream?app_name=VibeMusic`,
      isHls: false,
      format: 'Audius • MP3 320k',
      expiresAt: now + 15 * 60 * 1000
    };
    streamCache.set(trackId, entry);
    return entry;
  }

  let transcodings = transcodingCache.get(trackId);
  if ((!transcodings || transcodings.length === 0) && trackId.startsWith('sc_')) {
    const numId = trackId.slice(3);
    const arr = await fetchSoundCloudJson((cid) => `https://api-v2.soundcloud.com/tracks?ids=${numId}&client_id=${cid}`);
    const obj = Array.isArray(arr) ? arr[0] : null;
    if (obj) {
      parseSoundCloudTrack(obj);
      transcodings = transcodingCache.get(trackId);
    }
  }

  // Imported tracks (`sp_...` / `txt_...`) resolve smartly via search
  if ((!transcodings || transcodings.length === 0) && (titleHint || artistHint)) {
    const q = `${artistHint === 'Spotify' ? '' : artistHint} ${titleHint}`.trim();
    const candidates = await searchMusic(q);
    if (candidates.length > 0) {
      const picked = candidates[0];
      if (picked.id.startsWith('au_')) {
        const resAu = await resolveTrackStream(picked.id);
        streamCache.set(trackId, resAu);
        return resAu;
      }
      transcodings = transcodingCache.get(picked.id);
    }
  }

  if (!transcodings || transcodings.length === 0) {
    throw new Error('Track stream unavailable');
  }

  const sorted = [...transcodings].sort((a, b) => {
    const score = (t) => {
      const proto = t?.format?.protocol || '';
      const mime = String(t?.format?.mime_type || '').toLowerCase();
      const preset = String(t?.preset || '').toLowerCase();
      let s = 0;
      if (preset.includes('aac_160k')) s += 160;
      else if (preset.includes('aac_96k') || (mime.includes('mp4') && proto === 'hls')) s += 130;
      if (proto === 'progressive') s += 110;
      if (preset.includes('mp3') && proto === 'hls') s += 45;
      if (preset.includes('abr') || mime === 'audio/mpegurl') s -= 50;
      if (mime.includes('opus') && proto === 'hls') s -= 80;
      return s;
    };
    return score(b) - score(a);
  });

  const chosen = sorted[0];
  const proto = chosen?.format?.protocol || '';
  const preset = (chosen?.preset || 'SC').toUpperCase();
  const sep = chosen.url.includes('?') ? '&' : '?';
  const resolvedJson = await fetchSoundCloudJson((cid) => `${chosen.url}${sep}client_id=${cid}`);
  if (!resolvedJson?.url) throw new Error('Empty stream URL');

  const isHls = proto === 'hls' || resolvedJson.url.includes('.m3u8');
  const format = isHls ? `SoundCloud • ${preset} HLS` : `SoundCloud • ${preset}`;
  const entry = {
    url: resolvedJson.url,
    isHls,
    format,
    expiresAt: now + 8 * 60 * 1000
  };
  streamCache.set(trackId, entry);
  return entry;
}

async function fetchIndividualArtwork(artist, title, spotifyTrackId = '') {
  if (spotifyTrackId) {
    try {
      const r = await fetch(`https://open.spotify.com/oembed?url=spotify:track:${spotifyTrackId}`, { headers: { 'User-Agent': UA } });
      if (r.ok) {
        const j = await r.json();
        if (j.thumbnail_url) return j.thumbnail_url;
      }
    } catch {}
  }
  const cleanQ = `${artist === 'Spotify' || artist === 'Трек' ? '' : artist} ${title}`.trim();
  try {
    const r = await fetch(`https://api.deezer.com/search?q=${encodeURIComponent(cleanQ)}&limit=1`, { headers: { 'User-Agent': UA } });
    if (r.ok) {
      const j = await r.json();
      const art = j?.data?.[0]?.album?.cover_big || j?.data?.[0]?.album?.cover_medium;
      if (art) return art;
    }
  } catch {}
  try {
    const r = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(cleanQ)}&media=music&limit=1`, { headers: { 'User-Agent': UA } });
    if (r.ok) {
      const j = await r.json();
      const art = j?.results?.[0]?.artworkUrl100;
      if (art) return art.replace('100x100bb', '500x500bb');
    }
  } catch {}
  return '';
}

async function importFromSpotifyOrText(rawInput) {
  const input = String(rawInput || '').trim();
  if (!input) throw new Error('Вставь ссылку Spotify / SoundCloud или список треков');

  const urlMatch = input.match(/https?:\/\/\S+/);
  if (urlMatch) {
    let targetUrl = urlMatch[0].replace(/[,.)\]"]+$/, '');
    if (/spotify\.link|spoti\.fi|on\.soundcloud\.com|soundcloud\.app\.goo\.gl/i.test(targetUrl)) {
      const redir = await fetch(targetUrl, { headers: { 'User-Agent': UA }, redirect: 'follow' });
      targetUrl = redir.url || targetUrl;
    }

    if (/soundcloud\.com/i.test(targetUrl)) {
      const resolved = await fetchSoundCloudJson((cid) => `https://api-v2.soundcloud.com/resolve?url=${encodeURIComponent(targetUrl.split('?')[0])}&client_id=${cid}`);
      if (resolved?.kind === 'track') {
        const tr = parseSoundCloudTrack(resolved);
        return { name: `${tr.artist} — ${tr.title}`, tracks: tr ? [tr] : [] };
      }
      if (resolved?.tracks) {
        const tracks = resolved.tracks.map(parseSoundCloudTrack).filter(Boolean);
        return { name: resolved.title || 'SoundCloud Плейлист', tracks };
      }
      if (resolved?.id) {
        const likes = await fetchSoundCloudJson((cid) => `https://api-v2.soundcloud.com/users/${resolved.id}/likes?client_id=${cid}&limit=50`);
        const tracks = (likes.collection || []).map((x) => parseSoundCloudTrack(x.track || x)).filter(Boolean);
        return { name: `${resolved.username || 'SoundCloud'} (Лайки)`, tracks };
      }
      throw new Error('Не удалось загрузить треки по ссылке SoundCloud');
    }

    const spMatch = targetUrl.match(/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(playlist|album|track)\/([a-zA-Z0-9]+)/);
    if (!spMatch) throw new Error('Поддерживаются ссылки Spotify и SoundCloud');

    const [, kind, spId] = spMatch;
    const embedRes = await fetch(`https://open.spotify.com/embed/${kind}/${spId}`, { headers: { 'User-Agent': UA } });
    if (!embedRes.ok) throw new Error(`Spotify HTTP ${embedRes.status}`);
    const html = await embedRes.text();
    const nextMatch = html.match(/<script id="__NEXT_DATA__" type="application\/json">([^<]+)<\/script>/);
    if (!nextMatch) throw new Error('Не удалось прочитать список треков Spotify');

    const root = JSON.parse(nextMatch[1]);
    const entity = root?.props?.pageProps?.state?.data?.entity;
    if (!entity) throw new Error('Пустые данные Spotify');

    const sourceName = entity.name || entity.title || 'Spotify';
    const fallbackCover = entity.coverArt?.sources?.[0]?.url || entity.visualIdentity?.image?.[0]?.url || '';
    const rawTracks = [];

    if (Array.isArray(entity.trackList) && entity.trackList.length > 0) {
      entity.trackList.forEach((item, i) => {
        if (!item?.title) return;
        const uri = item.uri || `sp_${i}_${item.title}`;
        const spTrackId = uri.includes('spotify:track:') ? uri.split(':').pop() : '';
        rawTracks.push({
          id: `sp_${uri}`,
          title: item.title.trim(),
          artist: (item.subtitle || 'Spotify').trim(),
          artworkUrl: fallbackCover,
          durationMs: Number(item.duration || 0),
          formatInfo: 'Spotify',
          spotifyTrackId: spTrackId
        });
      });
    } else if (kind === 'track' && (entity.name || entity.title)) {
      const artistsStr = Array.isArray(entity.artists) && entity.artists.length > 0
        ? entity.artists.map((a) => a.name).filter(Boolean).join(', ')
        : (entity.subtitle || 'Spotify');
      rawTracks.push({
        id: `sp_track_${spId}`,
        title: (entity.name || entity.title).trim(),
        artist: artistsStr.trim(),
        artworkUrl: fallbackCover,
        durationMs: Number(entity.duration || 0),
        formatInfo: 'Spotify',
        spotifyTrackId: spId
      });
    }

    if (rawTracks.length === 0) throw new Error('В ссылке Spotify не найдено треков');
    // Hydrate first 15 covers in parallel batches
    const hydrated = await Promise.all(
      rawTracks.slice(0, 40).map(async (t, idx) => {
        if (idx >= 18) return t;
        const art = await fetchIndividualArtwork(t.artist, t.title, t.spotifyTrackId);
        return { ...t, artworkUrl: art || t.artworkUrl };
      })
    );
    return { name: sourceName, tracks: hydrated };
  }

  // Plain text lines: Artist - Title
  const parsed = input.split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^track name/i.test(l))
    .slice(0, 40)
    .map((line, i) => {
      const parts = line.split(/\s+[-–—]\s+/);
      const artist = parts.length >= 2 ? parts[0].trim() : 'Трек';
      const title = parts.length >= 2 ? parts.slice(1).join(' - ').trim() : line;
      return {
        id: `txt_${i}_${crypto.createHash('md5').update(line).digest('hex').slice(0, 8)}`,
        title,
        artist,
        artworkUrl: '',
        durationMs: 0,
        formatInfo: 'Импорт'
      };
    });
  if (parsed.length === 0) throw new Error('Список треков пуст');
  const hydrated = await Promise.all(parsed.map(async (t, i) => {
    if (i >= 12) return t;
    const art = await fetchIndividualArtwork(t.artist, t.title);
    return { ...t, artworkUrl: art };
  }));
  return { name: 'Импорт', tracks: hydrated };
}

async function buildRecommendations(userState) {
  const favs = userState.favorites || [];
  const seeds = [...favs, ...(userState.playlists || []).flatMap((p) => p.tracks || [])].filter((t) => !t.isLocal);
  if (seeds.length === 0) {
    const starter = await Promise.all([
      searchSoundCloud('Dark Phonk', 14).catch(() => []),
      searchSoundCloud('Synthwave Electronic', 14).catch(() => []),
      searchSoundCloud('Melodic Rap', 14).catch(() => []),
      searchSoundCloud('Deep House', 14).catch(() => [])
    ]);
    return {
      tracks: starter.flat().sort(() => Math.random() - 0.5).slice(0, 32),
      reasonText: 'Стартовая волна • Добавь треки в избранное для точного подбора'
    };
  }

  const scIds = seeds
    .filter((s) => String(s.id).startsWith('sc_'))
    .map((s) => s.id.slice(3))
    .filter(Boolean)
    .slice(0, 5);

  const favIds = new Set(favs.map((f) => f.id));
  const skippedIds = new Set(userState.taste?.skipped || []);

  const relatedBatches = await Promise.all(
    scIds.map((id) =>
      fetchSoundCloudJson((cid) => `https://api-v2.soundcloud.com/tracks/${id}/related?client_id=${cid}&limit=18`)
        .then((j) => (j.collection || []).map(parseSoundCloudTrack).filter(Boolean))
        .catch(() => [])
    )
  );

  const topArtists = Object.entries(userState.taste?.artists || {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([a]) => a);

  const topGenres = Object.entries(userState.taste?.genres || {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([g]) => g);

  const artistBatches = await Promise.all([
    ...(topArtists.length ? topArtists : [seeds[0].artist]).slice(0, 3).map((q) => searchSoundCloud(q, 15).catch(() => [])),
    ...topGenres.map((g) => searchSoundCloud(g, 12).catch(() => []))
  ]);

  const candidates = [...relatedBatches.flat(), ...artistBatches.flat()]
    .filter((t) => !favIds.has(t.id) && !skippedIds.has(t.id));

  const seen = new Set();
  const unique = [];
  for (const c of candidates) {
    if (!seen.has(c.id)) {
      seen.add(c.id);
      unique.push(c);
    }
  }

  return {
    tracks: unique.sort(() => Math.random() - 0.5).slice(0, 36),
    reasonText: topArtists.length > 0
      ? `На основе вкуса: ${topArtists.join(', ')}`
      : `Похожее на ${seeds[0].artist}`
  };
}

// -------------------- 4-Tier Lyrics & Tempo Scaling --------------------
function normalizeYo(s) {
  return String(s || '').replace(/ё/g, 'е').replace(/Ё/g, 'Е');
}

function normalizeMatch(s) {
  return normalizeYo(s).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}

function cleanLyricsQuery(rawTitle, rawArtist) {
  const combined = `${rawArtist || ''} ${rawTitle || ''}`;
  let explicitSpeed = null;
  const spdMatch = combined.match(/(?:^|[\s(\[|])(?:x\s*(\d(?:[.,]\d{1,2})?)|(\d(?:[.,]\d{1,2})?)\s*x)(?=$|[\s)\]|+])/i);
  if (spdMatch) {
    const v = parseFloat((spdMatch[1] || spdMatch[2]).replace(',', '.'));
    if (v >= 0.55 && v <= 1.85 && Math.abs(v - 1) >= 0.04) explicitSpeed = v;
  }
  const tempoMode = explicitSpeed > 1.04 ? 1
    : explicitSpeed && explicitSpeed < 0.96 ? -1
    : /sped\s*-?\s*up|speed\s*-?\s*up|nightcore|спидап|ускорен/i.test(combined) ? 1
    : /slowed|slow\s*down|daycore|замедлен/i.test(combined) ? -1 : 0;

  let title = String(rawTitle || '')
    .replace(/#\S+/g, ' ')
    .replace(/\([^)]*(?:official|audio|video|lyric|clip|remix|slowed|sped\s*-?\s*up|speed\s*-?\s*up|nightcore|reverb|prod\.?|explicit|clean|bonus|deluxe|remaster|live|acoustic|feat\.?|ft\.?|featuring|with|при\s+уч\.?|спидап|ускорен|замедлен)[^)]*\)/gi, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/【[^】]*】/g, ' ')
    .replace(/\s+(?:feat\.?|ft\.?|featuring|при\s+уч\.?|prod\.?\s*by)\s+.+$/i, '')
    .replace(/[|•~★☆♥♡⚡✨🔥💀🎧🎵🎶]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  let artistsRaw = String(rawArtist || '').replace(/\s+(?:feat\.?|ft\.?|featuring|при\s+уч\.?)\s+/gi, ', ').trim();
  const dashSplit = title.split(/\s*[–—]\s*|\s+-\s+/);
  if (dashSplit.length >= 2 && dashSplit[0].length >= 2 && dashSplit[1].length >= 2) {
    artistsRaw = dashSplit[0].trim();
    title = dashSplit.slice(1).join(' - ').trim();
  }
  const junkArtistRe = /(?:sped\s*-?\s*up|speed\s*-?\s*up|nightcore|slowed|reverb|archive|reupload|songs?\s*hub|user\d{4,}|unknown|^soundcloud$|^spotify$|^трек$)/i;
  const artists = artistsRaw.split(/\s*(?:,|&|;|\/|\+|×|\s+x\s+)\s*/i).map((s) => s.trim()).filter((s) => s.length >= 2 && !junkArtistRe.test(s));
  return { artist: artists[0] || '', artists, title: title || rawTitle, tempoMode, explicitSpeed };
}

const VOICE_PREFIX_RE = /^(?:\[(v\d+|p\d+)\]|<(v\d+|p\d+)>|\((v\d+|p\d+)\)|(v\d+|p\d+)\s*[:：\-])\s*(.+)$/i;
const GENIUS_SEC_RE = /^\[(куплет|припев|предприпев|бридж|интро|аутро|постприпев|переход|партия|вступление|концовка|сэмпл|интерлюдия|verse|chorus|pre-?chorus|post-?chorus|bridge|intro|outro|hook|refrain|part|interlude|skit|solo)[^:\]]*(?:[:—–-]\s*([^\]]+))?\]$/i;
const BARE_BRACKET_RE = /^\[[^\]]{2,64}\]$/;
const DUET_INLINE_RE = /\b(?:feat\.?|ft\.?|vs\.?|with|при\s+уч\.?)\b|[&×+,/]/i;

function extractVoicePrefixJs(raw) {
  const m = String(raw || '').match(VOICE_PREFIX_RE);
  if (!m) return { tag: null, text: raw };
  const tag = (m[1] || m[2] || m[3] || m[4] || '').toLowerCase() || null;
  return { tag, text: (m[5] || '').trim() || raw };
}

function assignSpeakerSidesJs(speakers) {
  const validUnique = [...new Set(speakers.filter(Boolean).map((s) => normalizeMatch(s)).filter(Boolean))];
  if (validUnique.length < 2) return speakers.map(() => 0);
  const soloMap = new Map();
  let prevSide = 0;
  let lastSpeaker = null;
  return speakers.map((sp) => {
    if (!sp) {
      prevSide = 0;
      return 0;
    }
    const isGroup = /[&+,/]/.test(sp) || /^(all|both|все|хор)$/i.test(sp.trim());
    if (isGroup) {
      prevSide = 0;
      return 0;
    }
    const norm = normalizeMatch(sp);
    let side = 0;
    if (soloMap.has(norm)) {
      side = soloMap.get(norm);
    } else if (soloMap.size === 0) {
      side = 0;
      soloMap.set(norm, side);
    } else if (soloMap.size === 1) {
      side = 1;
      soloMap.set(norm, side);
    } else if (lastSpeaker && lastSpeaker !== norm) {
      side = 1 - prevSide;
      soloMap.set(norm, side);
    } else {
      side = 0;
      soloMap.set(norm, side);
    }
    prevSide = side;
    lastSpeaker = norm;
    return side;
  });
}

function parsePlainLinesWithSpeakersJs(rawLines, knownArtists = []) {
  const sectionMem = new Map();
  let currentSpeaker = null;
  const collected = [];
  const inlinePrefixRe = /^([A-Za-zА-Яа-яЁё0-9._\-\s]{2,26}):\s+(.{3,})$/;
  const inlineCounts = new Map();
  for (const l of rawLines) {
    const m = l.trim().match(inlinePrefixRe);
    if (m) {
      const c = normalizeMatch(m[1]);
      if (c.length >= 2) inlineCounts.set(c, (inlineCounts.get(c) || 0) + 1);
    }
  }
  const normArtists = knownArtists.map((a) => normalizeMatch(a)).filter((a) => a.length >= 2);
  for (const raw of rawLines) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) continue;
    const secM = trimmed.match(GENIUS_SEC_RE);
    if (secM) {
      const base = secM[1].toLowerCase().replace(/\s*\d+$/, '');
      const sp = (secM[2] || '').trim();
      if (sp) {
        currentSpeaker = sp;
        sectionMem.set(base, sp);
      } else if (sectionMem.has(base)) {
        currentSpeaker = sectionMem.get(base);
      }
      continue;
    }
    if (BARE_BRACKET_RE.test(trimmed)) continue;
    const { tag, text: afterV } = extractVoicePrefixJs(trimmed);
    if (tag) {
      collected.push({ text: afterV, speaker: tag });
      continue;
    }
    const inM = trimmed.match(inlinePrefixRe);
    if (inM) {
      const pRaw = inM[1].trim();
      const pNorm = normalizeMatch(pRaw);
      const isKnown = normArtists.some((a) => a === pNorm || pNorm.includes(a) || a.includes(pNorm));
      const repeats = (inlineCounts.get(pNorm) || 0) >= 2 && inlineCounts.size >= 2;
      if (isKnown || repeats) {
        collected.push({ text: inM[2].trim(), speaker: pRaw });
        continue;
      }
    }
    collected.push({ text: trimmed, speaker: currentSpeaker });
  }
  const sides = assignSpeakerSidesJs(collected.map((c) => c.speaker));
  return collected.map((c, i) => ({ text: c.text, speakerSide: sides[i] }));
}

function decodeHtmlEntitiesJs(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function extractBalancedGeniusContainersJs(html) {
  const out = [];
  const openRe = /<div[^>]*data-lyrics-container="true"[^>]*>/gi;
  const divRe = /<(\/?)div\b[^>]*>/gi;
  let m;
  let searchFrom = 0;
  while (searchFrom < html.length) {
    openRe.lastIndex = searchFrom;
    m = openRe.exec(html);
    if (!m) break;
    let depth = 1;
    divRe.lastIndex = m.index + m[0].length;
    let endPos = -1;
    let tm;
    while ((tm = divRe.exec(html))) {
      if (tm[1] === '/') depth -= 1;
      else depth += 1;
      if (depth === 0) {
        endPos = tm.index;
        searchFrom = divRe.lastIndex;
        break;
      }
    }
    if (endPos > m.index + m[0].length) {
      const inner = html.slice(m.index + m[0].length, endPos)
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, '');
      out.push(decodeHtmlEntitiesJs(inner));
    } else {
      searchFrom = m.index + m[0].length;
    }
  }
  return out;
}

async function fetchGeniusRawLinesJs(parsed, canonical) {
  try {
    const qArt = canonical?.artist || parsed.artist || '';
    const qTitle = canonical?.title || parsed.title || '';
    const queries = [...new Set([`${qArt} ${qTitle}`.trim(), qTitle.trim()].filter(Boolean))];
    const qNorm = normalizeMatch(qTitle);
    const qTokens = new Set(qNorm.split(' ').filter((w) => w.length >= 2));
    let bestUrl = null;
    let bestSc = 0;

    for (const qStr of queries) {
      const ctrl = new AbortController();
      const tm = setTimeout(() => ctrl.abort(), 2400);
      try {
        const sr = await fetch(`https://genius.com/api/search/multi?q=${encodeURIComponent(qStr)}`, {
          headers: { 'User-Agent': UA },
          signal: ctrl.signal
        });
        clearTimeout(tm);
        if (!sr.ok) continue;
        const sj = await sr.json();
        const sections = sj?.response?.sections || [];
        for (const sec of sections) {
          if (sec.type !== 'song') continue;
          for (const hit of sec.hits || []) {
            const res = hit.result;
            if (!res?.url?.startsWith('https://genius.com/')) continue;
            const cNorm = normalizeMatch(res.title || '');
            const cTokens = cNorm.split(' ').filter((w) => w.length >= 2);
            const ov = qTokens.size ? [...qTokens].filter((t) => cTokens.some((ct) => ct === t || ct.includes(t))).length / qTokens.size : 0;
            if (ov < 0.45 && !cNorm.includes(qNorm)) continue;
            let sc = ov * 60 + (cNorm === qNorm ? 50 : 0);
            const aNorm = normalizeMatch(res.artist_names || '');
            if (parsed.artists.some((a) => aNorm.includes(normalizeMatch(a))) || (qArt && aNorm.includes(normalizeMatch(qArt)))) sc += 60;
            if (sc > bestSc) {
              bestSc = sc;
              bestUrl = res.url;
            }
          }
        }
        if (bestUrl) break;
      } catch {
        clearTimeout(tm);
      }
    }
    if (!bestUrl) return null;
    const ctrl2 = new AbortController();
    const tm2 = setTimeout(() => ctrl2.abort(), 2500);
    const pr = await fetch(bestUrl, { headers: { 'User-Agent': UA }, signal: ctrl2.signal });
    clearTimeout(tm2);
    if (!pr.ok) return null;
    const html = await pr.text();
    const lines = extractBalancedGeniusContainersJs(html)
      .join('\n')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('See ') && !/embed|contributors/i.test(l));
    return lines.length >= 3 ? lines : null;
  } catch {
    return null;
  }
}

async function enrichDuetSidesWithGeniusJs(lines, parsed, canonical) {
  const rawGenius = await fetchGeniusRawLinesJs(parsed, canonical);
  if (!rawGenius) return null;
  const genAttributed = parsePlainLinesWithSpeakersJs(rawGenius, parsed.artists);
  if (!genAttributed.some((g) => g.speakerSide === 1)) return null;

  const genEntries = genAttributed
    .map((g) => {
      const norm = normalizeMatch(g.text);
      const tok = new Set(norm.split(' ').filter((w) => w.length >= 2));
      return norm.length >= 3 ? { norm, tok, speakerSide: g.speakerSide } : null;
    })
    .filter(Boolean);
  if (!genEntries.length) return null;

  let cursor = 0;
  const assigned = lines.map((line) => {
    const lNorm = normalizeMatch(line.text);
    if (lNorm.length < 3) return -1;
    const lTok = lNorm.split(' ').filter((w) => w.length >= 2);
    const findBest = (from, to) => {
      let bestIdx = -1;
      let bestSc = 0;
      for (let gi = from; gi < Math.min(to, genEntries.length); gi++) {
        const ge = genEntries[gi];
        let sc = 0;
        if (lNorm === ge.norm) sc = 100;
        else if (lNorm.length >= 7 && ge.norm.length >= 7 && (lNorm.includes(ge.norm) || ge.norm.includes(lNorm))) sc = 84;
        else if (lTok.length && ge.tok.size) {
          const hits = lTok.filter((t) => [...ge.tok].some((gt) => gt === t || (t.length >= 4 && gt.includes(t)))).length;
          const ov = hits / lTok.length;
          if (ov >= 0.65) sc = ov * 75;
        }
        if (sc > bestSc) {
          bestSc = sc;
          bestIdx = gi;
          if (sc === 100) break;
        }
      }
      return bestIdx >= 0 ? { idx: bestIdx, side: genEntries[bestIdx].speakerSide } : null;
    };
    const hit = findBest(cursor, cursor + 8);
    if (hit) {
      cursor = hit.idx + 1;
      return hit.side;
    }
    return -1;
  });

  let carry = 0;
  for (let i = 0; i < assigned.length; i++) {
    if (assigned[i] >= 0) carry = assigned[i];
    else assigned[i] = carry;
  }
  if (assigned.length >= 5) {
    for (let i = 1; i < assigned.length - 1; i++) {
      if (assigned[i] !== assigned[i - 1] && assigned[i] !== assigned[i + 1] && assigned[i - 1] === assigned[i + 1]) {
        assigned[i] = assigned[i - 1];
      }
    }
    for (let i = 1; i < assigned.length - 2; i++) {
      if (assigned[i] === assigned[i + 1] && assigned[i] !== assigned[i - 1] && assigned[i - 1] === assigned[i + 2]) {
        assigned[i] = assigned[i - 1];
        assigned[i + 1] = assigned[i - 1];
      }
    }
  }
  if (!assigned.some((s) => s === 1)) return null;
  return lines.map((l, idx) => ({ ...l, speakerSide: assigned[idx] }));
}

function parseLrcWithWords(lrcText, refDurationMs) {
  const timeRegex = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,4}))?\]/g;
  const wordRegex = /<(\d{1,3}):(\d{2})(?:[.:](\d{1,4}))?>([^<]+)/g;
  const creditRe = /^(?:作词|作曲|编曲|混音|母带|lyrics\s*by|written\s*by|produced\s*by)\s*[:：]/i;
  const rows = [];
  for (const line of String(lrcText || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const matches = [...trimmed.matchAll(timeRegex)];
    if (matches.length === 0) continue;
    const last = matches[matches.length - 1];
    const rawContent = trimmed.slice(last.index + last[0].length).trim();
    const cleanNoWord = rawContent.replace(wordRegex, '$4').replace(/\s+/g, ' ').trim();
    if (!cleanNoWord || creditRe.test(cleanNoWord) || BARE_BRACKET_RE.test(cleanNoWord)) continue;
    const { tag, text: cleanText } = extractVoicePrefixJs(cleanNoWord);
    for (const m of matches) {
      const min = Number(m[1] || 0);
      const sec = Number(m[2] || 0);
      const fr = String(m[3] || '').slice(0, 3).padEnd(3, '0');
      const ms = Number(fr || 0);
      rows.push({ timeMs: (min * 60 + sec) * 1000 + ms, rawContent, text: cleanText, voiceTag: tag });
    }
  }
  rows.sort((a, b) => a.timeMs - b.timeMs);
  const sides = assignSpeakerSidesJs(rows.map((r) => r.voiceTag));
  return rows.map((row, idx) => {
    const nextStart = rows[idx + 1]?.timeMs || Math.max(row.timeMs + 3200, refDurationMs || row.timeMs + 3200);
    const gap = Math.max(450, nextStart - row.timeMs);
    const tokens = row.text.split(/\s+/).filter(Boolean);
    const singWin = Math.min(gap, Math.max(700, tokens.length * 360 + 220));
    const words = tokens.map((w, wi) => ({
      startMs: row.timeMs + Math.round((wi / Math.max(1, tokens.length)) * singWin),
      text: w
    }));
    return { timeMs: row.timeMs, endMs: row.timeMs + singWin, text: row.text, words, speakerSide: sides[idx] || 0 };
  });
}

async function resolveCanonicalCatalogMeta(artist, title, durationMs = 0) {
  const q = `${artist} ${title}`.trim() || title;
  if (!q) return null;
  const nArt = normalizeMatch(artist || '');
  const tTokens = normalizeMatch(title || '').split(' ').filter((w) => w.length >= 2);
  const checkMatch = (cArt, cTitle) => {
    const ncArt = normalizeMatch(cArt);
    if (nArt.length >= 2 && !(ncArt.includes(nArt) || nArt.includes(ncArt))) return false;
    if (tTokens.length > 0) {
      const cTok = normalizeMatch(cTitle).split(' ').filter((w) => w.length >= 2);
      const ov = tTokens.filter((t) => cTok.some((ct) => ct.includes(t) || t.includes(ct))).length / tTokens.length;
      if (ov < 0.5) return false;
    }
    return true;
  };
  try {
    const dr = await fetch(`https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=5`, { headers: { 'User-Agent': UA } });
    if (dr.ok) {
      const dj = await dr.json();
      const hit = (dj.data || []).find((x) => x.title && x.artist?.name && checkMatch(x.artist.name, x.title_short || x.title));
      if (hit) return { artist: hit.artist.name, title: hit.title_short || hit.title, durationMs: Number(hit.duration || 0) * 1000 };
    }
  } catch {}
  try {
    const ir = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(q)}&entity=song&limit=4`, { headers: { 'User-Agent': UA } });
    if (ir.ok) {
      const ij = await ir.json();
      const hit = (ij.results || []).find((x) => x.trackName && x.artistName && checkMatch(x.artistName, x.trackName));
      if (hit) {
        return { artist: hit.artistName, title: hit.trackName, durationMs: Number(hit.trackTimeMillis || 0) };
      }
    }
  } catch {}
  return null;
}

const FEAT_INLINE_RE = /\b(?:feat\.?|ft\.?|featuring|vs\.?|with|при\s+уч\.?)\b/i;
const ARTIST_COLLAB_SEP_RE = /\s*(?:,|&|;|×|\s+x\s+|\s+и\s+)\s*/i;

function looksLikeCollabArtistJs(str) {
  if (!str) return false;
  const cleaned = String(str).replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').trim();
  if (FEAT_INLINE_RE.test(cleaned)) return true;
  const junkRe = /(?:sped\s*-?\s*up|speed\s*-?\s*up|nightcore|slowed|reverb|archive|reupload|songs?\s*hub|user\d{4,}|unknown)/i;
  const parts = cleaned.split(ARTIST_COLLAB_SEP_RE).map((s) => s.trim()).filter((s) => s.length >= 2 && !junkRe.test(s));
  return new Set(parts.map((p) => p.toLowerCase())).size >= 2;
}

async function fetchLyrics(rawTitle, rawArtist, durationMs = 0) {
  const parsed = cleanLyricsQuery(rawTitle, rawArtist);
  const key = `v7|${parsed.tempoMode}|${normalizeMatch(parsed.artist)}|${normalizeMatch(parsed.title)}|${Math.floor(durationMs / 4000)}`;
  if (lyricsCache.has(key)) return lyricsCache.get(key);

  const buildUrls = (p) => {
    const list = [];
    if (p.artist && p.title) {
      list.push(`https://lrclib.net/api/search?track_name=${encodeURIComponent(p.title)}&artist_name=${encodeURIComponent(p.artist)}`);
      list.push(`https://lrclib.net/api/search?q=${encodeURIComponent(`${p.artist} ${p.title}`)}`);
    }
    if (p.artists[1]) list.push(`https://lrclib.net/api/search?q=${encodeURIComponent(`${p.artists[1]} ${p.title}`)}`);
    if (p.title) {
      list.push(`https://lrclib.net/api/search?track_name=${encodeURIComponent(p.title)}`);
      list.push(`https://lrclib.net/api/search?q=${encodeURIComponent(normalizeYo(p.title))}`);
    }
    return [...new Set(list)];
  };

  let bestSynced = null;
  let bestScore = -999;
  let bestPlainHint = '';
  let bestCandArtistHint = '';
  let plainFallback = null;

  const scanLrclib = async (urls, p) => {
    const qTitle = normalizeMatch(p.title);
    const qTokens = qTitle.split(' ').filter((w) => w.length >= 2);
    for (const url of urls) {
      try {
        const r = await fetch(url, { headers: { 'User-Agent': 'VibeMusicMiniApp/2.0' } });
        if (!r.ok) continue;
        const arr = await r.json();
        if (!Array.isArray(arr)) continue;
        for (const item of arr) {
          const rawTrackName = String(item.trackName || '');
          const cleanTrackPart = rawTrackName.split(/\s+[–—-]\s+/)[1] || rawTrackName;
          const cTitle = normalizeMatch(cleanTrackPart);
          const fullTrackNorm = normalizeMatch(rawTrackName);
          const cTokens = cTitle.split(' ').filter((w) => w.length >= 2);
          const cArt = normalizeMatch(item.artistName || '');
          const matchesArt = p.artists.some((a) => {
            const na = normalizeMatch(a);
            return na.length >= 2 && (cArt.includes(na) || na.includes(cArt) || fullTrackNorm.includes(na));
          });
          // Strict artist verification: never return lyrics of a different artist when we know who the artist is
          if (p.artists.length > 0 && !matchesArt) continue;
          const titleOv = qTokens.length ? qTokens.filter((t) => cTokens.some((ct) => ct === t || ct.includes(t) || t.includes(ct))).length / qTokens.length : 1;
          if (titleOv < 0.55 && !cTitle.includes(qTitle) && !qTitle.includes(cTitle)) continue;
          if (!p.artists.length && qTokens.length >= 2 && titleOv < 0.65) continue;

          let sc = matchesArt ? 85 : 15;
          if (cTitle === qTitle) sc += 75;
          else if (cTitle.includes(qTitle) || qTitle.includes(cTitle)) sc += 38;
          sc += Math.round(titleOv * 40);
          const cDur = Number(item.duration || 0) * 1000;
          if (durationMs > 15000 && cDur > 15000) {
            const ratio = cDur / durationMs;
            const diff = Math.abs(cDur - durationMs) / 1000;
            if (p.tempoMode > 0 && ratio >= 1.07 && ratio <= 1.65) sc += 140;
            else if (p.tempoMode < 0 && ratio >= 0.60 && ratio <= 0.94) sc += 140;
            else sc += diff <= 3 ? 200 : diff <= 6 ? 140 : diff <= 15 ? 45 : -110;
          }

          if (item.syncedLyrics && sc > bestScore) {
            const lines = parseLrcWithWords(item.syncedLyrics, cDur || durationMs);
            if (lines.length >= 3) {
              bestScore = sc;
              bestPlainHint = item.plainLyrics || '';
              bestCandArtistHint = item.artistName || '';
              let detectedSpeed = 1.0;
              if (durationMs > 15000 && cDur > 15000) {
                const ratio = cDur / durationMs;
                const lastT = lines[lines.length - 1]?.timeMs || 0;
                if (p.tempoMode > 0 && ratio >= 1.05 && ratio <= 1.78) detectedSpeed = Number(ratio.toFixed(2));
                else if (p.tempoMode < 0 && ratio >= 0.55 && ratio <= 0.95) detectedSpeed = Number(ratio.toFixed(2));
                else if (p.explicitSpeed) detectedSpeed = p.explicitSpeed;
                else if (ratio >= 1.18 && ratio <= 1.55 && lastT > durationMs + 9000) detectedSpeed = Number(ratio.toFixed(2));
              }
              bestSynced = { synced: true, lines, detectedSpeed, originalDurationMs: cDur, source: 'LRCLIB' };
            }
          } else if (!plainFallback && item.plainLyrics) {
            const lines = parsePlainLinesWithSpeakersJs(String(item.plainLyrics).split(/\r?\n/), parsed.artists)
              .map((g) => ({ timeMs: -1, endMs: -1, text: g.text, words: [], speakerSide: g.speakerSide }));
            if (lines.length >= 3) {
              bestPlainHint = item.plainLyrics;
              bestCandArtistHint = item.artistName || '';
              plainFallback = { synced: false, lines, detectedSpeed: 1.0, source: 'LRCLIB' };
            }
          }
        }
        if (bestSynced && bestScore >= 240) break;
      } catch {}
    }
  };

  await scanLrclib(buildUrls(parsed), parsed);

  let canonical = null;
  if (!bestSynced || bestScore < 130) {
    canonical = await resolveCanonicalCatalogMeta(parsed.artist, parsed.title, durationMs);
    if (canonical) {
      const cp = cleanLyricsQuery(canonical.title, canonical.artist);
      await scanLrclib(buildUrls(cp), cp);
    }
  }

  // Fallback to Lyrics.ovh + Genius plain lyrics
  if (!bestSynced && !plainFallback) {
    const artForOvh = canonical?.artist || parsed.artist;
    const titleForOvh = canonical?.title || parsed.title;
    if (artForOvh && titleForOvh) {
      try {
        const or = await fetch(`https://api.lyrics.ovh/v1/${encodeURIComponent(artForOvh)}/${encodeURIComponent(titleForOvh)}`);
        if (or.ok) {
          const oj = await or.json();
          const lines = String(oj.lyrics || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
            .map((text) => ({ timeMs: -1, endMs: -1, text, words: [], speakerSide: 0 }));
          if (lines.length >= 3) plainFallback = { synced: false, lines, detectedSpeed: 1.0, source: 'Lyrics.ovh' };
        }
      } catch {}
    }
    if (!plainFallback) {
      const rawG = await fetchGeniusRawLinesJs(parsed, canonical);
      if (rawG) {
        const lines = parsePlainLinesWithSpeakersJs(rawG, parsed.artists)
          .map((g) => ({ timeMs: -1, endMs: -1, text: g.text, words: [], speakerSide: g.speakerSide }));
        if (lines.length >= 3) plainFallback = { synced: false, lines, detectedSpeed: 1.0, source: 'Genius' };
      }
    }
  }

  // Short-timeout fallback to NetEase synced .lrc
  if (!bestSynced) {
    try {
      const ctrl = new AbortController();
      const tm = setTimeout(() => ctrl.abort(), 2200);
      const q = encodeURIComponent(`${canonical?.artist || parsed.artist} ${canonical?.title || parsed.title}`.trim());
      const nr = await fetch(`https://music.163.com/api/search/get/web?s=${q}&type=1&offset=0&limit=3`, {
        headers: { 'User-Agent': UA, Referer: 'https://music.163.com/' },
        signal: ctrl.signal
      });
      clearTimeout(tm);
      if (nr.ok) {
        const nj = await nr.json();
        const songs = nj?.result?.songs || [];
        const qNormT = normalizeMatch(canonical?.title || parsed.title || '');
        const song = songs.find((s) => {
          const sn = normalizeMatch(s.name || '');
          const sa = normalizeMatch((s.artists || []).map((a) => a.name).join(' '));
          const titleOk = sn === qNormT || sn.includes(qNormT) || qNormT.includes(sn);
          const artOk = parsed.artists.length === 0 || parsed.artists.some((a) => {
            const na = normalizeMatch(a);
            return na.length >= 2 && (sa.includes(na) || na.includes(sa));
          });
          return titleOk && artOk;
        });
        if (song?.id) {
          const lr = await fetch(`https://music.163.com/api/song/lyric?id=${song.id}&lv=1&tv=-1`, {
            headers: { 'User-Agent': UA, Referer: 'https://music.163.com/' }
          });
          if (lr.ok) {
            const lj = await lr.json();
            const rawLrc = lj?.lrc?.lyric || '';
            const lines = parseLrcWithWords(rawLrc, Number(song.duration || durationMs));
            if (lines.length >= 3) {
              bestSynced = { synced: true, lines, detectedSpeed: 1.0, originalDurationMs: Number(song.duration || 0), source: 'NetEase' };
            }
          }
        }
      }
    } catch {}
  }

  let finalRes = bestSynced || plainFallback || { synced: false, lines: [], detectedSpeed: 1.0, source: '' };
  const isDuetTrack = parsed.artists.length >= 2 ||
    FEAT_INLINE_RE.test(rawTitle || '') ||
    looksLikeCollabArtistJs(rawArtist) ||
    looksLikeCollabArtistJs(bestCandArtistHint) ||
    (canonical && looksLikeCollabArtistJs(canonical.artist));
  if (isDuetTrack && finalRes.lines.length >= 4 && finalRes.lines.every((l) => !l.speakerSide)) {
    const attributed = await enrichDuetSidesWithGeniusJs(finalRes.lines, parsed, canonical);
    if (attributed) finalRes = { ...finalRes, lines: attributed };
  }
  if (finalRes.lines.length > 0) lyricsCache.set(key, finalRes);
  return finalRes;
}

async function fetchMotionCover(title, artist) {
  const parsed = cleanLyricsQuery(title, artist);
  const key = `v2|${parsed.artist.toLowerCase()}|${parsed.title.toLowerCase()}`;
  if (canvasCache.has(key)) return canvasCache.get(key);
  try {
    const tNorm = normalizeMatch(parsed.title || '');
    const tTok = tNorm.split(' ').filter((w) => w.length >= 2);
    const aNorm = normalizeMatch(parsed.artist || '');
    const aTok = aNorm.split(' ').filter((w) => w.length >= 2);
    if (!tNorm) return null;

    const term = encodeURIComponent(`${parsed.artist} ${parsed.title}`.trim());
    const searchRes = await fetch(`https://itunes.apple.com/search?term=${term}&entity=song&limit=5`, { headers: { 'User-Agent': UA } });
    if (!searchRes.ok) return null;
    const data = await searchRes.json();
    const hit = (data.results || []).find((x) => {
      if (!String(x.collectionViewUrl || '').startsWith('https://music.apple.com/')) return false;
      const cnT = normalizeMatch(x.trackName || '');
      const cnA = normalizeMatch(x.artistName || '');
      const cTokT = cnT.split(' ').filter((w) => w.length >= 2);
      const tOk = cnT === tNorm || cnT.includes(tNorm) || (tTok.length > 0 && tTok.filter((t) => cTokT.some((ct) => ct === t || (t.length >= 4 && ct.includes(t)))).length / tTok.length >= 0.85);
      if (!tOk) return false;
      if (aTok.length > 0) {
        const cTokA = cnA.split(' ').filter((w) => w.length >= 2);
        const aOk = cnA.includes(aNorm) || aNorm.includes(cnA) || aTok.some((t) => cTokA.includes(t));
        if (!aOk) return false;
      }
      return true;
    });
    const albumUrl = hit?.collectionViewUrl;
    if (!albumUrl) return null;
    const pageRes = await fetch(albumUrl, { headers: { 'User-Agent': UA } });
    if (!pageRes.ok) return null;
    const html = await pageRes.text();
    const mvod = [...html.matchAll(/https:\/\/mvod\.itunes\.apple\.com\/[^"'\\\s<>]+\.m3u8[^"'\\\s<>]*/g)]
      .map((m) => m[0].replace(/\\u002F/g, '/'));
    const chosen = mvod.find((u) => /Portrait|Tall|3x4/i.test(u)) || mvod[0] || null;
    if (chosen) canvasCache.set(key, chosen);
    return chosen;
  } catch {
    return null;
  }
}

// -------------------- Express Routes --------------------
const app = express();
app.use(express.json({ limit: '2mb' }));

let menuConfiguredForUrl = '';
app.use((req, _res, next) => {
  const proto = req.headers['x-forwarded-proto'] || req.protocol;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (proto === 'https' && host && !detectedPublicUrl) {
    detectedPublicUrl = `https://${host}`.replace(/\/+$/, '');
    ensureBotMenuButton(detectedPublicUrl).catch(() => {});
  }
  next();
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (_req, res) => {
  res.json({ ok: true, botConfigured: Boolean(BOT_TOKEN), publicUrl: detectedPublicUrl || null });
});

app.post('/api/auth/telegram', (req, res) => {
  const verifiedUser = verifyTelegramInitData(req.body?.initData || '');
  if (!verifiedUser) {
    return res.json({ verified: false, user: null, state: loadUserData('guest_demo') });
  }
  return res.json({ verified: true, user: verifiedUser, state: loadUserData(verifiedUser.id) });
});

app.post('/api/user/state', (req, res) => {
  const verifiedUser = verifyTelegramInitData(req.body?.initData || '');
  const userId = verifiedUser ? verifiedUser.id : 'guest_demo';
  const cur = loadUserData(userId);
  const b = req.body || {};
  const next = {
    theme: b.theme === 'blue' ? 'blue' : (b.theme === 'violet' ? 'violet' : cur.theme),
    glass: b.glass ? {
      enabled: Boolean(b.glass.enabled),
      transparency: Math.max(0.05, Math.min(0.9, Number(b.glass.transparency ?? 0.45))),
      blurPx: Math.max(0, Math.min(50, Number(b.glass.blurPx ?? 28)))
    } : cur.glass,
    canvasEnabled: typeof b.canvasEnabled === 'boolean' ? b.canvasEnabled : cur.canvasEnabled,
    eqEnabled: typeof b.eqEnabled === 'boolean' ? b.eqEnabled : cur.eqEnabled,
    eqPreset: typeof b.eqPreset === 'string' ? b.eqPreset : cur.eqPreset,
    eqBands: Array.isArray(b.eqBands) && b.eqBands.length === 5 ? b.eqBands.map((v) => Number(v) || 0) : cur.eqBands,
    favorites: Array.isArray(b.favorites) ? b.favorites.slice(0, 400) : cur.favorites,
    playlists: Array.isArray(b.playlists) ? b.playlists.slice(0, 80) : cur.playlists,
    taste: b.taste || cur.taste,
    lyricSync: b.lyricSync || cur.lyricSync,
    playbackRate: typeof b.playbackRate === 'number'
      ? Math.max(0.5, Math.min(2.0, Math.round(b.playbackRate * 100) / 100))
      : cur.playbackRate,
    pitchMode: typeof b.pitchMode === 'boolean' ? b.pitchMode : cur.pitchMode
  };
  saveUserData(userId, next);
  res.json({ ok: true, verified: Boolean(verifiedUser), state: next });
});

app.get('/api/search', async (req, res) => {
  try {
    const tracks = await searchMusic(String(req.query.q || 'Phonk'));
    res.json({ tracks });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Search failed', tracks: [] });
  }
});

app.post('/api/recommendations', async (req, res) => {
  try {
    const verifiedUser = verifyTelegramInitData(req.body?.initData || '');
    const userState = loadUserData(verifiedUser ? verifiedUser.id : 'guest_demo');
    const feed = await buildRecommendations(userState);
    res.json(feed);
  } catch {
    res.json({ tracks: [], reasonText: 'Не удалось обновить волну' });
  }
});

app.post('/api/import', async (req, res) => {
  try {
    const result = await importFromSpotifyOrText(req.body?.input || '');
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message || 'Ошибка импорта' });
  }
});

app.get('/api/resolve', async (req, res) => {
  try {
    const id = String(req.query.id || '');
    const title = String(req.query.title || '');
    const artist = String(req.query.artist || '');
    if (!id) return res.status(400).json({ error: 'Missing id' });
    const resolved = await resolveTrackStream(id, title, artist);
    if (resolved.isHls) {
      return res.json({ streamUrl: resolved.url, isHls: true, formatInfo: resolved.format });
    }
    return res.json({
      streamUrl: `/api/audio?id=${encodeURIComponent(id)}&title=${encodeURIComponent(title)}&artist=${encodeURIComponent(artist)}`,
      isHls: false,
      formatInfo: resolved.format
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Resolve failed' });
  }
});

function serveCachedAudioRange(req, res, cached, dlHeaders) {
  const total = cached.buf.length;
  res.setHeader('accept-ranges', 'bytes');
  res.setHeader('content-type', cached.contentType || 'audio/mpeg');
  res.setHeader('cache-control', 'no-store');
  if (dlHeaders) dlHeaders();

  const rangeHeader = String(req.headers.range || '');
  const m = rangeHeader.match(/bytes=(\d+)-(\d*)/i);
  if (m) {
    const start = Math.min(total - 1, Math.max(0, Number(m[1])));
    const end = m[2] ? Math.min(total - 1, Math.max(start, Number(m[2]))) : total - 1;
    res.status(206);
    res.setHeader('content-range', `bytes ${start}-${end}/${total}`);
    res.setHeader('content-length', String(end - start + 1));
    res.end(cached.buf.subarray(start, end + 1));
  } else {
    res.status(200);
    res.setHeader('content-length', String(total));
    res.end(cached.buf);
  }
}

async function cacheProgressiveAudioLossless(id, url) {
  if (progressiveAudioCache.has(id)) return progressiveAudioCache.get(id);
  if (progressiveAudioInflight.has(id)) return progressiveAudioInflight.get(id);
  const p = (async () => {
    try {
      const resp = await fetch(url, { headers: { 'User-Agent': UA } });
      if (!resp.ok || !resp.body) return null;
      const contentType = resp.headers.get('content-type') || 'audio/mpeg';
      const chunks = [];
      let totalBytes = 0;
      const MAX_BYTES = 28 * 1024 * 1024;
      for await (const chunk of Readable.fromWeb(resp.body)) {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += b.length;
        if (totalBytes > MAX_BYTES) return null;
        chunks.push(b);
      }
      const entry = { buf: Buffer.concat(chunks), contentType, at: Date.now() };
      while (progressiveAudioCache.size >= 6) {
        const oldestKey = progressiveAudioCache.keys().next().value;
        progressiveAudioCache.delete(oldestKey);
      }
      progressiveAudioCache.set(id, entry);
      return entry;
    } catch {
      return null;
    } finally {
      progressiveAudioInflight.delete(id);
    }
  })();
  progressiveAudioInflight.set(id, p);
  return p;
}

app.get('/api/audio', async (req, res) => {
  try {
    const id = String(req.query.id || '');
    const title = String(req.query.title || '');
    const artist = String(req.query.artist || '');
    if (!id) return res.status(400).end();
    const resolved = await resolveTrackStream(id, title, artist);
    const applyDlHeaders = () => {
      if (req.query.download === '1') {
        const safeName = `${artist || 'VibeMusic'} - ${title || id}`.replace(/[\\/:*?"<>|]/g, '_').slice(0, 80);
        res.setHeader('content-disposition', `attachment; filename="${encodeURIComponent(safeName)}.mp3"`);
      }
    };

    const cached = progressiveAudioCache.get(id);
    if (cached) {
      return serveCachedAudioRange(req, res, cached, applyDlHeaders);
    }

    const headers = { 'User-Agent': UA };
    if (req.headers.range) headers.Range = req.headers.range;

    const upstream = await fetch(resolved.url, { headers });
    if (!upstream.ok && upstream.status !== 206) return res.status(upstream.status).end();

    // If client requested a Range seek but upstream ignored it (returned 200 without content-range), buffer lossless & serve true 206
    const hasValidRange = upstream.status === 206 && Boolean(upstream.headers.get('content-range'));
    if (req.headers.range && !hasValidRange && req.query.download !== '1') {
      const filled = await cacheProgressiveAudioLossless(id, resolved.url);
      if (filled) return serveCachedAudioRange(req, res, filled, applyDlHeaders);
    }

    res.status(upstream.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const val = upstream.headers.get(h);
      if (val) res.setHeader(h, val);
    }
    if (!upstream.headers.get('accept-ranges') && (upstream.headers.get('content-length') || upstream.headers.get('content-range'))) {
      res.setHeader('accept-ranges', 'bytes');
    }
    applyDlHeaders();
    res.setHeader('cache-control', 'no-store');
    if (req.query.download !== '1' && !req.headers.range) {
      cacheProgressiveAudioLossless(id, resolved.url).catch(() => {});
    }
    if (upstream.body) Readable.fromWeb(upstream.body).pipe(res);
    else res.end();
  } catch {
    if (!res.headersSent) res.status(502).end();
  }
});

app.get('/api/lyrics', async (req, res) => {
  try {
    const result = await fetchLyrics(String(req.query.title || ''), String(req.query.artist || ''), Number(req.query.durationMs || 0));
    res.json(result);
  } catch {
    res.json({ synced: false, lines: [], detectedSpeed: 1.0, source: '' });
  }
});

app.get('/api/canvas', async (req, res) => {
  try {
    const videoUrl = await fetchMotionCover(String(req.query.title || ''), String(req.query.artist || ''));
    res.json({ videoUrl: videoUrl || null });
  } catch {
    res.json({ videoUrl: null });
  }
});

// -------------------- Telegram Bot --------------------
async function tgApi(method, payload) {
  if (!BOT_TOKEN) return null;
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return res.json();
}

async function ensureBotMenuButton(url) {
  if (!BOT_TOKEN || !url || !url.startsWith('https://') || menuConfiguredForUrl === url) return;
  menuConfiguredForUrl = url;
  try {
    await tgApi('setChatMenuButton', {
      menu_button: { type: 'web_app', text: 'Открыть VibeMusic', web_app: { url } }
    });
  } catch {}
}

let updateOffset = 0;
async function pollTelegramUpdates() {
  if (!BOT_TOKEN) return;
  while (true) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/getUpdates?timeout=25&offset=${updateOffset}`, {
        signal: AbortSignal.timeout(32000)
      });
      const json = await res.json();
      if (json?.ok && Array.isArray(json.result)) {
        for (const upd of json.result) {
          updateOffset = Math.max(updateOffset, upd.update_id + 1);
          const msg = upd.message;
          if (!msg?.text) continue;
          if (msg.text.startsWith('/start')) {
            const firstName = msg.from?.first_name || 'друг';
            const payload = {
              chat_id: msg.chat.id,
              text: `Привет, ${firstName}! 🎧\n\nДобро пожаловать в VibeMusic — умная волна, эквалайзер, живой текст, видеообложки и чёрно-фиолетовая / чёрно-синяя темы прямо внутри Telegram.`
            };
            if (detectedPublicUrl && detectedPublicUrl.startsWith('https://')) {
              payload.reply_markup = {
                inline_keyboard: [[{ text: '🎵 Открыть VibeMusic', web_app: { url: detectedPublicUrl } }]]
              };
            }
            await tgApi('sendMessage', payload);
          }
        }
      } else if (json?.error_code === 409) {
        await new Promise((r) => setTimeout(r, 5000));
      }
    } catch {
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

app.listen(PORT, () => {
  console.log(`VibeMusic Mini App server listening on port ${PORT}`);
  if (detectedPublicUrl) ensureBotMenuButton(detectedPublicUrl);
  if (BOT_TOKEN) pollTelegramUpdates();
});
