import { AsyncLocalStorage } from 'node:async_hooks';

// SQLite transactions protect individual writes. Keep related lookups and remote
// calls in order too, so a second capture can see the first committed link.
// Uses AsyncLocalStorage so nested calls with the same key inside the same
// async execution chain are re-entrant instead of deadlocking.
export function serializeByKey() {
  const pending = new Map();
  const heldKeys = new AsyncLocalStorage();
  return async (key, work) => {
    const active = heldKeys.getStore();
    if (active?.has(key)) {
      return work();
    }
    const previous = pending.get(key) || Promise.resolve();
    const nextHeld = new Set(active);
    nextHeld.add(key);
    const current = previous.catch(() => {}).then(() => heldKeys.run(nextHeld, work));
    pending.set(key, current);
    try {
      return await current;
    } finally {
      if (pending.get(key) === current) pending.delete(key);
    }
  };
}
