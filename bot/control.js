'use strict';

/**
 * Control API: aksi runtime per akun tanpa restart proses.
 *
 * Semua fungsi di sini dipanggil dari health server (lihat health.js) dan
 * sengaja tidak menyentuh HTTP supaya bisa diuji tanpa jaringan. Dependency
 * yang berbahaya (start/stop stream, relogin, start akun) bisa di-override
 * lewat `deps` untuk testing.
 */

const process = require('node:process');
const {
  STATUS,
  loadAccountsFile,
  resolveAccountsPath,
  validateAccount,
  startAccount,
  stopAccount,
  reloginAccount,
  setVoiceChannel,
} = require('./account-manager.js');
const { startScreenshare, stopScreenshare } = require('./stream-handler.js');

const READY_STATUSES = new Set([STATUS.READY, STATUS.VOICE_CONNECTED]);

function toMb(bytes) {
  return Math.round((Number(bytes) / 1048576) * 10) / 10;
}

/**
 * JSON.stringify dengan key objek diurutkan, supaya perbandingan config tidak
 * menghasilkan "berubah" palsu hanya karena urutan key di accounts.json beda.
 * @param {*} value
 * @returns {string}
 */
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function sameConfig(a, b) {
  return stableStringify(a ?? null) === stableStringify(b ?? null);
}

/**
 * Ringkasan stream aktif untuk satu client. Aman dipanggil walau stream mati
 * atau objek internal library belum lengkap.
 * @param {object} client
 * @returns {object}
 */
function streamStats(client) {
  const handle = client && client._screenShare;
  if (!handle) return { active: false };
  const streamConnection = handle.streamConnection || null;
  const dispatcher = handle.dispatcher || null;
  return {
    active: true,
    packets: dispatcher && Number.isFinite(dispatcher.count) ? dispatcher.count : null,
    viewers:
      streamConnection && Array.isArray(streamConnection.viewerIds) ? streamConnection.viewerIds.length : 0,
    daveReady: Boolean(
      streamConnection && streamConnection.dave && streamConnection.dave.session && streamConnection.dave.session.ready,
    ),
    status: streamConnection ? streamConnection.status : null,
  };
}

/**
 * Statistik proses + per akun. Tidak pernah menyertakan token/credential.
 * @param {Map} registry Registry hasil startAll()
 * @returns {object}
 */
function getStats(registry) {
  const memory = process.memoryUsage();
  const accounts = [];
  let ready = 0;

  for (const [name, entry] of registry.entries()) {
    const status = entry && entry.status ? entry.status : 'unknown';
    if (READY_STATUSES.has(status)) ready += 1;

    const client = entry ? entry.client : null;
    const connection = client && client.voice ? client.voice.connection : null;
    const account = entry ? entry.account : null;
    const targetChannelId = account ? account.voiceChannelId : null;

    accounts.push({
      name,
      status,
      lastReadyAt: entry && entry.lastReadyAt ? new Date(entry.lastReadyAt).toISOString() : null,
      lastError: entry && entry.lastError ? entry.lastError : null,
      channelId: targetChannelId || null,
      channelName: connection && connection.channel ? connection.channel.name : null,
      voiceConnected: Boolean(
        connection &&
          connection.channel &&
          targetChannelId &&
          connection.channel.id === targetChannelId &&
          connection.status !== 4,
      ),
      stream: streamStats(client),
    });
  }

  return {
    status: ready > 0 ? 'ok' : 'unavailable',
    pid: process.pid,
    uptimeSec: Math.round(process.uptime()),
    node: process.version,
    memory: {
      rssMb: toMb(memory.rss),
      heapUsedMb: toMb(memory.heapUsed),
      heapTotalMb: toMb(memory.heapTotal),
      externalMb: toMb(memory.external),
    },
    total: accounts.length,
    ready,
    accounts,
  };
}

/**
 * Nyalakan/matikan screenshare satu akun tanpa restart. Konfigurasi akun ikut
 * diperbarui supaya rejoin voice berikutnya menghormati pilihan terakhir.
 * @param {Map} registry
 * @param {string} name
 * @param {boolean} enabled
 * @param {object} [deps] { startScreenshare, stopScreenshare }
 * @returns {Promise<{ ok: boolean, error?: string, stream?: boolean }>}
 */
async function setStream(registry, name, enabled, deps = {}) {
  const start = deps.startScreenshare || startScreenshare;
  const stop = deps.stopScreenshare || stopScreenshare;

  const entry = registry.get(name);
  if (!entry || entry.destroyed) return { ok: false, error: 'account_not_found' };

  const client = entry.client;
  if (!client || !client.user) return { ok: false, error: 'not_ready' };

  const account = entry.account;
  if (!enabled) {
    stop(client);
    account.stream = { ...(account.stream || {}), enabled: false };
    console.log(`[ACCOUNT: ${name}] Screenshare dimatikan (control API).`);
    return { ok: true, stream: false };
  }

  if (!account.stream || typeof account.stream.source !== 'string' || !account.stream.source.trim()) {
    return { ok: false, error: 'source_missing' };
  }

  const connection = client.voice ? client.voice.connection : null;
  if (!connection) return { ok: false, error: 'not_in_voice' };

  account.stream = { ...account.stream, enabled: true };
  const handle = await start(client, account.stream, name);
  if (!handle) return { ok: false, error: 'stream_failed' };
  return { ok: true, stream: true };
}

/**
 * Relogin satu akun (setara restart per akun). Dipakai rolling restart supaya
 * akun lain tetap di voice.
 * @param {Map} registry
 * @param {string} name
 * @param {object} [deps]
 * @returns {{ ok: boolean, error?: string }}
 */
function reconnect(registry, name, deps = {}) {
  const relogin = deps.reloginAccount || reloginAccount;
  const entry = registry.get(name);
  if (!entry || entry.destroyed) return { ok: false, error: 'account_not_found' };
  const started = relogin(name, registry, deps);
  return started ? { ok: true } : { ok: false, error: 'relogin_failed' };
}

/**
 * Pindah/keluar voice channel satu akun tanpa restart.
 * @param {Map} registry
 * @param {string} name
 * @param {?string} channelId
 * @param {object} [deps] { setVoiceChannel }
 * @returns {{ ok: boolean, error?: string, channelId?: ?string }}
 */
function setChannel(registry, name, channelId, deps = {}) {
  const move = deps.setVoiceChannel || setVoiceChannel;
  const entry = registry.get(name);
  if (!entry || entry.destroyed) return { ok: false, error: 'account_not_found' };
  return move(registry, name, channelId);
}

/**
 * Baca ulang accounts.json dan terapkan perubahan yang aman secara live:
 * - stream (enabled/source/fps/bitrate) -> langsung start/stop
 * - voiceChannelId -> pindah channel langsung
 * - akun baru -> start, akun yang dihapus -> stop
 * - token/rpc/selfMute/selfDeaf -> dicatat butuh reconnect (tidak dipaksa,
 *   karena bisa memutus voice akun yang sedang sehat)
 * @param {Map} registry
 * @param {object} [deps] { loadAccountsFile, startAccount, stopAccount, setVoiceChannel, startScreenshare, stopScreenshare }
 * @returns {object}
 */
function reloadAccounts(registry, deps = {}) {
  const loadFile = deps.loadAccountsFile || loadAccountsFile;
  const startAcc = deps.startAccount || startAccount;
  const stopAcc = deps.stopAccount || stopAccount;
  const moveVoice = deps.setVoiceChannel || setVoiceChannel;
  const startStream = deps.startScreenshare || startScreenshare;
  const stopStream = deps.stopScreenshare || stopScreenshare;

  const accountsPath = deps.accountsPath || resolveAccountsPath();
  if (!accountsPath) return { ok: false, error: 'accounts_file_not_found' };

  let raw;
  try {
    raw = loadFile(accountsPath);
  } catch (error) {
    return { ok: false, error: 'invalid_file', message: error.message };
  }
  if (!Array.isArray(raw)) return { ok: false, error: 'invalid_file', message: 'accounts.json harus array' };

  const usedNames = new Set();
  const accounts = [];
  raw.forEach((rawAccount, index) => {
    try {
      const result = validateAccount(rawAccount, index, usedNames);
      if (!result.skipped) accounts.push(result.account);
    } catch (error) {
      console.error(`[ACCOUNT: ?] Validasi gagal saat reload: ${error.message}`);
    }
  });

  const applied = [];
  const started = [];
  const stopped = [];
  const needsReconnect = [];
  const seen = new Set();

  for (const account of accounts) {
    seen.add(account.name);
    const entry = registry.get(account.name);

    if (!entry || entry.destroyed) {
      startAcc(account, registry);
      started.push(account.name);
      continue;
    }

    const current = entry.account;
    const client = entry.client;
    const loggedIn = Boolean(client && client.user);

    if (!sameConfig(current.stream, account.stream)) {
      current.stream = account.stream;
      if (loggedIn) {
        const enabled = account.stream && account.stream.enabled === true;
        if (enabled) {
          const connection = client.voice ? client.voice.connection : null;
          if (connection) {
            startStream(client, account.stream, account.name).catch((error) => {
              console.error(`[ACCOUNT: ${account.name}] Screenshare gagal setelah reload: ${error.message}`);
            });
          }
        } else {
          stopStream(client);
        }
      }
      applied.push(`${account.name}:stream`);
    }

    if ((current.voiceChannelId || null) !== (account.voiceChannelId || null)) {
      const result = moveVoice(registry, account.name, account.voiceChannelId);
      applied.push(`${account.name}:channel`);
      if (!result.ok) needsReconnect.push(account.name);
    }

    const identityChanged =
      current.token !== account.token ||
      current.selfMute !== account.selfMute ||
      current.selfDeaf !== account.selfDeaf ||
      !sameConfig(current.rpc, account.rpc);
    if (identityChanged && !needsReconnect.includes(account.name)) needsReconnect.push(account.name);
  }

  for (const name of [...registry.keys()]) {
    if (seen.has(name)) continue;
    stopAcc(registry, name);
    stopped.push(name);
  }

  return { ok: true, applied, started, stopped, needsReconnect };
}

module.exports = {
  READY_STATUSES,
  stableStringify,
  streamStats,
  getStats,
  setStream,
  reconnect,
  setChannel,
  reloadAccounts,
};
