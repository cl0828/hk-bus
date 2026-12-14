import { createLruMap, fetchJson } from "./utils.js";

const walkCache = createLruMap(400);
const geometryCache = createLruMap(150);

export function estimatedWalk(straightM) {
  const distM = Math.round(straightM * 1.3);
  return { distM, walkMin: Math.max(1, Math.ceil(distM / 80)), basis: "estimate", path: null, feasible: straightM <= 800 };
}

export async function resolveWalkRoute(from, to, straightM, capM = 800) {
  const key = `${from.lat.toFixed(5)},${from.lng.toFixed(5)}>${to.lat.toFixed(5)},${to.lng.toFixed(5)}|${capM}`;
  const hit = walkCache.get(key);
  if (hit) return hit;
  let result;
  try {
    const url = `https://routing.openstreetmap.de/routed-foot/route/v1/driving/${from.lng},${from.lat};${to.lng},${to.lat}?overview=full&geometries=geojson`;
    const raw = await fetchJson(url, 8000);
    const route = raw.routes?.[0];
    if (raw.code !== "Ok" || !route) throw new Error("noroute");
    const distM = Math.round(route.distance);
    result = {
      distM,
      walkMin: Math.max(1, Math.ceil(Math.max(route.duration / 60, distM / 80))),
      basis: "routed",
      path: route.geometry?.coordinates || null,
      feasible: distM <= capM,
    };
  } catch {
    result = estimatedWalk(straightM);
    result.feasible = straightM <= capM;
  }
  walkCache.set(key, result);
  return result;
}

export async function roadGeometry(points) {
  const key = points.map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join(";");
  const hit = geometryCache.get(key);
  if (hit) return hit;
  const segments = [];
  const CHUNK = 25;
  for (let i = 0; i < points.length - 1; i += CHUNK - 1) {
    const chunk = points.slice(i, i + CHUNK);
    if (chunk.length < 2) break;
    try {
      const coords = chunk.map((p) => `${p.lng},${p.lat}`).join(";");
      const raw = await fetchJson(
        `https://routing.openstreetmap.de/routed-car/route/v1/driving/${coords}?overview=full&geometries=geojson`,
        12000,
      );
      const route = raw.routes?.[0];
      if (raw.code !== "Ok" || !route?.geometry?.coordinates?.length) throw new Error("noroute");
      segments.push({ basis: "road", path: route.geometry.coordinates.map(([lng, lat]) => [lat, lng]) });
    } catch {
      segments.push({ basis: "straight", path: chunk.map((p) => [p.lat, p.lng]) });
    }
  }
  geometryCache.set(key, segments);
  return segments;
}
