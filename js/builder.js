// builder.js -- draw a course on the map, then build it into a ride.
// Tap the map to add points; the route follows roads or trails between them and always
// closes back to the start (dashed). Drag a point to move it, tap it to remove it.

import { PROFILES, routeLeg, buildCourse, joinLegs, retraces, MAX_EXTENT } from './course.js?v=1126.1931-6182d8b';
import { in3dep, lidarEstimate } from './lidar.js?v=1126.1931-6182d8b';
import { listCourses, getCourse, saveCourse, deleteCourse, newId } from './store.js?v=1126.1931-6182d8b';
import { Drawer } from '../core/drawer.js?v=1126.1931-6182d8b';
import { ask } from '../core/ask.js?v=1126.1931-6182d8b';

const $ = id => document.getElementById(id);
const L = window.L;
const VIEW_KEY = 'ghr.builder.view', LAYER_KEY = 'ghr.builder.layer';
const osm = '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
const LAYERS = [
  { name: 'Cycling map', url: 'https://{s}.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png', max: 20, credit: `CyclOSM, ${osm}` },
  { name: 'Topographic', url: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', max: 17, credit: `© OpenTopoMap (CC-BY-SA), ${osm}, SRTM` },
  { name: 'Satellite', url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', max: 19, credit: 'Imagery © Esri, Maxar, Earthstar Geographics' },
  { name: 'Street map', url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', max: 19, credit: osm },
];

// ---------------------------------------------------------------- map
const saved = (() => { try { return JSON.parse(localStorage.getItem(VIEW_KEY)); } catch { return null; } })();
const map = L.map('map', { zoomControl: false, attributionControl: true }).setView(saved?.c || [46, -30], saved?.z || 3);
L.control.zoom({ position: 'bottomright' }).addTo(map);
map.on('moveend', () => { try { localStorage.setItem(VIEW_KEY, JSON.stringify({ c: map.getCenter(), z: map.getZoom() })); } catch {} });
let layerIx = Math.min(LAYERS.length - 1, Math.max(0, +(localStorage.getItem(LAYER_KEY) || 0) || 0)), tiles = null;
function setLayer(i) {
  layerIx = i; try { localStorage.setItem(LAYER_KEY, i); } catch {}
  if (tiles) tiles.remove();
  const l = LAYERS[i];
  tiles = L.tileLayer(l.url, { maxZoom: l.max, attribution: l.credit, crossOrigin: true }).addTo(map);
  $('layer').textContent = l.name;
}
setLayer(layerIx);
$('layer').onclick = () => setLayer((layerIx + 1) % LAYERS.length);

$('find').addEventListener('submit', async e => {
  e.preventDefault();
  const q = $('q').value.trim();
  if (!q) return;
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(q)}`);
    const [hit] = await r.json();
    if (!hit) { hint(`Nothing found for “${q}”.`, true); return; }
    if (hit.boundingbox) { const [s, n, w, ea] = hit.boundingbox.map(Number); map.fitBounds([[s, w], [n, ea]], { maxZoom: 15 }); }
    else map.setView([+hit.lat, +hit.lon], 14);
    $('q').blur();
  } catch { hint('Place search is not answering. Pan the map instead.', true); }
});

// ---------------------------------------------------------------- state
const S = { wps: [], profile: 'bike', legs: [], km: 0, open: false, editing: null, busy: false };
const undo = [];
const markers = L.layerGroup().addTo(map), lines = L.layerGroup().addTo(map);
let hintTimer = 0;
function hint(text, err = false, ms = 0) {
  clearTimeout(hintTimer);
  $('hint').textContent = text; $('hint').classList.toggle('err', err);
  if (ms) hintTimer = setTimeout(() => hint(''), ms);
}
function idleHint() {
  if (S.wps.length === 0) hint(map.getZoom() < 11 ? 'Find a place, then tap the map where the ride starts.' : 'Tap the map where the ride starts.');
  else if (S.wps.length === 1) hint('Tap the next point. The route follows the roads between points.');
  else hint('');
}
map.on('zoomend', () => { if (S.wps.length === 0) idleHint(); });

const snapshot = () => { undo.push(S.wps.map(p => [...p])); if (undo.length > 100) undo.shift(); };
function setWps(w) { S.wps = w; drawMarkers(); route(); }

map.on('click', e => {
  if (S.busy) return;
  snapshot();
  setWps([...S.wps, [e.latlng.lat, e.latlng.lng]]);
});
$('undo').onclick = () => { if (undo.length) setWps(undo.pop()); };
$('clear').onclick = async () => {
  if (!S.wps.length || !(await ask('Clear the route on the map?', 'Clear'))) return;
  snapshot(); S.editing = null; $('name').value = ''; setWps([]);
};

function drawMarkers() {
  markers.clearLayers();
  S.wps.forEach((p, i) => {
    const m = L.marker(p, { draggable: true, icon: L.divIcon({ className: '', html: `<div class="wp${i ? '' : ' start'}"></div>`, iconSize: i ? [14, 14] : [18, 18] }),
      title: i ? 'Drag to move, tap to remove' : 'Start. Drag to move, tap to remove' });
    m.on('dragend', () => { snapshot(); const w = S.wps.map(q => [...q]); const ll = m.getLatLng(); w[i] = [ll.lat, ll.lng]; setWps(w); });
    m.on('click', () => { snapshot(); setWps(S.wps.filter((_, k) => k !== i)); });
    markers.addLayer(m);
  });
  $('undo').disabled = !undo.length;
  $('clear').disabled = !S.wps.length;
}

// ---------------------------------------------------------------- routing
let gen = 0;
async function route() {
  const my = ++gen, w = S.wps, n = w.length;
  S.legs = []; S.open = false; lines.clearLayers(); updateBar();
  if (n < 2) { idleHint(); return; }
  const pairs = [];
  for (let i = 0; i + 1 < n; i++) pairs.push([w[i], w[i + 1], false]);
  pairs.push([w[n - 1], w[0], true]);                 // back to the start
  hint('Finding the route…');
  const legs = [];
  for (const [a, b, back] of pairs) {
    try { legs.push({ ...(await routeLeg(a, b, S.profile)), back }); }
    catch (e) { if (my === gen) hint(e.message, true); return; }
    if (my !== gen) return;
  }
  S.legs = legs;
  const out = legs.filter(l => !l.back), back = legs.filter(l => l.back);
  S.open = retraces(joinLegs(out), joinLegs(back));
  for (const l of legs) lines.addLayer(L.polyline(l.pts, l.back ? { color: '#e2773a', weight: 4, opacity: 0.85, dashArray: '6 8', interactive: false } : { color: '#e2773a', weight: 5, opacity: 0.95, interactive: false }));
  idleHint();
  updateBar();
  const all = joinLegs(legs);
  if (in3dep(all[0][0], all[0][1])) {
    const { bytes } = lidarEstimate(all);
    $('lidarnote').textContent = `Road heights will come from 1 m USGS lidar: up to ${Math.max(1, Math.round(bytes / 1e6))} MB the first time, kept in this browser after that.`;
  } else $('lidarnote').textContent = '';
  const b = L.latLngBounds(legs.flatMap(l => l.pts));
  const span = Math.max(b.getSouthWest().distanceTo(b.getSouthEast()), b.getSouthWest().distanceTo(b.getNorthWest()));
  if (span > MAX_EXTENT) hint(`The route spans ${(span / 1000).toFixed(1)} km: keep it within ${MAX_EXTENT / 1000} km either way to build it.`, true);
}

function updateBar() {
  S.km = S.legs.reduce((s, l) => s + (S.open ? (l.back ? 0 : 2 * l.m) : l.m), 0) / 1000;
  $('dist').textContent = S.legs.length ? `${S.km.toFixed(1)} km ${S.open ? 'out and back' : 'loop'}` : S.wps.length ? 'Add another point' : 'No route yet';
  const ok = S.legs.length > 0 && !S.busy;
  $('buildbtn').disabled = $('build2').disabled = !ok;
  $('undo').disabled = !undo.length || S.busy;
}

// profiles
for (const [k, p] of Object.entries(PROFILES)) {
  const b = document.createElement('button');
  b.className = 'chip'; b.textContent = p.name; b.dataset.k = k;
  b.onclick = () => { S.profile = k; showProfile(); route(); };
  $('profiles').append(b);
}
const showProfile = () => { for (const b of $('profiles').children) b.classList.toggle('on', b.dataset.k === S.profile); };
showProfile();

// ---------------------------------------------------------------- sheet
const drawer = new Drawer($('sheet'), $('grip'), {
  stops: () => [Math.min(innerHeight * 0.6, 520), innerHeight * 0.92], opener: $('opener'),
  show: () => { $('sheet').hidden = false; $('opener').hidden = true; },
  hide: () => { $('sheet').hidden = true; $('opener').hidden = false; },
});
$('dist').onclick = () => drawer.open(0);

// ---------------------------------------------------------------- build
// "Loop from Leckhampton": the village or suburb at the start, or nothing if the lookup fails
async function placeName([lat, lon], open) {
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&zoom=14&lat=${lat}&lon=${lon}`);
    const a = (await r.json()).address || {};
    const p = a.village || a.suburb || a.town || a.hamlet || a.city_district || a.city || a.county;
    return p ? `${open ? 'Out and back from' : 'Loop from'} ${p}` : '';
  } catch { return ''; }
}
const rideUrl = id => `index.html?course=my:${encodeURIComponent(id)}`;
async function build() {
  if (!S.legs.length || S.busy) return;
  drawer.open(0);
  const name = $('name').value.trim() || await placeName(S.wps[0], S.open);
  S.busy = true; updateBar();
  $('progwrap').hidden = false;
  const bar = $('prog').firstElementChild, msg = $('progmsg');
  try {
    const course = await buildCourse({ name, legs: S.legs, profile: S.profile }, (f, m) => { bar.style.width = `${Math.round(f * 100)}%`; msg.textContent = m; });
    course.waypoints = S.wps;
    if (!course.name) course.name = `${course.km.toFixed(1)} km ${course.open ? 'out and back' : 'loop'}`;
    const id = S.editing || newId();
    await saveCourse(id, course);
    S.editing = id; $('name').value = course.name;
    msg.innerHTML = '';
    msg.append(`Built: ${course.km.toFixed(1)} km, ${course.climb} m of climbing, steepest ${course.steepest} %`
      + (course.lidar ? `, road heights from 1 m lidar (${course.lidarCover} % of the road). ` : '. '));
    const a = document.createElement('a'); a.href = rideUrl(id); a.className = 'chip go'; a.textContent = 'Ride it ›'; a.style.textDecoration = 'none';
    msg.append(a);
    if (course.osmNote) msg.append(` (${course.osmNote} Build again later to add them.)`);
    showSaved();
  } catch (e) {
    msg.textContent = e.message || String(e);
    bar.style.width = '0';
  } finally { S.busy = false; updateBar(); }
}
$('buildbtn').onclick = build;
$('build2').onclick = build;

// ---------------------------------------------------------------- saved courses
const fmt = c => `${(c.km || 0).toFixed(1)} km${c.open ? ' out and back' : ''} · ${c.climb ?? '?'} m up · ${PROFILES[c.profile]?.name || ''}`;
async function showSaved() {
  const list = await listCourses(), ul = $('saved');
  ul.textContent = '';
  $('nosaved').hidden = list.length > 0;
  for (const c of list) {
    const li = document.createElement('li');
    li.innerHTML = '<div class="t"><b></b><span class="m"></span></div><div class="acts"></div>';
    li.querySelector('b').textContent = c.name;
    li.querySelector('.m').textContent = fmt(c);
    const acts = li.querySelector('.acts');
    const btn = (label, fn, cls = 'chip') => { const b = document.createElement('button'); b.className = cls; b.textContent = label; b.onclick = fn; acts.append(b); };
    btn('Ride', () => { location.href = rideUrl(c.id); }, 'chip go');
    if (c.waypoints?.length) btn('Change', () => {
      snapshot(); S.editing = c.id; S.profile = c.profile || 'bike'; showProfile(); $('name').value = c.name;
      setWps(c.waypoints.map(p => [...p])); map.fitBounds(L.latLngBounds(c.waypoints), { padding: [40, 40] });
      hint('Change the route, then Build ride to save over it.', false, 5000);
    });
    btn('Download', async () => {
      const full = await getCourse(c.id);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([JSON.stringify(full)], { type: 'application/json' }));
      a.download = `${c.name.replace(/[^\w -]+/g, '').trim() || 'course'}.ride.json`;
      a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    });
    btn('Delete', async () => {
      if (!(await ask(`Delete “${c.name}” from this browser?`, 'Delete'))) return;
      await deleteCourse(c.id);
      if (S.editing === c.id) S.editing = null;
      showSaved();
    });
    ul.append(li);
  }
}
$('importfile').onchange = async e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const c = JSON.parse(await f.text());
    const ok = c && typeof c.name === 'string' && Array.isArray(c.road) && c.road.length > 10 && typeof c.dem === 'string'
      && Number.isFinite(c.size) && Number.isInteger(c.cells) && Number.isFinite(c.demMin) && Number.isFinite(c.demMax) && Array.isArray(c.frame);
    if (!ok) throw new Error();
    c.osm = c.osm || { buildings: [], trees: [], lines: [], woods: '', credit: '' };
    await saveCourse(newId(), c);
    showSaved();
    hint(`Added “${c.name}”.`, false, 4000);
  } catch { hint('That file is not a course from Golden Hour Ride.', true, 5000); }
};

$('credits').innerHTML = 'Routes: OSRM on routing.openstreetmap.de (FOSSGIS). Heights: Mapzen/AWS Terrain Tiles. Buildings, woods and roads: © OpenStreetMap contributors.';

idleHint();
showSaved();
if (new URLSearchParams(location.search).has('list')) drawer.open(0);
