// First-party, privacy-respecting site telemetry & password-protected Universal Report API for ecoli.bio.
// Zero tracking cookies, no raw IPs stored, daily-rotated anonymous visitor hashes.

const BOT_UA_RE =
  /HeadlessChrome|PhantomJS|Playwright|Puppeteer|Selenium|webdriver|bot\b|crawler|spider|slurp|curl\/|wget\/|python-requests|Lighthouse|PageSpeed|Googlebot|Bingbot|YandexBot|Baiduspider|DuckDuckBot/i;

const SESSION_TTL_SEC = 7 * 24 * 3600; // 7 days
const PBKDF2_MAX_ITERATIONS = 100000;
const OWNER_IP_TTL_MS = 30 * 24 * 3600 * 1000; // 30 days
const OWNER_IP_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_LOCK_MS = 15 * 60 * 1000; // 15 minutes

export const ALLOWED_ACTIONS = new Set([
  'map_boot_ok',
  'solve_fba',
  'ai_chat',
  'search_map',
  'select_scenario',
  'experiment_new',
  'experiment_report',
  'google_signin',
  'click_github',
  'feedback_submit',
]);

let schemaInitPromise = null;
let ownerIpCache = null;
let ownerIpCacheAt = 0;

function ensureSchema(db) {
  if (!db) return Promise.resolve();
  if (!schemaInitPromise) {
    schemaInitPromise = db
      .batch([
        db.prepare(`CREATE TABLE IF NOT EXISTS site_visitors (
          day TEXT NOT NULL,
          visitorHash TEXT NOT NULL,
          country TEXT NOT NULL DEFAULT 'XX',
          lang TEXT NOT NULL DEFAULT 'en',
          referrer TEXT NOT NULL DEFAULT 'direct',
          hits INTEGER NOT NULL DEFAULT 1,
          firstSeenAt TEXT NOT NULL,
          lastSeenAt TEXT NOT NULL,
          PRIMARY KEY (day, visitorHash)
        )`),
        db.prepare(`CREATE INDEX IF NOT EXISTS idx_site_visitors_day ON site_visitors(day)`),
        db.prepare(`CREATE TABLE IF NOT EXISTS visitor_action_cube (
          day TEXT NOT NULL,
          visitorHash TEXT NOT NULL,
          country TEXT NOT NULL DEFAULT 'XX',
          lang TEXT NOT NULL DEFAULT 'en',
          referrer TEXT NOT NULL DEFAULT 'direct',
          action TEXT NOT NULL,
          actionCount INTEGER NOT NULL DEFAULT 1,
          PRIMARY KEY (day, visitorHash, action)
        )`),
        db.prepare(`CREATE INDEX IF NOT EXISTS idx_visitor_action_cube_day ON visitor_action_cube(day)`),
        db.prepare(`CREATE TABLE IF NOT EXISTS daily_action_counts (
          day TEXT NOT NULL,
          action TEXT NOT NULL,
          count INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (day, action)
        )`),
        db.prepare(`CREATE TABLE IF NOT EXISTS daily_action_country_counts (
          day TEXT NOT NULL,
          action TEXT NOT NULL,
          country TEXT NOT NULL DEFAULT 'XX',
          count INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (day, action, country)
        )`),
        db.prepare(`CREATE TABLE IF NOT EXISTS owner_ignored_ips (
          ipHash TEXT PRIMARY KEY,
          expiresAt INTEGER NOT NULL
        )`),
        db.prepare(`CREATE TABLE IF NOT EXISTS admin_login_attempts (
          ipHash TEXT PRIMARY KEY,
          attempts INTEGER NOT NULL DEFAULT 0,
          lockedUntil INTEGER NOT NULL DEFAULT 0
        )`),
      ])
      .catch((err) => {
        schemaInitPromise = null;
        throw err;
      });
  }
  return schemaInitPromise;
}

function reportJsonResponse(obj, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
      ...extraHeaders,
    },
  });
}

function getUtcDay(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

function getClientIp(request) {
  return (
    request.headers.get('CF-Connecting-IP') ||
    (request.headers.get('X-Forwarded-For') || '').split(',')[0].trim() ||
    '0.0.0.0'
  );
}

function isPrivacyOptOut(request) {
  return request.headers.get('Sec-GPC') === '1' || request.headers.get('DNT') === '1';
}

function isLikelyBot(request) {
  const ua = request.headers.get('User-Agent') || '';
  if (!ua || ua.length < 10) return true;
  if (BOT_UA_RE.test(ua)) return true;
  if (request.cf && request.cf.verifiedBot) return true;
  return false;
}

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function hexToBytes(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function timingSafeBytesEqual(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.byteLength !== b.byteLength) {
    return false;
  }
  if (typeof crypto?.subtle?.timingSafeEqual === 'function') {
    return crypto.subtle.timingSafeEqual(a, b);
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function sha256Bytes(input) {
  const data = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const buf = await crypto.subtle.digest('SHA-256', data);
  return new Uint8Array(buf);
}

async function sha256Hex(input) {
  return bytesToHex(await sha256Bytes(input));
}

async function computeVisitorHash(day, request, env) {
  const ip = getClientIp(request);
  const ua = (request.headers.get('User-Agent') || '').slice(0, 120);
  const salt = env.ANALYTICS_HASH_SALT || 'ecoli-visit-v1';
  const hex = await sha256Hex(`${day}:${ip}:${ua}:${salt}`);
  return hex.slice(0, 16);
}

async function computeIpHash(request, env) {
  const ip = getClientIp(request);
  const salt = env.ANALYTICS_HASH_SALT || 'ecoli-ip-v1';
  return (await sha256Hex(`ip:${ip}:${salt}`)).slice(0, 32);
}

function normalizeCountry(request) {
  const raw = String(request.cf?.country || request.headers.get('CF-IPCountry') || 'XX').toUpperCase();
  return /^[A-Z0-9]{2}$/.test(raw) ? raw : 'XX';
}

function normalizeLang(browserLang, acceptLanguage) {
  const raw = String(browserLang || acceptLanguage || 'en')
    .split(',')[0]
    .split(';')[0]
    .trim()
    .toLowerCase();
  const base = raw.split(/[-_]/)[0];
  if (base && /^[a-z]{2,3}$/.test(base)) return base;
  return 'en';
}

function normalizeReferrer(raw) {
  const s = String(raw || '').trim();
  if (!s || s === 'direct') return 'direct';

  if (s.startsWith('android-app://')) {
    const pkg = s.slice('android-app://'.length).split('/')[0].toLowerCase().trim();
    if (pkg && /^[a-z0-9._-]+$/.test(pkg)) return `android-app://${pkg.slice(0, 80)}`;
    return 'direct';
  }

  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      const host = u.hostname.toLowerCase().replace(/^www\./, '');
      if (!host || host === 'ecoli.bio' || host.endsWith('.ecoli.bio')) return 'direct';
      return host.slice(0, 96);
    } catch {
      return 'direct';
    }
  }

  const clean = s.toLowerCase().replace(/^www\./, '').replace(/[^a-z0-9._-]/g, '').slice(0, 64);
  if (!clean || clean === 'ecoli.bio') return 'direct';
  return clean;
}

function getCookieName(url) {
  return url.protocol === 'https:' ? '__Host-ecoli_report' : 'ecoli_report';
}

function parseCookieValue(request, name) {
  const header = request.headers.get('Cookie') || '';
  if (!header) return '';
  const parts = header.split(';');
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    if (k === name) return part.slice(eq + 1).trim();
  }
  return '';
}

function base64UrlEncode(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(str) {
  try {
    const norm = str.replace(/-/g, '+').replace(/_/g, '/');
    const pad = norm.length % 4 === 0 ? '' : '='.repeat(4 - (norm.length % 4));
    const bin = atob(norm + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function getSessionSecret(env) {
  if (env.ADMIN_SESSION_SECRET) return env.ADMIN_SESSION_SECRET;
  if (env.ADMIN_SECRET) return sha256Hex(`ecoli-report-session:${env.ADMIN_SECRET}`);
  return '';
}

async function hmacSign(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return new Uint8Array(sig);
}

async function createSessionToken(secret) {
  const payloadObj = { v: 1, exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SEC };
  const payloadB64 = base64UrlEncode(new TextEncoder().encode(JSON.stringify(payloadObj)));
  const sig = await hmacSign(secret, payloadB64);
  return `${payloadB64}.${base64UrlEncode(sig)}`;
}

async function verifySessionToken(token, secret) {
  if (!token || !secret) return false;
  const dot = token.indexOf('.');
  if (dot <= 0) return false;
  const payloadB64 = token.slice(0, dot);
  const sigB64 = token.slice(dot + 1);
  const providedSig = base64UrlDecode(sigB64);
  if (!providedSig || providedSig.byteLength !== 32) return false;

  const expectedSig = await hmacSign(secret, payloadB64);
  if (!timingSafeBytesEqual(providedSig, expectedSig)) return false;

  const payloadBytes = base64UrlDecode(payloadB64);
  if (!payloadBytes) return false;
  try {
    const obj = JSON.parse(new TextDecoder().decode(payloadBytes));
    return obj && obj.v === 1 && typeof obj.exp === 'number' && obj.exp > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}

async function verifyAdminPassword(password, env) {
  if (!password) return false;
  if (env.ADMIN_PASSWORD_HASH) {
    const parts = env.ADMIN_PASSWORD_HASH.split('$');
    if (parts.length !== 5 || parts[0] !== 'pbkdf2' || parts[1] !== 'sha256') return false;
    const iterations = parseInt(parts[2], 10);
    if (!Number.isFinite(iterations) || iterations < 1000 || iterations > PBKDF2_MAX_ITERATIONS) return false;
    const saltBytes = hexToBytes(parts[3]);
    const expectedBytes = hexToBytes(parts[4]);
    if (!saltBytes || !expectedBytes || expectedBytes.byteLength !== 32) return false;
    const keyMaterial = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(password),
      { name: 'PBKDF2' },
      false,
      ['deriveBits'],
    );
    const derivedBuf = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' },
      keyMaterial,
      256,
    );
    return timingSafeBytesEqual(new Uint8Array(derivedBuf), expectedBytes);
  }
  if (env.ADMIN_SECRET) {
    const [a, b] = await Promise.all([sha256Bytes(password), sha256Bytes(env.ADMIN_SECRET)]);
    return timingSafeBytesEqual(a, b);
  }
  return false;
}

async function isAdminAuthenticated(request, url, env) {
  const secret = await getSessionSecret(env);
  if (!secret) return false;
  const token = parseCookieValue(request, getCookieName(url));
  if (!token) return false;
  return verifySessionToken(token, secret);
}

async function isOwnerIpIgnored(db, ipHash) {
  if (!db || !ipHash) return false;
  const now = Date.now();
  if (!ownerIpCache || now - ownerIpCacheAt > OWNER_IP_CACHE_TTL_MS) {
    const rows = await db
      .prepare('SELECT ipHash FROM owner_ignored_ips WHERE expiresAt > ?')
      .bind(now)
      .all();
    ownerIpCache = new Set((rows?.results || []).map((r) => r.ipHash));
    ownerIpCacheAt = now;
  }
  return ownerIpCache.has(ipHash);
}

export async function handleVisit(request, url, env, ctx) {
  if (!env.DB || isPrivacyOptOut(request) || isLikelyBot(request)) {
    return new Response(null, { status: 204 });
  }
  if (await isAdminAuthenticated(request, url, env)) {
    return new Response(null, { status: 204 });
  }

  let body = {};
  try {
    body = (await request.json()) || {};
  } catch {
    body = {};
  }

  const work = (async () => {
    try {
      await ensureSchema(env.DB);
      const ipHash = await computeIpHash(request, env);
      if (await isOwnerIpIgnored(env.DB, ipHash)) return;

      const nowIso = new Date().toISOString();
      const day = getUtcDay();
      const visitorHash = await computeVisitorHash(day, request, env);
      const country = normalizeCountry(request);
      const lang = normalizeLang(body.browserLang, request.headers.get('Accept-Language'));
      const referrer = normalizeReferrer(body.referrer || request.headers.get('Referer'));

      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO site_visitors (day, visitorHash, country, lang, referrer, hits, firstSeenAt, lastSeenAt)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?)
           ON CONFLICT(day, visitorHash) DO UPDATE SET
             hits = hits + 1,
             lastSeenAt = excluded.lastSeenAt,
             country = CASE WHEN site_visitors.country = 'XX' AND excluded.country != 'XX' THEN excluded.country ELSE site_visitors.country END,
             lang = CASE WHEN excluded.lang != 'en' THEN excluded.lang ELSE site_visitors.lang END,
             referrer = CASE WHEN site_visitors.referrer = 'direct' AND excluded.referrer != 'direct' THEN excluded.referrer ELSE site_visitors.referrer END`,
        ).bind(day, visitorHash, country, lang, referrer, nowIso, nowIso),
        env.DB.prepare(
          `UPDATE visitor_action_cube
           SET lang = CASE WHEN ? != 'en' THEN ? ELSE lang END,
               referrer = CASE WHEN referrer = 'direct' AND ? != 'direct' THEN ? ELSE referrer END
           WHERE day = ? AND visitorHash = ?`,
        ).bind(lang, lang, referrer, referrer, day, visitorHash),
      ]);
    } catch {
      // Never fail page UX on analytics error
    }
  })();

  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(work);
  } else {
    await work;
  }
  return new Response(null, { status: 204 });
}

export async function recordActionInternal(request, url, env, ctx, action, browserLang, referrerRaw) {
  if (!env.DB || !ALLOWED_ACTIONS.has(action) || isPrivacyOptOut(request) || isLikelyBot(request)) {
    return;
  }
  if (await isAdminAuthenticated(request, url, env)) {
    return;
  }

  const work = (async () => {
    try {
      await ensureSchema(env.DB);
      const ipHash = await computeIpHash(request, env);
      if (await isOwnerIpIgnored(env.DB, ipHash)) return;

      const nowIso = new Date().toISOString();
      const day = getUtcDay();
      const visitorHash = await computeVisitorHash(day, request, env);
      const country = normalizeCountry(request);
      const lang = normalizeLang(browserLang, request.headers.get('Accept-Language'));
      const referrer = normalizeReferrer(referrerRaw || request.headers.get('Referer'));

      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO site_visitors (day, visitorHash, country, lang, referrer, hits, firstSeenAt, lastSeenAt)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?)
           ON CONFLICT(day, visitorHash) DO UPDATE SET
             lastSeenAt = excluded.lastSeenAt,
             country = CASE WHEN site_visitors.country = 'XX' AND excluded.country != 'XX' THEN excluded.country ELSE site_visitors.country END,
             lang = CASE WHEN excluded.lang != 'en' THEN excluded.lang ELSE site_visitors.lang END,
             referrer = CASE WHEN site_visitors.referrer = 'direct' AND excluded.referrer != 'direct' THEN excluded.referrer ELSE site_visitors.referrer END`,
        ).bind(day, visitorHash, country, lang, referrer, nowIso, nowIso),
        env.DB.prepare(
          `INSERT INTO visitor_action_cube (day, visitorHash, country, lang, referrer, action, actionCount)
           VALUES (?, ?, ?, ?, ?, ?, 1)
           ON CONFLICT(day, visitorHash, action) DO UPDATE SET
             actionCount = actionCount + 1`,
        ).bind(day, visitorHash, country, lang, referrer, action),
      ]);
    } catch {
      // Never fail app UX on analytics error
    }
  })();

  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(work);
  } else {
    await work;
  }
}

export async function handleLogAction(request, url, env, ctx) {
  let body = {};
  try {
    body = (await request.json()) || {};
  } catch {
    return new Response(null, { status: 400 });
  }
  const action = typeof body.action === 'string' ? body.action.trim() : '';
  if (!ALLOWED_ACTIONS.has(action)) {
    return new Response(null, { status: 400 });
  }
  await recordActionInternal(request, url, env, ctx, action, body.browserLang, body.referrer);
  return new Response(null, { status: 204 });
}

export async function handleReportLogin(request, url, env) {
  if (!env.DB) {
    return reportJsonResponse({ ok: false, error: 'D1 database (DB) is not bound.' }, 503);
  }
  const sessionSecret = await getSessionSecret(env);
  if ((!env.ADMIN_PASSWORD_HASH && !env.ADMIN_SECRET) || !sessionSecret) {
    return reportJsonResponse({ ok: false, error: 'Admin secrets are not configured.' }, 503);
  }

  await ensureSchema(env.DB);
  const ipHash = await computeIpHash(request, env);
  const now = Date.now();

  const attemptRow = await env.DB.prepare(
    'SELECT attempts, lockedUntil FROM admin_login_attempts WHERE ipHash = ?',
  )
    .bind(ipHash)
    .first();

  if (attemptRow && attemptRow.lockedUntil > now) {
    const retrySec = Math.ceil((attemptRow.lockedUntil - now) / 1000);
    return reportJsonResponse(
      { ok: false, error: `Too many login attempts. Please try again in ${retrySec}s.` },
      429,
      { 'Retry-After': String(retrySec) },
    );
  }

  let body = {};
  try {
    body = (await request.json()) || {};
  } catch {
    return reportJsonResponse({ ok: false, error: 'Invalid JSON body.' }, 400);
  }

  const password = typeof body.password === 'string' ? body.password : '';
  const valid = await verifyAdminPassword(password, env);

  if (!valid) {
    const nextAttempts = (attemptRow?.attempts || 0) + 1;
    const lockedUntil = nextAttempts >= LOGIN_MAX_ATTEMPTS ? now + LOGIN_LOCK_MS : 0;
    await env.DB.prepare(
      `INSERT INTO admin_login_attempts (ipHash, attempts, lockedUntil)
       VALUES (?, ?, ?)
       ON CONFLICT(ipHash) DO UPDATE SET attempts = excluded.attempts, lockedUntil = excluded.lockedUntil`,
    )
      .bind(ipHash, nextAttempts >= LOGIN_MAX_ATTEMPTS ? 0 : nextAttempts, lockedUntil)
      .run();
    return reportJsonResponse({ ok: false, error: 'Invalid password.' }, 401);
  }

  await env.DB.batch([
    env.DB.prepare('DELETE FROM admin_login_attempts WHERE ipHash = ?').bind(ipHash),
    env.DB.prepare(
      `INSERT INTO owner_ignored_ips (ipHash, expiresAt)
       VALUES (?, ?)
       ON CONFLICT(ipHash) DO UPDATE SET expiresAt = excluded.expiresAt`,
    ).bind(ipHash, now + OWNER_IP_TTL_MS),
  ]);
  ownerIpCache = null;

  const token = await createSessionToken(sessionSecret);
  const cookieName = getCookieName(url);
  const secureFlag = url.protocol === 'https:' ? '; Secure' : '';
  const setCookie = `${cookieName}=${token}; Path=/; HttpOnly${secureFlag}; SameSite=Strict; Max-Age=${SESSION_TTL_SEC}`;

  return reportJsonResponse({ ok: true }, 200, { 'Set-Cookie': setCookie });
}

export function handleReportLogout(url) {
  const cookieName = getCookieName(url);
  const secureFlag = url.protocol === 'https:' ? '; Secure' : '';
  const clearCookie = `${cookieName}=; Path=/; HttpOnly${secureFlag}; SameSite=Strict; Max-Age=0`;
  return reportJsonResponse({ ok: true }, 200, { 'Set-Cookie': clearCookie });
}

export async function handleReportStats(request, url, env) {
  if (!(await isAdminAuthenticated(request, url, env))) {
    return reportJsonResponse({ ok: false, error: 'Unauthorized' }, 401);
  }
  if (!env.DB) {
    return reportJsonResponse({ ok: false, error: 'D1 database (DB) is not bound.' }, 503);
  }

  await ensureSchema(env.DB);

  const rawDays = parseInt(url.searchParams.get('days') || '30', 10);
  const days = Number.isFinite(rawDays) && rawDays > 0 ? Math.min(90, rawDays) : 30;
  const MAX_REPORT_VISITORS = 50000;
  const MAX_REPORT_ACTIONS = 200000;

  const todayDay = getUtcDay();
  const minDate = new Date();
  minDate.setUTCDate(minDate.getUTCDate() - (days - 1));
  const minDay = getUtcDay(minDate);

  const visitorsStmt = env.DB.prepare(
    'SELECT day, visitorHash, country, lang, referrer, hits FROM site_visitors WHERE day >= ? ORDER BY day DESC LIMIT ?',
  ).bind(minDay, MAX_REPORT_VISITORS);

  const actionsStmt = env.DB.prepare(
    'SELECT day, visitorHash, action, actionCount FROM visitor_action_cube WHERE day >= ? ORDER BY day DESC LIMIT ?',
  ).bind(minDay, MAX_REPORT_ACTIONS);

  const [visitorsRes, actionsRes] = await env.DB.batch([visitorsStmt, actionsStmt]);
  const visitorRows = visitorsRes?.results || [];
  const actionRows = actionsRes?.results || [];
  const truncated = visitorRows.length >= MAX_REPORT_VISITORS || actionRows.length >= MAX_REPORT_ACTIONS;

  const actionsByVisitor = new Map();
  for (const row of actionRows) {
    const key = `${row.day}:${row.visitorHash}`;
    let list = actionsByVisitor.get(key);
    if (!list) {
      list = [];
      actionsByVisitor.set(key, list);
    }
    list.push([row.action, Number(row.actionCount) || 0]);
  }

  const cubeVisitors = [];
  for (const v of visitorRows) {
    const key = `${v.day}:${v.visitorHash}`;
    cubeVisitors.push([
      v.day,
      v.country || 'XX',
      v.referrer || 'direct',
      Number(v.hits) || 1,
      actionsByVisitor.get(key) || [],
      v.lang || 'en',
    ]);
  }

  return reportJsonResponse({
    ok: true,
    todayDay,
    days,
    truncated,
    cubeVisitors,
  });
}

export async function handleReportPrune(request, url, env) {
  if (!(await isAdminAuthenticated(request, url, env))) {
    return reportJsonResponse({ ok: false, error: 'Unauthorized' }, 401);
  }
  if (!env.DB) {
    return reportJsonResponse({ ok: false, error: 'D1 database (DB) is not bound.' }, 503);
  }

  await ensureSchema(env.DB);
  const cutoff = new Date();
  cutoff.setUTCDate(cutoff.getUTCDate() - 90);
  const cutoffDay = getUtcDay(cutoff);
  const now = Date.now();

  const [, , resVisitors, resCube] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO daily_action_counts (day, action, count)
       SELECT day, action, SUM(actionCount)
       FROM visitor_action_cube
       WHERE day < ?
       GROUP BY day, action
       ON CONFLICT(day, action) DO UPDATE SET count = count + excluded.count`,
    ).bind(cutoffDay),
    env.DB.prepare(
      `INSERT INTO daily_action_country_counts (day, action, country, count)
       SELECT day, action, country, SUM(actionCount)
       FROM visitor_action_cube
       WHERE day < ?
       GROUP BY day, action, country
       ON CONFLICT(day, action, country) DO UPDATE SET count = count + excluded.count`,
    ).bind(cutoffDay),
    env.DB.prepare('DELETE FROM site_visitors WHERE day < ?').bind(cutoffDay),
    env.DB.prepare('DELETE FROM visitor_action_cube WHERE day < ?').bind(cutoffDay),
    env.DB.prepare('DELETE FROM owner_ignored_ips WHERE expiresAt < ?').bind(now),
    env.DB.prepare('DELETE FROM admin_login_attempts WHERE lockedUntil < ?').bind(now),
  ]);

  ownerIpCache = null;

  return reportJsonResponse({
    ok: true,
    cutoffDay,
    deletedVisitors: resVisitors?.meta?.changes || 0,
    deletedCubeRows: resCube?.meta?.changes || 0,
  });
}
