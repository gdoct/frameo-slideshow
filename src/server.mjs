// Photo service for the Frameo launcher.
//
// Reads the image assets of one Immich album and hands them out to the frame in
// random order: every photo once before any repeats. The frame never talks to
// Immich itself; images are proxied through /photo/<id>, so the API key stays here.
//
//   GET /api/next?count=12   -> { album, photos: [{ id, url }] }   (url is relative)
//   GET /photo/<id>          -> Immich "preview" rendition (~1440px JPEG/WebP)
//   GET /api/info/<id>       -> { date, folder, fileName, place, camera, people, description, favorite }
//   GET /health              -> { album, images, refreshedAt, error }
//
// Guest Wi-Fi code, home LAN only (WIFI_ALLOW, default 192.168.2.0/24):
//   GET /wifi                -> full-screen page with the QR code, SSID and password (NL/EN)
//   GET /api/wifi            -> wifi.json as exported by wifi-portal
//   GET /wifi/qr.png         -> qr.png as exported by wifi-portal
//
// Settings come from the environment, see .env.example.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';

const env = process.env;
const IMMICH_URL = (env.IMMICH_URL || '').replace(/\/+$/, '');
const API_KEY = env.IMMICH_API_KEY || '';
const ALBUM = (env.IMMICH_ALBUM || 'Guido').trim();
const LISTEN_PORT = Number(env.LISTEN_PORT) || 8080;
const REFRESH_MS = (Number(env.REFRESH_MINUTES) || 60) * 60_000;
const MAX_COUNT = 50;
const INFO_CACHE = 500;
const WIFI_DIR = (env.WIFI_DIR || '/wifi').replace(/\/+$/, '');
const WIFI_ALLOW = (env.WIFI_ALLOW || '192.168.2.0/24').split(',').map(s => s.trim()).filter(Boolean);

if (!IMMICH_URL || !API_KEY) {
  console.error('IMMICH_URL and IMMICH_API_KEY must be set (see .env.example)');
  process.exit(1);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let albumName = null;
let ids = [];               // image asset ids in the album
let known = new Set(ids);   // only these may be fetched through /photo/
let deck = [];              // ids not yet handed out in this round
let root = '';              // folder all album photos share, left off the folders /api/info reports
const infoCache = new Map(); // id -> /api/info response, oldest first
let refreshedAt = 0;
let lastError = null;
let refreshing = null;

// ---------- Immich ----------

async function immich(path, init = {}) {
  const res = await fetch(`${IMMICH_URL}/api${path}`, {
    ...init,
    headers: {
      'x-api-key': API_KEY,
      accept: 'application/json',
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...init.headers,
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    throw Object.assign(new Error(`Immich ${init.method || 'GET'} ${path}: HTTP ${res.status}`), { status: res.status });
  }
  return res;
}
const getJson = async (path, init) => (await immich(path, init)).json();

async function findAlbum() {
  if (UUID.test(ALBUM)) return { id: ALBUM, name: ALBUM };
  const albums = await getJson('/albums');
  const want = ALBUM.toLowerCase();
  const a = albums.find(x => x.albumName.trim().toLowerCase() === want);
  if (!a) throw new Error(`Album "${ALBUM}" not found. Albums: ${albums.map(x => x.albumName).join(', ')}`);
  return { id: a.id, name: a.albumName };
}

// Images only: no videos, nothing trashed, hidden (Live Photo parts) or in the locked folder.
const usable = a => a.type === 'IMAGE' && !a.isTrashed && !['hidden', 'locked'].includes(a.visibility);

async function albumImages(albumId) {
  // Most Immich versions return the assets with the album; fall back to a paged search if not.
  const full = await getJson(`/albums/${albumId}`);
  if (Array.isArray(full.assets) && full.assets.length > 0 && full.assets.length >= (full.assetCount || 0)) {
    return full.assets.filter(usable);
  }
  const out = [];
  for (let page = 1; page;) {
    const r = await getJson('/search/metadata', {
      method: 'POST',
      body: JSON.stringify({ albumIds: [albumId], type: 'IMAGE', size: 1000, page }),
    });
    out.push(...r.assets.items.filter(usable));
    page = r.assets.nextPage ? Number(r.assets.nextPage) : 0;
  }
  return out;
}

const dirOf = path => path.replace(/\\/g, '/').replace(/\/[^/]*$/, '');

/** The deepest folder that contains every path, e.g. /mnt/photos/Guido. */
function commonFolder(paths) {
  if (!paths.length) return '';
  let parts = dirOf(paths[0]).split('/');
  for (const p of paths) {
    const q = dirOf(p).split('/');
    let i = 0;
    while (i < parts.length && i < q.length && parts[i] === q[i]) i++;
    parts = parts.slice(0, i);
  }
  return parts.join('/');
}

async function refresh() {
  const album = await findAlbum();
  const assets = await albumImages(album.id);
  if (!assets.length) throw new Error(`Album "${album.name}" has no images`);
  const list = assets.map(a => a.id);
  albumName = album.name;
  root = commonFolder(assets.map(a => a.originalPath || '').filter(Boolean));
  ids = list;
  known = new Set(list);
  deck = deck.filter(id => known.has(id));
  refreshedAt = Date.now();
  lastError = null;
  console.log(`album "${album.name}": ${list.length} images`);
}

/** Starts a refresh unless one is running; never rejects. */
function refreshInBackground() {
  refreshing ??= refresh()
    .catch(e => { lastError = e.message; console.error(`refresh failed: ${e.message}`); })
    .finally(() => { refreshing = null; });
  return refreshing;
}

// ---------- selection ----------

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function draw(count) {
  const n = Math.min(count, ids.length);
  const out = [];
  while (out.length < n) {
    if (!deck.length) deck = shuffle([...ids]);
    const id = deck.pop();
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

// ---------- photo details ----------

/** Folder below the album's common root, e.g. "2020/2020-05 overig"; the last folder name when all share one. */
function folderOf(path) {
  if (!path) return null;
  const dir = dirOf(path);
  const rel = root && dir.startsWith(root) ? dir.slice(root.length).replace(/^\/+/, '') : '';
  return rel || dir.split('/').filter(Boolean).pop() || null;
}

/** "Canon" + "Canon EOS 300D" -> "Canon EOS 300D"; "NIKON CORPORATION" + "NIKON D3500" -> "NIKON D3500". */
function cameraName(make, model) {
  make = (make || '').trim(); model = (model || '').trim();
  const brand = make.split(/\s+/)[0].toLowerCase();
  if (model && brand && model.toLowerCase().startsWith(brand)) return model;
  return [make, model].filter(Boolean).join(' ') || null;
}

async function info(res, id) {
  if (!known.has(id)) return send(res, 404, { error: 'Unknown photo' });
  let out = infoCache.get(id);
  if (!out) {
    const a = await getJson(`/assets/${id}`);
    const x = a.exifInfo || {};
    const named = (a.people || []).map(p => p.name).filter(Boolean);
    out = {
      id,
      // Immich's localDateTime is the wall-clock time where the photo was taken, written as if UTC.
      date: (a.localDateTime || a.fileCreatedAt || '').replace(/(\.\d+)?(Z|[+-]\d\d:?\d\d)$/, '') || null,
      folder: folderOf(a.originalPath),
      fileName: a.originalFileName || null,
      place: [...new Set([x.city, x.country].filter(Boolean))].join(', ') || null,
      camera: cameraName(x.make, x.model),
      people: [...new Set(named)],
      description: x.description || null,
      favorite: !!a.isFavorite,
    };
    infoCache.set(id, out);
    if (infoCache.size > INFO_CACHE) infoCache.delete(infoCache.keys().next().value);
  }
  send(res, 200, out);
}

// ---------- guest Wi-Fi ----------
//
// wifi-portal exports qr.png and then wifi.json (each written to a temp name and renamed),
// so whenever wifi.json shows a new version, qr.png already matches it. Both are read
// fresh on every request: no cache that could go stale after the monthly rotation.

const ipv4 = s => s.split('.').reduce((n, x) => n * 256 + Number(x), 0);

/** True when the client's address is in one of the WIFI_ALLOW ranges (IPv4 CIDR). */
function onHomeLan(req) {
  const ip = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return false;
  return WIFI_ALLOW.some(cidr => {
    const [net, bits = '32'] = cidr.split('/');
    const size = 2 ** (32 - Number(bits));
    return Math.floor(ipv4(ip) / size) === Math.floor(ipv4(net) / size);
  });
}

async function wifiInfo() {
  const w = JSON.parse(await readFile(`${WIFI_DIR}/wifi.json`, 'utf8'));
  if (!w.ssid || !w.password || !w.payload || !Number.isFinite(w.version)) throw new Error('wifi.json is incomplete');
  return {
    ssid: String(w.ssid), password: String(w.password), payload: String(w.payload),
    version: w.version, rotated_at: w.rotated_at ?? null, sample: !!w.sample,
  };
}

async function wifiApi(res) {
  try {
    send(res, 200, await wifiInfo());
  } catch (e) {
    console.warn(`wifi: ${e.message}`);
    send(res, 503, { error: 'Guest Wi-Fi code not available' });
  }
}

async function wifiQr(res) {
  let png;
  try { png = await readFile(`${WIFI_DIR}/qr.png`); } catch { return send(res, 503, { error: 'No QR code yet' }); }
  res.writeHead(200, { 'content-type': 'image/png', 'content-length': png.length, 'cache-control': 'no-store' });
  res.end(png);
}

// 1280x800 frame: QR code square on the left (filling the height), text on the right.
// The page polls /api/wifi and swaps in the new QR code when the version changes.
const WIFI_PAGE = `<!DOCTYPE html>
<html lang="nl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Gasten-wifi</title>
<style>
  html, body { margin: 0; height: 100%; background: #10141a; color: #eef2f6;
    font-family: Roboto, "Helvetica Neue", Arial, sans-serif; overflow: hidden;
    font-variant-ligatures: none; }
  main { display: flex; align-items: center; height: 100%; gap: 5vh; padding: 0 5vh; box-sizing: border-box; }
  .qr { flex: none; width: 88vh; height: 88vh; background: #fff; border-radius: 2vh;
    display: flex; align-items: center; justify-content: center; }
  .qr img { width: 100%; height: 100%; image-rendering: pixelated; border-radius: 2vh; }
  .text { flex: 1; min-width: 0; }
  h1 { font-size: 5.2vh; font-weight: 500; margin: 0 0 .3em; line-height: 1.2; }
  h1 .en, .label .en { color: #8b98a8; font-weight: 400; }
  .hint { font-size: 2.8vh; color: #b5c0cc; margin: 0 0 5vh; line-height: 1.4; }
  .label { font-size: 2.4vh; text-transform: uppercase; letter-spacing: .08em; color: #b5c0cc; margin-bottom: .4em; }
  .value { font-size: 5.4vh; font-weight: 500; margin-bottom: 4.5vh; overflow-wrap: anywhere;
    font-family: "Roboto Mono", "DejaVu Sans Mono", monospace; }
  .sample { display: inline-block; font-size: 2.2vh; padding: .3em .8em; border-radius: 1em;
    background: #6b4b00; color: #ffd98a; margin-bottom: 3vh; }
  .missing { font-size: 3.4vh; color: #b5c0cc; text-align: center; width: 100%; line-height: 1.5; }
  [hidden] { display: none !important; }
</style></head>
<body>
<main id="code" hidden>
  <div class="qr"><img id="qr" alt=""></div>
  <div class="text">
    <h1>Gasten-wifi<br><span class="en">Guest Wi-Fi</span></h1>
    <p class="hint">Scan de code met je telefooncamera.<br>Scan the code with your phone's camera.</p>
    <div id="sample" class="sample" hidden>Voorbeeld &middot; sample</div>
    <div class="label">Netwerk <span class="en">/ Network</span></div>
    <div class="value" id="ssid"></div>
    <div class="label">Wachtwoord <span class="en">/ Password</span></div>
    <div class="value" id="password"></div>
  </div>
</main>
<main id="missing"><p class="missing">De wifi-code is nog niet beschikbaar.<br>The Wi-Fi code is not available yet.</p></main>
<script>
  var version = null;
  function show(w) {
    if (w.version !== version) {
      version = w.version;
      document.getElementById('qr').src = 'wifi/qr.png?v=' + encodeURIComponent(w.version);
    }
    document.getElementById('ssid').textContent = w.ssid;
    document.getElementById('password').textContent = w.password;
    document.getElementById('sample').hidden = !w.sample;
    document.getElementById('code').hidden = false;
    document.getElementById('missing').hidden = true;
  }
  function poll() {
    var x = new XMLHttpRequest();
    x.open('GET', 'api/wifi?t=' + Date.now());
    x.timeout = 10000;
    x.onload = function () { if (x.status === 200) { try { show(JSON.parse(x.responseText)); } catch (e) {} } };
    x.send();
  }
  poll();
  setInterval(poll, 15000);
</script>
</body></html>`;

function wifiPage(res) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(WIFI_PAGE);
}

// ---------- HTTP ----------

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function next(res, url) {
  if (!ids.length) await refreshInBackground();
  else if (Date.now() - refreshedAt > REFRESH_MS) refreshInBackground();
  if (!ids.length) return send(res, 503, { error: lastError || 'No photos available' });
  const count = Math.max(1, Math.min(MAX_COUNT, Number(url.searchParams.get('count')) || 12));
  send(res, 200, {
    album: albumName,
    photos: draw(count).map(id => ({ id, url: `photo/${id}` })),
  });
}

async function photo(res, id) {
  if (!known.has(id)) return send(res, 404, { error: 'Unknown photo' });
  let up;
  try {
    up = await immich(`/assets/${id}/thumbnail?size=preview`, { headers: { accept: 'image/*' } });
  } catch (e) {
    if (e.status !== 404) throw e;
    // Immich has no preview for it (e.g. a failed thumbnail job): stop handing it out until the next refresh.
    console.warn(`no preview for ${id}; skipping it`);
    known.delete(id);
    ids = ids.filter(x => x !== id);
    deck = deck.filter(x => x !== id);
    return send(res, 404, { error: 'No preview for this photo' });
  }
  const headers = {
    'content-type': up.headers.get('content-type') || 'image/jpeg',
    'cache-control': 'public, max-age=86400',
  };
  const len = up.headers.get('content-length');
  if (len) headers['content-length'] = len;
  res.writeHead(200, headers);
  Readable.fromWeb(up.body).on('error', () => res.destroy()).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method !== 'GET') return send(res, 405, { error: 'GET only' });
    if (['/wifi', '/api/wifi', '/wifi/qr.png'].includes(url.pathname)) {
      // The password opens the guest network: home LAN only (not the camera VLAN, not a proxy).
      if (!onHomeLan(req)) {
        console.warn(`wifi: refused ${req.socket.remoteAddress} ${url.pathname}`);
        return send(res, 403, { error: 'Home network only' });
      }
      if (url.pathname === '/wifi') return wifiPage(res);
      if (url.pathname === '/api/wifi') return await wifiApi(res);
      return await wifiQr(res);
    }
    if (url.pathname === '/api/next') return await next(res, url);
    const m = url.pathname.match(/^\/photo\/([^/]+)$/);
    if (m) return await photo(res, m[1]);
    const i = url.pathname.match(/^\/api\/info\/([^/]+)$/);
    if (i) return await info(res, i[1]);
    if (url.pathname === '/health' || url.pathname === '/') {
      return send(res, ids.length ? 200 : 503, {
        album: albumName ?? ALBUM,
        images: ids.length,
        root,
        refreshedAt: refreshedAt ? new Date(refreshedAt).toISOString() : null,
        error: lastError,
      });
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    console.error(`${req.url}: ${e.message}`);
    if (res.headersSent) res.destroy();
    else send(res, 502, { error: e.message });
  }
});

server.listen(LISTEN_PORT, () => console.log(`listening on :${LISTEN_PORT}, album "${ALBUM}" at ${IMMICH_URL}`));
refreshInBackground();
setInterval(refreshInBackground, REFRESH_MS).unref();
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.close(() => process.exit(0)));
