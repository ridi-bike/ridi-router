import { coordsToGeoJson } from './format';
import type { NormalizedRoute, RoutePoint } from './types';

export type FeatureCollection = {
  type: 'FeatureCollection';
  features: Record<string, unknown>[];
};

export function planningGuideGeoJson(start?: RoutePoint, finish?: RoutePoint): FeatureCollection {
  if (!start || !finish) return { type: 'FeatureCollection', features: [] };
  return {
    type: 'FeatureCollection',
    features: [{
      type: 'Feature',
      properties: { kind: 'planning_direction' },
      geometry: { type: 'LineString', coordinates: [[start.longitude, start.latitude], [finish.longitude, finish.latitude]] },
    }],
  };
}

export function generatedRoutesGeoJson(routes: NormalizedRoute[], selectedRouteIndex: number, selected: boolean): FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: routes.map((route) => ({
      type: 'Feature',
      properties: { index: route.routeIndex, selected: selected && route.routeIndex === selectedRouteIndex },
      geometry: { type: 'LineString', coordinates: coordsToGeoJson(route.coords) },
    })),
  };
}

export const GENERATED_ROUTE_LAYER_IDS = ['generated-routes-selected', 'generated-routes-muted'];

/** Half-size, in screen points, of the box queried around a tap so thin route lines are easy to hit. */
export const ROUTE_HIT_TOLERANCE = 14;

/**
 * Of the candidate routes, the one whose line passes closest to the tapped `[lng, lat]`.
 * The currently selected route wins near-ties, so tapping a section shared with other
 * routes keeps the selection instead of jumping to whichever overlapping route was drawn.
 */
export function nearestRouteIndex(routes: NormalizedRoute[], [lng, lat]: [number, number], selectedRouteIndex: number): number | undefined {
  // Local equirectangular projection: within a tap's tolerance this ranks distances the
  // same way the screen does, without projecting every vertex through the map.
  const kx = Math.cos((lat * Math.PI) / 180);
  let best: { index: number; distance: number } | undefined;
  let selectedDistance = Infinity;
  for (const route of routes) {
    let distance = Infinity;
    for (let i = 0; i < route.coords.length; i++) {
      const [aLat, aLng] = route.coords[i];
      const [bLat, bLng] = route.coords[Math.min(i + 1, route.coords.length - 1)];
      distance = Math.min(distance, segmentDistance((lng - aLng) * kx, lat - aLat, (bLng - aLng) * kx, bLat - aLat));
    }
    if (route.routeIndex === selectedRouteIndex) selectedDistance = distance;
    if (!best || distance < best.distance) best = { index: route.routeIndex, distance };
  }
  if (!best) return undefined;
  // ~1e-5° is about a metre: overlapping lines are a tie, not a preference.
  return selectedDistance <= best.distance + 1e-5 ? selectedRouteIndex : best.index;
}

/** Distance from point (px, py) to the segment from the origin to (bx, by). */
function segmentDistance(px: number, py: number, bx: number, by: number): number {
  const lengthSq = bx * bx + by * by;
  const t = lengthSq === 0 ? 0 : Math.max(0, Math.min(1, (px * bx + py * by) / lengthSq));
  return Math.hypot(px - t * bx, py - t * by);
}
