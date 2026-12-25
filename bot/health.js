'use strict';

const http = require('node:http');
const { STATUS } = require('./account-manager.js');
const control = require('./control.js');

// Status akun yang dianggap ready untuk readiness check.
// starting/logging_in/voice_connecting/reconnecting BELUM ready; error tentu tidak.
const READY_STATUSES = new Set([STATUS.READY, STATUS.VOICE_CONNECTED]);

/**
 * Ringkasan status registry per akun. Hanya nama + status yang diserialisasi;
 * token/credential tidak pernah ikut.
 */
function summarizeRegistry(registry) {
  const accounts = [];
  let ready = 0;
  for (const [name, entry] of registry.entries()) {
    const status = entry && entry.status ? entry.status : 'unknown';
    if (READY_STATUSES.has(status)) ready += 1;
    accounts.push({ name, status });
  }
  return { total: accounts.length, ready, accounts };
}

/**
 * Menentukan token health dari options/env. Kosong -> null (tanpa autentikasi).
 * @param {object} [options]
 * @param {string} [options.token] Override token (dipakai juga oleh test)
 * @returns {?string}
 */
function resolveHealthToken(options = {}) {
  for (const candidate of [options.token, process.env.HEALTH_TOKEN]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return null;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

/** @param {string} host */
function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(typeof host === 'string' ? host.trim() : '');
}

/**
 * Menentukan host binding health server. Demi keamanan, host non-loopback
 * hanya diizinkan kalau token aktif; tanpa token, bind fallback ke 127.0.0.1
 * supaya endpoint tidak pernah terbuka publik tanpa autentikasi.
 * @param {string} [host] Nilai HOST (env)
 * @param {?string} [token] Token health (lihat resolveHealthToken)
 * @returns {{ host: string, downgraded: boolean }}
 */
function resolveHealthBinding(host, token) {
  const requested = typeof host === 'string' && host.trim() ? host.trim() : '127.0.0.1';
  const hasToken = typeof token === 'string' && token.trim().length > 0;
  if (isLoopbackHost(requested) || hasToken) return { host: requested, downgraded: false };
  return { host: '127.0.0.1', downgraded: true };
}

function isAuthorized(req, token) {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return false;
  const [scheme, value] = header.split(' ');
  return typeof value === 'string' && scheme.toLowerCase() === 'bearer' && value === token;
}

function sendJson(res, statusCode, body) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(`${JSON.stringify(body)}\n`);
}

function methodNotAllowed(res, allowed) {
  res.writeHead(405, { 'Content-Type': 'application/json', Allow: allowed });
  res.end(`${JSON.stringify({ error: 'method_not_allowed' })}\n`);
}

/**
 * Baca body JSON dengan batas ukuran. Request control API hanya berisi objek
 * kecil, jadi 16 KB sudah sangat cukup dan mencegah body raksasa.
 * @param {http.IncomingMessage} req
 * @param {number} [limit]
 * @returns {Promise<object>}
 */
function readJsonBody(req, limit = 16384) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('body_too_large'), { code: 'body_too_large' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('invalid_json'), { code: 'invalid_json' }));
      }
    });
    req.on('error', reject);
  });
}

// Kode error dari control.js -> status HTTP. Kode yang tidak dikenal jadi 400.
const ERROR_STATUS = {
  account_not_found: 404,
  not_ready: 409,
  not_in_voice: 409,
  stream_failed: 409,
  relogin_failed: 409,
  source_missing: 400,
  accounts_file_not_found: 404,
  invalid_file: 400,
  invalid_json: 400,
  body_too_large: 413,
};

function statusFor(result) {
  if (result && result.ok) return 200;
  return ERROR_STATUS[result && result.error] || 400;
}

/**
 * HTTP health + control server:
 * - GET  /health                        : readiness -> 200 kalau minimal 1 akun ready, 503 kalau tidak
 * - GET  /health/live                   : liveness  -> selalu 200 selama process hidup
 * - GET  /stats                         : detail proses + kondisi tiap akun (tanpa token)
 * - POST /accounts/:name/stream         : {"enabled": true|false} nyalakan/matikan Go Live
 * - POST /accounts/:name/channel        : {"channelId": "..."|null} pindah/keluar voice
 * - POST /accounts/:name/reconnect      : relogin satu akun (akun lain tidak tersentuh)
 * - POST /reload                        : baca ulang accounts.json lalu terapkan perubahan aman
 * - route lain                          : 404
 *
 * Kalau HEALTH_TOKEN diisi (atau options.token diberikan), semua request wajib
 * menyertakan header `Authorization: Bearer <token>` (401 kalau tidak).
 *
 * Bind default 127.0.0.1 (lihat bot/index.js) supaya tidak terekspos publik
 * tanpa autentikasi.
 * @param {Map} registry Registry hasil startAll()
 * @param {object} [options]
 * @param {string} [options.token] Token health (fallback ke env HEALTH_TOKEN)
 */
function createHealthServer(registry, options = {}) {
  const token = resolveHealthToken(options);
  // Bisa di-override saat test supaya route control tidak menyentuh akun nyata.
  const ctl = options.control || control;

  return http.createServer(async (req, res) => {
    let pathname = '/';
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      // URL tidak valid -> route tidak dikenal (404).
    }

    if (token && !isAuthorized(req, token)) {
      res.writeHead(401, { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer' });
      res.end(`${JSON.stringify({ error: 'unauthorized' })}\n`);
      return;
    }

    try {
      if (pathname === '/health/live') {
        sendJson(res, 200, { status: 'ok', alive: true });
        return;
      }

      if (pathname === '/health') {
        const summary = summarizeRegistry(registry);
        const ok = summary.ready > 0;
        sendJson(res, ok ? 200 : 503, { status: ok ? 'ok' : 'unavailable', ...summary });
        return;
      }

      if (pathname === '/stats') {
        if (req.method !== 'GET') return methodNotAllowed(res, 'GET');
        sendJson(res, 200, ctl.getStats(registry));
        return;
      }

      if (pathname === '/reload') {
        if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
        const result = ctl.reloadAccounts(registry);
        sendJson(res, statusFor(result), result);
        return;
      }

      const accountRoute = /^\/accounts\/([^/]+)\/(stream|channel|reconnect)$/.exec(pathname);
      if (accountRoute) {
        if (req.method !== 'POST') return methodNotAllowed(res, 'POST');

        let name;
        try {
          name = decodeURIComponent(accountRoute[1]);
        } catch {
          sendJson(res, 400, { error: 'invalid_account_name' });
          return;
        }
        const action = accountRoute[2];

        if (action === 'reconnect') {
          const result = ctl.reconnect(registry, name);
          sendJson(res, statusFor(result), result);
          return;
        }

        let body;
        try {
          body = await readJsonBody(req);
        } catch (error) {
          sendJson(res, ERROR_STATUS[error.code] || 400, { error: error.code || 'invalid_body' });
          return;
        }

        if (action === 'stream') {
          if (typeof body.enabled !== 'boolean') {
            sendJson(res, 400, { error: 'enabled_boolean_required' });
            return;
          }
          const result = await ctl.setStream(registry, name, body.enabled);
          sendJson(res, statusFor(result), result);
          return;
        }

        // action === 'channel'
        if (!Object.prototype.hasOwnProperty.call(body, 'channelId')) {
          sendJson(res, 400, { error: 'channelId_required' });
          return;
        }
        const result = ctl.setChannel(registry, name, body.channelId);
        sendJson(res, statusFor(result), result);
        return;
      }

      sendJson(res, 404, { error: 'not_found' });
    } catch (error) {
      // Jangan biarkan error route mematikan server (dan seluruh bot).
      console.error(`[HEALTH] Error menangani ${req.method} ${pathname}: ${error.message}`);
      if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' });
      else res.end();
    }
  });
}

module.exports = {
  READY_STATUSES,
  summarizeRegistry,
  resolveHealthToken,
  isLoopbackHost,
  resolveHealthBinding,
  createHealthServer,
};
