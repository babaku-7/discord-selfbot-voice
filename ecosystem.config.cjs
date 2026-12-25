'use strict';

module.exports = {
  apps: [
    {
      name: 'discord-selfbot-voice',
      script: 'bot/index.js',
      cwd: __dirname,
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      watch: false,
      node_args: '--max-old-space-size=576 --heapsnapshot-signal=SIGUSR2',
      // Keep PM2's RSS guard below the V8 heap ceiling so it can recycle
      // the worker before V8 terminates the process with an OOM.
      max_memory_restart: 540 * 1024 * 1024,
    },
  ],
};
