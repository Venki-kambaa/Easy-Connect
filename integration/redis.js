import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { redis, rateStore, withSyncLock } from '../src/redis.js';

assert.ok(redis, 'Set REDIS_URL');
try {
  const key = randomUUID();
  const stores = [rateStore('test').store, rateStore('test').store];
  for (const store of stores) store.init({ windowMs: 60000 });
  assert.equal((await stores[0].increment(key)).totalHits, 1);
  assert.equal((await stores[1].increment(key)).totalHits, 2);
  await withSyncLock(key, async () => {
    await assert.rejects(withSyncLock(key, async () => {}), {code:'SYNC_BUSY'});
    await withSyncLock(key+'other', async () => {});
  });
  await withSyncLock(key, async () => {});
  await withSyncLock(key, async () => {
    await redis.set('easyconnect:sync:'+key,'replacement',{PX:60000});
  });
  assert.equal(await redis.get('easyconnect:sync:'+key),'replacement');
  console.log('Redis shared counters and mutual exclusion passed');
} finally {
  await redis.quit();
}
