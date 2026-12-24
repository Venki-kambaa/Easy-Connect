import { config, assertProductionConfig } from './config/env.js';
import { createApp } from './app.js';
import { pingDatabase } from './db/pool.js';
import { startRetentionScheduler, stopRetentionScheduler } from './services/retention.service.js';

async function main() {
  assertProductionConfig();
  const app = createApp();

  try {
    await pingDatabase();
    console.log('Database connection OK');
  } catch (error) {
    console.error('Database connection failed:', error.message);
    console.error('Check DB_* environment variables and run `npm run migrate`.');
  }

  startRetentionScheduler();

  const host = process.env.RENDER === 'true'
    ? '0.0.0.0'
    : process.env.BIND_HOST || (config.isProduction ? '0.0.0.0' : '127.0.0.1');
  const server = app.listen(config.port, host, () => {
    console.log(`EasyConnect API listening on http://${host}:${server.address().port}`);
  });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      console.log(`\n${signal} received, shutting down.`);
      stopRetentionScheduler();
      server.close(() => process.exit(0));
    });
  }
}

main().catch((error) => {
  console.error('Fatal startup error:', error);
  process.exit(1);
});
