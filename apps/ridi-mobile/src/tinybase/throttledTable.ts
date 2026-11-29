import type { Store, Table } from 'tinybase';

/**
 * Longest a screen shows a table change late. A download changes the tile and queue tables a few
 * times per tile. Re-rendering the map screens (and rebuilding their GeoJSON) on every change
 * kept the JS thread busy for the whole download and froze the app (#126).
 */
export const TABLE_RENDER_INTERVAL_MS = 500;

type TableSnapshot = {
  table: Table;
  dirty: boolean;
  subscribers: Set<() => void>;
};

/** One timer per store, so tables changed together reach React in one task and render once. */
type StoreSnapshots = {
  tables: Map<string, TableSnapshot>;
  timer: ReturnType<typeof setTimeout> | null;
  lastAt: number;
};

const stores = new WeakMap<Store, StoreSnapshots>();

function flush(store: Store, state: StoreSnapshots) {
  state.timer = null;
  state.lastAt = Date.now();
  const notify: (() => void)[] = [];
  for (const [tableId, snapshot] of state.tables) {
    // Without readers the copy only stays marked stale; the next reader takes a fresh one.
    if (!snapshot.dirty || snapshot.subscribers.size === 0) continue;
    snapshot.dirty = false;
    snapshot.table = store.getTable(tableId);
    notify.push(...snapshot.subscribers);
  }
  for (const subscriber of notify) subscriber();
}

function schedule(store: Store, state: StoreSnapshots, snapshot: TableSnapshot) {
  snapshot.dirty = true;
  if (state.timer) return;
  state.timer = setTimeout(() => flush(store, state), Math.max(0, state.lastAt + TABLE_RENDER_INTERVAL_MS - Date.now()));
}

function snapshotFor(store: Store, tableId: string): { state: StoreSnapshots; snapshot: TableSnapshot } {
  let state = stores.get(store);
  if (!state) stores.set(store, (state = { tables: new Map(), timer: null, lastAt: 0 }));
  let snapshot = state.tables.get(tableId);
  if (!snapshot) {
    const created: TableSnapshot = { table: {}, dirty: true, subscribers: new Set() };
    state.tables.set(tableId, created);
    const owner = state;
    // Stays registered for the store's lifetime, so `dirty` is always accurate.
    store.addTableListener(tableId, () => schedule(store, owner, created));
    snapshot = created;
  }
  return { state, snapshot };
}

/**
 * One copy of the table shared by every subscriber, replaced at most once per
 * TABLE_RENDER_INTERVAL_MS: the first change after a quiet spell shows at once, later ones are
 * batched until the interval ends.
 */
export function getThrottledTable(store: Store, tableId: string) {
  const { state, snapshot } = snapshotFor(store, tableId);
  return {
    subscribe(subscriber: () => void) {
      snapshot.subscribers.add(subscriber);
      return () => {
        snapshot.subscribers.delete(subscriber);
      };
    },
    getSnapshot(): Table {
      // A pending flush delivers the change to subscribers, who until then keep one consistent
      // copy. A first reader (nobody subscribed yet) gets the current table.
      if (snapshot.dirty && (!state.timer || snapshot.subscribers.size === 0)) {
        snapshot.dirty = false;
        snapshot.table = store.getTable(tableId);
      }
      return snapshot.table;
    },
  };
}
