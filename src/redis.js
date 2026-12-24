import 'dotenv/config';
import { createClient } from 'redis';
import { randomUUID } from 'node:crypto';
import { RedisStore } from 'rate-limit-redis';
import { conflict } from './utils/errors.js';

export const redis = process.env.NODE_ENV !== 'test' && process.env.REDIS_URL ? createClient({
  url: process.env.REDIS_URL,
  disableOfflineQueue: true,
  socket: { reconnectStrategy: attempts => Math.min(100 * (attempts + 1), 3000) }
}) : null;

if (redis) {
  redis.on('error', error => console.error('Redis unavailable', error.code));
  const timeout = setTimeout(() => {
    if (!redis.isReady) void redis.disconnect().catch(() => {});
  }, 15000);
  try {
    await redis.connect();
    if (!redis.isReady) throw new Error('Redis startup timed out');
  } finally {
    clearTimeout(timeout);
  }
}

export function rateStore(scope) {
  if (!redis) return {};
  return { store: new RedisStore({
    prefix: `easyconnect:limits:${scope}:`,
    sendCommand: (...args) => redis.sendCommand(args)
  }) };
}

const leaseMs = 120000;
const renew = "if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('pexpire',KEYS[1],ARGV[2]) else return 0 end";
const release = "if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('del',KEYS[1]) else return 0 end";

export async function withSyncLock(scope, work) {
  if (!redis) return work();
  const key = `easyconnect:sync:${scope}`;
  const token = randomUUID();
  const options = { keys: [key], arguments: [token, String(leaseMs)] };
  if (!await redis.set(key, token, { NX: true, PX: leaseMs })) {
    throw conflict('CRM sync already in progress. Retry shortly.', 'SYNC_BUSY');
  }
  let lost = false;
  const timer = setInterval(async () => {
    try {
      if (!await redis.eval(renew, options)) lost = true;
    } catch {
      lost = true;
    }
  }, leaseMs / 3);
  try {
    const result = await work();
    if (lost) throw conflict('Verify CRM sync status before retrying.', 'SYNC_LOCK_LOST');
    return result;
  } finally {
    clearInterval(timer);
    await redis.eval(release, options).catch(() => console.error('Redis lease release failed'));
  }
}
