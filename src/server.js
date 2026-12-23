'use strict';
const { createApp } = require('./app');

(async () => {
  const app = await createApp();
  const { port } = app.ctx.config;
  await app.listen({ port, host: '0.0.0.0' });
  const shutdown = async (sig) => {
    app.log.info(`${sig} received, shutting down`);
    await app.close(); // flushes pending location writes
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
})().catch((err) => { console.error(err); process.exit(1); });
