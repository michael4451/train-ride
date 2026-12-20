// Builds the offline data for the web app (docs/data/*.json) from the files that the
// desktop app already uses:
//   rail_network.json         track geometry + OSM stations (© OpenStreetMap contributors)
//   train_map.py  STATIONS    curated passenger station list (Hebrew / English / rough position)
//   rail_trips_*.json         timetables scraped with rail_trips_scraper.js
// and ground elevation from the Open-Meteo elevation API (Copernicus DEM, 90 m).
//
// Run:  node tools/build-data.mjs            (elevation is cached in tools/elev_cache.json)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'docs', 'data');
const ELEV_CACHE = path.join(ROOT, 'tools', 'elev_cache.json');
fs.mkdirSync(OUT, { recursive: true });

const KX = 111.32 * Math.cos(31.6 * Math.PI / 180);
const KY = 110.57;
const km = (a, b) => Math.hypot((b[1] - a[1]) * KX, (b[0] - a[0]) * KY);

// ---------------------------------------------------------------- stations
const normName = s => (s || '').replace(/[–—]/g, '-').replace(/["'״׳]/g, '')
  .replace(/\s*-\s*/g, ' - ').replace(/\s+/g, ' ').trim();
const matchKey = s => normName(s).replace(/\(.*?\)/g, '').replace(/^(תחנת )?(הרכבת |רכבת )/, '')
  .replace(/[^\p{L}\p{N}]/gu, '');

const py = fs.readFileSync(path.join(ROOT, 'train_map.py'), 'utf8');
const block = py.slice(py.indexOf('STATIONS = {'), py.indexOf('}', py.indexOf('STATIONS = {')));
const curated = [...block.matchAll(/"([^"]+)":\s*\("([^"]+)",\s*([\d.]+),\s*([\d.]+)\)/g)]
  .map(m => ({ he: m[1], en: m[2], lat: +m[3], lon: +m[4] }));

const rail = JSON.parse(fs.readFileSync(path.join(ROOT, 'rail_network.json'), 'utf8'));

function bigrams(s) { const r = new Map(); for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); r.set(g, (r.get(g) || 0) + 1); } return r; }
function similarity(a, b) {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const A = bigrams(a), B = bigrams(b); let inter = 0;
  for (const [g, c] of A) inter += Math.min(c, B.get(g) || 0);
  return 2 * inter / (a.length + b.length - 2);
}
function refine(he, lat, lon) {
  const key = matchKey(he); let best = null, score = 0;
  for (const [name, , slat, slon] of rail.stations) {
    const d = km([lat, lon], [slat, slon]);
    if (d > 30) continue;
    const r = similarity(key, matchKey(name));
    if (d > 6 && r < 0.9) continue;
    if (r > score) { best = [slat, slon]; score = r; }
  }
  return best && score >= 0.6 ? best : [lat, lon];
}

// one station per English name; every Hebrew spelling is kept as an alias
const stations = [];
const byEn = new Map();
for (const c of curated) {
  let s = byEn.get(c.en);
  if (!s) {
    const [lat, lon] = refine(c.he, c.lat, c.lon);
    s = { id: stations.length, en: c.en, he: c.he, aliases: [], lat, lon };
    stations.push(s); byEn.set(c.en, s);
  }
  s.aliases.push(normName(c.he));
}

// ---------------------------------------------------------------- graph
const ll = new Map();                       // node id -> [lat, lon]
for (const [k, v] of Object.entries(rail.nodes)) ll.set(k, v);
const adj = new Map();
const link = (a, b) => {
  if (a === b) return;
  if (!adj.has(a)) adj.set(a, new Set());
  if (!adj.has(b)) adj.set(b, new Set());
  adj.get(a).add(b); adj.get(b).add(a);
};
for (const ids of rail.ways) for (let i = 1; i < ids.length; i++) {
  const a = String(ids[i - 1]), b = String(ids[i]);
  if (ll.has(a) && ll.has(b)) link(a, b);
}
// spatial grid for snapping
const grid = new Map();
for (const n of adj.keys()) { const [la, lo] = ll.get(n); const k = `${Math.floor(la * 100)},${Math.floor(lo * 100)}`; (grid.get(k) || grid.set(k, []).get(k)).push(n); }
function near(lat, lon) {
  const ci = Math.floor(lat * 100), cj = Math.floor(lon * 100), out = [];
  for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++)
    for (const n of grid.get(`${ci + di},${cj + dj}`) || []) out.push([km([lat, lon], ll.get(n)), n]);
  return out.sort((a, b) => a[0] - b[0]);
}
const unsnapped = [];
for (const s of stations) {
  const cand = near(s.lat, s.lon).filter(x => x[0] <= 1.0);
  if (!cand.length) { unsnapped.push(s.en); s.node = null; continue; }
  const links = cand.filter(x => x[0] <= 0.2);
  const sid = 'S' + s.id; ll.set(sid, [s.lat, s.lon]);
  for (const [, n] of (links.length ? links : cand.slice(0, 1))) link(sid, n);
  s.node = sid;
}
if (unsnapped.length) console.warn('Not near any track (left out):', unsnapped.join(', '));

// keep only the part of the network connected to a station
const reach = new Set(); const stack = stations.filter(s => s.node).map(s => s.node);
while (stack.length) { const u = stack.pop(); if (reach.has(u)) continue; reach.add(u); for (const v of adj.get(u) || []) if (!reach.has(v)) stack.push(v); }

// contract chains of degree-2 nodes into edges
const keep = new Set([...reach].filter(n => n.startsWith('S') || adj.get(n).size !== 2));
const vIndex = new Map(); const verts = [];
const vid = n => { if (!vIndex.has(n)) { vIndex.set(n, verts.length); verts.push(n); } return vIndex.get(n); };
const edges = []; const usedSeg = new Set();
const segKey = (a, b) => a < b ? a + '|' + b : b + '|' + a;
function walk(start, next) {
  const pts = [start, next]; usedSeg.add(segKey(start, next));
  let prev = start, cur = next;
  while (!keep.has(cur)) {
    const nx = [...adj.get(cur)].find(v => v !== prev);
    if (nx === undefined || usedSeg.has(segKey(cur, nx))) break;
    usedSeg.add(segKey(cur, nx)); pts.push(nx); prev = cur; cur = nx;
  }
  if (!keep.has(cur)) keep.add(cur);       // loop without junctions
  return pts;
}
for (const n of [...keep]) for (const v of adj.get(n)) if (!usedSeg.has(segKey(n, v))) edges.push(walk(n, v));
for (const n of reach) if (!keep.has(n)) for (const v of adj.get(n)) if (!usedSeg.has(segKey(n, v))) { keep.add(n); edges.push(walk(n, v)); }

// Douglas–Peucker, tolerance in km
function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const xy = pts.map(p => [p[1] * KX, p[0] * KY]);
  const keepIdx = new Uint8Array(pts.length); keepIdx[0] = keepIdx[pts.length - 1] = 1;
  const st = [[0, pts.length - 1]];
  while (st.length) {
    const [i, j] = st.pop(); let md = 0, mi = -1;
    const [ax, ay] = xy[i], [bx, by] = xy[j]; const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
    for (let k = i + 1; k < j; k++) {
      const [px, py2] = xy[k];
      let t = L2 ? ((px - ax) * dx + (py2 - ay) * dy) / L2 : 0; t = Math.max(0, Math.min(1, t));
      const d = Math.hypot(px - ax - t * dx, py2 - ay - t * dy);
      if (d > md) { md = d; mi = k; }
    }
    if (md > tol) { keepIdx[mi] = 1; st.push([i, mi], [mi, j]); }
  }
  return pts.filter((_, k) => keepIdx[k]);
}

let totalKm = 0;
const outEdges = edges.map(ids => {
  const pts = ids.map(n => ll.get(n));
  let len = 0; for (let i = 1; i < pts.length; i++) len += km(pts[i - 1], pts[i]);
  totalKm += len;
  const sp = simplify(pts, 0.003);
  // delta-encoded 1e-5 degrees
  const flat = []; let pl = 0, po = 0;
  for (const [la, lo] of sp) { const a = Math.round(la * 1e5), b = Math.round(lo * 1e5); flat.push(a - pl, b - po); pl = a; po = b; }
  return [vid(ids[0]), vid(ids[ids.length - 1]), +len.toFixed(4), flat];
});

// ---------------------------------------------------------------- elevation
const CELL = 0.0015;
const cellKey = (la, lo) => `${Math.round(la / CELL)},${Math.round(lo / CELL)}`;
const cells = new Map();
for (const e of edges) {
  const pts = e.map(n => ll.get(n));
  for (let i = 0; i < pts.length; i++) {
    cells.set(cellKey(...pts[i]), pts[i]);
    if (i) { const d = km(pts[i - 1], pts[i]); const steps = Math.floor(d / 0.1);
      for (let s = 1; s < steps; s++) { const f = s / steps; const p = [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * f, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * f]; cells.set(cellKey(...p), p); } }
  }
}
const cache = fs.existsSync(ELEV_CACHE) ? JSON.parse(fs.readFileSync(ELEV_CACHE, 'utf8')) : {};
const todo = [...cells.keys()].filter(k => !(k in cache));
console.log(`elevation cells: ${cells.size}, to fetch: ${todo.length}`);
const sleep = ms => new Promise(r => setTimeout(r, ms));
for (let i = 0; i < todo.length; i += 100) {
  const chunk = todo.slice(i, i + 100);
  const lat = chunk.map(k => (+k.split(',')[0] * CELL).toFixed(5)).join(',');
  const lon = chunk.map(k => (+k.split(',')[1] * CELL).toFixed(5)).join(',');
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await fetch(`https://api.open-meteo.com/v1/elevation?latitude=${lat}&longitude=${lon}`);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      chunk.forEach((k, idx) => { cache[k] = Math.round(j.elevation[idx]); }); fs.writeFileSync(ELEV_CACHE, JSON.stringify(cache));
      break;
    } catch (err) {
      if (attempt > 8) { fs.writeFileSync(ELEV_CACHE, JSON.stringify(cache)); throw err; }
      console.warn('retry', err.message); await sleep(15000 * (attempt + 1));
    }
  }
  if ((i / 100) % 10 === 9) { fs.writeFileSync(ELEV_CACHE, JSON.stringify(cache)); process.stdout.write(`${i + 100}/${todo.length}\n`); }
  await sleep(1500);
}
fs.writeFileSync(ELEV_CACHE, JSON.stringify(cache));
const elev = [...cells.keys()].map(k => { const [a, b] = k.split(',').map(Number); return [a, b, cache[k]]; })
  .sort((x, y) => x[0] - y[0] || x[1] - y[1]);
// delta-encode rows
const elevFlat = []; let pa = 0, pb = 0;
for (const [a, b, h] of elev) { elevFlat.push(a - pa, b - pb, h); pa = a; pb = b; }

// ---------------------------------------------------------------- timetable
const stationByName = new Map();
for (const s of stations) for (const a of s.aliases) stationByName.set(a, s.id);
const hhmm = t => { const m = /^\s*(\d{1,2}):(\d{2})/.exec(t || ''); return m ? +m[1] * 60 + +m[2] : null; };
const trains = new Map(); let date = null; const unknownNames = new Set();
for (const f of fs.readdirSync(ROOT).filter(f => /^rail_trips_.*\.json$/.test(f))) {
  const d = JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8'));
  date = date || d.meta?.date;
  for (const trip of d.trips) {
    let prev = null, add = 0, cur = null, pending = [];
    for (const r of trip.stops || []) {
      let m = hhmm(r.time); if (m == null) continue;
      if (prev != null && m + add < prev - 1) add += 1440;
      m += add; prev = m;
      const sid = stationByName.get(normName(r.station));
      if (sid == null) { unknownNames.add(r.station); continue; }
      const num = (r.train || '').trim();
      if (!num) { pending.push([sid, m]); continue; }
      if (num !== cur) {
        cur = num;
        if (!trains.has(num)) trains.set(num, { n: num, towards: (r.towards || '').replace(/^ל/, ''), stops: new Map() });
        for (const [ps, pm] of pending) trains.get(num).stops.set(ps, pm); pending = [];
      }
      const st = trains.get(num).stops; if (!st.has(sid)) st.set(sid, m);
    }
    if (pending.length && cur) for (const [ps, pm] of pending) trains.get(cur).stops.set(ps, pm);
  }
}
if (unknownNames.size) console.warn('Timetable stations not in the station list:', [...unknownNames].join(', '));
const ttOut = [...trains.values()].map(t => ({ n: t.n, to: t.towards, s: [...t.stops].sort((a, b) => a[1] - b[1]) }))
  .filter(t => t.s.length >= 2).sort((a, b) => a.s[0][1] - b.s[0][1]);

// ---------------------------------------------------------------- write
const network = {
  source: 'Track geometry © OpenStreetMap contributors (ODbL). Elevation: Copernicus DEM via Open-Meteo.',
  built: new Date().toISOString().slice(0, 10),
  verts: verts.map(n => ll.get(n).map(x => +x.toFixed(5))),
  edges: outEdges,
  stations: stations.filter(s => s.node).map(s => ({ id: s.id, en: s.en, he: s.he, lat: +s.lat.toFixed(5), lon: +s.lon.toFixed(5), v: vIndex.get(s.node) })),
  elevCell: CELL,
  elev: elevFlat,
};
fs.writeFileSync(path.join(OUT, 'network.json'), JSON.stringify(network));
fs.writeFileSync(path.join(OUT, 'timetable.json'), JSON.stringify({ date, note: 'Scraped from rail.co.il with rail_trips_scraper.js', trains: ttOut }));
console.log(`stations ${network.stations.length}, verts ${verts.length}, edges ${outEdges.length}, track ${totalKm.toFixed(0)} km, trains ${ttOut.length}`);
console.log('network.json', (fs.statSync(path.join(OUT, 'network.json')).size / 1024).toFixed(0), 'KB');
