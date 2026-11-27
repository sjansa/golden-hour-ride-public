// mvt.js -- read Mapbox Vector Tiles (protobuf), just enough for buildings and woodland.
// No DOM. https://github.com/mapbox/vector-tile-spec (version 2)

function reader(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let pos = 0;
  const varint = () => {
    let v = 0, mul = 1, byte;
    do { byte = b[pos++]; v += (byte & 0x7f) * mul; mul *= 128; } while (byte & 0x80);
    return v;
  };
  const skip = wire => {
    if (wire === 0) varint();
    else if (wire === 1) pos += 8;
    else if (wire === 2) pos += varint();
    else if (wire === 5) pos += 4;
    else throw new Error('Bad vector tile (wire ' + wire + ' at ' + pos + ').');
  };
  return { b, get pos() { return pos; }, set pos(p) { pos = p; }, varint, skip };
}

const zigzag = n => (n >>> 1) ^ -(n & 1);

function readValue(r, end) {
  let v = null;
  const dv = new DataView(r.b.buffer, r.b.byteOffset);
  while (r.pos < end) {
    const tag = r.varint(), f = tag >> 3, w = tag & 7;
    if (f === 1) { const n = r.varint(); v = new TextDecoder().decode(r.b.subarray(r.pos, r.pos + n)); r.pos += n; }
    else if (f === 2) { v = dv.getFloat32(r.pos, true); r.pos += 4; }
    else if (f === 3) { v = dv.getFloat64(r.pos, true); r.pos += 8; }
    else if (f === 4 || f === 5) v = r.varint();
    else if (f === 6) v = zigzag(r.varint());
    else if (f === 7) v = !!r.varint();
    else r.skip(w);
  }
  return v;
}

/**
 * Decode a tile. Returns {layerName: {extent, features: [{id, type, props, rings}]}} for the
 * layers asked for. rings: arrays of [x, y] tile coordinates (y down); for polygons the
 * exterior rings have positive area (y down, the spec's clockwise) and holes negative.
 */
export function decodeTile(buf, want) {
  const r = reader(buf), out = {};
  while (r.pos < r.b.length) {
    const tag = r.varint();
    if (tag >> 3 !== 3 || (tag & 7) !== 2) { r.skip(tag & 7); continue; }
    const len = r.varint(), end = r.pos + len;
    const layer = { name: '', extent: 4096, keys: [], values: [], raw: [] };
    while (r.pos < end) {
      const t = r.varint(), f = t >> 3, w = t & 7;
      if (f === 1) { const n = r.varint(); layer.name = new TextDecoder().decode(r.b.subarray(r.pos, r.pos + n)); r.pos += n; }
      else if (f === 2) { const n = r.varint(); layer.raw.push([r.pos, r.pos + n]); r.pos += n; }
      else if (f === 3) { const n = r.varint(); layer.keys.push(new TextDecoder().decode(r.b.subarray(r.pos, r.pos + n))); r.pos += n; }
      else if (f === 4) { const n = r.varint(), e = r.pos + n; layer.values.push(readValue(r, e)); r.pos = e; }
      else if (f === 5) layer.extent = r.varint();
      else r.skip(w);
    }
    if (!want.includes(layer.name)) continue;
    const feats = [];
    for (const [s, e] of layer.raw) {
      r.pos = s;
      const feat = { id: null, type: 0, props: {}, rings: [] };
      let geom = null;
      while (r.pos < e) {
        const t = r.varint(), f = t >> 3, w = t & 7;
        if (f === 1) feat.id = r.varint();
        else if (f === 2) { const len = r.varint(), ee = r.pos + len; while (r.pos < ee) { const k = r.varint(), v = r.varint(); feat.props[layer.keys[k]] = layer.values[v]; } }
        else if (f === 3) feat.type = r.varint();
        else if (f === 4) { const len = r.varint(), ee = r.pos + len; geom = []; while (r.pos < ee) geom.push(r.varint()); }
        else r.skip(w);
      }
      if (geom) {
        let x = 0, y = 0, ring = null;
        for (let i = 0; i < geom.length;) {
          const c = geom[i++], cmd = c & 7, n = c >> 3;
          if (cmd === 7) { if (ring) ring.push([...ring[0]]); continue; }
          for (let k = 0; k < n; k++) {
            x += zigzag(geom[i++]); y += zigzag(geom[i++]);
            if (cmd === 1) { ring = [[x, y]]; feat.rings.push(ring); } else ring.push([x, y]);
          }
        }
      }
      feats.push(feat);
    }
    out[layer.name] = { extent: layer.extent, features: feats };
    r.pos = end;
  }
  return out;
}

/** Signed area of a ring, positive for an exterior ring in tile coordinates. */
export const ringArea = ring => {
  let a = 0;
  for (let i = 1; i < ring.length; i++) a += ring[i - 1][0] * ring[i][1] - ring[i][0] * ring[i - 1][1];
  return a / 2;
};
