import type { RmdfManifestTile } from './types';

// Tile rows keep their metadata as JSON strings, and the map screens read it for every row on
// every table change. Parsing each string once keeps that from growing with the download size.
const MAX_CACHED = 50_000;
const parsed = new Map<string, RmdfManifestTile | null>();

/**
 * Parses a tile row's `meta` / `installed_meta` JSON. Results are cached by string and shared
 * between callers, so they must be treated as read-only.
 */
export function parseTileMeta(value: unknown): RmdfManifestTile | null {
  if (typeof value !== 'string' || !value) return null;
  const cached = parsed.get(value);
  if (cached !== undefined) return cached;
  let tile: RmdfManifestTile | null;
  try {
    tile = JSON.parse(value) as RmdfManifestTile;
  } catch {
    tile = null;
  }
  if (parsed.size >= MAX_CACHED) parsed.clear();
  parsed.set(value, tile);
  return tile;
}
