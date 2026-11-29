import * as FileSystem from 'expo-file-system/legacy';
import * as Network from 'expo-network';
import * as Notifications from 'expo-notifications';
import { router } from 'expo-router';
import { Platform } from 'react-native';
import type { Store } from 'tinybase';

import { RMDF_DOWNLOAD_CONCURRENCY, RMDF_NOTIFICATION_CHANNEL_ID, RMDF_NOTIFICATION_IDENTIFIER, NOTIFICATIONS_DISABLED_WARNING } from './constants';
import { scheduleInstalledManifestWrite, writeInstalledManifest } from './installed';
import { getRmdfTileUrl } from './manifest';
import { deleteRmdfTiles, ensureRmdfDirectory, getRmdfTempTilePath, getRmdfTilePath, isTileFile, replaceFile } from './storage';
import type { RmdfManifestTile } from './types';
import { getRmdfDownloadQueueRowId, RMDF_DOWNLOAD_QUEUE_TABLE, RMDF_TILES_TABLE } from '@/tinybase/ids';
import { markRmdfManifestTileDownloaded, markRmdfTileRemoteOnly, queueRmdfManifestTile, rowTileMeta } from '@/tinybase/local/rmdfTiles';

type DownloadTile = RmdfManifestTile;

type DownloadQueueItem = {
  tile: DownloadTile;
};

function nowIso(): string {
  return new Date().toISOString();
}

function downloadTileFromRows(store: Store, queueRow: ReturnType<Store['getRow']>): DownloadTile | null {
  const filename = String(queueRow.filename ?? queueRow.tile_id ?? '');
  return rowTileMeta(store.getRow(RMDF_TILES_TABLE, filename));
}

type QueueOrder = { priority: number; queuedAt: string };

/** Queue rows in `states`, read cell by cell: `getTable` would copy the whole queue each call. */
function forEachQueueRow(store: Store, states: readonly string[], visit: (rowId: string) => void) {
  for (const rowId of store.getRowIds(RMDF_DOWNLOAD_QUEUE_TABLE)) {
    if (states.includes(String(store.getCell(RMDF_DOWNLOAD_QUEUE_TABLE, rowId, 'state')))) visit(rowId);
  }
}

function queueOrder(store: Store, rowId: string): QueueOrder {
  return {
    priority: Number(store.getCell(RMDF_DOWNLOAD_QUEUE_TABLE, rowId, 'priority') ?? 0),
    queuedAt: String(store.getCell(RMDF_DOWNLOAD_QUEUE_TABLE, rowId, 'queued_at') ?? ''),
  };
}

function compareQueueOrder(a: QueueOrder, b: QueueOrder): number {
  return a.priority - b.priority || a.queuedAt.localeCompare(b.queuedAt);
}

function hasQueueRows(store: Store, states: readonly string[]): boolean {
  return store.getRowIds(RMDF_DOWNLOAD_QUEUE_TABLE).some((rowId) => states.includes(String(store.getCell(RMDF_DOWNLOAD_QUEUE_TABLE, rowId, 'state'))));
}

function getFailedCount(store: Store): number {
  return store.getRowIds(RMDF_TILES_TABLE).filter((rowId) => store.getCell(RMDF_TILES_TABLE, rowId, 'status') === 'failed').length;
}

const ACTIVE_STATES = ['queued', 'running'] as const;

export class RmdfDownloadManager {
  private processing = false;
  private readonly deleteWhenDone = new Set<string>();
  private lastNotificationAt = 0;
  private notificationId: string | null = null;
  private hydrated = false;
  /**
   * Filenames waiting to download, in queue order; `pendingHead` is the next one. Taking a tile
   * from the store instead meant scanning (and copying) the whole queue for every tile, so a large
   * selection spent most of its time picking the next tile rather than downloading it (#125).
   */
  private pending: string[] = [];
  private pendingHead = 0;

  constructor(private readonly localStore: Store) {}

  async hydrate() {
    if (this.hydrated) return;
    this.hydrated = true;
    await ensureRmdfDirectory();
    await this.resetInterruptedRunningRows();
  }

  async enqueue(tiles: RmdfManifestTile[]) {
    const store = this.localStore;
    await ensureRmdfDirectory();
    // Skip tiles already on their way, and installed tiles that are current. Installed tiles with
    // a different checksum are outdated and get downloaded again.
    const newTiles = tiles.filter((tile) => {
      const row = store.getRow(RMDF_TILES_TABLE, tile.filename);
      if (row.status === 'queued' || row.status === 'downloading') return false;
      return row.installed_checksum !== tile.checksum;
    });
    if (newTiles.length === 0) return;

    const queuedAt = nowIso();
    store.transaction(() => {
      for (const tile of newTiles) {
        queueRmdfManifestTile(store, tile, store.getRowCount(RMDF_DOWNLOAD_QUEUE_TABLE), queuedAt);
      }
      // Priorities only grow, so new tiles go to the back of the line.
      for (const tile of newTiles) this.pending.push(tile.filename);
      store.delValue('rmdf_download_last_summary');
    });

    await this.prepareNotification();
    void this.processQueuedDownloads();
  }

  /**
   * Removes tiles from the queue and from disk. Rows and the router manifest are updated before
   * files are deleted, so the router is never told about a tile that is gone. Tiles downloading
   * right now are deleted when their download finishes.
   */
  async removeQueuedOrDelete(filenames: string[]) {
    const store = this.localStore;
    const toDelete: string[] = [];
    store.transaction(() => {
      for (const filename of filenames) {
        const queueRowId = getRmdfDownloadQueueRowId(filename);
        if (store.getCell(RMDF_DOWNLOAD_QUEUE_TABLE, queueRowId, 'state') === 'running') {
          this.deleteWhenDone.add(filename);
          continue;
        }
        store.delRow(RMDF_DOWNLOAD_QUEUE_TABLE, queueRowId);
        markRmdfTileRemoteOnly(store, filename);
        toDelete.push(filename);
      }
    });
    await writeInstalledManifest(store);
    const result = await deleteRmdfTiles(toDelete);
    store.setValue('rmdf_download_last_summary', `Deleted ${result.deleted.length} map tile(s).${result.failed.length ? ` ${result.failed.length} failed.` : ''}`);
    return result;
  }

  clearSummary() {
    this.localStore.delValue('rmdf_download_last_summary');
  }

  async processQueuedDownloads() {
    if (!hasQueueRows(this.localStore, ['queued'])) return;
    await this.startProcessing();
  }

  private async startProcessing() {
    const store = this.localStore;
    if (this.processing) return;
    this.processing = true;
    this.loadPending();

    try {
      const workers = Array.from({ length: RMDF_DOWNLOAD_CONCURRENCY }, () => this.worker());
      await Promise.all(workers);
    } finally {
      this.processing = false;
      await writeInstalledManifest(store);
      if (!this.hasActiveRows(store)) {
        const failed = getFailedCount(store);
        store.setValue('rmdf_download_last_summary', `Download finished.${failed ? ` ${failed} failed.` : ''}`);
        await this.finishNotification();
      }
    }
    // Tiles enqueued after the workers ran dry but before `processing` was cleared.
    if (this.pendingHead < this.pending.length) void this.processQueuedDownloads();
  }

  /** Queued rows in queue order: the one full scan of the queue per processing run. */
  private loadPending() {
    const store = this.localStore;
    const queued: { filename: string; order: QueueOrder }[] = [];
    forEachQueueRow(store, ['queued'], (rowId) => {
      const filename = store.getCell(RMDF_DOWNLOAD_QUEUE_TABLE, rowId, 'filename') ?? store.getCell(RMDF_DOWNLOAD_QUEUE_TABLE, rowId, 'tile_id');
      queued.push({ filename: String(filename ?? ''), order: queueOrder(store, rowId) });
    });
    queued.sort((a, b) => compareQueueOrder(a.order, b.order));
    this.pending = queued.map(({ filename }) => filename);
    this.pendingHead = 0;
  }

  private async worker() {
    const store = this.localStore;
    for (;;) {
      const item = this.takeNextQueuedItem();
      if (!item) return;
      const tile = item.tile;
      if (!tile.filename) continue;
      const queueRowId = getRmdfDownloadQueueRowId(tile.filename);
      const startedAt = nowIso();
      const tempPath = getRmdfTempTilePath(tile.filename);

      store.transaction(() => {
        store.setPartialRow(RMDF_DOWNLOAD_QUEUE_TABLE, queueRowId, {
          state: 'running',
          attempts: Number(store.getCell(RMDF_DOWNLOAD_QUEUE_TABLE, queueRowId, 'attempts') ?? 0) + 1,
          started_at: startedAt,
          updated_at: startedAt,
          temp_path: tempPath,
          downloaded_bytes: 0,
        });
        store.setCell(RMDF_TILES_TABLE, tile.filename, 'status', 'downloading');
      });
      await this.updateNotification();

      try {
        await this.downloadTile(tile);
        const completedAt = nowIso();
        store.transaction(() => {
          store.delRow(RMDF_DOWNLOAD_QUEUE_TABLE, queueRowId);
          markRmdfManifestTileDownloaded(store, tile, completedAt);
        });
        scheduleInstalledManifestWrite(store);
        if (this.deleteWhenDone.delete(tile.filename)) await this.removeQueuedOrDelete([tile.filename]);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Tile download failed.';
        const failedAt = nowIso();
        this.deleteWhenDone.delete(tile.filename);
        store.transaction(() => {
          store.delRow(RMDF_DOWNLOAD_QUEUE_TABLE, queueRowId);
          // A failed update leaves the previously installed tile in place and usable.
          const installed = !!store.getCell(RMDF_TILES_TABLE, tile.filename, 'installed_meta');
          store.setPartialRow(RMDF_TILES_TABLE, tile.filename, {
            status: installed ? 'downloaded' : 'failed',
            error_message: message,
            last_checked_at: failedAt,
          });
        });
      } finally {
        await this.updateNotification();
      }
    }
  }

  /**
   * The next pending tile whose queue row is still waiting. Rows removed (or re-queued, which
   * leaves a second entry) since they were listed are skipped.
   */
  private takeNextQueuedItem(): DownloadQueueItem | null {
    const store = this.localStore;
    while (this.pendingHead < this.pending.length) {
      const filename = this.pending[this.pendingHead++];
      const rowId = getRmdfDownloadQueueRowId(filename);
      if (store.getCell(RMDF_DOWNLOAD_QUEUE_TABLE, rowId, 'state') !== 'queued') continue;
      const tile = downloadTileFromRows(store, store.getRow(RMDF_DOWNLOAD_QUEUE_TABLE, rowId));
      if (tile) return { tile };
      // Queued before tiles carried release metadata; it cannot be downloaded.
      store.delRow(RMDF_DOWNLOAD_QUEUE_TABLE, rowId);
    }
    this.pending = [];
    this.pendingHead = 0;
    return null;
  }

  /** Downloads into a temp file, checks its size and trailing checksum, then swaps it in. */
  private async downloadTile(tile: DownloadTile) {
    const destination = getRmdfTilePath(tile.filename);
    const temp = getRmdfTempTilePath(tile.filename);
    // A complete temp file left by an interrupted run is reused only if it is this exact tile.
    if (!(await isTileFile(temp, tile))) {
      const result = await FileSystem.downloadAsync(getRmdfTileUrl(tile.path), temp);
      if (result.status < 200 || result.status >= 300) {
        await FileSystem.deleteAsync(temp, { idempotent: true });
        throw new Error(`Tile download failed with HTTP ${result.status}.`);
      }
      if (!(await isTileFile(temp, tile))) {
        await FileSystem.deleteAsync(temp, { idempotent: true });
        throw new Error('Downloaded tile does not match the release checksum.');
      }
    }
    await replaceFile(temp, destination);
  }

  private async resetInterruptedRunningRows() {
    const store = this.localStore;
    const updatedAt = nowIso();
    const updates: { rowId: string; tileId?: string; downloadedBytes: number; tempPath?: string }[] = [];
    for (const [rowId, row] of Object.entries(store.getTable(RMDF_DOWNLOAD_QUEUE_TABLE))) {
      if (row.state !== 'running') continue;
      const tileId = typeof row.tile_id === 'string' ? row.tile_id : undefined;
      const tempPath = typeof row.temp_path === 'string' ? row.temp_path : tileId ? getRmdfTempTilePath(tileId) : undefined;
      const tempInfo = tempPath ? await FileSystem.getInfoAsync(tempPath).catch(() => null) : null;
      updates.push({
        rowId,
        tileId,
        tempPath,
        downloadedBytes: tempInfo?.exists && !tempInfo.isDirectory ? tempInfo.size : 0,
      });
    }
    store.transaction(() => {
      for (const update of updates) {
        store.setPartialRow(RMDF_DOWNLOAD_QUEUE_TABLE, update.rowId, {
          state: 'queued',
          updated_at: updatedAt,
          downloaded_bytes: update.downloadedBytes,
          ...(update.tempPath ? { temp_path: update.tempPath } : null),
        });
        if (update.tileId) store.setCell(RMDF_TILES_TABLE, update.tileId, 'status', 'queued');
      }
    });
  }

  private hasActiveRows(store: Store): boolean {
    return hasQueueRows(store, ACTIVE_STATES);
  }

  private async prepareNotification() {
    const store = this.localStore;
    try {
      if (Platform.OS === 'android') {
        await Notifications.setNotificationChannelAsync(RMDF_NOTIFICATION_CHANNEL_ID, {
          name: 'Map data downloads',
          importance: Notifications.AndroidImportance.LOW,
        });
      }
      const permission = await Notifications.requestPermissionsAsync();
      if (!permission.granted) {
        store.setValue('rmdf_download_warning', NOTIFICATIONS_DISABLED_WARNING);
        return;
      }
      await this.updateNotification(true);
    } catch {
      store.setValue('rmdf_download_warning', NOTIFICATIONS_DISABLED_WARNING);
    }
  }

  private async updateNotification(force = false) {
    const store = this.localStore;
    if (store.getValue('rmdf_download_warning') === NOTIFICATIONS_DISABLED_WARNING) return;
    // Re-posting the notification for every tile of a large download is wasted work.
    const now = Date.now();
    if (!force && now - this.lastNotificationAt < 2000) return;
    this.lastNotificationAt = now;
    let activeCount = 0;
    let runningCount = 0;
    forEachQueueRow(store, ACTIVE_STATES, (rowId) => {
      activeCount += 1;
      if (store.getCell(RMDF_DOWNLOAD_QUEUE_TABLE, rowId, 'state') === 'running') runningCount += 1;
    });
    const body = `${runningCount}/${activeCount} tiles downloading`;
    try {
      if (this.notificationId) {
        await Notifications.dismissNotificationAsync(this.notificationId).catch(() => undefined);
      }
      this.notificationId = await Notifications.scheduleNotificationAsync({
        identifier: RMDF_NOTIFICATION_IDENTIFIER,
        content: {
          title: 'Downloading map data',
          body,
          data: { href: '/rmdf-download' },
        },
        trigger: Platform.OS === 'android' ? { channelId: RMDF_NOTIFICATION_CHANNEL_ID } : null,
      });
    } catch {
      store.setValue('rmdf_download_warning', NOTIFICATIONS_DISABLED_WARNING);
    }
  }

  private async finishNotification() {
    if (!this.notificationId) return;
    await Notifications.dismissNotificationAsync(this.notificationId).catch(() => undefined);
    this.notificationId = null;
  }
}

export async function isCellularConnection(): Promise<boolean> {
  const state = await Network.getNetworkStateAsync();
  return state.type === Network.NetworkStateType.CELLULAR;
}

export function installRmdfNotificationHandlers() {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: false,
      shouldSetBadge: false,
    }),
  });

  return Notifications.addNotificationResponseReceivedListener((response) => {
    const href = response.notification.request.content.data?.href;
    if (href === '/rmdf-download') {
      router.push('/rmdf-download' as never);
    }
  });
}
