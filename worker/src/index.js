import crypto from 'node:crypto';
import { Client } from 'pg';

const SCRYPT_KEYLEN = 64;
const MAX_SESSIONS_PER_USER = 5;
const DUMMY_USER = {
  username: '__dummy__',
  salt: '00000000000000000000000000000000',
  passwordHash: '0'.repeat(128),
  passwordAlgo: 'scrypt'
};

const ALLOWED_ORIGINS = [
  'https://abhimshr08.github.io',
  'http://localhost:5173',
  'http://localhost:3000',
  'http://127.0.0.1:5173',
  'http://127.0.0.1:3000'
];

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  const allowOrigin =
    ALLOWED_ORIGINS.includes(origin) || origin.endsWith('.ts.net')
      ? origin
      : '*';

  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Auth-Token, Range, ngrok-skip-browser-warning',
    'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges, Retry-After',
    'Vary': 'Origin'
  };
}

function jsonResponse(request, data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders(request),
      ...extraHeaders
    }
  });
}

function constantTimeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const passwordHash = crypto.scryptSync(password, salt, SCRYPT_KEYLEN).toString('hex');
  return { salt, passwordHash, passwordAlgo: 'scrypt' };
}

function verifyPassword(user, password) {
  if (typeof password !== 'string' || password.length === 0 || password.length > 4096) return false;
  if (user.passwordAlgo === 'scrypt' && user.salt && user.passwordHash) {
    const computed = crypto.scryptSync(password, user.salt, SCRYPT_KEYLEN).toString('hex');
    return constantTimeEqualHex(computed, user.passwordHash);
  }
  if (user.salt && user.passwordHash) {
    const computed = crypto.createHash('sha256').update(password + user.salt).digest('hex');
    return constantTimeEqualHex(computed, user.passwordHash);
  }
  if (user.password) {
    const computedOld = crypto.createHash('sha256').update(password).digest('hex');
    return constantTimeEqualHex(user.password, computedOld);
  }
  return false;
}

const AUTH_WINDOW_MS = 15 * 60 * 1000;
const AUTH_IP_MAX_FAILURES = 20;
const AUTH_USER_MAX_FAILURES = 8;
const REGISTER_IP_MAX = 10;
const isolateThrottle = new Map();

function getClientIp(request) {
  const cfIp = request.headers.get('CF-Connecting-IP');
  if (cfIp) return cfIp.trim();
  const xff = request.headers.get('X-Forwarded-For');
  if (xff) return xff.split(',')[0].trim();
  return 'unknown';
}

function authThrottleKeys(request, username) {
  const ip = getClientIp(request);
  const user = String(username || '').trim().toLowerCase().slice(0, 64);
  return user ? [`ip:${ip}`, `user:${user}`] : [`ip:${ip}`];
}

function remainingThrottleMsFromMap(keys, storeObj) {
  const now = Date.now();
  let remaining = 0;
  for (const key of keys) {
    const entry = storeObj instanceof Map ? storeObj.get(key) : storeObj?.[key];
    if (entry && entry.blockedUntil > now) {
      remaining = Math.max(remaining, entry.blockedUntil - now);
    }
  }
  return remaining;
}

function recordThrottleInStore(keys, storeObj, { ipLimit = AUTH_IP_MAX_FAILURES, userLimit = AUTH_USER_MAX_FAILURES } = {}) {
  const now = Date.now();
  for (const key of keys) {
    const prev = storeObj instanceof Map ? storeObj.get(key) : storeObj[key];
    const entry = prev ? { ...prev } : { count: 0, first: now, blockedUntil: 0 };
    if (now - entry.first > AUTH_WINDOW_MS) {
      entry.count = 0;
      entry.first = now;
      entry.blockedUntil = 0;
    }
    entry.count += 1;
    const limit = (key.startsWith('ip:') || key.startsWith('reg_ip:')) ? ipLimit : userLimit;
    if (entry.count >= limit) {
      entry.blockedUntil = now + AUTH_WINDOW_MS;
    }
    if (storeObj instanceof Map) {
      if (storeObj.size > 2000) {
        const oldest = storeObj.keys().next().value;
        if (oldest !== undefined) storeObj.delete(oldest);
      }
      storeObj.set(key, entry);
    } else {
      storeObj[key] = entry;
    }
  }
  if (!(storeObj instanceof Map)) {
    for (const [k, v] of Object.entries(storeObj)) {
      if (!v || (now - v.first > AUTH_WINDOW_MS && (!v.blockedUntil || v.blockedUntil <= now))) {
        delete storeObj[k];
      }
    }
  }
}

function clearThrottleInStore(keys, storeObj) {
  let changed = false;
  for (const key of keys) {
    if (storeObj instanceof Map) {
      if (storeObj.delete(key)) changed = true;
    } else if (storeObj && Object.prototype.hasOwnProperty.call(storeObj, key)) {
      delete storeObj[key];
      changed = true;
    }
  }
  return changed;
}

function throttledResponse(request, remainingMs, message = 'Too many failed attempts. Try again in a few minutes.') {
  const retryAfter = String(Math.max(1, Math.ceil(remainingMs / 1000)));
  return new Response(JSON.stringify({ error: message }), {
    status: 429,
    headers: {
      'Content-Type': 'application/json',
      'Retry-After': retryAfter,
      ...corsHeaders(request)
    }
  });
}

const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function generateRecoveryKey() {
  const bytes = crypto.randomBytes(12);
  let raw = '';
  for (let i = 0; i < 12; i += 1) {
    raw += RECOVERY_ALPHABET[bytes[i] % RECOVERY_ALPHABET.length];
  }
  return `RAW-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

function normalizeRecoveryKey(key) {
  return typeof key === 'string' ? key.toUpperCase().replace(/[^A-Z0-9]/g, '') : '';
}

function hashRecoveryKey(key) {
  const normalized = normalizeRecoveryKey(key);
  const { salt, passwordHash, passwordAlgo } = hashPassword(normalized);
  return { recoverySalt: salt, recoveryHash: passwordHash, recoveryAlgo: passwordAlgo };
}

function verifyRecoveryKey(user, key) {
  const normalized = normalizeRecoveryKey(key);
  if (!normalized || normalized.length < 8 || normalized.length > 64) return false;
  if (user?.recoveryAlgo === 'scrypt' && user.recoverySalt && user.recoveryHash) {
    const computed = crypto.scryptSync(normalized, user.recoverySalt, SCRYPT_KEYLEN).toString('hex');
    return constantTimeEqualHex(computed, user.recoveryHash);
  }
  crypto.scryptSync(normalized, DUMMY_USER.salt, SCRYPT_KEYLEN);
  return false;
}

async function withDb(env, fn) {
  let client;
  if (env.HYPERDRIVE) {
    client = new Client({
      connectionString: env.HYPERDRIVE.connectionString
    });
  } else if (env.DATABASE_URL) {
    client = new Client({
      connectionString: env.DATABASE_URL,
      ssl: { rejectUnauthorized: false }
    });
  } else {
    throw new Error('DATABASE_URL / HYPERDRIVE binding is not configured');
  }
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

async function readDoc(client, key, fallback = {}) {
  const { rows } = await client.query(
    'SELECT content FROM rawstream_private.documents WHERE key = $1',
    [key]
  );
  if (!rows.length || !rows[0].content || typeof rows[0].content !== 'object') {
    return fallback;
  }
  return rows[0].content;
}

async function writeDoc(client, key, content) {
  await client.query(
    `INSERT INTO rawstream_private.documents (key, content, updated_at)
     VALUES ($1, $2::jsonb, now())
     ON CONFLICT (key) DO UPDATE
       SET content = EXCLUDED.content, updated_at = now()`,
    [key, JSON.stringify(content)]
  );
}

function getBearerToken(request) {
  const auth = request.headers.get('Authorization') || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  const xToken = request.headers.get('X-Auth-Token');
  return xToken ? xToken.trim() : null;
}

function pruneSessionsForUser(sessionsObj, username, max = MAX_SESSIONS_PER_USER) {
  const userEntries = Object.entries(sessionsObj)
    .filter(([, s]) => s && s.username === username)
    .sort((a, b) => (b[1].loginTime || 0) - (a[1].loginTime || 0));
  for (let i = max; i < userEntries.length; i++) {
    delete sessionsObj[userEntries[i][0]];
  }
}

async function authenticateSession(client, request) {
  const token = getBearerToken(request);
  if (!token) return null;
  const sessions = await readDoc(client, 'sessions.json', {});
  const session = sessions[token];
  if (!session || !session.username) return null;
  return { token, session, sessions };
}

async function getGDriveDirectUrl(fileId) {
  let currentUrl = `https://docs.google.com/uc?export=download&id=${fileId}`;
  let cookie = '';
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
  };

  for (let redirectCount = 0; redirectCount < 5; redirectCount++) {
    const reqHeaders = { ...headers };
    if (cookie) reqHeaders['Cookie'] = cookie;

    const res = await fetch(currentUrl, { headers: reqHeaders, redirect: 'manual' });

    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const cookieJar = {};
      if (cookie) {
        cookie.split(';').forEach(c => {
          const idx = c.indexOf('=');
          if (idx > 0) cookieJar[c.slice(0, idx).trim()] = c.slice(idx + 1).trim();
        });
      }
      setCookie.split(',').forEach(raw => {
        const part = raw.split(';')[0].trim();
        const idx = part.indexOf('=');
        if (idx > 0) cookieJar[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
      });
      cookie = Object.entries(cookieJar).map(([k, v]) => `${k}=${v}`).join('; ');
    }

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location');
      if (!loc) throw new Error('Redirect without location header');
      currentUrl = loc.startsWith('/') ? new URL(currentUrl).origin + loc : loc;
      continue;
    }

    if (res.status === 404) throw new Error('NOT_FOUND');

    if (res.status === 200 || res.status === 206) {
      const contentType = res.headers.get('content-type') || '';
      if (contentType.includes('text/html')) {
        const html = await res.text();
        if (html.includes('quotaexceeded') || html.includes('Quota exceeded') || html.includes('Too many users')) {
          throw new Error('QUOTA_EXCEEDED');
        }
        if (html.includes('sign in') || html.includes('Sign in') || html.includes('ACCESS_DENIED') || html.includes('private') || html.includes('access denied')) {
          throw new Error('ACCESS_DENIED');
        }
        const confirmMatch = html.match(/name="confirm"\s+value="([^"]+)"/) || html.match(/confirm=([^&\s"]+)/);
        const uuidMatch = html.match(/name="uuid"\s+value="([^"]+)"/) || html.match(/uuid=([^&\s"]+)/);
        if (!confirmMatch || !uuidMatch) throw new Error('ACCESS_DENIED');
        currentUrl = `https://drive.usercontent.google.com/download?id=${fileId}&export=download&confirm=${confirmMatch[1]}&uuid=${uuidMatch[1]}`;
        continue;
      }
      return { url: currentUrl, cookie };
    }

    throw new Error(`Unexpected status code: ${res.status}`);
  }
  throw new Error('Too many redirects');
}

function streamProxyResponse(request, upstreamRes) {
  const outHeaders = new Headers(corsHeaders(request));
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control']) {
    const val = upstreamRes.headers.get(h);
    if (val) outHeaders.set(h, val);
  }
  outHeaders.set('Accept-Ranges', 'bytes');
  return new Response(upstreamRes.body, {
    status: upstreamRes.status,
    headers: outHeaders
  });
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    const url = new URL(request.url);
    const pathname = url.pathname;

    try {
      // ─── Health & Config ───────────────────────────────────────────────────
      if (pathname === '/api/health' && request.method === 'GET') {
        let durable = false;
        try {
          await withDb(env, async (client) => {
            await client.query('SELECT 1 FROM rawstream_private.documents LIMIT 1');
            durable = true;
          });
        } catch (_) {
          durable = false;
        }
        return jsonResponse(request, {
          status: 'ok',
          ok: true,
          layer: 'edge',
          timestamp: new Date().toISOString(),
          version: '1.0.0',
          storage: durable ? 'supabase' : 'unavailable',
          databaseConfigured: !!env.DATABASE_URL,
          durable,
          torrentBackendConfigured: !!env.TORRENT_BACKEND_URL
        });
      }

      if (pathname === '/api/config' && request.method === 'GET') {
        return jsonResponse(request, {
          googleClientId: env.GOOGLE_CLIENT_ID || '',
          storage: env.DATABASE_URL ? 'supabase' : 'local',
          layer: 'edge',
          torrentUrl: env.TORRENT_BACKEND_URL || ''
        });
      }

      // ─── Google Drive Edge Streaming ───────────────────────────────────────
      if (pathname === '/api/gdrive-meta' && request.method === 'GET') {
        const fileId = url.searchParams.get('fileId') || '';
        if (!/^[a-zA-Z0-9_-]+$/.test(fileId)) {
          return jsonResponse(request, { error: 'Invalid fileId' }, 400);
        }
        return jsonResponse(request, { duration: null });
      }

      if (pathname === '/api/resolve' && request.method === 'GET') {
        const fileId = url.searchParams.get('fileId') || '';
        if (!/^[a-zA-Z0-9_-]+$/.test(fileId)) {
          return jsonResponse(request, { error: 'Missing or invalid fileId' }, 400);
        }
        try {
          await getGDriveDirectUrl(fileId);
          return jsonResponse(request, { streamUrl: `/api/gdrive-stream?fileId=${encodeURIComponent(fileId)}` });
        } catch (err) {
          const status = err.message === 'QUOTA_EXCEEDED' ? 429 : err.message === 'ACCESS_DENIED' ? 403 : err.message === 'NOT_FOUND' ? 404 : 500;
          return jsonResponse(request, { error: err.message }, status);
        }
      }

      if (pathname === '/api/gdrive-stream' && (request.method === 'GET' || request.method === 'HEAD')) {
        const fileId = url.searchParams.get('fileId') || '';
        if (!/^[a-zA-Z0-9_-]+$/.test(fileId)) {
          return new Response('Missing or invalid fileId', { status: 400, headers: corsHeaders(request) });
        }
        try {
          const { url: directUrl, cookie } = await getGDriveDirectUrl(fileId);
          const headers = {
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
          };
          if (cookie) headers['Cookie'] = cookie;
          const range = request.headers.get('Range');
          if (range) headers['Range'] = range;
          const driveRes = await fetch(directUrl, { method: request.method, headers, redirect: 'follow' });
          return streamProxyResponse(request, driveRes);
        } catch (err) {
          const status = err.message === 'QUOTA_EXCEEDED' ? 429 : err.message === 'ACCESS_DENIED' ? 403 : err.message === 'NOT_FOUND' ? 404 : 500;
          return new Response(err.message, { status, headers: corsHeaders(request) });
        }
      }

      if (pathname === '/api/gdrive-auth-stream' && (request.method === 'GET' || request.method === 'HEAD')) {
        const fileId = url.searchParams.get('fileId') || '';
        const token = url.searchParams.get('token') || '';
        if (!/^[a-zA-Z0-9_-]+$/.test(fileId)) {
          return new Response('Missing or invalid fileId', { status: 400, headers: corsHeaders(request) });
        }
        if (token.length < 20) {
          return new Response('Missing or invalid access token', { status: 401, headers: corsHeaders(request) });
        }
        const driveApiUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true&acknowledgeAbuse=true`;
        const headers = {
          'Authorization': `Bearer ${token}`,
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36'
        };
        const range = request.headers.get('Range');
        if (range) headers['Range'] = range;
        const driveRes = await fetch(driveApiUrl, { method: request.method, headers, redirect: 'follow' });
        if (driveRes.status === 401) {
          return new Response('TOKEN_EXPIRED', { status: 401, headers: corsHeaders(request) });
        }
        if (driveRes.status === 403) {
          return new Response('ACCESS_DENIED', { status: 403, headers: corsHeaders(request) });
        }
        if (!driveRes.ok) {
          return new Response(`Drive API error: ${driveRes.status}`, { status: driveRes.status, headers: corsHeaders(request) });
        }
        return streamProxyResponse(request, driveRes);
      }

      // ─── Auth Endpoints ────────────────────────────────────────────────────
      if (pathname === '/api/auth/register' && request.method === 'POST') {
        const { username, password } = await request.json().catch(() => ({}));
        if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
          return jsonResponse(request, { error: 'Username and password are required' }, 400);
        }
        const cleanUsername = username.trim();
        if (cleanUsername.length < 3 || cleanUsername.length > 20 || !/^[a-zA-Z0-9_]+$/.test(cleanUsername)) {
          return jsonResponse(request, { error: 'Username must be alphanumeric (plus underscores) and between 3-20 characters' }, 400);
        }
        const adminUsername = (env.ADMIN_USERNAME || 'admin').trim();
        if (cleanUsername.toLowerCase() === adminUsername.toLowerCase()) {
          return jsonResponse(request, { error: 'Username is reserved' }, 400);
        }
        if (password.length < 6 || password.length > 4096) {
          return jsonResponse(request, { error: 'Password must be between 6 and 4096 characters' }, 400);
        }

        const regKeys = [`reg_ip:${getClientIp(request)}`];
        const isoRegRemain = remainingThrottleMsFromMap(regKeys, isolateThrottle);
        if (isoRegRemain > 0) {
          return throttledResponse(request, isoRegRemain, 'Too many registration attempts. Try again later.');
        }

        return await withDb(env, async (client) => {
          const throttleStore = await readDoc(client, 'auth-throttle.json', {});
          const dbRegRemain = remainingThrottleMsFromMap(regKeys, throttleStore);
          if (dbRegRemain > 0) {
            for (const k of regKeys) if (throttleStore[k]) isolateThrottle.set(k, throttleStore[k]);
            return throttledResponse(request, dbRegRemain, 'Too many registration attempts. Try again later.');
          }
          recordThrottleInStore(regKeys, isolateThrottle, { ipLimit: REGISTER_IP_MAX, userLimit: REGISTER_IP_MAX });
          recordThrottleInStore(regKeys, throttleStore, { ipLimit: REGISTER_IP_MAX, userLimit: REGISTER_IP_MAX });
          await writeDoc(client, 'auth-throttle.json', throttleStore);

          const users = await readDoc(client, 'users.json', {});
          if (users[cleanUsername]) {
            return jsonResponse(request, { error: 'Username already exists' }, 400);
          }
          const { salt, passwordHash, passwordAlgo } = hashPassword(password);
          const recoveryKey = generateRecoveryKey();
          const { recoverySalt, recoveryHash, recoveryAlgo } = hashRecoveryKey(recoveryKey);
          users[cleanUsername] = {
            username: cleanUsername,
            salt,
            passwordHash,
            passwordAlgo,
            recoverySalt,
            recoveryHash,
            recoveryAlgo,
            createdAt: Date.now(),
            isAdmin: false
          };
          await writeDoc(client, 'users.json', users);

          const token = crypto.randomBytes(32).toString('hex');
          const sessions = await readDoc(client, 'sessions.json', {});
          sessions[token] = { username: cleanUsername, isAdmin: false, loginTime: Date.now() };
          pruneSessionsForUser(sessions, cleanUsername);
          await writeDoc(client, 'sessions.json', sessions);

          return jsonResponse(request, { success: true, token, username: cleanUsername, isAdmin: false, recoveryKey });
        });
      }

      if (pathname === '/api/auth/login' && request.method === 'POST') {
        const { username, password } = await request.json().catch(() => ({}));
        if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
          return jsonResponse(request, { error: 'Username and password are required' }, 400);
        }
        const cleanUsername = username.trim();
        if (cleanUsername.length === 0 || cleanUsername.length > 64) {
          return jsonResponse(request, { error: 'Invalid username or password' }, 400);
        }

        const throttleKeys = authThrottleKeys(request, cleanUsername);
        const isoRemain = remainingThrottleMsFromMap(throttleKeys, isolateThrottle);
        if (isoRemain > 0) {
          return throttledResponse(request, isoRemain);
        }

        return await withDb(env, async (client) => {
          const throttleStore = await readDoc(client, 'auth-throttle.json', {});
          const dbRemain = remainingThrottleMsFromMap(throttleKeys, throttleStore);
          if (dbRemain > 0) {
            for (const k of throttleKeys) if (throttleStore[k]) isolateThrottle.set(k, throttleStore[k]);
            return throttledResponse(request, dbRemain);
          }

          const users = await readDoc(client, 'users.json', {});
          const user = users[cleanUsername];
          const passwordOk = user ? verifyPassword(user, password) : verifyPassword(DUMMY_USER, password);
          if (!user || !passwordOk) {
            recordThrottleInStore(throttleKeys, isolateThrottle);
            recordThrottleInStore(throttleKeys, throttleStore);
            await writeDoc(client, 'auth-throttle.json', throttleStore);
            return jsonResponse(request, { error: 'Invalid username or password' }, 401);
          }
          clearThrottleInStore(throttleKeys, isolateThrottle);
          if (clearThrottleInStore(throttleKeys, throttleStore)) {
            await writeDoc(client, 'auth-throttle.json', throttleStore);
          }
          if (user.passwordAlgo !== 'scrypt') {
            const upgraded = hashPassword(password);
            user.salt = upgraded.salt;
            user.passwordHash = upgraded.passwordHash;
            user.passwordAlgo = upgraded.passwordAlgo;
            delete user.password;
            users[user.username] = user;
            await writeDoc(client, 'users.json', users);
          }

          const token = crypto.randomBytes(32).toString('hex');
          const sessions = await readDoc(client, 'sessions.json', {});
          sessions[token] = { username: user.username, isAdmin: !!user.isAdmin, loginTime: Date.now() };
          pruneSessionsForUser(sessions, user.username);
          await writeDoc(client, 'sessions.json', sessions);

          return jsonResponse(request, {
            success: true,
            token,
            username: user.username,
            isAdmin: !!user.isAdmin,
            hasRecoveryKey: !!user.isAdmin || !!user.recoveryHash
          });
        });
      }

      if (pathname === '/api/auth/logout' && request.method === 'POST') {
        const token = getBearerToken(request);
        if (token) {
          await withDb(env, async (client) => {
            const sessions = await readDoc(client, 'sessions.json', {});
            if (sessions[token]) {
              delete sessions[token];
              await writeDoc(client, 'sessions.json', sessions);
            }
          });
        }
        return jsonResponse(request, { success: true });
      }

      if (pathname === '/api/auth/me' && request.method === 'GET') {
        return await withDb(env, async (client) => {
          const auth = await authenticateSession(client, request);
          if (!auth) return jsonResponse(request, { error: 'Unauthorized' }, 401);
          let hasRecoveryKey = !!auth.session.isAdmin;
          if (!hasRecoveryKey) {
            const users = await readDoc(client, 'users.json', {});
            hasRecoveryKey = !!users?.[auth.session.username]?.recoveryHash;
          }
          return jsonResponse(request, {
            username: auth.session.username,
            isAdmin: !!auth.session.isAdmin,
            hasRecoveryKey
          });
        });
      }

      if (pathname === '/api/auth/recovery-key' && request.method === 'POST') {
        return await withDb(env, async (client) => {
          const auth = await authenticateSession(client, request);
          if (!auth) return jsonResponse(request, { error: 'Unauthorized' }, 401);
          if (auth.session.isAdmin) {
            return jsonResponse(request, { error: 'Admin password is managed by server environment' }, 400);
          }
          const users = await readDoc(client, 'users.json', {});
          const user = users[auth.session.username];
          if (!user) return jsonResponse(request, { error: 'User not found' }, 404);
          const recoveryKey = generateRecoveryKey();
          Object.assign(user, hashRecoveryKey(recoveryKey));
          users[user.username] = user;
          await writeDoc(client, 'users.json', users);
          return jsonResponse(request, { success: true, recoveryKey });
        });
      }

      if (pathname === '/api/auth/reset-password' && request.method === 'POST') {
        const { username, recoveryKey, newPassword } = await request.json().catch(() => ({}));
        if (typeof username !== 'string' || typeof recoveryKey !== 'string' || typeof newPassword !== 'string') {
          return jsonResponse(request, { error: 'Username, recovery key, and new password are required' }, 400);
        }
        const cleanUsername = username.trim();
        if (!cleanUsername || cleanUsername.length > 64) {
          return jsonResponse(request, { error: 'Invalid username or recovery key' }, 400);
        }
        if (newPassword.length < 6 || newPassword.length > 4096) {
          return jsonResponse(request, { error: 'Password must be between 6 and 4096 characters' }, 400);
        }
        const adminUsername = (env.ADMIN_USERNAME || 'admin').trim();
        if (cleanUsername.toLowerCase() === adminUsername.toLowerCase()) {
          return jsonResponse(request, { error: 'Invalid username or recovery key' }, 403);
        }

        const throttleKeys = authThrottleKeys(request, cleanUsername);
        const isoRemain = remainingThrottleMsFromMap(throttleKeys, isolateThrottle);
        if (isoRemain > 0) {
          return throttledResponse(request, isoRemain);
        }

        return await withDb(env, async (client) => {
          const throttleStore = await readDoc(client, 'auth-throttle.json', {});
          const dbRemain = remainingThrottleMsFromMap(throttleKeys, throttleStore);
          if (dbRemain > 0) {
            for (const k of throttleKeys) if (throttleStore[k]) isolateThrottle.set(k, throttleStore[k]);
            return throttledResponse(request, dbRemain);
          }

          const users = await readDoc(client, 'users.json', {});
          const user = users[cleanUsername];
          const keyOk = verifyRecoveryKey(user, recoveryKey);
          if (!user || user.isAdmin || !keyOk) {
            recordThrottleInStore(throttleKeys, isolateThrottle);
            recordThrottleInStore(throttleKeys, throttleStore);
            await writeDoc(client, 'auth-throttle.json', throttleStore);
            return jsonResponse(request, { error: 'Invalid username or recovery key' }, 401);
          }
          clearThrottleInStore(throttleKeys, isolateThrottle);
          if (clearThrottleInStore(throttleKeys, throttleStore)) {
            await writeDoc(client, 'auth-throttle.json', throttleStore);
          }
          const upgraded = hashPassword(newPassword);
          const nextRecoveryKey = generateRecoveryKey();
          Object.assign(user, upgraded, hashRecoveryKey(nextRecoveryKey));
          delete user.password;
          users[user.username] = user;
          await writeDoc(client, 'users.json', users);

          const sessions = await readDoc(client, 'sessions.json', {});
          for (const [tok, sess] of Object.entries(sessions)) {
            if (sess?.username === user.username) delete sessions[tok];
          }
          await writeDoc(client, 'sessions.json', sessions);

          return jsonResponse(request, {
            success: true,
            recoveryKey: nextRecoveryKey,
            message: 'Password updated. Save your new recovery key.'
          });
        });
      }

      // ─── History Endpoints ─────────────────────────────────────────────────
      if (pathname === '/api/history') {
        return await withDb(env, async (client) => {
          const auth = await authenticateSession(client, request);
          if (!auth) return jsonResponse(request, { error: 'Unauthorized' }, 401);
          const username = auth.session.username;
          const histories = await readDoc(client, 'history.json', {});

          if (request.method === 'GET') {
            return jsonResponse(request, histories[username] || []);
          }

          if (request.method === 'POST') {
            const parsed = await request.json().catch(() => ({}));
            const videoObj = parsed.videoObj || (parsed.id ? parsed : null);
            if (!videoObj || !videoObj.id) {
              return jsonResponse(request, { error: 'Invalid history payload' }, 400);
            }
            let userHistory = histories[username] || [];
            const existing = userHistory.find(item => item.id === videoObj.id);
            const mergedVideoObj = { ...videoObj };
            if (existing) {
              if (!mergedVideoObj.currentTime) mergedVideoObj.currentTime = existing.currentTime;
              if (!mergedVideoObj.duration) mergedVideoObj.duration = existing.duration;
            }
            userHistory = userHistory.filter(item => item.id !== videoObj.id);
            userHistory.unshift(mergedVideoObj);
            if (userHistory.length > 50) userHistory.pop();
            histories[username] = userHistory;
            await writeDoc(client, 'history.json', histories);
            return jsonResponse(request, userHistory);
          }

          if (request.method === 'DELETE') {
            histories[username] = [];
            await writeDoc(client, 'history.json', histories);
            return jsonResponse(request, []);
          }
        });
      }

      if (pathname.startsWith('/api/history/')) {
        const id = decodeURIComponent(pathname.slice('/api/history/'.length));
        return await withDb(env, async (client) => {
          const auth = await authenticateSession(client, request);
          if (!auth) return jsonResponse(request, { error: 'Unauthorized' }, 401);
          const username = auth.session.username;
          const histories = await readDoc(client, 'history.json', {});
          let userHistory = histories[username] || [];

          if (request.method === 'DELETE') {
            userHistory = userHistory.filter(item => item.id !== id);
            histories[username] = userHistory;
            await writeDoc(client, 'history.json', histories);
            return jsonResponse(request, userHistory);
          }

          if (request.method === 'PUT') {
            const { title, currentTime, duration } = await request.json().catch(() => ({}));
            if (title === undefined && currentTime === undefined && duration === undefined) {
              return jsonResponse(request, { error: 'At least one field (title, currentTime, duration) is required' }, 400);
            }
            const item = userHistory.find(entry => entry.id === id);
            if (item) {
              if (title !== undefined) item.title = title;
              if (currentTime !== undefined) item.currentTime = currentTime;
              if (duration !== undefined) item.duration = duration;
              histories[username] = userHistory;
              await writeDoc(client, 'history.json', histories);
            }
            return jsonResponse(request, userHistory);
          }
        });
      }

      // ─── Remote Client Debug Logs (24/7, any device/network) ───────────────
      if (pathname === '/api/client-logs' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const rawEntries = Array.isArray(body.entries) ? body.entries : [];
        if (rawEntries.length === 0) {
          return jsonResponse(request, { ok: true, stored: 0 });
        }
        const device = typeof body.device === 'string' ? body.device.slice(0, 160) : '';
        const ua = (request.headers.get('User-Agent') || body.ua || '').slice(0, 220);
        const nowIso = new Date().toISOString();

        return await withDb(env, async (client) => {
          let username = 'guest';
          const auth = await authenticateSession(client, request).catch(() => null);
          if (auth && auth.session?.username) username = auth.session.username;

          const existing = await readDoc(client, 'client-logs.json', { entries: [] });
          const list = Array.isArray(existing.entries) ? existing.entries : [];

          const cleaned = rawEntries.slice(0, 50).map(e => ({
            ts: typeof e?.ts === 'string' ? e.ts.slice(0, 40) : nowIso,
            level: typeof e?.level === 'string' ? e.level.slice(0, 16) : 'debug',
            msg: String(e?.msg || '').slice(0, 500),
            username,
            device,
            ua
          })).filter(e => e.msg.length > 0);

          const next = [...list, ...cleaned].slice(-300);
          await writeDoc(client, 'client-logs.json', { entries: next });
          return jsonResponse(request, { ok: true, stored: cleaned.length, total: next.length });
        });
      }

      // ─── Admin Endpoints ───────────────────────────────────────────────────
      if (pathname.startsWith('/api/admin/')) {
        // Proxy torrent management calls to Layer 2 when online
        if (pathname.startsWith('/api/admin/torrents') && env.TORRENT_BACKEND_URL) {
          const target = new URL(pathname + url.search, env.TORRENT_BACKEND_URL);
          try {
            const upstream = await fetch(target.toString(), {
              method: request.method,
              headers: request.headers
            });
            return new Response(upstream.body, {
              status: upstream.status,
              headers: { ...Object.fromEntries(upstream.headers), ...corsHeaders(request) }
            });
          } catch (_) {
            return jsonResponse(request, { torrents: [], offline: true }, 200);
          }
        }

        return await withDb(env, async (client) => {
          const auth = await authenticateSession(client, request);
          if (!auth || !auth.session.isAdmin) {
            return jsonResponse(request, { error: 'Forbidden: Admin access required' }, 403);
          }

          if (pathname === '/api/admin/logs') {
            if (request.method === 'DELETE') {
              await writeDoc(client, 'client-logs.json', { entries: [] });
              return jsonResponse(request, { ok: true, entries: [] });
            }
            if (request.method === 'GET') {
              const store = await readDoc(client, 'client-logs.json', { entries: [] });
              let entries = Array.isArray(store.entries) ? store.entries : [];
              const filterUser = url.searchParams.get('username');
              if (filterUser) entries = entries.filter(e => e.username === filterUser);
              const limit = Math.min(300, Math.max(1, parseInt(url.searchParams.get('limit') || '150', 10) || 150));
              return jsonResponse(request, { entries: entries.slice(-limit).reverse(), total: entries.length });
            }
          }

          if (pathname === '/api/admin/status' && request.method === 'GET') {
            const uniqueUsers = new Set(Object.values(auth.sessions).map(s => s?.username).filter(Boolean));
            return jsonResponse(request, {
              system: { platform: 'cloudflare-workers', release: 'edge', uptime: 0 },
              activeUsers: uniqueUsers.size,
              activeSessions: Object.keys(auth.sessions).length,
              activeTorrents: 0
            });
          }

          if (pathname === '/api/admin/users' && request.method === 'GET') {
            const users = await readDoc(client, 'users.json', {});
            const histories = await readDoc(client, 'history.json', {});
            const list = Object.values(users).map(u => ({
              username: u.username,
              isAdmin: !!u.isAdmin,
              createdAt: u.createdAt || null,
              historyCount: (histories[u.username] || []).length
            }));
            return jsonResponse(request, { users: list });
          }

          if (pathname.startsWith('/api/admin/users/') && request.method === 'DELETE') {
            const targetUser = decodeURIComponent(pathname.slice('/api/admin/users/'.length));
            if (targetUser === auth.session.username) {
              return jsonResponse(request, { error: 'Cannot delete your own admin account' }, 400);
            }
            const users = await readDoc(client, 'users.json', {});
            if (!users[targetUser]) return jsonResponse(request, { error: 'User not found' }, 404);
            delete users[targetUser];
            await writeDoc(client, 'users.json', users);
            return jsonResponse(request, { success: true });
          }

          if (pathname === '/api/admin/sessions') {
            if (request.method === 'GET') {
              const list = Object.entries(auth.sessions).map(([tok, s]) => ({
                tokenPrefix: tok.slice(0, 8),
                username: s.username,
                isAdmin: !!s.isAdmin,
                loginTime: s.loginTime
              }));
              return jsonResponse(request, { sessions: list });
            }
            if (request.method === 'DELETE') {
              const nextSessions = {};
              nextSessions[auth.token] = auth.session;
              await writeDoc(client, 'sessions.json', nextSessions);
              return jsonResponse(request, { success: true, revoked: Object.keys(auth.sessions).length - 1 });
            }
          }
        });
      }

      // ─── Layer 2 Fallback Proxy (Torrent / Probe / HLS) ───────────────────
      if (
        pathname.startsWith('/api/torrent/') ||
        pathname === '/api/probe' ||
        pathname === '/api/stream' ||
        pathname.startsWith('/api/hls/')
      ) {
        if (!env.TORRENT_BACKEND_URL) {
          return jsonResponse(request, { error: 'Torrent engine offline', layer: 'torrent', offline: true }, 503);
        }
        try {
          const target = new URL(pathname + url.search, env.TORRENT_BACKEND_URL);
          // Prevent circular Worker -> Mac -> Worker -> Mac loop when /api/stream or /api/probe
          // receives a `url=` pointing back to this Worker's /api/torrent/stream endpoint.
          const nestedUrl = target.searchParams.get('url');
          if (nestedUrl) {
            try {
              if (nestedUrl.startsWith('/api/torrent/')) {
                target.searchParams.set('url', `http://127.0.0.1:3000${nestedUrl}`);
              } else {
                const parsedNested = new URL(nestedUrl);
                if (parsedNested.host === url.host && parsedNested.pathname.startsWith('/api/torrent/')) {
                  target.searchParams.set('url', `http://127.0.0.1:3000${parsedNested.pathname}${parsedNested.search}`);
                }
              }
            } catch (_) {}
          }
          const forwardHeaders = new Headers();
          for (const h of ['range', 'accept', 'accept-language', 'user-agent', 'authorization', 'x-auth-token', 'content-type', 'if-range', 'if-none-match', 'if-modified-since']) {
            const v = request.headers.get(h);
            if (v) forwardHeaders.set(h, v);
          }
          const upstream = await fetch(target.toString(), {
            method: request.method,
            headers: forwardHeaders
          });
          return streamProxyResponse(request, upstream);
        } catch (err) {
          return jsonResponse(request, { error: 'Torrent engine unreachable (laptop/VM off)', layer: 'torrent', offline: true }, 503);
        }
      }

      return jsonResponse(request, { error: 'Not found' }, 404);
    } catch (err) {
      return jsonResponse(request, { error: err.message || 'Internal error' }, 500);
    }
  }
};
