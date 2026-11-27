// lidar.js -- road heights from 1 m USGS 3DEP lidar, for routes in the US.
//
// Uses Ridgeline's near.js (shared through core/): it fetches the 3DEP service in
// fixed tiles about 1.1 km square as LERC and keeps them in this browser, so a
// route rebuilt over the same roads downloads nothing. near.js holds only 16
// decoded tiles in memory, so the road is done a stretch at a time.
//
// As tools/build_leckhampton.py does with the UK lidar: at each point the road
// surface is the flattest spot across the road within 7 m of the mapped line
// (the line is often a few metres off, and the lidar sees verges, walls and cuttings).

import { in3dep, tilesFor, ensureTiles, nearGrid, TILE_BYTES } from '../core/near.js?v=1126.1931-6182d8b';
import { enuToLat, enuToLon } from '../core/terrain.js?v=1126.1931-6182d8b';

export { in3dep };
const CHUNK = 100;                 // road points per stretch (500 m at 5 m)

/** Rough download for a route's 1 m tiles, in bytes, before any are cached. */
export function lidarEstimate(ll) {
  const seen = new Set();
  for (let k = 0; k < ll.length; k += 20) for (const [ty, tx] of tilesFor(ll[k][0], ll[k][1], 20)) seen.add(`${ty}_${tx}`);
  return { tiles: seen.size, bytes: seen.size * TILE_BYTES };
}

/**
 * Heights along line (local [e, n] every few metres, in frame fr). fallback(lat, lon): the
 * 10 m terrain. progress(fraction). Resolves to {hts: metres (NaN outside the US data),
 * cover: roughly the share of the road with real lidar under it}.
 */
export async function lidarHeights(fr, line, fallback, progress = () => {}, signal) {
  const ll = line.map(([e, n]) => [enuToLat(fr, e, n), enuToLon(fr, e, n)]);
  const hts = new Array(line.length).fill(NaN);
  let got = 0;
  for (let c0 = 0; c0 < line.length; c0 += CHUNK) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const c1 = Math.min(line.length, c0 + CHUNK), mid = ll[(c0 + c1) >> 1];
    const midE = line[(c0 + c1) >> 1];
    let r = 0;
    for (let k = c0; k < c1; k++) r = Math.max(r, Math.hypot(line[k][0] - midE[0], line[k][1] - midE[1]));
    r += 20;
    if (!in3dep(mid[0], mid[1])) { progress(c1 / line.length); continue; }
    await ensureTiles(tilesFor(mid[0], mid[1], r), { signal });
    const near = nearGrid(mid[0], mid[1], r, (lon, lat) => fallback(lat, lon));
    if (near) {
      const g = near.grid, at = (e, n) => g.sample(enuToLon(fr, e, n), enuToLat(fr, e, n));
      for (let k = c0; k < c1; k++) {
        const a = line[Math.max(0, k - 1)], b = line[Math.min(line.length - 1, k + 1)];
        const L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, pe = -(b[1] - a[1]) / L, pn = (b[0] - a[0]) / L;
        const [E, N] = line[k];
        let best = null;
        for (let off = -7; off <= 7; off++) {
          const h0 = at(E + pe * (off - 1.5), N + pn * (off - 1.5)), h1 = at(E + pe * off, N + pn * off), h2 = at(E + pe * (off + 1.5), N + pn * (off + 1.5));
          if (!(h0 === h0 && h1 === h1 && h2 === h2)) continue;
          const flat = Math.abs(h2 - h0) + Math.abs(off) * 0.02;
          if (!best || flat < best[0]) best = [flat, h1];
        }
        if (best) hts[k] = best[1];
      }
      got += (c1 - c0) * near.cover;               // gaps in the lidar were filled from the 10 m terrain
    }
    progress(c1 / line.length);
  }
  return { hts, cover: got / line.length };
}
