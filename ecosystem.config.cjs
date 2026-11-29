module.exports = {
  apps: [
    {
      // Standalone passive WhatsApp gatherer for personal account.
      // fork + 1 instance is mandatory to prevent multiple Baileys sockets on one auth_state.
      name: 'waprib-gatherer',
      script: 'dist/index.js',
      cwd: '/home/azureuser/waprib',
      exec_mode: 'fork',
      instances: 1,
      node_args: '--max-old-space-size=110',
      max_memory_restart: '160M',
      exp_backoff_restart_delay: 2000,
      watch: false,
      autorestart: true,
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};
