'use strict';

// Smoke test control API tanpa jaringan:
// 1. getStats: bentuk response + tidak membocorkan token.
// 2. setStream: validasi akun/voice/source + start/stop lewat dependency palsu.
// 3. setChannel: delegasi ke setVoiceChannel.
// 4. reloadAccounts: terapkan stream/channel, start akun baru, stop akun yang
//    dihapus, dan tandai perubahan sesi (token) sebagai butuh reconnect.

const assert = require('node:assert');
const { STATUS } = require('../account-manager.js');
const control = require('../control.js');

function fakeEntry(overrides = {}) {
  // overrides.account digabung ke account default, lalu sisanya (status/client/
  // dst) ditimpa terpisah. Kalau `...overrides` disebar setelah account, objek
  // account parsial akan menghapus token dan memicu "butuh reconnect" palsu.
  const { account, ...rest } = overrides;
  return {
    account: {
      name: 'acc',
      token: 'RAHASIA-SUPER',
      voiceChannelId: '111',
      allowEnvFallback: false,
      selfMute: true,
      selfDeaf: false,
      rpc: null,
      stream: null,
      ...account,
    },
    client: { user: { id: '1', tag: 'fake#0001' }, voice: { connection: null } },
    status: STATUS.VOICE_CONNECTED,
    destroyed: false,
    lastReadyAt: Date.now(),
    lastError: null,
    ...rest,
  };
}

(async () => {
  // 1. getStats
  {
    const registry = new Map([
      ['acc', fakeEntry()],
      ['idle', { account: { name: 'idle', token: 'RAHASIA-SUPER' }, client: null, status: STATUS.STARTING }],
    ]);
    const stats = control.getStats(registry);
    assert.strictEqual(stats.total, 2);
    assert.strictEqual(stats.ready, 1);
    assert.strictEqual(stats.status, 'ok');
    assert.ok(typeof stats.memory.rssMb === 'number');
    assert.ok(!JSON.stringify(stats).includes('RAHASIA-SUPER'), 'stats tidak boleh membocorkan token');
    const acc = stats.accounts.find((a) => a.name === 'acc');
    assert.strictEqual(acc.voiceConnected, false, 'belum ada koneksi voice nyata');
    assert.deepStrictEqual(acc.stream, { active: false });
    console.log('PASS 1: getStats lengkap dan tidak membocorkan token');
  }

  // 2. setStream
  {
    const registry = new Map([
      ['acc', fakeEntry({ account: { stream: { enabled: false, source: '/tmp/x.mp4' } } })],
      ['nosrc', fakeEntry({ account: { stream: { enabled: false } } })],
    ]);

    assert.deepStrictEqual(await control.setStream(registry, 'missing', true), {
      ok: false,
      error: 'account_not_found',
    });

    const notReady = new Map([['acc', { account: {}, client: null, status: STATUS.STARTING, destroyed: false }]]);
    assert.deepStrictEqual(await control.setStream(notReady, 'acc', true), { ok: false, error: 'not_ready' });

    assert.deepStrictEqual(await control.setStream(registry, 'nosrc', true), {
      ok: false,
      error: 'source_missing',
    });

    assert.deepStrictEqual(await control.setStream(registry, 'acc', true), {
      ok: false,
      error: 'not_in_voice',
    });

    let started = 0;
    let stopped = 0;
    const deps = {
      startScreenshare: async () => {
        started += 1;
        return { stop() {} };
      },
      stopScreenshare: () => {
        stopped += 1;
      },
    };

    // Hubungkan voice palsu supaya jalur start terlewati.
    registry.get('acc').client.voice.connection = { channel: { id: '111' }, status: 0 };
    assert.deepStrictEqual(await control.setStream(registry, 'acc', true, deps), { ok: true, stream: true });
    assert.strictEqual(started, 1);
    assert.strictEqual(registry.get('acc').account.stream.enabled, true, 'config akun ikut diperbarui');

    assert.deepStrictEqual(await control.setStream(registry, 'acc', false, deps), { ok: true, stream: false });
    assert.strictEqual(stopped, 1);
    assert.strictEqual(registry.get('acc').account.stream.enabled, false);
    console.log('PASS 2: setStream validasi + start/stop + update config akun');
  }

  // 3. setChannel
  {
    const registry = new Map([['acc', fakeEntry()]]);
    const calls = [];
    const deps = {
      setVoiceChannel: (reg, name, channelId) => {
        calls.push([name, channelId]);
        return { ok: true, channelId };
      },
    };
    assert.deepStrictEqual(control.setChannel(registry, 'missing', '222', deps), {
      ok: false,
      error: 'account_not_found',
    });
    assert.deepStrictEqual(control.setChannel(registry, 'acc', '222', deps), { ok: true, channelId: '222' });
    assert.deepStrictEqual(calls, [['acc', '222']]);
    console.log('PASS 3: setChannel mendelegasikan ke setVoiceChannel');
  }

  // 4. reloadAccounts
  {
    const registry = new Map([
      ['acc', fakeEntry({ account: { name: 'acc', voiceChannelId: '111', stream: { enabled: false } } })],
      ['gone', fakeEntry({ account: { name: 'gone', token: 't2', voiceChannelId: '999' } })],
    ]);
    // Stream hanya bisa dinyalakan kalau akun sedang di voice.
    registry.get('acc').client.voice.connection = { channel: { id: '111' }, status: 0 };

    const started = [];
    const stopped = [];
    const moved = [];
    const streamed = [];
    const deps = {
      accountsPath: '/tmp/accounts-tidak-dibaca.json',
      loadAccountsFile: () => [
        {
          name: 'acc',
          token: 'RAHASIA-SUPER',
          voiceChannelId: '222',
          stream: { enabled: true, source: '/tmp/x.mp4' },
        },
        { name: 'baru', token: 't3', voiceChannelId: '333' },
      ],
      startAccount: (account) => started.push(account.name),
      stopAccount: (reg, name) => stopped.push(name),
      setVoiceChannel: (reg, name, channelId) => {
        moved.push([name, channelId]);
        return { ok: true, channelId };
      },
      startScreenshare: async (client, config, name) => {
        streamed.push([name, config.enabled]);
        return { stop() {} };
      },
      stopScreenshare: () => {},
    };

    const result = control.reloadAccounts(registry, deps);
    assert.strictEqual(result.ok, true);
    assert.ok(result.applied.includes('acc:stream'), 'perubahan stream diterapkan');
    assert.ok(result.applied.includes('acc:channel'), 'perubahan channel diterapkan');
    assert.deepStrictEqual(started, ['baru']);
    assert.deepStrictEqual(stopped, ['gone']);
    assert.deepStrictEqual(moved, [['acc', '222']]);
    assert.deepStrictEqual(streamed, [['acc', true]]);
    assert.deepStrictEqual(result.needsReconnect, [], 'token sama -> tidak butuh reconnect');
    console.log('PASS 4: reload menerapkan stream/channel, start akun baru, stop akun yang dihapus');

    // Perubahan token -> butuh reconnect (tidak dipaksa).
    const tokenDeps = {
      ...deps,
      loadAccountsFile: () => [{ name: 'acc', token: 'token-baru', voiceChannelId: '222', stream: { enabled: true, source: '/tmp/x.mp4' } }],
      stopAccount: () => {},
    };
    const tokenResult = control.reloadAccounts(registry, tokenDeps);
    assert.deepStrictEqual(tokenResult.needsReconnect, ['acc']);
    console.log('PASS 5: perubahan token ditandai butuh reconnect');
  }

  console.log('Semua smoke test control lulus.');
})().catch((error) => {
  console.error('SMOKE TEST GAGAL:', error.message);
  process.exitCode = 1;
});
