// pm2 settings. The app listens on this machine only; nginx passes visitors to it.
module.exports = {
  apps: [
    {
      name: 'demo-showcase',
      script: 'server.mjs',
      cwd: __dirname,
      // Keep one copy: demos, settings and the sign-in limit are held in memory.
      exec_mode: 'fork',
      instances: 1,
      kill_timeout: 4000,
      env: { NODE_ENV: 'production', HOST: '127.0.0.1', PORT: 3343 },
    },
  ],
};
