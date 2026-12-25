/* FocusTube — tiny server that turns YouTube playlists into distraction-free courses. */
'use strict';

const express = require('express');
const crypto = require('node:crypto');
const path = require('path');
const store = require('./db');
const { createAuth } = require('./auth');
const { createFeedback } = require('./feedback');
const { createDownloads } = require('./downloads');
const { createSearchRequest, parseSearchResults } = require('./youtube-search');
const noteModel = require('./public/notebook-model');
const { createVideoChat, publicVideoMetadata } = require('./video-chat');
const { validateChatBackup } = require('./video-chat-store');
const { createExtension } = require('./extension');
const { createObservability } = require('./observability');
const { createAnalytics } = require('./analytics');
const { createRateLimiter, budgetLimit } = require('./rate-limit');

const app = express();
const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const monitoring = createObservability({ store, environment: process.env });
app.locals.monitoring = monitoring;
app.use(monitoring.middleware);
app.all('/internal/metrics', monitoring.metricsHandler);

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const trustProxy = process.env.TRUST_PROXY;
if (trustProxy) app.set('trust proxy', /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy);
const isLoopback = hostname => ['localhost', '127.0.0.1', '::1', '[::1]'].includes(hostname);
const localHttp = isLoopback(HOST) || process.env.AUTH_ALLOW_LOOPBACK_HTTP === '1';
const publicOrigins = new Set([
  ...(localHttp ? [`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`, `http://[::1]:${PORT}`] : []),
  ...String(process.env.AUTH_PUBLIC_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean),
]);
for (const origin of publicOrigins) {
  const parsed = new URL(origin);
  if (parsed.origin !== origin || !['http:', 'https:'].includes(parsed.protocol) ||
      (parsed.protocol === 'http:' && (!localHttp || !isLoopback(parsed.hostname)))) {
    throw new Error('AUTH_PUBLIC_ORIGINS requires exact HTTPS origins or approved loopback HTTP origins.');
  }
}
const allowedHosts = new Set(
  [
    `localhost:${PORT}`,
    `127.0.0.1:${PORT}`,
    `[::1]:${PORT}`,
    ...[...publicOrigins].map(origin => new URL(origin).host),
    ...String(process.env.ALLOWED_HOSTS || '')
      .split(',')
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean),
  ]
);
app.use((req, res, next) => {
  const requestHost = String(req.get('host') || '').toLowerCase();
  if (!allowedHosts.has(requestHost)) return res.status(400).send('Invalid Host header.');
  const captchaSource = auth.captchaSiteKey ? ' https://challenges.cloudflare.com' : '';
  res.set({
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self' https://www.youtube.com https://www.youtube-nocookie.com" + captchaSource,
      "frame-src https://www.youtube.com https://www.youtube-nocookie.com" + captchaSource,
      "connect-src 'self' https://www.youtube.com https://www.youtube-nocookie.com" + captchaSource,
      "img-src 'self' data: blob: https://i.ytimg.com",
      "style-src 'self' 'unsafe-inline'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; '),
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  });
  next();
});
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (req.method === 'GET' && req.path === '/health') return next();
  const expected = `${req.secure ? 'https' : 'http'}://${String(req.get('host')).toLowerCase()}`;
  if (!publicOrigins.has(expected)) return res.status(403).json({ error: 'This connection is not approved for account access.', code: 'UNAPPROVED_ORIGIN' });
  req.authOrigin = expected;
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  if (extension.isAllowedRequest(req)) return next();
  const origin = req.get('origin');
  try {
    if (!origin || new URL(origin).origin !== origin || origin !== expected) {
      return res.status(403).json({ error: 'Cross-site request blocked.', code: 'INVALID_ORIGIN' });
    }
  } catch {
    return res.status(403).json({ error: 'Invalid request origin.', code: 'INVALID_ORIGIN' });
  }
  next();
});
app.use(['/api/auth', '/api/invites'], (req, res, next) => {
  if (!['POST', 'PATCH', 'DELETE'].includes(req.method)) return next();
  const bodylessLogout = req.originalUrl.split('?')[0] === '/api/auth/logout' && !req.get('transfer-encoding') && !Number(req.get('content-length') || 0);
  if (!bodylessLogout && !req.is('application/json')) return res.status(415).json({ error: 'Send account details as JSON.', code: 'UNSUPPORTED_MEDIA_TYPE' });
  next();
}, express.json({ limit: '8kb' }));
app.use('/api/extension', express.json({ limit: '8kb' }));
app.use('/api/admin/video-chat', express.json({ limit: '8kb', strict: true }));
app.use(['/api/analytics', '/api/admin/analytics'], express.json({ limit: '8kb' }));
app.use('/api/import', express.json({ limit: '25mb' }));
app.use('/api/notebooks', express.json({ limit: '300kb' }));
app.use('/api/video-chat', express.json({ limit: '2mb' }));
app.use(['/api/feedback', '/api/admin/feedback'], (req, res, next) => feedback.parseBody(req, res, next));
app.use(express.json({ limit: '3mb' }));

const auth = createAuth(store, { observe: monitoring.observe, onSessionReplaced: sessionHash => extension.revokeSession(sessionHash) });
const extension = createExtension(store, auth, { environment: process.env, fetchVideo });
app.use('/api/auth', auth.router);
app.use('/api/invites', auth.invitesRouter);
app.use('/api', auth.optionalAuth);
const analytics = createAnalytics(store, auth, process.env);
app.use('/api/analytics', analytics.router);
app.use('/api/admin/analytics', analytics.adminRouter);
app.use('/api/extension', extension.router);
const videoChat = createVideoChat(store, auth, { verifyPublicVideo });
app.use('/api/video-chat', videoChat.router);
app.use('/api/admin/video-chat', videoChat.adminRouter);
const feedback = createFeedback(store, auth, { environment: process.env, observe: monitoring.observe });
app.use('/api/feedback', feedback.router);
app.use('/api/admin/feedback', feedback.adminRouter);
const downloads = createDownloads(store, auth.requireAuth, { observe: monitoring.observe });
app.use('/api/downloads', downloads.router);
app.get('/api/health', (_req, res) => {
  const started = Date.now();
  try {
    store.db.prepare('SELECT 1').get();
    res.json({ status: 'ok', database: 'ok', uptimeSeconds: Math.floor(process.uptime()) });
  } catch (err) {
    monitoring.observe('health', 'failed', (Date.now() - started) / 1000);
    monitoring.reportError(err);
    res.status(503).json({ status: 'error', database: 'unavailable' });
  }
});

function monitoringLink(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

app.get('/api/admin/monitoring', auth.requireAdmin, (req, res) => {
  const page = Number(req.query.page || 1);
  if (!Number.isSafeInteger(page) || page < 1 || page > 100000 ||
    (req.query.page !== undefined && (typeof req.query.page !== 'string' || !/^[1-9]\d*$/.test(req.query.page)))) return res.status(400).json({ error: 'Invalid page.' });
  if (Object.keys(req.query).some(key => !['page', 'query', 'role', 'activity', 'sort', 'event', 'days'].includes(key)) ||
    (req.query.days !== undefined && !['1', '7', '30'].includes(req.query.days))) return res.status(400).json({ error: 'Invalid monitoring filters.' });
  try {
    const filters = { query: req.query.query, role: req.query.role, activity: req.query.activity, sort: req.query.sort,
      event: req.query.event, days: req.query.days === undefined ? 30 : Number(req.query.days) };
    res.json({ ...monitoring.snapshot(), usage: store.getAdminUsage(page, Date.now(), filters),
      links: { grafana: monitoringLink(process.env.GRAFANA_DASHBOARD_URL), uptime: monitoringLink(process.env.UPTIME_DASHBOARD_URL) },
      collection: { metricsEnabled: !!process.env.METRICS_TOKEN, environment: process.env.APP_ENV || 'local' } });
  } catch (error) {
    if (error.code === 'INVALID_REQUEST') return res.status(400).json({ error: 'Invalid monitoring filters.' });
    monitoring.reportError(error);
    res.status(503).json({ error: 'Monitoring is temporarily unavailable.' });
  }
});

app.all('/api/presence', auth.requireAuth, (req, res) => {
  const body = req.body;
  const tabId = body?.tabId;
  const fields = req.method === 'PUT' ? ['tabId', 'challenge', 'watching'] : ['tabId'];
  if (!['POST', 'PUT', 'DELETE'].includes(req.method)) return res.status(405).set('Allow', 'POST, PUT, DELETE').end();
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !fields.includes(key)) ||
      typeof tabId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(tabId)) {
    return res.status(400).json({ error: 'Invalid activity signal.' });
  }
  try {
    if (req.method === 'POST') {
      const challenge = crypto.randomBytes(32).toString('base64url');
      const result = store.issuePresenceChallenge(req.sessionHash, tabId, crypto.createHash('sha256').update(challenge).digest('hex'));
      return res.json({ challenge, ...result });
    }
    if (req.method === 'PUT') {
      if (body.watching !== undefined && typeof body.watching !== 'boolean') return res.status(400).json({ error: 'Invalid activity signal.' });
      if (typeof body.challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.challenge)) return res.status(400).json({ error: 'Invalid activity signal.' });
      store.confirmPresence(req.sessionHash, tabId, crypto.createHash('sha256').update(body.challenge).digest('hex'), Date.now(), body.watching === true);
    } else store.clearPresence(req.sessionHash, tabId);
    res.status(204).end();
  } catch (error) {
    if (error.code === 'RATE_LIMITED') return res.status(429).set('Retry-After', '15').json({ error: 'Activity update is too frequent.' });
    if (error.code === 'INVALID_REQUEST') return res.status(400).json({ error: 'Activity signal expired.' });
    if (error.code === 'UNAUTHENTICATED') return res.status(401).json({ error: 'Sign in to continue.' });
    monitoring.reportError(error);
    res.status(503).json({ error: 'Activity update unavailable.' });
  }
});
app.get('/vendor/confetti.js', (_req, res) =>
  res.sendFile(path.join(__dirname, 'node_modules/canvas-confetti/dist/confetti.browser.js'))
);
app.get('/vendor/jspdf.js', (_req, res) =>
  res.sendFile(path.join(__dirname, 'node_modules/jspdf/dist/jspdf.umd.min.js'))
);
app.get('/vendor/chart.js', (_req, res) =>
  res.sendFile(path.join(__dirname, 'node_modules/chart.js/dist/chart.umd.js'))
);
app.get('/vendor/quill.js', (_req, res) =>
  res.sendFile(path.join(__dirname, 'node_modules/quill/dist/quill.js'))
);
app.get('/vendor/quill.css', (_req, res) =>
  res.sendFile(path.join(__dirname, 'node_modules/quill/dist/quill.snow.css'))
);
app.get('/vendor/lucide.js', (_req, res) =>
  res.sendFile(path.join(__dirname, 'node_modules/lucide/dist/umd/lucide.min.js'))
);
app.get('/vendor/zxcvbn.js', (_req, res) =>
  res.sendFile(path.join(__dirname, 'node_modules/zxcvbn/dist/zxcvbn.js'))
);
app.use('/vendor/fonts/plex', express.static(path.join(__dirname, 'node_modules/@fontsource/ibm-plex-sans')));
app.use('/vendor/fonts/manrope', express.static(path.join(__dirname, 'node_modules/@fontsource-variable/manrope')));
app.get('/feedback', (_req, res) => res.sendFile(path.join(__dirname, 'public/feedback.html')));
app.use(express.static(path.join(__dirname, 'public')));

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/* ---------- helpers ---------- */

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

/** Work out what the user pasted: a playlist or a single video. */
function extractTarget(input) {
  if (!input) return null;
  const raw = String(input).trim();
  // Raw ids pasted directly
  if (VIDEO_ID_RE.test(raw)) return { kind: 'video', id: raw };
  if (/^(PL|UU|FL|OL|RD)[A-Za-z0-9_-]{5,}$/.test(raw) && !raw.includes('/')) {
    return { kind: 'playlist', id: raw };
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  if (host !== 'youtube.com' && host !== 'youtu.be' && host !== 'youtube-nocookie.com') return null;

  const list = url.searchParams.get('list');
  let videoId = null;
  const vParam = url.searchParams.get('v');
  if (vParam && VIDEO_ID_RE.test(vParam)) videoId = vParam;
  if (!videoId && host === 'youtu.be') {
    const seg = url.pathname.split('/')[1] || '';
    if (VIDEO_ID_RE.test(seg)) videoId = seg;
  }
  if (!videoId) {
    const m = url.pathname.match(/^\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{11})/);
    if (m) videoId = m[1];
  }

  // Real playlists win; auto-generated Mixes (RD…) fall back to the video if present.
  if (list && !/^RD/.test(list)) return { kind: 'playlist', id: list };
  if (videoId) return { kind: 'video', id: videoId };
  if (list) return { kind: 'playlist', id: list };
  return null;
}

function textOf(t) {
  if (!t) return '';
  if (typeof t === 'string') return t;
  if (t.simpleText) return t.simpleText;
  if (Array.isArray(t.runs)) return t.runs.map((r) => r.text).join('');
  return '';
}

/** Extract the first balanced JSON object that follows `marker` in `html`. */
function extractJson(html, marker) {
  const idx = html.indexOf(marker);
  if (idx === -1) return null;
  const start = html.indexOf('{', idx);
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let j = start; j < html.length; j++) {
    const c = html[j];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
    } else if (c === '{') {
      depth++;
    } else if (c === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, j + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function parseDurationText(t) {
  if (!t || !/^\d+(:\d{2})+$/.test(String(t).trim())) return 0;
  return String(t)
    .trim()
    .split(':')
    .reduce((acc, p) => acc * 60 + Number(p), 0);
}

/** Find the "11:53" style duration badge anywhere inside a lockup's contentImage. */
function findDurationBadge(node) {
  if (!node || typeof node !== 'object') return 0;
  if (Array.isArray(node)) {
    for (const item of node) {
      const s = findDurationBadge(item);
      if (s) return s;
    }
    return 0;
  }
  if (node.thumbnailBadgeViewModel) {
    const s = parseDurationText(node.thumbnailBadgeViewModel.text);
    if (s) return s;
  }
  for (const v of Object.values(node)) {
    if (v && typeof v === 'object') {
      const s = findDurationBadge(v);
      if (s) return s;
    }
  }
  return 0;
}

/** Deep-walk any innertube payload, collecting playlist videos.
 *  Handles both the classic `playlistVideoRenderer` and the 2024+ `lockupViewModel` formats. */
function collectVideos(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectVideos(item, out);
    return;
  }
  if (node.playlistVideoRenderer) {
    const r = node.playlistVideoRenderer;
    if (r.videoId) {
      out.push({
        id: r.videoId,
        title: textOf(r.title) || '(untitled)',
        durationSeconds: Number(r.lengthSeconds || 0),
        playlistId: null,
        playable: r.isPlayable !== false,
      });
    }
    return; // nothing useful nested deeper
  }
  if (node.lockupViewModel) {
    const l = node.lockupViewModel;
    if (l.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO') {
      const we = l.rendererContext?.commandContext?.onTap?.innertubeCommand?.watchEndpoint;
      const videoId = we?.videoId || l.contentId;
      if (videoId) {
        out.push({
          id: videoId,
          title: l.metadata?.lockupMetadataViewModel?.title?.content || '(untitled)',
          durationSeconds: findDurationBadge(l.contentImage),
          playlistId: we?.playlistId || null,
          playable: true,
        });
      }
    }
    return;
  }
  for (const key of Object.keys(node)) {
    const v = node[key];
    if (v && typeof v === 'object') collectVideos(v, out);
  }
}

/** Collect every continuation token in a payload (covers old and new UI shapes). */
function findContinuationTokens(node, out = new Set()) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) findContinuationTokens(item, out);
    return out;
  }
  if (node.continuationCommand?.token) out.add(node.continuationCommand.token);
  for (const v of Object.values(node)) {
    if (v && typeof v === 'object') findContinuationTokens(v, out);
  }
  return out;
}

/** Breadth-first search for the first value stored under `wantedKey`. */
function deepFind(obj, wantedKey) {
  const queue = [obj];
  let guard = 0;
  while (queue.length && guard++ < 100000) {
    const node = queue.shift();
    if (!node || typeof node !== 'object') continue;
    if (!Array.isArray(node) && node[wantedKey] !== undefined) return node[wantedKey];
    for (const v of Array.isArray(node) ? node : Object.values(node)) {
      if (v && typeof v === 'object') queue.push(v);
    }
  }
  return undefined;
}

function playlistMeta(data, html) {
  const md = data?.metadata?.playlistMetadataRenderer;
  const ph = data?.header?.playlistHeaderRenderer;
  const pageHeader = data?.header?.pageHeaderRenderer;
  let title = md?.title || textOf(ph?.title) || pageHeader?.pageTitle || '';
  if (!title) {
    const m = html.match(/<title>([^<]*)<\/title>/);
    title = m ? m[1].replace(/\s*-\s*YouTube\s*$/, '').trim() : '';
  }
  let author = textOf(ph?.ownerText) || '';
  if (!author) {
    const owner = deepFind(data, 'videoOwnerRenderer');
    author = textOf(owner?.title) || '';
  }
  if (!author) {
    // New UI: owner lives in the page header's metadata rows.
    const phvm = deepFind(data, 'pageHeaderViewModel');
    const rows = deepFind(phvm || {}, 'metadataRows');
    const firstText = rows?.[0]?.metadataParts?.[0]?.text?.content;
    if (firstText) author = firstText;
  }
  return { title: title || 'Untitled course', author };
}

async function fetchPlaylist(playlistId) {
  const pageUrl = `https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}&hl=en`;
  // One deadline covers the page and every continuation, so a slow playlist cannot hold the request open.
  const signal = AbortSignal.timeout(60_000);
  const res = await fetch(pageUrl, {
    signal,
    redirect: 'error',
    headers: {
      'user-agent': UA,
      'accept-language': 'en-US,en;q=0.9',
      cookie: 'CONSENT=YES+cb; SOCS=CAI',
    },
  });
  if (res.status === 404) throw new HttpError(404, 'Playlist not found. Is it public?');
  const html = await readVideoResponse(res, signal);

  const data =
    extractJson(html, 'var ytInitialData = ') || extractJson(html, 'window["ytInitialData"] = ');
  if (!data) throw new HttpError(500, 'Could not read the playlist page. Try again in a moment.');

  const apiKey = (html.match(/"INNERTUBE_API_KEY":"([^"]+)"/) || [])[1];
  const clientVersion =
    (html.match(/"INNERTUBE_CONTEXT_CLIENT_VERSION":"([^"]+)"/) || [])[1] || '2.20240401.00.00';

  const all = [];
  collectVideos(data, all);

  // Playlists longer than 100 videos page through "continuations". The page exposes
  // several candidate tokens; follow whichever one actually yields more videos.
  const tried = new Set();
  let candidates = [...findContinuationTokens(data)];
  let guard = 0;
  while (candidates.length && apiKey && guard++ < 50) {
    let progressed = false;
    for (const token of candidates) {
      if (tried.has(token)) continue;
      tried.add(token);
      const contRes = await fetch(
        `https://www.youtube.com/youtubei/v1/browse?key=${apiKey}&prettyPrint=false`,
        {
          method: 'POST',
          signal,
          redirect: 'error',
          headers: { 'content-type': 'application/json', 'user-agent': UA },
          body: JSON.stringify({
            context: { client: { clientName: 'WEB', clientVersion, hl: 'en' } },
            continuation: token,
          }),
        }
      );
      if (!contRes.ok) continue;
      const contData = JSON.parse(await readVideoResponse(contRes, signal));
      const before = all.length;
      collectVideos(contData, all);
      if (all.length > before) {
        candidates = [...findContinuationTokens(contData)];
        progressed = true;
        break;
      }
    }
    if (!progressed) break;
  }

  const seen = new Set();
  const videos = all
    .filter(
      (v) =>
        v.playable &&
        v.title !== '[Private video]' &&
        v.title !== '[Deleted video]' &&
        (!v.playlistId || v.playlistId === playlistId) // drop unrelated lockups (e.g. sidebar suggestions)
    )
    .filter((v) => (seen.has(v.id) ? false : (seen.add(v.id), true)))
    .map(({ id, title, durationSeconds }) => ({ id, title, durationSeconds }));

  const meta = playlistMeta(data, html);
  return {
    id: playlistId,
    title: meta.title,
    author: meta.author,
    videoCount: videos.length,
    skipped: all.length - videos.length,
    videos,
  };
}

async function readVideoResponse(response, signal, maximumBytes = 8 * 1024 * 1024) {
  if (!response.ok) throw new HttpError(502, `YouTube responded with status ${response.status}.`);
  if (Number(response.headers.get('content-length') || 0) > maximumBytes) throw new HttpError(502, 'YouTube metadata is too large.');
  const chunks = [];
  let bytes = 0;
  try {
    for await (const chunk of response.body) {
      signal.throwIfAborted();
      bytes += chunk.byteLength;
      if (bytes > maximumBytes) throw new HttpError(502, 'YouTube metadata is too large.');
      chunks.push(chunk);
    }
  } catch (error) {
    if (!response.body?.locked) await response.body?.cancel().catch(() => {});
    throw error;
  }
  signal.throwIfAborted();
  return Buffer.concat(chunks).toString('utf8');
}

async function fetchWatchHtml(videoId, { signal = AbortSignal.timeout(15000) } = {}) {
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(400, 'Invalid video.');
  const res = await fetch(`https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=en`, {
    signal,
    redirect: 'error',
    headers: {
      'user-agent': UA,
      'accept-language': 'en-US,en;q=0.9',
      cookie: 'CONSENT=YES+cb; SOCS=CAI',
    },
  });
  return readVideoResponse(res, signal);
}

async function verifyPublicVideo(videoId, { signal }) {
  const html = await fetchWatchHtml(videoId, { signal });
  const player = extractJson(html, 'var ytInitialPlayerResponse = ') || extractJson(html, 'window["ytInitialPlayerResponse"] = ');
  return publicVideoMetadata(player, videoId);
}

async function fetchVideo(videoId, { signal = AbortSignal.timeout(15000) } = {}) {
  const html = await fetchWatchHtml(videoId, { signal });
  const pr =
    extractJson(html, 'var ytInitialPlayerResponse = ') ||
    extractJson(html, 'window["ytInitialPlayerResponse"] = ');
  const vd = pr?.videoDetails;
  if (pr?.playabilityStatus?.status === 'ERROR') {
    throw new HttpError(404, 'This video is unavailable — it may be private or deleted.');
  }
  let title = vd?.title || '';
  let author = vd?.author || '';
  const durationSeconds = Number(vd?.lengthSeconds || 0);
  if (!title) {
    // Fallback: oEmbed gives title/author (but no duration).
    const oe = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(
        'https://www.youtube.com/watch?v=' + videoId
      )}&format=json`,
      { headers: { 'user-agent': UA }, signal, redirect: 'error' }
    );
    if (oe.ok) {
      const j = JSON.parse(await readVideoResponse(oe, signal, 256 * 1024));
      title = j.title || '';
      author = author || j.author_name || '';
    }
  }
  if (!title) throw new HttpError(404, 'Could not load that video — is it public?');
  return {
    id: videoId,
    title,
    author,
    videoCount: 1,
    skipped: 0,
    type: 'video',
    videos: [{ id: videoId, title, durationSeconds }],
  };
}

/** Chapters as YouTube renders them on the player bar (manual or auto). */
function parseChaptersFromData(data) {
  const chapters = [];
  (function walk(n) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) return n.forEach(walk);
    if (n.chapterRenderer?.title) {
      chapters.push({
        start: Math.round(Number(n.chapterRenderer.timeRangeStartMillis || 0) / 1000),
        title: textOf(n.chapterRenderer.title).slice(0, 200),
      });
    }
    for (const v of Object.values(n)) if (v && typeof v === 'object') walk(v);
  })(data);
  const seen = new Set();
  return chapters
    .filter((c) => (seen.has(c.start) ? false : (seen.add(c.start), true)))
    .sort((a, b) => a.start - b.start);
}

/** Fallback: timestamps listed in the description ("0:00 Intro" style). */
function parseChaptersFromDescription(desc, durationSeconds) {
  const out = [];
  for (const line of String(desc || '').split(/\r?\n/)) {
    const m = line.match(/(?:^|[\s(\u005b])((?:\d{1,2}:)?\d{1,2}:\d{2})(?![\d:])/);
    if (!m) continue;
    const start = parseDurationText(m[1]);
    if (durationSeconds && start > durationSeconds) continue;
    let title = line
      .replace(m[1], '')
      .replace(/^[\s\-\u2013\u2014:.)\u005d]+|[\s\-\u2013\u2014:.(\u005b]+$/g, '')
      .trim();
    if (!title) title = `Chapter · ${m[1]}`;
    out.push({ start, title: title.slice(0, 200) });
  }
  const seen = new Set();
  const sorted = out
    .filter((c) => (seen.has(c.start) ? false : (seen.add(c.start), true)))
    .sort((a, b) => a.start - b.start);
  // Only treat as chapters if it looks like a real chapter list.
  if (sorted.length >= 2 && sorted[0].start <= 15) return sorted;
  return [];
}

function profileSnapshot(value) {
  const courses = value?.courses;
  const stats = value?.stats;
  const settings = value?.settings ?? {};
  if (!courses || typeof courses !== 'object' || Array.isArray(courses)) {
    throw new HttpError(400, 'Courses must be an object.');
  }
  if (!stats || typeof stats !== 'object' || Array.isArray(stats)) {
    throw new HttpError(400, 'Stats must be an object.');
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new HttpError(400, 'Settings must be an object.');
  }
  const courseList = Object.values(courses);
  if (courseList.length > 250) throw new HttpError(413, 'A profile can store up to 250 courses.');
  let videoCount = 0;
  for (const course of courseList) {
    if (!course || typeof course !== 'object' || !Array.isArray(course.videos)) {
      throw new HttpError(400, 'A course has invalid videos.');
    }
    videoCount += course.videos.length;
    if (course.videos.length > 5000) throw new HttpError(413, 'A course can contain up to 5,000 videos.');
  }
  if (videoCount > 20_000) throw new HttpError(413, 'A profile can store up to 20,000 videos.');
  const workspace = value?.workspace === undefined ? {} : value.workspace;
  if (!workspace || typeof workspace !== 'object' || Array.isArray(workspace)) {
    throw new HttpError(400, 'Workspace must be an object.');
  }
  if (workspace.tasks && Object.keys(workspace.tasks).length > 5000) {
    throw new HttpError(413, 'A profile can store up to 5,000 tasks.');
  }
  if (JSON.stringify(workspace).length > 1_000_000) {
    throw new HttpError(413, 'Board and task data is too large.');
  }
  return { courses, stats, settings, workspace };
}

function importedExport(value) {
  if (value?.schema !== 'focustube-user-export' || ![1, 2, 3, 4].includes(value?.schemaVersion)) {
    throw new HttpError(400, 'Choose a FocusTube user export (schema version 1, 2, 3 or 4).');
  }
  const snapshot = profileSnapshot(value);
  let notebooks;
  try {
    notebooks = noteModel.validateRecords(value.schemaVersion >= 2 ? value.notebooks : []);
  } catch (err) {
    throw new HttpError(400, err.message);
  }
  const dailyActivity = value.dashboard?.dailyActivity;
  const watchHistory = value.dashboard?.watchHistory;
  if (!Array.isArray(dailyActivity) || !Array.isArray(watchHistory)) {
    throw new HttpError(400, 'The export is missing dashboard history.');
  }
  if (dailyActivity.length > 50_000 || watchHistory.length > 200_000) {
    throw new HttpError(413, 'The export contains too many history records.');
  }

  const activityDates = new Set();
  for (const row of dailyActivity) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(row?.date || '') || !Number.isFinite(row?.activeSeconds) || row.activeSeconds < 0) {
      throw new HttpError(400, 'The export contains invalid daily activity.');
    }
    if (activityDates.has(row.date)) throw new HttpError(400, 'The export contains duplicate daily activity.');
    activityDates.add(row.date);
  }

  const watchRows = new Set();
  for (const row of watchHistory) {
    const completedAtValid =
      row?.completedAt === null ||
      (typeof row?.completedAt === 'string' && row.completedAt.length <= 40 && Number.isFinite(Date.parse(row.completedAt)));
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(row?.date || '') ||
      typeof row?.courseId !== 'string' ||
      !row.courseId ||
      row.courseId.length > 128 ||
      typeof row?.courseTitle !== 'string' ||
      row.courseTitle.length > 500 ||
      typeof row?.videoId !== 'string' ||
      !row.videoId ||
      row.videoId.length > 32 ||
      typeof row?.videoTitle !== 'string' ||
      row.videoTitle.length > 500 ||
      !Number.isFinite(row?.secondsWatched) ||
      row.secondsWatched < 0 ||
      !completedAtValid ||
      typeof row?.lastWatchedAt !== 'string' ||
      row.lastWatchedAt.length > 40 ||
      !Number.isFinite(Date.parse(row.lastWatchedAt))
    ) {
      throw new HttpError(400, 'The export contains invalid watch history.');
    }
    const key = `${row.date}\u0000${row.courseId}\u0000${row.videoId}`;
    if (watchRows.has(key)) throw new HttpError(400, 'The export contains duplicate watch history.');
    watchRows.add(key);
  }

  const allowedQualities = new Set(['1080', '720', '480', '360', 'audio']);
  const downloadQuality = allowedQualities.has(value.profile?.downloadQuality)
    ? value.profile.downloadQuality
    : null;
  const videoChats = validateChatBackup(value.schemaVersion >= 3 ? value.videoChats : []);
  return { ...snapshot, notebooks, videoChats, dailyActivity, watchHistory, downloadQuality };
}

/* ---------- routes ---------- */

app.use('/api/notebooks', (req, res, next) => {
  const expectedAccount = req.get('X-Notebook-Account');
  if (req.user && expectedAccount !== undefined && expectedAccount !== String(req.user.id)) {
    return res.status(409).json({ code: 'SESSION_CHANGED', error: 'Your account changed. Reload before saving notes.' });
  }
  next();
});

app.get('/api/notebooks', auth.requireAuth, (req, res) => {
  res.json(store.getNotebooks(req.user.id));
});

app.get('/api/notebooks/:courseId', auth.requireAuth, (req, res) => {
  if (!noteModel.validId(req.params.courseId)) return res.status(400).json({ error: 'Invalid course.' });
  res.json(store.getNotebook(req.user.id, req.params.courseId));
});

app.put('/api/notebooks/:courseId/videos/:videoId', auth.requireAuth, (req, res) => {
  try {
    const result = store.saveNote(req.user.id, req.params.courseId, req.params.videoId, req.body?.document, req.body?.revision);
    if (result.conflict) return res.status(409).json({ ...result, error: 'This note changed in another tab. Choose which version to keep.' });
    res.json(result);
  } catch (err) {
    monitoring.reportError(err);
    res.status(err.status || 500).json({ error: err.message || 'Could not save this note.' });
  }
});

app.delete('/api/notebooks/:courseId', auth.requireAuth, (req, res) => {
  const revision = Number(req.query.notesRevision);
  if (!noteModel.validId(req.params.courseId) || !Number.isSafeInteger(revision) || revision < 0) {
    return res.status(400).json({ error: 'A course and notebook revision are required.' });
  }
  const result = store.deleteNotebook(req.user.id, req.params.courseId, revision);
  if (!result) return res.status(409).json({ error: 'Your notes changed. Reload the notebook before deleting it.' });
  res.json(result);
});

function requireProfileAccount(req, res, next) {
  if (req.get('X-Profile-Account') !== String(req.user.id)) {
    return res.status(409).json({ code: 'SESSION_CHANGED', error: 'Your account changed. Reload before accessing your library.' });
  }
  next();
}

app.get('/api/data', auth.requireAuth, requireProfileAccount, (req, res) => {
  res.json(store.getUserData(req.user.id));
});

app.get('/api/export', auth.requireSession, (req, res) => {
  if (store.chat.hasPending(req.user.id)) return res.status(409).json({ error: 'Wait for pending video chat requests before exporting.' });
  const date = new Date().toISOString().slice(0, 10);
  const owner = String(req.user.username || `guest-${req.user.id}`)
    .replace(/[^a-zA-Z0-9_.-]/g, '-')
    .slice(0, 40);
  res.attachment(`focustube-${owner}-${date}.json`);
  res.type('application/json').send(JSON.stringify(store.getExportData(req.user.id), null, 2));
});

app.post('/api/import', auth.requireAuth, (req, res) => {
  try {
    const revision = Number(req.query.revision);
    const notesRevision = Number(req.query.notesRevision);
    const chatRevision = Number(req.query.chatRevision ?? 0);
    if (!Number.isInteger(revision) || revision < 0) throw new HttpError(400, 'A profile revision is required.');
    if (!Number.isSafeInteger(notesRevision) || notesRevision < 0) throw new HttpError(400, 'A notebook revision is required. Reload before importing.');
    if (!Number.isSafeInteger(chatRevision) || chatRevision < 0) throw new HttpError(400, 'A chat revision is required. Reload before importing.');
    const nextRevision = store.importUserData(req.user.id, importedExport(req.body), revision, notesRevision, chatRevision);
    if (nextRevision === null) {
      return res.status(409).json({ error: 'Progress, notes or chat changed, or an answer is pending. Try importing again.' });
    }
    res.json({ ok: true, revision: nextRevision, user: store.publicUser(store.getUserById(req.user.id)) });
  } catch (err) {
    monitoring.reportError(err);
    res.status(err.status || 500).json({ error: err.message || 'Could not import this export.' });
  }
});

app.put('/api/data', auth.requireAuth, requireProfileAccount, (req, res) => {
  try {
    const { courses, stats, settings, workspace } = profileSnapshot(req.body);
    const revision = Number(req.body?.revision);
    if (!Number.isInteger(revision) || revision < 0) throw new HttpError(400, 'A profile revision is required.');
    const nextRevision = store.saveUserData(
      req.user.id,
      { courses, stats, settings, workspace },
      revision,
      req.body?.importLegacy === true
    );
    if (nextRevision === null) {
      return res.status(409).json({ error: 'Progress changed in another tab. Reload before saving again.' });
    }
    res.json({ ok: true, revision: nextRevision, updatedAt: new Date().toISOString() });
  } catch (err) {
    monitoring.reportError(err);
    res.status(err.status || 500).json({ error: err.message || 'Could not save progress.' });
  }
});

app.post('/api/track', auth.requireAuth, (req, res) => {
  try {
    if (!/^[a-zA-Z0-9:_-]{8,100}$/.test(req.body?.batchId || '')) {
      throw new HttpError(400, 'Invalid activity batch id.');
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(req.body?.date || '')) {
      throw new HttpError(400, 'Invalid activity date.');
    }
    if (!Array.isArray(req.body?.watch) || req.body.watch.length > 100) {
      throw new HttpError(400, 'Invalid watch activity.');
    }
    for (const item of req.body.watch) {
      if (!item?.courseId || !item?.videoId) throw new HttpError(400, 'Activity is missing a course or video id.');
    }
    store.track(req.user.id, req.body);
    res.status(204).end();
  } catch (err) {
    monitoring.reportError(err);
    res.status(err.status || 500).json({ error: err.message || 'Could not record activity.' });
  }
});

app.get('/api/stats/summary', auth.requireAuth, (req, res) => {
  const today = /^\d{4}-\d{2}-\d{2}$/.test(req.query.today || '') ? req.query.today : undefined;
  res.json(store.getStatsSummary(req.user.id, today));
});

app.get('/api/stats/daily', auth.requireAuth, (req, res) => {
  const days = Math.max(7, Math.min(365, Number(req.query.days) || 30));
  const today = /^\d{4}-\d{2}-\d{2}$/.test(req.query.today || '') ? req.query.today : undefined;
  res.json({ days: store.getDailyStats(req.user.id, days, today) });
});

app.get('/api/stats/courses', auth.requireAuth, (req, res) => {
  const days = req.query.days === 'all' ? 0 : Math.max(7, Math.min(365, Number(req.query.days) || 30));
  const today = /^\d{4}-\d{2}-\d{2}$/.test(req.query.today || '') ? req.query.today : undefined;
  res.json({ courses: store.getCourseSplit(req.user.id, days, today) });
});

app.get('/api/stats/history', auth.requireAuth, (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  res.json({ page, items: store.getHistory(req.user.id, page, 50) });
});

app.put('/api/profile/download-quality', auth.requireAuth, (req, res) => {
  const quality = String(req.body?.quality || '');
  if (!['1080', '720', '480', '360', 'audio'].includes(quality)) {
    return res.status(400).json({ error: 'Unsupported download quality.' });
  }
  const user = store.setDownloadQuality(req.user.id, quality);
  res.json({ user: store.publicUser(user) });
});

/* ================= YouTube request budgets ================= */
// Search, playlist and video routes each make outbound requests to YouTube, so they share
// one per-member budget and one per-source budget. Without them, any caller could use this
// server to fetch YouTube pages in bulk and get its address throttled or blocked.
const youtubeLimiter = createRateLimiter({ windowMs: 60_000 });
const youtubeMemberLimit = budgetLimit(process.env, 'YOUTUBE_REQUESTS_PER_MINUTE', 60);
const youtubeSourceLimit = budgetLimit(process.env, 'YOUTUBE_SOURCE_REQUESTS_PER_MINUTE', 120);

function youtubeBudget(req, res, next) {
  const retryAfter = youtubeLimiter.reserve([
    { key: `member:${req.user.id}`, limit: youtubeMemberLimit },
    { key: `source:${req.ip}`, limit: youtubeSourceLimit },
  ]);
  if (!retryAfter) return next();
  monitoring.observe('youtube', 'limited');
  res.status(429).set('Retry-After', String(retryAfter)).json({
    code: 'RATE_LIMITED',
    error: `Too many YouTube requests. Try again in ${retryAfter} second${retryAfter === 1 ? '' : 's'}.`,
  });
}

// Descriptions and chapters rarely change, so recently fetched video details are reused
// across members. Playlists are not cached: a manual refresh must see newly added videos.
const VIDEO_DETAILS_TTL_MS = 10 * 60_000;
const VIDEO_DETAILS_MAX = 500;
const videoDetailsCache = new Map();

function cachedVideoDetails(id) {
  const entry = videoDetailsCache.get(id);
  if (!entry) return null;
  if (entry.expiresAt > Date.now()) return entry.details;
  videoDetailsCache.delete(id);
  return null;
}

function cacheVideoDetails(id, details) {
  videoDetailsCache.delete(id);
  if (videoDetailsCache.size >= VIDEO_DETAILS_MAX) videoDetailsCache.delete(videoDetailsCache.keys().next().value);
  videoDetailsCache.set(id, { details, expiresAt: Date.now() + VIDEO_DETAILS_TTL_MS });
}

app.get('/api/search', auth.requireAuth, youtubeBudget, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const request = createSearchRequest(req.query.q, req.query.type);
    const response = await fetch(request.youtubeUrl, {
      headers: {
        'user-agent': UA,
        'accept-language': 'en-US,en;q=0.9',
        cookie: 'CONSENT=YES+cb; SOCS=CAI',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      throw new HttpError(502, 'YouTube could not complete this search. Try again or open it on YouTube.');
    }
    const html = await response.text();
    const data = extractJson(html, 'var ytInitialData = ') || extractJson(html, 'window["ytInitialData"] = ');
    res.json({ ...request, results: parseSearchResults(data, request.type) });
  } catch (err) {
    const timedOut = err.name === 'TimeoutError' || err.name === 'AbortError';
    const status = err.status || (timedOut ? 504 : 502);
    res.status(status).json({
      error: err.status ? err.message : timedOut
        ? 'YouTube search took too long. Try again or open it on YouTube.'
        : 'Could not reach YouTube. Try again or open the search on YouTube.',
    });
  }
});

app.get('/api/playlist', auth.requireAuth, youtubeBudget, async (req, res) => {
  try {
    const target = extractTarget(req.query.url);
    if (!target) {
      throw new HttpError(
        400,
        'That does not look like a YouTube playlist or video link. Paste a playlist URL (with "list=") or a video URL.'
      );
    }
    if (target.kind === 'video') {
      res.json(await fetchVideo(target.id));
      return;
    }
    if (/^RD/.test(target.id)) {
      throw new HttpError(400, 'That is an auto-generated YouTube Mix. Please use a real playlist.');
    }
    const result = await fetchPlaylist(target.id);
    if (!result.videos.length) {
      throw new HttpError(404, 'No playable videos found — the playlist may be private or empty.');
    }
    res.json(result);
  } catch (err) {
    const status = err.status || 500;
    monitoring.reportError(err);
    res.status(status).json({ error: err.message || 'Something went wrong.' });
  }
});

app.get('/api/video/:id', auth.requireAuth, (req, res, next) => {
  const details = VIDEO_ID_RE.test(req.params.id) && cachedVideoDetails(req.params.id);
  if (details) return res.json(details);
  next();
}, youtubeBudget, async (req, res) => {
  try {
    const id = req.params.id;
    if (!VIDEO_ID_RE.test(id)) throw new HttpError(400, 'Bad video id.');
    const html = await fetchWatchHtml(id);
    const pr =
      extractJson(html, 'var ytInitialPlayerResponse = ') ||
      extractJson(html, 'window["ytInitialPlayerResponse"] = ');
    const data =
      extractJson(html, 'var ytInitialData = ') || extractJson(html, 'window["ytInitialData"] = ');
    const vd = pr?.videoDetails;
    const description = vd?.shortDescription || '';
    const durationSeconds = Number(vd?.lengthSeconds || 0);
    let chapters = parseChaptersFromData(data);
    if (!chapters.length) chapters = parseChaptersFromDescription(description, durationSeconds);
    const details = {
      id,
      title: vd?.title || '',
      author: vd?.author || '',
      durationSeconds,
      description,
      chapters,
    };
    if (vd) cacheVideoDetails(id, details);
    res.json(details);
  } catch (err) {
    const status = err.status || 500;
    monitoring.reportError(err);
    res.status(status).json({ error: err.message || 'Something went wrong.' });
  }
});

app.use((err, req, res, next) => {
  if (!req.path.startsWith('/api/')) return next(err);
  monitoring.reportError(err);
  res.status(err.status || 500).json({ error: err.status === 413 ? 'This request is too large.' : 'Invalid request data.' });
});

const cleanupTimer = setInterval(() => store.cleanup(), 6 * 60 * 60_000);
cleanupTimer.unref();
const analyticsTimer = setInterval(() => store.analytics.capture('coverage'), 30000);
analyticsTimer.unref();

const server = app.listen(PORT, HOST, () => {
  monitoring.observe('startup', 'success');
});
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    monitoring.observe('startup', 'failed');
    process.exit(1);
  }
  throw err;
});

let shuttingDown = false;
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => {
  if (shuttingDown) return;
  shuttingDown = true;
  monitoring.observe('shutdown', 'success');
  const deadline = setTimeout(() => process.exit(1), 9000);
  deadline.unref();
  server.close(() => {
    monitoring.close().finally(() => { store.db.close(); clearTimeout(deadline); process.exit(0); });
  });
  server.closeIdleConnections();
});
