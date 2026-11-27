// course.js -- build a ride from a route drawn on a map, anywhere in the world.
//
// The same recipe as tools/build_leckhampton.py and build_leckhampton_osm.py, run in the
// browser: the route from the OpenStreetMap routing service (bike, foot or car profile),
// heights from the public Terrarium tiles (through Ridgeline's shared build.js), and
// buildings, woods, single trees, hedges and walls from OpenStreetMap through Overpass.
// The result has the same shape as assets/leckhampton.js, plus `frame` (the lat/lon the
// local metres are measured from), so the ride cannot tell a drawn course from a built one.
//
// assembleCourse and the geometry helpers have no browser dependencies (tests run them in
// Node); the downloads use fetch, and the terrain tiles need createImageBitmap.

import { buildTerrain, DEM_UNIT } from '../core/build.js?v=1126.1931-6182d8b';
import { Grid, localFrame, llToEnu, enuToLat, enuToLon } from '../core/terrain.js?v=1126.1931-6182d8b';
import { in3dep, lidarHeights } from './lidar.js?v=1126.1931-6182d8b';
import { decodeTile, ringArea } from './mvt.js?v=1126.1931-6182d8b';

export const PROFILES = {
  bike: { name: 'Roads and cycleways', url: 'https://routing.openstreetmap.de/routed-bike/route/v1/driving/' },
  foot: { name: 'Trails and paths', url: 'https://routing.openstreetmap.de/routed-foot/route/v1/driving/' },
  car: { name: 'Main roads', url: 'https://routing.openstreetmap.de/routed-car/route/v1/driving/' },
};
const VECTOR_TILES = 'https://tiles.openfreemap.org/planet';   // OpenMapTiles schema, z14 at most
const OVERPASS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];
export const STEP = 5;              // metres between road samples
export const MARGIN = 1300;         // terrain beyond the road on every side, metres
export const MAX_EXTENT = 25000;    // widest route, either way, metres
const MAX_CELLS = 1000;             // terrain mesh is at most this many cells a side
export const CREDIT = 'Route © OpenStreetMap contributors. Heights: Mapzen/AWS Terrain Tiles.';
export const LIDAR_CREDIT = ' Road heights: USGS 3D Elevation Program 1 m lidar.';
export const OSM_CREDIT = 'Buildings, woods and hedges © OpenStreetMap contributors, via OpenFreeMap.';

// ------------------------------------------------------------------ routing

const legCache = new Map();
/** The road between two [lat, lon] points on a profile: {pts: [[lat, lon]...], m}. Cached. */
export async function routeLeg(a, b, profile, signal) {
  const key = `${profile}|${a[0].toFixed(6)},${a[1].toFixed(6)}|${b[0].toFixed(6)},${b[1].toFixed(6)}`;
  if (legCache.has(key)) return legCache.get(key);
  const url = `${PROFILES[profile].url}${a[1]},${a[0]};${b[1]},${b[0]}?overview=full&geometries=geojson`;
  const r = await fetch(url, { signal });
  if (!r.ok) throw new Error(r.status === 429 ? 'The routing service is busy. Wait a moment and try again.' : `The routing service said ${r.status}.`);
  const j = await r.json();
  if (j.code !== 'Ok' || !j.routes?.length) throw new Error('No road or path joins those two points.');
  const leg = { pts: j.routes[0].geometry.coordinates.map(([lon, lat]) => [lat, lon]), m: j.routes[0].distance };
  legCache.set(key, leg);
  return leg;
}

/** Legs joined into one line, without repeating the shared points. */
export function joinLegs(legs) {
  const out = [];
  for (const l of legs) for (let i = out.length ? 1 : 0; i < l.pts.length; i++) out.push(l.pts[i]);
  return out;
}

// ----------------------------------------------------------------- geometry

export function hav(a, b) {
  const p1 = a[0] * Math.PI / 180, p2 = b[0] * Math.PI / 180, dp = p2 - p1, dl = (b[1] - a[1]) * Math.PI / 180;
  return 2 * 6371000 * Math.asin(Math.sqrt(Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2));
}
export const lineLength = pts => pts.reduce((s, p, i) => (i ? s + hav(pts[i - 1], p) : 0), 0);

/**
 * Whether the way back retraces the way out (most of its points within 20 m of it): then the
 * ride is out and back, turning round at the last point and again at the start.
 */
export function retraces(out, back) {
  if (out.length < 2 || back.length < 2) return false;
  const cos = Math.cos(out[0][0] * Math.PI / 180), xy = p => [p[1] * 111320 * cos, p[0] * 110540];
  const H = 50, hash = new Map(), key = (i, j) => `${i},${j}`;
  for (let k = 1; k < out.length; k++) {                // out's segments, densified to 10 m
    const a = xy(out[k - 1]), b = xy(out[k]), n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 10));
    for (let s = 0; s <= n; s++) {
      const p = [a[0] + (b[0] - a[0]) * s / n, a[1] + (b[1] - a[1]) * s / n], kk = key(Math.floor(p[0] / H), Math.floor(p[1] / H));
      (hash.get(kk) || hash.set(kk, []).get(kk)).push(p);
    }
  }
  let near = 0;
  for (const q of back) {
    const p = xy(q), ci = Math.floor(p[0] / H), cj = Math.floor(p[1] / H);
    let hit = false;
    for (let di = -1; di <= 1 && !hit; di++) for (let dj = -1; dj <= 1 && !hit; dj++) for (const o of hash.get(key(ci + di, cj + dj)) || []) if (Math.hypot(o[0] - p[0], o[1] - p[1]) < 20) { hit = true; break; }
    if (hit) near++;
  }
  return near >= 0.85 * back.length;
}

/** Cut the short out-and-back spurs a router adds at waypoints (and loops under 600 m). */
export function cutSpurs(ll) {
  const out = [];
  let i = 0;
  while (i < ll.length) {
    out.push(ll[i]);
    let skip = -1, run = 0, j = i + 1;
    while (j < ll.length && run < 600) {
      run += hav(ll[j - 1], ll[j]);
      if (run > 20 && hav(ll[i], ll[j]) < 8) skip = j;
      j++;
    }
    i = skip > 0 ? skip + 1 : i + 1;
  }
  return out;
}

/** Points [x, y] resampled every `step` along the line. */
export function resampleLine(pts, step) {
  const line = [pts[0]];
  let carry = 0;
  for (let k = 1; k < pts.length; k++) {
    const a = pts[k - 1], b = pts[k], L = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (!L) continue;
    let d = step - carry;
    while (d <= L) { line.push([a[0] + (b[0] - a[0]) * d / L, a[1] + (b[1] - a[1]) * d / L]); d += step; }
    carry = L - (d - step);
  }
  return line;
}

/**
 * A running median, then two passes of a moving average (half-widths in points). 10 m terrain:
 * median of 9 (45 m) and a 55 m average, to smooth away tile seams and bridges. 1 m lidar: median
 * of 5 and a 35 m average, as tools/build_leckhampton.py does.
 */
export function smoothHeights(h, med = 4, avg = 5) {
  let m = h.map((_, k) => { const w = h.slice(Math.max(0, k - med), k + med + 1).sort((a, b) => a - b); return w[w.length >> 1]; });
  for (let pass = 0; pass < 2; pass++) m = m.map((_, k) => { const w = m.slice(Math.max(0, k - avg), k + avg + 1); return w.reduce((a, b) => a + b, 0) / w.length; });
  return m;
}

/** The terrain square for a route: size (m), cells and cell (m). */
export function squareFor(extent) {
  let size = Math.ceil((extent + 2 * MARGIN) / 200) * 200;
  const cell = Math.max(10, Math.ceil(size / MAX_CELLS / 5) * 5), cells = Math.ceil(size / cell);
  size = cells * cell;
  return { size, cells, cell };
}

const toB64 = bytes => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

/** The route as local metres from its own centre: {fr, line: [[e, n]] every STEP, extent}. */
export function routeFrame(ll) {
  const lats = ll.map(p => p[0]), lons = ll.map(p => p[1]);
  const fr = localFrame((Math.min(...lats) + Math.max(...lats)) / 2, (Math.min(...lons) + Math.max(...lons)) / 2);
  const line = resampleLine(ll.map(p => llToEnu(fr, p[0], p[1], [0, 0])), STEP);
  const es = line.map(p => p[0]), ns = line.map(p => p[1]);
  return { fr, line, extent: Math.max(Math.max(...es) - Math.min(...es), Math.max(...ns) - Math.min(...ns)) };
}

/** [west, south, east, north] around a square of side `size` centred on the frame. */
export function squareBbox(fr, size) {
  const h = size / 2, c = [[-h, -h], [h, -h], [h, h], [-h, h]];
  const lat = c.map(([e, n]) => enuToLat(fr, e, n)), lon = c.map(([e, n]) => enuToLon(fr, e, n)), pad = 0.002;
  return [Math.min(...lon) - pad, Math.min(...lat) - pad, Math.max(...lon) + pad, Math.max(...lat) + pad];
}

/**
 * Put a course together. ll: the closed route, [[lat, lon]...], or with open the way out only
 * (the ride turns round at each end); elev(lat, lon): metres (NaN where unknown); osm: an
 * Overpass answer or null. Returns the course object the ride reads.
 */
export function assembleCourse({ name, ll, elev, osm = null, profile = 'bike', roadHts = null, open = false }) {
  const { fr, line, extent } = routeFrame(ll);
  if (extent > MAX_EXTENT) throw new Error(`The route spans ${(extent / 1000).toFixed(1)} km. Keep it within ${MAX_EXTENT / 1000} km either way.`);
  const { size, cells } = squareFor(extent), cell = size / cells, half = size / 2;
  const at = (e, n) => elev(enuToLat(fr, e, n), enuToLon(fr, e, n));

  // road heights, every 5 m: lidar where given (roadHts, aligned with routeFrame's line), else the
  // terrain; gaps filled from the last good one
  const lidar = !!roadHts && roadHts.some(h => h === h);
  let hts = line.map(([e, n], k) => (lidar && roadHts[k] === roadHts[k] ? roadHts[k] : at(e, n)));
  const first = hts.find(h => h === h);
  if (first === undefined) throw new Error('No terrain heights along the route.');
  for (let k = 0; k < hts.length; k++) if (!(hts[k] === hts[k])) hts[k] = k ? hts[k - 1] : first;
  hts = lidar ? smoothHeights(hts, 2, 3) : smoothHeights(hts);

  // terrain grid, row 0 at the north edge (local z = -n)
  const W = cells + 1, grid = new Float64Array(W * W);
  let lo = Infinity, hi = -Infinity, fallback = hts.reduce((a, b) => a + b, 0) / hts.length;
  for (let iz = 0; iz < W; iz++) for (let ix = 0; ix < W; ix++) {
    let h = at(-half + ix * cell, half - iz * cell);
    if (!(h === h)) h = fallback;
    grid[iz * W + ix] = h; if (h < lo) lo = h; if (h > hi) hi = h;
  }
  if (hi - lo < 1) hi = lo + 1;
  const q = new Uint16Array(W * W);
  for (let i = 0; i < q.length; i++) q[i] = Math.round((grid[i] - lo) / (hi - lo) * 65535);

  const road = [];
  // a control point every 15 m; a loop leaves out its last (it is the start again), out and back keeps it
  const last = open ? line.length - 1 : line.length - 2;
  for (let k = 0; k <= last; k += 3) road.push([+line[k][0].toFixed(2), +hts[k].toFixed(2), +(-line[k][1]).toFixed(2)]);
  if (open && (last % 3)) road.push([+line[last][0].toFixed(2), +hts[last].toFixed(2), +(-line[last][1]).toFixed(2)]);
  let climb = 0, steep = 0;
  for (let k = 1; k < hts.length; k++) climb += Math.max(0, hts[k] - hts[k - 1]) + (open ? Math.max(0, hts[k - 1] - hts[k]) : 0);
  for (let k = 0; k + 4 < hts.length; k++) steep = Math.max(steep, Math.abs(hts[k + 4] - hts[k]) / (4 * STEP) * 100);

  const course = {
    name, size, cells, frame: [fr.lat0, fr.lon0], demMin: lo, demMax: hi, road, credit: CREDIT + (lidar ? LIDAR_CREDIT : ''), lidar,
    dem: toB64(new Uint8Array(q.buffer)), profile, open,
    km: +((open ? 2 : 1) * line.length * STEP / 1000).toFixed(2), climb: Math.round(climb), steepest: +steep.toFixed(1),
    start: ll[0], built: new Date().toISOString(),
  };
  course.osm = osm ? osmFeatures(osm, course, fr) : { buildings: [], trees: [], lines: [], woods: '', credit: '' };
  return course;
}

// ------------------------------------------------------------------ OSM extras

/**
 * Overpass query for what the vector tiles leave out: single trees, hedges and walls near the
 * road. Optional: the public Overpass servers are often slow or full.
 */
export function overpassQuery(course, fr) {
  const pts = [], road = course.road;
  for (let k = 0; k < road.length; k += 10) pts.push(road[k]);
  const lineArg = pts.map(([x, , z]) => `${enuToLat(fr, x, -z).toFixed(5)},${enuToLon(fr, x, -z).toFixed(5)}`).join(',');
  return '[out:json][timeout:40];('
    + `node["natural"="tree"](around:400,${lineArg});`
    + `way["barrier"~"^(hedge|wall|retaining_wall)$"](around:400,${lineArg});`
    + ');out geom;';
}

const TZ = 14;
/** z14 tiles of the square within 2 km of the road: [x, y]. */
export function vectorTilesFor(course, fr) {
  const n = 2 ** TZ, out = new Map();
  const tile = (lat, lon) => { const s = Math.sin(lat * Math.PI / 180); return [Math.floor((lon + 180) / 360 * n), Math.floor((0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n)]; };
  const half = course.size / 2, R = 2000;
  for (let k = 0; k < course.road.length; k += 7) {          // every ~100 m along the road
    const [x, , z] = course.road[k];
    const e0 = Math.max(-half, x - R), e1 = Math.min(half, x + R), n0 = Math.max(-half, -z - R), n1 = Math.min(half, -z + R);
    const [ax, ay] = tile(enuToLat(fr, e0, n1), enuToLon(fr, e0, n1)), [bx, by] = tile(enuToLat(fr, e1, n0), enuToLon(fr, e1, n0));
    for (let ty = ay; ty <= by; ty++) for (let tx = ax; tx <= bx; tx++) out.set(`${tx}/${ty}`, [tx, ty]);
  }
  return [...out.values()];
}

/**
 * Buildings and woodland from OpenStreetMap vector tiles (OpenFreeMap: a CDN, quick and
 * dependable), as Overpass-style elements for osmFeatures.
 */
export async function fetchVectorElements(course, fr, progress = () => {}, signal) {
  const tj = await (await fetch(VECTOR_TILES, { signal })).json();
  const url = tj.tiles[0], list = vectorTilesFor(course, fr), n = 2 ** TZ, elements = [];
  let next = 0, done = 0, failed = 0, id = 0;
  const toLL = (tx, ty, ext) => ([px, py]) => {
    const y = (ty + py / ext) / n, lon = (tx + px / ext) / n * 360 - 180;
    return { lat: Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180 / Math.PI, lon };
  };
  const worker = async () => {
    while (next < list.length) {
      const [tx, ty] = list[next++];
      let buf = null;
      for (let attempt = 0; attempt < 3 && !buf; attempt++) {
        try {
          const r = await fetch(url.replace('{z}', TZ).replace('{x}', tx).replace('{y}', ty), { signal });
          if (r.ok) buf = new Uint8Array(await r.arrayBuffer()); else if (r.status === 404) break;
        } catch (e) { if (signal?.aborted) throw e; }
      }
      if (buf) {
        const d = decodeTile(buf, ['building', 'landcover']);
        for (const f of d.building?.features || []) {
          if (f.type !== 3) continue;
          const ll = toLL(tx, ty, d.building.extent);
          for (const ring of f.rings) if (ring.length >= 4 && ringArea(ring) > 0) {
            elements.push({ type: 'way', id: `b${++id}`, tags: { building: 'yes', height: f.props.render_height }, geometry: ring.map(ll) });
          }
        }
        for (const f of d.landcover?.features || []) {
          if (f.type !== 3 || f.props.class !== 'wood') continue;
          const ll = toLL(tx, ty, d.landcover.extent);
          const members = f.rings.filter(r => r.length >= 4).map(r => ({ type: 'way', role: ringArea(r) > 0 ? 'outer' : 'inner', geometry: r.map(ll) }));
          elements.push({ type: 'relation', id: `w${++id}`, tags: { natural: 'wood' }, members });
        }
      } else failed++;
      progress(++done / list.length);
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  if (failed > list.length * 0.3) throw new Error('Could not download the buildings and woods map.');
  return elements;
}

export async function fetchOverpass(query, signal, what = 'trees and hedges') {
  let last = 'no answer';
  for (const url of OVERPASS) {
    try {
      // the public servers can take most of a minute when busy, or sit on a request for good:
      // give each one 30 s, then try the next
      const wait = AbortSignal.timeout(30000), both = signal ? AbortSignal.any([signal, wait]) : wait;
      const r = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: query }), signal: both });
      if (r.ok) { const j = await r.json(); if (Array.isArray(j.elements)) return j; last = 'unreadable answer'; }
      else last = `status ${r.status}`;
    } catch (e) { if (signal?.aborted) throw e; last = e.name === 'TimeoutError' ? 'no answer in 30 s' : e.message; }
  }
  throw new Error(`Could not download ${what} (${last}).`);
}

function bestBox(pts) {                  // smallest rectangle around a footprint, trying each wall's direction
  let best = null;
  for (let k = 1; k < pts.length; k++) {
    const [x1, z1] = pts[k - 1], [x2, z2] = pts[k], L = Math.hypot(x2 - x1, z2 - z1);
    if (L < 0.5) continue;
    const ux = (x2 - x1) / L, uz = (z2 - z1) / L;
    const us = pts.map(([x, z]) => x * ux + z * uz), vs = pts.map(([x, z]) => -x * uz + z * ux);
    const w = Math.max(...us) - Math.min(...us), d = Math.max(...vs) - Math.min(...vs);
    if (!best || w * d < best[0]) {
      const cu = (Math.max(...us) + Math.min(...us)) / 2, cv = (Math.max(...vs) + Math.min(...vs)) / 2;
      best = [w * d, cu * ux - cv * uz, cu * uz + cv * ux, w, d, Math.atan2(uz, ux)];
    }
  }
  return best;
}

function buildingHeight(t) {
  const h = parseFloat(String(t.height || '').replace('m', ''));
  if (h > 0) return Math.max(2.5, h);
  const lv = parseFloat(t['building:levels']);
  if (lv > 0) return Math.max(2.5, lv * 3);
  if (t.building === 'church' || t.amenity === 'place_of_worship') return 13;
  if (['garage', 'garages', 'shed', 'hut', 'carport', 'roof', 'greenhouse'].includes(t.building)) return 2.6;
  return 5.6;
}

/**
 * A multipolygon's rings from its member ways: ways that share end points are chained until
 * they close. Pieces that never close (cut off by the edge of the download) are closed straight.
 */
export function joinRings(ways) {
  const key = p => `${p[0].toFixed(2)},${p[1].toFixed(2)}`, rings = [];
  const left = ways.filter(w => w.length >= 2).map(w => [...w]);
  while (left.length) {
    let cur = left.pop();
    for (let grew = true; grew && key(cur[0]) !== key(cur.at(-1));) {
      grew = false;
      for (let i = 0; i < left.length; i++) {
        const w = left[i], end = key(cur.at(-1));
        if (key(w[0]) === end) cur = cur.concat(w.slice(1));
        else if (key(w.at(-1)) === end) cur = cur.concat([...w].reverse().slice(1));
        else continue;
        left.splice(i, 1); grew = true; break;
      }
    }
    if (cur.length >= 3) rings.push(cur);
  }
  return rings;
}

/** Overpass elements to the ride's buildings, trees, hedge and wall pieces and woodland mask. */
export function osmFeatures(data, course, fr) {
  const HALF = course.size / 2, CELLS = course.cells, SIZE = course.size;
  const road = course.road.map(p => [p[0], p[2]]);
  // distance to the road, from a 50 m hash of the road points (exact within 150 m, else a coarse answer)
  const H = 50, hash = new Map(), hk = (i, j) => i * 100000 + j;
  for (const p of road) { const k = hk(Math.floor(p[0] / H), Math.floor(p[1] / H)); (hash.get(k) || hash.set(k, []).get(k)).push(p); }
  const roadDist = (x, z) => {
    const ci = Math.floor(x / H), cj = Math.floor(z / H);
    let best = Infinity;
    for (let di = -3; di <= 3; di++) for (let dj = -3; dj <= 3; dj++) {
      for (const [px, pz] of hash.get(hk(ci + di, cj + dj)) || []) { const d = (px - x) ** 2 + (pz - z) ** 2; if (d < best) best = d; }
    }
    if (best < Infinity) return Math.sqrt(best);
    for (let k = 0; k < road.length; k += 4) { const d = (road[k][0] - x) ** 2 + (road[k][1] - z) ** 2; if (d < best) best = d; }
    return Math.sqrt(best);
  };
  const local = (lat, lon) => { const v = llToEnu(fr, lat, lon, [0, 0]); return [v[0], -v[1]]; };
  const ring = geom => geom.map(p => local(p.lat, p.lon));
  const inside = (x, z, m = 0) => Math.abs(x) < HALF - m && Math.abs(z) < HALF - m;
  const r1 = v => Math.round(v * 10) / 10;

  const buildings = [], trees = [], lines = [], woods = [], holes = [], seen = new Set();
  for (const e of data.elements || []) {
    const id = `${e.type}${e.id}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const t = e.tags || {};
    if (e.type === 'node') {
      if (t.natural === 'tree') { const [x, z] = local(e.lat, e.lon); if (inside(x, z, 20) && roadDist(x, z) > 4.5) trees.push([r1(x), r1(z)]); }
      continue;
    }
    if (e.type === 'way' && e.geometry) {
      const pts = ring(e.geometry);
      if (t.building && pts.length >= 4) {
        const b = bestBox(pts);
        if (!b) continue;
        let [, x, z, w, d, ang] = b;
        if (w < d) [w, d, ang] = [d, w, ang + Math.PI / 2];
        if (!inside(x, z, 40) || w > 90 || w < 2 || d < 2) continue;
        const rd = roadDist(x, z);
        if (rd > 700 || rd < d / 2 + 4.5) continue;          // skip what you'd never see, and anything over the road
        const h = buildingHeight(t);
        buildings.push([r1(x), r1(z), r1(w), r1(d), Math.round(ang * 1000) / 1000, r1(h), (h < 3.5 || d > 14) ? 0 : 1]);
      } else if (t.natural === 'wood' || t.landuse === 'forest') {
        if (pts.length >= 4) woods.push(pts);
      } else if (['hedge', 'wall', 'retaining_wall'].includes(t.barrier)) {
        const kind = t.barrier === 'hedge' ? 0 : 1;
        for (let k = 1; k < pts.length; k++) {
          const [x1, z1] = pts[k - 1], [x2, z2] = pts[k], n = Math.max(1, Math.ceil(Math.hypot(x2 - x1, z2 - z1) / 6));
          for (let s = 0; s < n; s++) {
            const ax = x1 + (x2 - x1) * s / n, az = z1 + (z2 - z1) * s / n, bx = x1 + (x2 - x1) * (s + 1) / n, bz = z1 + (z2 - z1) * (s + 1) / n;
            const mx = (ax + bx) / 2, mz = (az + bz) / 2, rd = inside(mx, mz, 20) ? roadDist(mx, mz) : 0;
            if (rd > 4.4 && rd < 400) lines.push([r1(ax), r1(az), r1(bx), r1(bz), kind]);
          }
        }
      }
    } else if (e.type === 'relation' && (t.natural === 'wood' || t.landuse === 'forest')) {
      const outer = [], inner = [];
      for (const m of e.members || []) if (m.type === 'way' && m.geometry?.length >= 2) (m.role === 'inner' ? inner : outer).push(ring(m.geometry));
      woods.push(...joinRings(outer)); holes.push(...joinRings(inner));
    }
  }

  // woodland as a grid matching the terrain's vertices
  const W = CELLS + 1, mask = new Uint8Array(W * W);
  const fill = (poly, val) => {
    if (poly[0][0] !== poly.at(-1)[0] || poly[0][1] !== poly.at(-1)[1]) poly = [...poly, poly[0]];
    const zs = poly.map(p => p[1]);
    const iz0 = Math.max(0, Math.ceil((Math.min(...zs) + HALF) / SIZE * CELLS)), iz1 = Math.min(CELLS, Math.floor((Math.max(...zs) + HALF) / SIZE * CELLS));
    for (let iz = iz0; iz <= iz1; iz++) {
      const z = -HALF + iz * SIZE / CELLS, xs = [];
      for (let k = 1; k < poly.length; k++) {
        const [x1, z1] = poly[k - 1], [x2, z2] = poly[k];
        if ((z1 <= z && z < z2) || (z2 <= z && z < z1)) xs.push(x1 + (z - z1) / (z2 - z1) * (x2 - x1));
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        for (let ix = Math.max(0, Math.ceil((xs[k] + HALF) / SIZE * CELLS)); ix <= Math.min(CELLS, Math.floor((xs[k + 1] + HALF) / SIZE * CELLS)); ix++) mask[iz * W + ix] = val;
      }
    }
  };
  for (const p of woods) fill(p, 1);
  for (const p of holes) fill(p, 0);
  const bits = new Uint8Array((mask.length + 7) >> 3);
  for (let i = 0; i < mask.length; i++) if (mask[i]) bits[i >> 3] |= 1 << (i & 7);
  return { buildings, trees, lines, woods: toB64(bits), credit: OSM_CREDIT };
}

// --------------------------------------------------------------------- build

/**
 * Download everything and build the course. legs: routed legs of a closed route (routeLeg).
 * progress(fraction, message). Resolves to the course object.
 */
export async function buildCourse({ name, legs, profile }, progress = () => {}, signal) {
  // out and back when the way back retraces the way out: only the way out is built
  const out = legs.filter(l => !l.back), back = legs.filter(l => l.back);
  const open = back.length > 0 && retraces(joinLegs(out), joinLegs(back));
  const ll = cutSpurs(joinLegs(open ? out : legs));
  if (ll.length < 3 || lineLength(ll) < 500) throw new Error('The route is too short: make it at least half a kilometre.');
  const { fr, extent } = routeFrame(ll);
  if (extent > MAX_EXTENT) throw new Error(`The route spans ${(extent / 1000).toFixed(1)} km. Keep it within ${MAX_EXTENT / 1000} km either way.`);
  const bbox = squareBbox(fr, squareFor(extent).size);
  // in the US the road gets 1 m lidar, which takes the middle of the bar
  const us = in3dep(fr.lat0, fr.lon0), tEnd = us ? 0.5 : 0.85;
  // the coarse grid Ridgeline also builds is kept tiny
  // heights at the mesh's own spacing, 10 to 20 m (a big square at 10 m is a lot of tiles for a phone)
  const fineRes = Math.min(20, Math.max(10, squareFor(extent).cell));
  const t = await buildTerrain({ bbox, fineRes, coarseRes: 2000, marginKm: 0 }, (f, msg) => progress(tEnd * f, msg), signal);
  const g = new Grid({ west: t.fine[0], south: t.fine[1], east: t.fine[2], north: t.fine[3], cols: t.fineGrid.cols, rows: t.fineGrid.rows }, t.fineGrid.data, DEM_UNIT);
  // build.js keeps heights as Uint16 quarter metres, so ground below sea level reads as 0
  const elev = (lat, lon) => g.sample(lon, lat);
  let roadHts = null, cover = 0;
  if (us) {
    progress(tEnd, 'Downloading 1 m lidar along the road…');
    try {
      ({ hts: roadHts, cover } = await lidarHeights(fr, routeFrame(ll).line, elev, f => progress(tEnd + 0.35 * f, 'Downloading 1 m lidar along the road…'), signal));
    } catch (e) { if (signal?.aborted || e?.name === 'AbortError') throw e; }    // the 10 m terrain will do
  }
  progress(0.87, 'Shaping the road…');
  const course = assembleCourse({ name, ll, elev, profile, roadHts, open });
  course.lidarCover = Math.round(cover * 100);
  progress(0.88, 'Downloading buildings and woods…');
  // Buildings and woods from the vector tiles; single trees and hedges from Overpass alongside,
  // given 20 s in all (they are a nice extra, and the public servers are often full)
  const budget = AbortSignal.timeout(20000), extraSignal = signal ? AbortSignal.any([signal, budget]) : budget;
  const extras = fetchOverpass(overpassQuery(course, fr), extraSignal).then(j => j.elements, () => null);
  const elements = [];
  try {
    elements.push(...await fetchVectorElements(course, fr, f => progress(0.88 + 0.08 * f, 'Downloading buildings and woods…'), signal));
  } catch (e) {
    if (signal?.aborted) throw e;
    course.osmNote = e.message;
  }
  progress(0.96, 'Adding single trees and hedges…');
  const more = await extras;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  if (more) elements.push(...more);
  if (elements.length) {
    progress(0.98, 'Placing buildings and woods…');
    course.osm = osmFeatures({ elements }, course, fr);
    if (!more) course.osmNote = `${course.osmNote ? course.osmNote + ' ' : ''}Single trees and hedges were left out: the map server was busy.`;
  }
  progress(1, 'Done');
  return course;
}
