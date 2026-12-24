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

  const server = app.listen(config.port, process.env.BIND_HOST || (config.isProduction ? undefined : '127.0.0.1'), () => {
    console.log(`EasyConnect API listening on http://localhost:${config.port}`);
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
