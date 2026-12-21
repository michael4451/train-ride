/* Train Ride – offline train-trip progress tracker.
 * Everything runs on the phone: track geometry, stations, elevation and timetable ship in
 * data/*.json, and position comes from the phone's GPS (works without mobile data). */
'use strict';

const KX = 111.32 * Math.cos(31.6 * Math.PI / 180);   // km per degree longitude (Israel)
const KY = 110.57;                                    // km per degree latitude
const $ = id => document.getElementById(id);
const LS_TRIP = 'trainride.trip.v1';
const LS_FAVS = 'trainride.favs.v1';
const LS_LAST = 'trainride.last.v1';

let NET, TT;               // network + timetable
let ROUTE = null;          // built route for the current selection / ride
let RIDE = null;           // live ride state

// ------------------------------------------------------------------ helpers
const fmtHM = min => { min = ((Math.round(min) % 1440) + 1440) % 1440; return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`; };
const parseHM = s => { const m = /^(\d{1,2}):(\d{2})/.exec(s || ''); return m ? +m[1] * 60 + +m[2] : null; };
const minOfDay = ms => { const d = new Date(ms); return d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60 + d.getMilliseconds() / 60000; };
const dayStart = ms => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
const fmtKm = k => k < 10 ? k.toFixed(1) : k.toFixed(0);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const distKm = (a, b) => Math.hypot((b[1] - a[1]) * KX, (b[0] - a[0]) * KY);
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

// clock: real time, or simulated time in demo mode
const clock = {
  demo: false, rate: 1, simBase: 0, realBase: 0,
  now() { return this.demo ? this.simBase + (performance.now() - this.realBase) * this.rate : Date.now(); },
  setRate(r) { const n = this.now(); this.simBase = n; this.realBase = performance.now(); this.rate = r; },
};

// ------------------------------------------------------------------ data
function decodeNetwork(raw) {
  const verts = raw.verts;
  const edges = raw.edges.map(([a, b, len, flat]) => {
    const pts = []; let la = 0, lo = 0;
    for (let i = 0; i < flat.length; i += 2) { la += flat[i]; lo += flat[i + 1]; pts.push([la / 1e5, lo / 1e5]); }
    return { a, b, len, pts };
  });
  const adj = verts.map(() => []);
  edges.forEach((e, i) => { adj[e.a].push([e.b, i, e.len]); adj[e.b].push([e.a, i, e.len]); });
  const elev = new Map(); let ea = 0, eb = 0;
  for (let i = 0; i < raw.elev.length; i += 3) { ea += raw.elev[i]; eb += raw.elev[i + 1]; elev.set(ea * 100000 + eb, raw.elev[i + 2]); }
  const stations = raw.stations.slice().sort((x, y) => x.en.localeCompare(y.en));
  const byId = new Map(stations.map(s => [s.id, s]));
  return { verts, edges, adj, elev, cell: raw.elevCell, stations, byId };
}

function elevationAt(lat, lon) {
  const a = Math.round(lat / NET.cell), b = Math.round(lon / NET.cell);
  for (let r = 0; r <= 3; r++)
    for (let da = -r; da <= r; da++) for (let db = -r; db <= r; db++) {
      if (Math.max(Math.abs(da), Math.abs(db)) !== r) continue;
      const h = NET.elev.get((a + da) * 100000 + (b + db));
      if (h !== undefined) return h;
    }
  return null;
}

// A* over junction graph
function shortestPath(fromV, toV) {
  if (fromV === toV) return [];
  const goal = NET.verts[toV];
  const h = v => distKm(NET.verts[v], goal);
  const g = new Float64Array(NET.verts.length).fill(Infinity);
  const prev = new Int32Array(NET.verts.length).fill(-1), prevE = new Int32Array(NET.verts.length).fill(-1);
  const heap = [[h(fromV), fromV]]; g[fromV] = 0;
  const push = it => { heap.push(it); let i = heap.length - 1; while (i) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
  const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return top; };
  while (heap.length) {
    const [, u] = pop();
    if (u === toV) break;
    for (const [v, ei, w] of NET.adj[u]) {
      const nd = g[u] + w;
      if (nd < g[v]) { g[v] = nd; prev[v] = u; prevE[v] = ei; push([nd + h(v), v]); }
    }
  }
  if (!isFinite(g[toV])) return null;
  const out = []; let v = toV;
  while (v !== fromV) { out.push([prevE[v], prev[v]]); v = prev[v]; }
  return out.reverse();       // [edgeIndex, fromVertex]
}

/** Build a route through the given station ids (in order). schedule: Map sid -> minutes (optional) */
function buildRoute(sids, schedule) {
  const pts = [];
  for (let i = 1; i < sids.length; i++) {
    const A = NET.byId.get(sids[i - 1]), B = NET.byId.get(sids[i]);
    const p = shortestPath(A.v, B.v);
    if (!p) return null;
    for (const [ei, fromV] of p) {
      const e = NET.edges[ei];
      const seg = e.a === fromV ? e.pts : e.pts.slice().reverse();
      for (const q of seg) { const last = pts[pts.length - 1]; if (!last || last[0] !== q[0] || last[1] !== q[1]) pts.push(q); }
    }
  }
  if (pts.length < 2) return null;
  const X = pts.map(p => p[1] * KX), Y = pts.map(p => p[0] * KY);
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(X[i] - X[i - 1], Y[i] - Y[i - 1]));
  const total = cum[cum.length - 1];
  const route = { sids, pts, X, Y, cum, total };

  // stations along the line
  const list = [];
  for (const s of NET.stations) {
    const pr = projectOnRoute(route, s.lat, s.lon, 0, total);
    if (pr.dist < 0.25) list.push({ sid: s.id, en: s.en, he: s.he, km: pr.km });
  }
  list.sort((a, b) => a.km - b.km);
  // endpoints pinned to the ends; drop duplicates of the same station
  const uniq = []; const seen = new Set();
  for (const s of list) { if (!seen.has(s.sid)) { seen.add(s.sid); uniq.push(s); } }
  for (const s of uniq) { if (s.sid === sids[0]) s.km = 0; if (s.sid === sids[sids.length - 1]) s.km = total; }
  route.stations = uniq.filter(s => !(s.sid !== sids[0] && s.km < 0.3) && !(s.sid !== sids[sids.length - 1] && s.km > total - 0.3))
    .sort((a, b) => a.km - b.km);
  const stopSet = new Set(sids);
  for (const s of route.stations) {
    s.sched = schedule ? schedule.get(s.sid) ?? null : null;
    s.stop = schedule ? schedule.has(s.sid) : stopSet.has(s.sid);
  }

  // elevation profile every 200 m, lightly smoothed
  const step = 0.2, prof = [];
  for (let k = 0; k <= total + 1e-9; k += step) { const [la, lo] = pointAt(route, Math.min(k, total)); prof.push(elevationAt(la, lo)); }
  for (let i = 0; i < prof.length; i++) if (prof[i] == null) prof[i] = prof[i - 1] ?? prof.find(x => x != null) ?? 0;
  route.elevStep = step;
  route.elev = prof.map((_, i) => { let s = 0, n = 0; for (let j = i - 2; j <= i + 2; j++) if (prof[j] != null) { s += prof[j]; n++; } return s / n; });
  return route;
}

function segIndexAt(route, km) {
  let lo = 0, hi = route.cum.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (route.cum[m] <= km) lo = m; else hi = m; }
  return lo;
}
function pointAt(route, km) {
  const i = segIndexAt(route, km), L = route.cum[i + 1] - route.cum[i];
  const f = L ? (km - route.cum[i]) / L : 0;
  const a = route.pts[i], b = route.pts[i + 1] || a;
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
}
function bearingAt(route, km) {
  const a = pointAt(route, Math.max(0, km - 0.3)), b = pointAt(route, Math.min(route.total, km + 0.3));
  return (Math.atan2((b[1] - a[1]) * KX, (b[0] - a[0]) * KY) * 180 / Math.PI + 360) % 360;
}
function elevAtKm(route, km) {
  const i = Math.min(route.elev.length - 1, Math.max(0, Math.round(km / route.elevStep)));
  return route.elev[i];
}
/** nearest point of the route to (lat, lon) between kmFrom and kmTo */
function projectOnRoute(route, lat, lon, kmFrom, kmTo) {
  const px = lon * KX, py = lat * KY;
  const i0 = segIndexAt(route, Math.max(0, kmFrom)), i1 = Math.min(route.pts.length - 2, segIndexAt(route, Math.min(route.total, kmTo)));
  let best = { dist: Infinity, km: 0 };
  for (let i = i0; i <= i1; i++) {
    const ax = route.X[i], ay = route.Y[i], dx = route.X[i + 1] - ax, dy = route.Y[i + 1] - ay;
    const L2 = dx * dx + dy * dy;
    let t = L2 ? ((px - ax) * dx + (py - ay) * dy) / L2 : 0; t = Math.max(0, Math.min(1, t));
    const d = Math.hypot(px - ax - t * dx, py - ay - t * dy);
    if (d < best.dist) best = { dist: d, km: route.cum[i] + t * Math.sqrt(L2) };
  }
  return best;
}

// ------------------------------------------------------------------ timetable
function trainsBetween(fromId, toId) {
  const out = [];
  for (const t of TT.trains) {
    const i = t.s.findIndex(x => x[0] === fromId), j = t.s.findIndex(x => x[0] === toId);
    if (i >= 0 && j > i) out.push({ train: t, dep: t.s[i][1], arr: t.s[j][1], stops: t.s.slice(i, j + 1) });
  }
  return out.sort((a, b) => a.dep - b.dep);
}

// ------------------------------------------------------------------ setup screen
const sel = { from: null, to: null, via: null, trainNo: null, dep: null, arr: null };

function fillStationSelect(el, withNone) {
  el.innerHTML = (withNone ? '<option value="">— none —</option>' : '') +
    NET.stations.map(s => `<option value="${s.id}">${esc(s.en)} · ${esc(s.he)}</option>`).join('');
}

function initSetup() {
  fillStationSelect($('fromSel')); fillStationSelect($('toSel')); fillStationSelect($('viaSel'), true);
  const last = JSON.parse(localStorage.getItem(LS_LAST) || 'null');
  const find = en => NET.stations.find(s => s.en === en)?.id;
  sel.from = last?.from ?? find('Netivot') ?? NET.stations[0].id;
  sel.to = last?.to ?? find('Tel Aviv HaShalom') ?? NET.stations[1].id;
  $('fromSel').value = sel.from; $('toSel').value = sel.to;
  $('fromSel').onchange = () => { sel.from = +$('fromSel').value; sel.trainNo = null; refreshSetup(true); };
  $('toSel').onchange = () => { sel.to = +$('toSel').value; sel.trainNo = null; refreshSetup(true); };
  $('viaSel').onchange = () => { sel.via = $('viaSel').value === '' ? null : +$('viaSel').value; refreshSetup(false); };
  $('swapBtn').onclick = () => { [sel.from, sel.to] = [sel.to, sel.from]; $('fromSel').value = sel.from; $('toSel').value = sel.to; sel.trainNo = null; refreshSetup(true); };
  $('depIn').onchange = () => { sel.dep = parseHM($('depIn').value); sel.trainNo = null; markTrains(); refreshSummary(); };
  $('arrIn').onchange = () => { sel.arr = parseHM($('arrIn').value); sel.trainNo = null; markTrains(); refreshSummary(); };
  $('startBtn').onclick = () => startRide(false);
  $('demoBtn').onclick = () => startRide(true);
  $('favBtn').onclick = saveFav;
  renderFavs();
  refreshSetup(true);
}

function currentTrains() { return trainsBetween(sel.from, sel.to); }

function refreshSetup(pickTrain) {
  const trains = currentTrains();
  const box = $('trainList');
  if (sel.from === sel.to) { box.innerHTML = '<p class="hint">Pick two different stations.</p>'; ROUTE = null; refreshSummary(); return; }
  const nowM = minOfDay(Date.now());
  if (pickTrain) {
    const next = trains.find(t => t.dep >= nowM - 2) || trains[0];
    if (next) { sel.trainNo = next.train.n; sel.dep = next.dep; sel.arr = next.arr; }
    else { sel.trainNo = null; sel.dep = sel.arr = null; }
  }
  box.innerHTML = trains.length ? trains.map(t => {
    const dur = t.arr - t.dep;
    return `<button type="button" class="train${t.dep < nowM - 2 ? ' past' : ''}" data-n="${t.train.n}">
      <span><span class="t">${fmtHM(t.dep)} → ${fmtHM(t.arr)}</span><br><span class="m">train ${esc(t.train.n)} · ${dur} min · ${t.stops.length - 2} stops between</span></span>
      <span class="m">${esc(t.train.to)}</span></button>`;
  }).join('') : '';
  box.querySelectorAll('.train').forEach(b => b.onclick = () => {
    const t = trains.find(x => x.train.n === b.dataset.n);
    sel.trainNo = t.train.n; sel.dep = t.dep; sel.arr = t.arr; markTrains(); rebuildRoute(); refreshSummary();
  });
  $('ttNote').textContent = trains.length
    ? `Timetable from ${TT.date} (scraped from rail.co.il). Pick a train, or type the times yourself.`
    : 'No direct train for this pair in the saved timetable — type the departure and arrival times (optional).';
  markTrains();
  const tr = trains.find(t => t.train.n === sel.trainNo);
  if (trains.length) $('trainList').querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
  if (!tr && pickTrain) { sel.trainNo = null; }
  rebuildRoute();
  refreshSummary();
}

function markTrains() {
  $('trainList').querySelectorAll('.train').forEach(b => b.classList.toggle('sel', b.dataset.n === sel.trainNo));
  $('depIn').value = sel.dep != null ? fmtHM(sel.dep) : '';
  $('arrIn').value = sel.arr != null ? fmtHM(sel.arr) : '';
}

function selectedTrain() { return currentTrains().find(t => t.train.n === sel.trainNo) || null; }

function rebuildRoute() {
  const t = selectedTrain();
  let sids, schedule = null;
  if (t) { sids = t.stops.map(s => s[0]); schedule = new Map(t.stops.map(s => [s[0], s[1]])); }
  else sids = sel.via != null && sel.via !== sel.from && sel.via !== sel.to ? [sel.from, sel.via, sel.to] : [sel.from, sel.to];
  ROUTE = sel.from === sel.to ? null : buildRoute(sids, schedule);
}

function refreshSummary() {
  renderConnSetup();
  const el = $('routeSummary');
  $('startBtn').disabled = $('demoBtn').disabled = !ROUTE;
  if (!ROUTE) { el.innerHTML = sel.from === sel.to ? '' : 'No track connection found between these stations.'; return; }
  const lo = Math.min(...ROUTE.elev), hi = Math.max(...ROUTE.elev);
  const stops = ROUTE.stations.filter(s => s.stop).length;
  const dur = sel.dep != null && sel.arr != null ? ((sel.arr - sel.dep + 1440) % 1440) : null;
  el.innerHTML = `<b>${fmtKm(ROUTE.total)} km</b> of track · <b>${ROUTE.stations.length}</b> stations on the way` +
    (selectedTrain() ? ` (<b>${stops}</b> stops)` : '') +
    `<br>Elevation ${Math.round(lo)}–${Math.round(hi)} m` +
    (dur ? ` · ${dur} min · average <b>${Math.round(ROUTE.total / dur * 60)} km/h</b>` : '');
}

// favourites
function favs() { return JSON.parse(localStorage.getItem(LS_FAVS) || '[]'); }
function saveFav() {
  const list = favs();
  const f = { from: sel.from, to: sel.to, via: sel.via, trainNo: sel.trainNo, dep: sel.dep, arr: sel.arr };
  if (!list.some(x => JSON.stringify(x) === JSON.stringify(f))) list.unshift(f);
  localStorage.setItem(LS_FAVS, JSON.stringify(list.slice(0, 12)));
  renderFavs();
}
function renderFavs() {
  const list = favs();
  $('favSection').hidden = !list.length;
  $('favList').innerHTML = list.map((f, i) => {
    const a = NET.byId.get(f.from)?.en, b = NET.byId.get(f.to)?.en;
    const t = f.dep != null ? `${fmtHM(f.dep)}${f.arr != null ? '–' + fmtHM(f.arr) : ''}` : '';
    return `<div class="fav"><button type="button" data-i="${i}">${esc(a)} → ${esc(b)} <span class="m">${t}</span></button><button type="button" data-del="${i}" aria-label="Remove">✕</button></div>`;
  }).join('');
  $('favList').querySelectorAll('[data-i]').forEach(b => b.onclick = () => {
    const f = favs()[+b.dataset.i];
    Object.assign(sel, f); $('fromSel').value = f.from; $('toSel').value = f.to; $('viaSel').value = f.via ?? '';
    refreshSetup(false);
    if (f.trainNo && !selectedTrain()) sel.trainNo = null;
    markTrains(); rebuildRoute(); refreshSummary();
  });
  $('favList').querySelectorAll('[data-del]').forEach(b => b.onclick = () => {
    const l = favs(); l.splice(+b.dataset.del, 1); localStorage.setItem(LS_FAVS, JSON.stringify(l)); renderFavs();
  });
}

// ------------------------------------------------------------------ ride
function startRide(demo, restore) {
  if (!ROUTE) return;
  localStorage.setItem(LS_LAST, JSON.stringify({ from: sel.from, to: sel.to }));
  const t = selectedTrain();
  const now = Date.now();
  // the scheduled departure belongs to today (or yesterday if we are already past midnight on a late train)
  let base = dayStart(now);
  if (sel.dep != null && minOfDay(now) + 180 < sel.dep && sel.dep > 1200) base -= 86400000;
  RIDE = restore || {
    sel: { ...sel }, demo, startedAt: now, dayBase: base,
    km: null, goodKm: null, goodAt: null, roughAt: null, est: null, fix: null, speed: 0, maxSpeed: 0, movingKmStart: null, movingAt: null,
    climb: 0, descent: 0, elevRef: null, passed: {}, speedLog: [], track: [], estimated: false,
  };
  if (restore && RIDE.goodAt === undefined && RIDE.km != null) { RIDE.goodKm = RIDE.km; RIDE.goodAt = RIDE.lastFixAt; }
  RIDE.depMs = sel.dep != null ? RIDE.dayBase + sel.dep * 60000 : null;
  RIDE.arrMs = sel.arr != null ? RIDE.dayBase + (sel.arr < (sel.dep ?? 0) ? sel.arr + 1440 : sel.arr) * 60000 : null;
  if (!restore) {
    RIDE.trainNo = t?.train.n ?? null;
    // the ride keeps its own copy of the route, so an update with a new timetable cannot change it
    RIDE.sids = ROUTE.sids;
    RIDE.sched = t ? t.stops.map(s => [s[0], s[1]]) : null;
  }
  clock.demo = demo; clock.rate = 10;
  if (demo) { clock.simBase = (RIDE.depMs ?? Date.now()) - 60000; clock.realBase = performance.now(); }

  $('setup').hidden = true; $('ride').hidden = false; window.scrollTo(0, 0);
  const A = NET.byId.get(sel.from), B = NET.byId.get(sel.to);
  $('rideTitle').textContent = `${A.en} → ${B.en}`;
  $('rideSub').textContent = [RIDE.trainNo ? `Train ${RIDE.trainNo}` : null,
    sel.dep != null ? `${fmtHM(sel.dep)}${sel.arr != null ? ' → ' + fmtHM(sel.arr) : ''}` : null,
    `${fmtKm(ROUTE.total)} km`].filter(Boolean).join(' · ');
  $('crowTo').textContent = B.en;
  $('demoPill').hidden = $('demoCtl').hidden = !demo;
  $('demoPill').textContent = 'DEMO';
  drawStaticCharts();
  renderStations(true);
  if (demo) startDemo(); else startGps();
  requestWake();
  tick();
  clearInterval(RIDE.timer); RIDE.timer = setInterval(tick, 1000);
}

function endRide() {
  stopGps(); stopDemo(); clearInterval(RIDE?.timer);
  if (RIDE && !RIDE.demo) { saveConn(RIDE.conn); keepLastRide(RIDE, ROUTE, true); }
  RIDE = null; clock.demo = false; localStorage.removeItem(LS_TRIP);
  releaseWake();
  $('ride').hidden = true; $('setup').hidden = false; window.scrollTo(0, 0);
  refreshSetup(false);
}

function persist() {
  if (!RIDE || RIDE.demo) return;
  const { timer, ...rest } = RIDE;
  localStorage.setItem(LS_TRIP, JSON.stringify({ ...rest, savedAt: Date.now() }));
}

window.addEventListener('pagehide', persist);

// --------------------------- position handling
const GOOD_ACC = 250;          // metres: a fix this good places the train directly
const ROUGH_ACC = 6000;        // metres: a worse fix (cell towers, Wi-Fi) only says roughly where we are
const onNow = t => RIDE.goodAt != null && t - RIDE.goodAt < 6000 + (clock.demo ? clock.rate * 1000 : 0);

function onFix(lat, lon, accuracy, gpsSpeed, t) {
  if (!RIDE) return;
  RIDE.fix = { lat, lon, accuracy, t };
  if (accuracy > GOOD_ACC) { if (accuracy <= ROUGH_ACC) onRoughFix(lat, lon, accuracy, t); updateGpsPill(); return; }
  if (RIDE.goodAt != null && t < RIDE.goodAt) return;       // late, out-of-order fix
  const prevKm = RIDE.goodKm, prevT = RIDE.goodAt;
  let pr;
  if (prevKm == null) pr = projectOnRoute(ROUTE, lat, lon, 0, ROUTE.total);
  else {
    const dt = Math.max(1, (t - prevT) / 1000);
    pr = projectOnRoute(ROUTE, lat, lon, prevKm - 1.5, prevKm + Math.max(3, 0.075 * dt));   // 270 km/h ceiling
    if (pr.dist > 0.5) { const g = projectOnRoute(ROUTE, lat, lon, 0, ROUTE.total); if (g.dist < pr.dist - 0.3) pr = g; }
  }
  RIDE.offRoute = pr.dist > Math.max(0.6, accuracy / 1000 * 2) ? pr.dist : 0;
  if (RIDE.offRoute) { updateGpsPill(); return; }

  let km = pr.km;
  if (prevKm != null && km < prevKm && km > prevKm - Math.max(0.08, accuracy / 1000)) km = prevKm;    // GPS jitter, never go backwards a little
  // speed: GPS Doppler speed when available, else distance along the track over a baseline that is
  // long enough for this accuracy (two ±100 m fixes one second apart say nothing about speed)
  const doppler = gpsSpeed != null && !isNaN(gpsSpeed) && gpsSpeed >= 0;
  let v = null;
  if (doppler) v = gpsSpeed * 3.6;
  else {
    const a = RIDE.vRef;
    if (!a || t - a[1] > 120000) RIDE.vRef = [km, t];
    else if (t - a[1] >= Math.min(60, Math.max(3, accuracy / 3)) * 1000) {
      v = Math.max(0, (km - a[0]) / ((t - a[1]) / 3600000)); RIDE.vRef = [km, t];
    }
  }
  if (v != null && v <= 330) {
    RIDE.speed = RIDE.speed ? RIDE.speed * 0.4 + v * 0.6 : v;
    if (RIDE.speed > RIDE.maxSpeed && (doppler || accuracy < 60)) RIDE.maxSpeed = RIDE.speed;
  }
  RIDE.km = RIDE.goodKm = km; RIDE.goodAt = t; RIDE.estimated = false; RIDE.est = null;
  afterMove(t, prevT == null || t - prevT > 60000);
}

/** A rough fix never moves the marker by itself. It gives a stretch of track we must be on; the
 *  estimate stays as it is inside that stretch and is pulled to its edge when it is outside. */
function onRoughFix(lat, lon, accuracy, t) {
  if (RIDE.goodAt != null && t - RIDE.goodAt < 20000) return;
  const R = accuracy / 1000, pr = projectOnRoute(ROUTE, lat, lon, 0, ROUTE.total);
  if (pr.dist > R * 1.5) { if (RIDE.km == null) RIDE.offRoute = pr.dist; return; }
  RIDE.offRoute = 0;
  const half = Math.sqrt(Math.max(R * R - pr.dist * pr.dist, 0.09 * R * R));
  const lo = Math.max(0, pr.km - half), hi = Math.min(ROUTE.total, pr.km + half);
  if (RIDE.goodKm == null && !RIDE.est) RIDE.est = { km: kmAtSched(t) ?? pr.km, t };
  RIDE.roughAt = t;
  advanceEstimate(t);
  const e = RIDE.est, km = Math.max(RIDE.goodKm ?? 0, Math.min(hi, Math.max(lo, e.km)));
  if (km !== e.km) { e.km = km; e.arr = e.left = null; e.moved = true; }
  applyEstimate(t);
}

/** Moves the estimate forward to time t: last measured speed for the first minute, then the
 *  timetable's pace, waiting at every stop until its scheduled time. */
function advanceEstimate(t) {
  if (!RIDE.est) RIDE.est = { km: RIDE.goodKm, t: RIDE.goodAt };
  const e = RIDE.est, stops = ROUTE.stations.filter(s => s.stop);
  const hasSched = stops.some(s => s.sched != null);
  const known = Math.max(RIDE.goodAt ?? 0, RIDE.roughAt ?? 0);
  const until = Math.min(t, known + (hasSched ? 45 : 10) * 60000);     // give up after a long silence
  e.stale = t > until;
  while (e.t < until) {
    const h = Math.min(5000, until - e.t);
    e.t += h; e.v = 0;
    const fresh = RIDE.goodAt != null && e.t - RIDE.goodAt < 60000 && !e.moved && RIDE.speed >= 10;
    const at = stops.find(s => Math.abs(s.km - e.km) <= 0.3 && s.sid !== e.left);
    if (at) {
      if (at.sid === RIDE.sel.to) { if (at.km - e.km < 0.05) continue; }      // arrived
      else if (fresh && RIDE.speed >= 20 && !e.arr && e.km > at.km) e.left = at.sid;         // already pulling out
      else if (e.km >= at.km - 0.05 || !fresh) {
        if (e.arr == null) { const p = RIDE.passed[at.sid]; e.arr = p && !p.est && !p.unknown ? p.at : e.t; }
        const sched = at.sched != null ? RIDE.dayBase + at.sched * 60000 : null;
        if (sched == null && RIDE.speed < 10) continue;
        if (e.t < Math.max(e.arr + 45000, sched ?? 0)) continue;
        e.left = at.sid; e.arr = null; e.moved = true;
      }
    }
    const next = stops.find(s => s.km > e.km + 0.05 && s.sid !== e.left);
    if (!next) continue;
    const prev = [...stops].reverse().find(s => s.km < next.km);
    let v = RIDE.speed >= 10 ? RIDE.speed : 0;
    if (!fresh && next.sched != null && prev?.sched != null)
      v = Math.min(160, Math.max(20, (next.km - prev.km) / (Math.max(1, next.sched - prev.sched - 0.75) / 60)));
    e.v = v; e.km += v * h / 3600000;
    if (e.km >= next.km) { e.km = next.km; e.arr = e.t; }
  }
}
function applyEstimate(t) { RIDE.km = RIDE.est.km; RIDE.estimated = true; afterMove(t); }

/** keeps the marker moving when GPS is weak or gone */
function deadReckon(t) {
  if (onNow(t) || (RIDE.goodKm == null && !RIDE.est)) return;
  advanceEstimate(t);
  applyEstimate(t);
}

/** where the timetable says the train is at time t */
function kmAtSched(t) {
  const p = ROUTE.stations.filter(s => s.sched != null).map(s => [s.km, RIDE.dayBase + s.sched * 60000]);
  if (p.length < 2) return null;
  if (t <= p[0][1]) return p[0][0];
  for (let i = 1; i < p.length; i++) if (t <= p[i][1]) return p[i - 1][0] + (p[i][0] - p[i - 1][0]) * (t - p[i - 1][1]) / Math.max(1, p[i][1] - p[i - 1][1]);
  return p[p.length - 1][0];
}

/** gap: we did not see the train between the previous good fix and this one */
function afterMove(t, gap) {
  const km = RIDE.km;
  // moving-average start point (first time we really move)
  if (RIDE.movingAt == null && RIDE.speed > 8) { RIDE.movingAt = t; RIDE.movingKmStart = km; }
  // climb / descent from the elevation profile
  if (RIDE.elevRef == null) RIDE.elevRef = elevAtKm(ROUTE, km);
  { const h = elevAtKm(ROUTE, km), d = h - RIDE.elevRef;    // 4 m hysteresis hides DEM noise
    if (d >= 4) { RIDE.climb += d; RIDE.elevRef = h; } else if (d <= -4) { RIDE.descent -= d; RIDE.elevRef = h; } }
  // stations reached
  for (const s of ROUTE.stations) {
    let p = RIDE.passed[s.sid];
    if (p?.est && km < s.km - 0.15) { delete RIDE.passed[s.sid]; p = null; }       // the estimate ran ahead
    if (!p && km >= s.km - 0.15) {
      const seen = !RIDE.estimated && !(gap && km > s.km + 0.3);
      RIDE.passed[s.sid] = { at: t, dep: null, stopped: false, est: RIDE.estimated, unknown: !seen && !RIDE.estimated };
      // first position of the ride is already past this station: we have no idea when that was
      if (RIDE.speedLog.length === 0 && km > s.km + 0.3) Object.assign(RIDE.passed[s.sid], { est: RIDE.estimated, unknown: true });
    }
    if (p && !p.dep && Math.abs(km - s.km) < 0.5 && RIDE.speed < 5) p.stopped = true;
    if (p && !p.dep && km > s.km + 0.3) p.dep = t;
  }
  const last = RIDE.speedLog[RIDE.speedLog.length - 1];
  if (!RIDE.estimated && (!last || km - last[0] >= 0.25 || t - last[2] > 30000)) RIDE.speedLog.push([+km.toFixed(3), Math.round(RIDE.speed), t]);
  const seen = RIDE.track[RIDE.track.length - 1];
  if (!RIDE.estimated && (!seen || t - seen[1] >= 5000)) RIDE.track.push([+km.toFixed(3), t, Math.round(RIDE.speed), RIDE.fix ? Math.round(RIDE.fix.accuracy) : null]);
  if (RIDE.track.length > 4000) RIDE.track.splice(0, RIDE.track.length - 4000);
}

// scheduled time (ms) at a given km, interpolated between scheduled stops
function schedMsAtKm(km) {
  const pts = ROUTE.stations.filter(s => s.sched != null).map(s => [s.km, s.sched]);
  if (pts.length < 2) {
    if (RIDE.depMs == null || RIDE.arrMs == null) return null;
    return RIDE.depMs + (RIDE.arrMs - RIDE.depMs) * (km / ROUTE.total);
  }
  let i = pts.findIndex(p => p[0] >= km);
  if (i <= 0) i = i === 0 ? 1 : pts.length - 1;
  const [k0, m0] = pts[i - 1], [k1, m1] = pts[i];
  const f = k1 > k0 ? Math.min(1, Math.max(0, (km - k0) / (k1 - k0))) : 0;
  return RIDE.dayBase + (m0 + (m1 - m0) * f) * 60000;
}

// ------------------------------------------------------------------ rendering
function tick() {
  if (!RIDE) return;
  const now = clock.now();
  deadReckon(now);
  const km = RIDE.km ?? 0, total = ROUTE.total;
  const pct = Math.max(0, Math.min(100, km / total * 100));
  $('pctDist').textContent = pct < 10 ? pct.toFixed(1) : Math.floor(pct);
  $('kmDone').textContent = (RIDE.estimated ? '~' : '') + km.toFixed(1); $('kmTotal').textContent = total.toFixed(1);
  $('kmLeft').textContent = (total - km).toFixed(1);
  $('barDist').style.width = pct + '%';

  // time
  if (RIDE.depMs != null) {
    const el = (now - RIDE.depMs) / 60000;
    $('elapsed').textContent = el < 0 ? `departs in ${Math.ceil(-el)}` : Math.floor(el);
    if (RIDE.arrMs != null) {
      const tp = Math.max(0, Math.min(100, (now - RIDE.depMs) / (RIDE.arrMs - RIDE.depMs) * 100));
      $('pctTime').textContent = Math.floor(tp); $('barTime').style.width = tp + '%';
    } else $('pctTime').textContent = '–';
  } else { $('elapsed').textContent = Math.floor((now - RIDE.startedAt) / 60000); $('pctTime').textContent = '–'; }

  // delay & ETA
  let delayMin = null;
  const sAt = RIDE.km != null ? schedMsAtKm(km) : null;
  if (sAt != null && RIDE.km != null && (RIDE.speed > 3 || km > 0.3)) delayMin = (now - sAt) / 60000;
  if (sAt != null && RIDE.km != null && km < 0.3 && RIDE.speed < 3) delayMin = Math.max(0, (now - RIDE.depMs) / 60000);
  let etaMs = null;
  if (RIDE.arrMs != null) etaMs = RIDE.arrMs + Math.max(-3, delayMin ?? 0) * 60000;
  else if (RIDE.movingAt && RIDE.km > RIDE.movingKmStart + 1) {
    const avg = (RIDE.km - RIDE.movingKmStart) / ((now - RIDE.movingAt) / 3600000);
    etaMs = now + (total - km) / avg * 3600000;
  }
  if (RIDE.passed[RIDE.sel.to] && !RIDE.passed[RIDE.sel.to].est) etaMs = RIDE.passed[RIDE.sel.to].at;
  $('eta').textContent = etaMs ? fmtHM(minOfDay(etaMs)) : '–';
  $('minLeft').textContent = etaMs ? Math.max(0, Math.round((etaMs - now) / 60000)) : '–';
  const d = $('delay');
  if (delayMin == null) { d.textContent = ''; d.className = 'delay'; }
  else {
    const r = Math.round(delayMin);
    d.textContent = (RIDE.estimated ? '~ ' : '') + (r >= 1 ? `+${r} min late` : r <= -1 ? `${-r} min early` : 'on time');
    d.className = 'delay ' + (r >= 2 ? 'late' : r <= -1 ? 'early' : 'ontime');
  }

  // speed
  $('speed').textContent = RIDE.km == null ? '–' : RIDE.estimated ? (RIDE.est?.stale ? '–' : '~' + Math.round(RIDE.est?.v ?? 0)) : Math.round(RIDE.speed);
  $('maxSpeed').textContent = RIDE.maxSpeed ? Math.round(RIDE.maxSpeed) : '–';
  if (RIDE.movingAt && now > RIDE.movingAt + 30000) $('avgSpeed').textContent = Math.round((km - RIDE.movingKmStart) / ((now - RIDE.movingAt) / 3600000));
  else $('avgSpeed').textContent = '–';

  // next stop
  const next = ROUTE.stations.find(s => (s.stop || s.sid === RIDE.sel.to) && s.km > km + 0.1);
  if (next) {
    $('nextName').textContent = next.en;
    $('nextKm').textContent = `${(next.km - km).toFixed(1)} km`;
    let e = null;
    if (next.sched != null) e = RIDE.dayBase + next.sched * 60000 + Math.max(0, delayMin ?? 0) * 60000;
    else {
      const avg = RIDE.movingAt && now > RIDE.movingAt + 60000 ? (km - RIDE.movingKmStart) / ((now - RIDE.movingAt) / 3600000) : RIDE.speed;
      if (avg > 15) e = now + (next.km - km) / avg * 3600000;
    }
    $('nextEta').textContent = e ? `${fmtHM(minOfDay(e))} (${Math.max(0, Math.round((e - now) / 60000))} min)` : '–';
  } else { $('nextName').textContent = 'Arrived'; $('nextKm').textContent = '0 km'; $('nextEta').textContent = ''; }

  // stations count
  const passedN = ROUTE.stations.filter(s => RIDE.passed[s.sid]).length;
  $('stPassed').textContent = passedN; $('stTotal').textContent = ROUTE.stations.length;
  const stopsLeft = ROUTE.stations.filter(s => s.stop && !RIDE.passed[s.sid]).length;
  $('stopsLeft').textContent = `${stopsLeft} stop${stopsLeft === 1 ? '' : 's'} left`;

  // elevation
  $('elevNow').textContent = Math.round(elevAtKm(ROUTE, km));
  $('climb').textContent = Math.round(RIDE.climb); $('descent').textContent = Math.round(RIDE.descent);

  // crow-flies distance + heading
  const here = RIDE.fix && RIDE.fix.accuracy <= GOOD_ACC && !RIDE.estimated ? [RIDE.fix.lat, RIDE.fix.lon] : pointAt(ROUTE, km);
  const dest = NET.byId.get(RIDE.sel.to);
  $('crow').textContent = fmtKm(distKm(here, [dest.lat, dest.lon]));
  $('heading').textContent = COMPASS[Math.round(bearingAt(ROUTE, km) / 45) % 8];

  updateGpsPill();
  drawLive();
  drawConnLive();
  renderStations(false);
  if (Math.floor(now / 5000) !== RIDE._p) { RIDE._p = Math.floor(now / 5000); persist(); }
}

function updateGpsPill() {
  const p = $('gpsPill');
  if (!RIDE) return;
  if (RIDE.gpsError) { p.textContent = RIDE.gpsError; p.className = 'pill bad'; return; }
  const f = RIDE.fix;
  if (!f) { p.textContent = 'Waiting for GPS…'; p.className = 'pill warn'; return; }
  const age = Math.round((clock.now() - f.t) / 1000);
  if (RIDE.offRoute) { p.textContent = `Off the line (${RIDE.offRoute.toFixed(1)} km away)`; p.className = 'pill warn'; return; }
  if (RIDE.estimated || f.accuracy > GOOD_ACC) {
    const what = f.accuracy > GOOD_ACC && age < 30 ? `GPS weak ±${(f.accuracy / 1000).toFixed(1)} km` : `No GPS ${age < 90 ? age + 's' : Math.round(age / 60) + ' min'}`;
    p.textContent = what + (!RIDE.estimated ? '' : RIDE.est?.stale ? ' · old position' : ' · estimating'); p.className = 'pill warn'; return;
  }
  p.textContent = `GPS ±${Math.round(f.accuracy)} m${age > 3 ? ` · ${age}s ago` : ''}`;
  p.className = 'pill ' + (f.accuracy <= 50 && age < 15 ? 'ok' : 'warn');
}

// --------------------------- charts & map
let MAP = null;
function drawStaticCharts() {
  // progress-bar ticks
  $('barTicks').innerHTML = ROUTE.stations.slice(1, -1).map(s =>
    `<span class="tick${s.stop ? ' stop' : ''}" style="left:${s.km / ROUTE.total * 100}%"></span>`).join('');

  // elevation profile
  const W = 360, H = 140, pad = 6;
  const lo = Math.min(...ROUTE.elev), hi = Math.max(...ROUTE.elev);
  const span = Math.max(20, hi - lo), ylo = lo - span * 0.1, yhi = hi + span * 0.15;
  const ex = k => k / ROUTE.total * W, ey = h => H - pad - (h - ylo) / (yhi - ylo) * (H - 2 * pad);
  const pts = ROUTE.elev.map((h, i) => `${ex(i * ROUTE.elevStep).toFixed(1)},${ey(h).toFixed(1)}`).join(' ');
  $('elevChart').innerHTML = `
    <defs><clipPath id="doneClip"><rect id="elevDone" x="0" y="0" width="0" height="${H}"/></clipPath></defs>
    ${ROUTE.stations.map(s => `<line x1="${ex(s.km)}" x2="${ex(s.km)}" y1="0" y2="${H}" stroke="${s.stop ? '#30363d' : '#1d2127'}" stroke-width="1" vector-effect="non-scaling-stroke"/>`).join('')}
    <polygon points="0,${H} ${pts} ${W},${H}" fill="#1f6feb33"/>
    <polygon points="0,${H} ${pts} ${W},${H}" fill="#3fb95066" clip-path="url(#doneClip)"/>
    <polyline points="${pts}" fill="none" stroke="#58a6ff" stroke-width="2" vector-effect="non-scaling-stroke"/>
    <line id="elevCursor" x1="0" x2="0" y1="0" y2="${H}" stroke="#e6edf3" stroke-width="1.5" vector-effect="non-scaling-stroke"/>`;
  ROUTE._ex = ex; ROUTE._ey = ey;
  $('elevMin').textContent = `lowest ${Math.round(lo)} m`; $('elevMax').textContent = `highest ${Math.round(hi)} m`;

  // map (equirectangular, north up)
  const xs = ROUTE.X, ys = ROUTE.Y.map(y => -y);
  let x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const m = Math.max(x1 - x0, y1 - y0) * 0.08 + 1; x0 -= m; x1 += m; y0 -= m; y1 += m;
  const svg = $('map');
  svg.setAttribute('viewBox', `${x0} ${y0} ${x1 - x0} ${y1 - y0}`);
  const P = p => `${(p[1] * KX).toFixed(3)},${(-p[0] * KY).toFixed(3)}`;
  const inBox = e => e.pts.some(p => { const x = p[1] * KX, y = -p[0] * KY; return x > x0 && x < x1 && y > y0 && y < y1; });
  const net = NET.edges.filter(inBox).map(e => `<polyline points="${e.pts.map(P).join(' ')}"/>`).join('');
  const routePts = ROUTE.pts.map(P).join(' ');
  const unit = Math.max(x1 - x0, y1 - y0) / 300;     // ~1 screen px
  const others = NET.stations.filter(s => !ROUTE.stations.some(r => r.sid === s.id)).filter(s => { const x = s.lon * KX, y = -s.lat * KY; return x > x0 && x < x1 && y > y0 && y < y1; });
  svg.innerHTML = `
    <g fill="none" stroke="#30363d" stroke-width="${unit * 1.2}" stroke-linejoin="round">${net}</g>
    <polyline points="${routePts}" fill="none" stroke="#1f6feb" stroke-width="${unit * 3}" stroke-linejoin="round" stroke-linecap="round"/>
    <polyline id="mapDone" points="" fill="none" stroke="#3fb950" stroke-width="${unit * 4}" stroke-linejoin="round" stroke-linecap="round"/>
    ${others.map(s => `<circle cx="${s.lon * KX}" cy="${-s.lat * KY}" r="${unit * 1.5}" fill="#484f58"/>`).join('')}
    ${ROUTE.stations.map(s => { const [la, lo] = pointAt(ROUTE, s.km); return `<circle class="mst" data-sid="${s.sid}" cx="${lo * KX}" cy="${-la * KY}" r="${unit * (s.stop ? 3.2 : 2)}" fill="#0d1117" stroke="#e6edf3" stroke-width="${unit * 1.2}"/>`; }).join('')}
    ${mapLabels(unit)}
    <circle id="mapAcc" r="0" fill="#58a6ff22" stroke="#58a6ff55" stroke-width="${unit * 0.6}"/>
    <circle id="mapMe" r="${unit * 5.5}" fill="#3fb950" stroke="#fff" stroke-width="${unit * 1.8}"/>`;
  MAP = { unit };
}

function mapLabels(unit) {
  const ends = [ROUTE.stations[0], ROUTE.stations[ROUTE.stations.length - 1]];
  const order = [...ends, ...ROUTE.stations.filter(s => s.stop && !ends.includes(s)), ...ROUTE.stations.filter(s => !s.stop)];
  const placed = [];
  return order.map(s => {
    const [la, lo] = pointAt(ROUTE, s.km), x = lo * KX, y = -la * KY;
    if (placed.some(p => Math.abs(p[1] - y) < unit * 10 && Math.abs(p[0] - x) < unit * 60)) return '';
    placed.push([x, y]);
    const end = ends.includes(s);
    return `<text x="${x + unit * 6}" y="${y + unit * 3}" font-size="${unit * (end ? 10 : 9)}" fill="${end ? '#e6edf3' : '#8b949e'}" font-weight="${end ? 700 : 400}">${esc(s.en)}</text>`;
  }).join('');
}

function drawLive() {
  const km = RIDE.km ?? 0;
  const ex = ROUTE._ex(km);
  $('elevDone')?.setAttribute('width', ex);
  const c = $('elevCursor'); if (c) { c.setAttribute('x1', ex); c.setAttribute('x2', ex); }
  // map
  const i = segIndexAt(ROUTE, km);
  const [la, lo] = pointAt(ROUTE, km);
  const done = ROUTE.pts.slice(0, i + 1).concat([[la, lo]]);
  $('mapDone').setAttribute('points', done.map(p => `${(p[1] * KX).toFixed(3)},${(-p[0] * KY).toFixed(3)}`).join(' '));
  const me = $('mapMe'); me.setAttribute('cx', lo * KX); me.setAttribute('cy', -la * KY);
  me.setAttribute('fill', RIDE.km == null ? '#8b949e' : RIDE.estimated ? '#d29922' : '#3fb950');
  const acc = $('mapAcc');
  if (RIDE.fix && clock.now() - RIDE.fix.t < 30000 && RIDE.fix.accuracy <= ROUGH_ACC) { acc.setAttribute('cx', RIDE.fix.lon * KX); acc.setAttribute('cy', -RIDE.fix.lat * KY); acc.setAttribute('r', RIDE.fix.accuracy / 1000); }
  else acc.setAttribute('r', 0);
  document.querySelectorAll('#map .mst').forEach(c => { if (RIDE.passed[c.dataset.sid]) c.setAttribute('fill', '#3fb950'); });
  // speed chart
  const W = 360, H = 110, log = RIDE.speedLog;
  const vmax = Math.max(80, ...log.map(p => p[1])) * 1.1;
  const sx = k => k / ROUTE.total * W, sy = v => H - 4 - v / vmax * (H - 18);
  const grid = [50, 100, 150, 200].filter(v => v < vmax).map(v => `<line x1="0" x2="${W}" y1="${sy(v)}" y2="${sy(v)}" stroke="#21262d" vector-effect="non-scaling-stroke"/><text x="2" y="${sy(v) - 2}" font-size="9" fill="#6e7681">${v}</text>`).join('');
  const runs = [];                 // a stretch without GPS leaves a gap instead of an invented line
  log.forEach((p, i) => { if (!i || p[0] - log[i - 1][0] > 2.5) runs.push(''); runs[runs.length - 1] += `${sx(p[0]).toFixed(1)},${sy(p[1]).toFixed(1)} `; });
  $('speedChart').innerHTML = grid + ROUTE.stations.filter(s => s.stop).map(s => `<line x1="${sx(s.km)}" x2="${sx(s.km)}" y1="0" y2="${H}" stroke="#30363d" stroke-dasharray="2 3" vector-effect="non-scaling-stroke"/>`).join('') +
    (log.length > 1 ? runs.map(r => `<polyline points="${r}" fill="none" stroke="#3fb950" stroke-width="2" vector-effect="non-scaling-stroke"/>`).join('') : `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" font-size="11" fill="#6e7681">fills in as you ride</text>`);
}

function renderStations(full) {
  const ol = $('stationList');
  const km = RIDE.km ?? -1;
  const nextIdx = ROUTE.stations.findIndex(s => s.km > km + 0.1 && (s.stop || s.sid === RIDE.sel.to));
  const html = ROUTE.stations.map((s, i) => {
    const p = RIDE.passed[s.sid];
    const cls = [s.stop ? 'stop' : 'pass', p ? 'done' : '', i === nextIdx ? 'next' : ''].join(' ');
    let right = '';
    if (s.sched != null) right += fmtHM(s.sched);
    else if (!s.stop) right += '';
    if (p) {
      const act = minOfDay(p.at);
      let note = p.unknown ? 'passed' : `${s.stop || p.stopped ? '' : 'passed '}${p.est ? '~' : ''}${fmtHM(act)}`;
      if (s.sched != null && !p.est && !p.unknown) { const d = Math.round(act - s.sched); note += d >= 1 ? ` (+${d})` : d <= -1 ? ` (${d})` : ''; }
      right += `<small>${note}</small>`;
    } else if (!s.stop) right += `<small>${fmtKm(s.km)} km</small>`;
    return `<li class="${cls}"><span class="dot"></span><span>${esc(s.en)}<div class="st-he">${esc(s.he)}${s.stop ? '' : ' · no stop'}</div></span><span class="st-t">${right}</span></li>`;
  }).join('');
  if (full || ol._h !== html) { ol.innerHTML = html; ol._h = html; }
}

// ------------------------------------------------------------------ GPS
let watchId = null;
function startGps() {
  if (!('geolocation' in navigator)) { RIDE.gpsError = 'No GPS in this browser'; return; }
  watchId = navigator.geolocation.watchPosition(
    p => { RIDE && (RIDE.gpsError = null); onFix(p.coords.latitude, p.coords.longitude, p.coords.accuracy, p.coords.speed, p.timestamp || Date.now()); },
    e => { if (RIDE) RIDE.gpsError = e.code === 1 ? 'Location permission denied' : e.code === 3 ? null : 'GPS unavailable'; updateGpsPill(); },
    { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
}
function stopGps() { if (watchId != null) navigator.geolocation.clearWatch(watchId); watchId = null; }

// ------------------------------------------------------------------ demo (simulated ride)
let demoTimer = null;
function startDemo() {
  const hasSched = ROUTE.stations.some(x => x.sched != null);
  const st = ROUTE.stations.filter(s => s.stop || !hasSched);
  const stops = st.map(s => s.km), depAt = st.map(s => s.sched != null ? RIDE.dayBase + s.sched * 60000 : 0);
  if (stops[0] !== 0) { stops.unshift(0); depAt.unshift(0); }
  if (stops[stops.length - 1] !== ROUTE.total) { stops.push(ROUTE.total); depAt.push(0); }
  const VMAX = hasSched ? 125 / 3.6 : 140 / 3.6, ACC = 0.5, DEC = 0.6;   // m/s, m/s²
  const sim = { km: 0, v: 0, dwell: 50, holdUntil: depAt[0], target: 1, last: clock.now(), gapAt: ROUTE.total * 0.45 };
  demoTimer = setInterval(() => {
    const now = clock.now();
    let dt = (now - sim.last) / 1000; sim.last = now;
    while (dt > 0) {
      const h = Math.min(dt, 0.5); dt -= h;
      if (sim.dwell > 0 || now - dt < sim.holdUntil) { sim.dwell -= h; continue; }
      const goal = stops[sim.target]; if (goal == null) break;
      const rem = (goal - sim.km) * 1000;
      const brake = sim.v * sim.v / (2 * DEC);
      if (brake >= rem - 5) sim.v = Math.max(1.5, sim.v - DEC * h); else sim.v = Math.min(VMAX, sim.v + ACC * h);
      sim.km += sim.v * h / 1000;
      if (sim.km >= goal) { sim.km = goal; sim.v = 0; sim.holdUntil = depAt[sim.target] + 20000; sim.target++; sim.dwell = 45; }
    }
    // GPS outage for ~2 km to show dead-reckoning
    if (sim.km > sim.gapAt && sim.km < sim.gapAt + 2) return;
    const [la, lo] = pointAt(ROUTE, Math.min(sim.km, ROUTE.total));
    const n = () => (Math.random() - 0.5) * 0.00012;
    onFix(la + n(), lo + n(), 8 + Math.random() * 10, sim.v * (0.97 + Math.random() * 0.06), now);
  }, 250);
  document.querySelectorAll('#demoCtl button').forEach(b => {
    b.classList.toggle('on', +b.dataset.rate === clock.rate);
    b.onclick = () => { clock.setRate(+b.dataset.rate); document.querySelectorAll('#demoCtl button').forEach(x => x.classList.toggle('on', x === b)); };
  });
}
function stopDemo() { clearInterval(demoTimer); demoTimer = null; }

// ------------------------------------------------------------------ wake lock
let wakeLock = null;
async function requestWake() {
  const p = $('wakePill');
  if (!('wakeLock' in navigator)) { p.textContent = 'Keep the screen on yourself'; p.className = 'pill warn'; return; }
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    p.textContent = 'Screen stays on'; p.className = 'pill ok';
    wakeLock.addEventListener('release', () => { wakeLock = null; if (RIDE) { p.textContent = 'Screen may sleep'; p.className = 'pill warn'; } });
  } catch { p.textContent = 'Screen may sleep'; p.className = 'pill warn'; }
}
function releaseWake() { wakeLock?.release().catch(() => {}); wakeLock = null; }
document.addEventListener('click', () => { if (RIDE && !wakeLock && 'wakeLock' in navigator) requestWake(); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && RIDE) { requestWake(); tick(); } });

// ------------------------------------------------------------------ internet signal
// Browsers cannot read the phone's signal bars, so the level comes from how long a tiny
// request to the site takes. It checks every 15 s (10 s during a ride), only while the app is on screen.
const NET_LEVELS = [['No internet', 'bad'], ['Internet very weak', 'bad'], ['Internet weak', 'warn'], ['Internet good', 'ok'], ['Internet strong', 'ok']];
const NET_EVERY = 15000, NET_TIMEOUT = 8000;
let netTimer = null, netRun = 0;
function showNet(level) {
  const [text, cls] = NET_LEVELS[level];
  document.querySelectorAll('.net').forEach(el => {
    el.classList.remove('ok', 'warn', 'bad'); el.classList.add(cls);
    el.setAttribute('aria-label', text);
    el.querySelector('.net-text').textContent = text;
    el.querySelectorAll('.bars i').forEach((b, i) => b.classList.toggle('on', i < level));
  });
}
const netLevel = ms => ms < 0 ? 0 : ms < 300 ? 4 : ms < 800 ? 3 : ms < 2000 ? 2 : 1;
/** response time in ms, or -1 when there is no answer */
async function measureNet() {
  if (!navigator.onLine) return -1;
  const ctl = new AbortController(), kill = setTimeout(() => ctl.abort(), NET_TIMEOUT), t0 = performance.now();
  try {
    const r = await fetch('ping.txt?t=' + Date.now(), { cache: 'no-store', signal: ctl.signal });
    if (!r.ok) return -1;
    await r.text();
    return performance.now() - t0;
  } catch { return -1; } finally { clearTimeout(kill); }
}
async function checkNet() {
  clearTimeout(netTimer);
  const run = ++netRun;            // a newer check replaces an older one still in flight
  if (document.visibilityState !== 'visible') return;
  const ms = await measureNet();
  if (run !== netRun) return;
  showNet(netLevel(ms));
  const sample = recordConn(ms);
  if (sample && ms >= 0 && Date.now() - speedAt >= SPEED_EVERY) {
    speedAt = Date.now();
    const mbps = await measureSpeed();
    sample.mbps = mbps;
    if (run !== netRun) return;
  }
  netTimer = setTimeout(checkNet, RIDE && !RIDE.demo ? 10000 : NET_EVERY);
}
for (const ev of ['online', 'offline']) window.addEventListener(ev, checkNet);
document.addEventListener('visibilitychange', checkNet);

// ------------------------------------------------------------------ app updates
// A new version downloads in the background and never touches the open page. It is applied only
// when the user taps the refresh button; the ride is saved first and resumes after the reload.
let updateReady = false, updating = false, toastTimer = null;
function toast(msg) {
  let el = $('toast');
  if (!el) { el = document.createElement('div'); el.id = 'toast'; el.className = 'toast'; el.setAttribute('role', 'status'); document.body.append(el); }
  el.textContent = msg; el.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, 5000);
}
function markUpdateReady() {
  updateReady = true;
  document.querySelectorAll('.refresh').forEach(b => b.classList.add('ready'));
}
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('timeout')), ms))]);
function whenInstalled(worker) {
  return new Promise((ok, no) => {
    const check = () => { if (worker.state === 'activated') ok(); else if (worker.state === 'redundant') no(new Error('install failed')); };
    worker.addEventListener('statechange', check); check();
  });
}
async function refreshApp() {
  if (updating) return;
  updating = true;
  const apply = () => { persist(); location.reload(); };
  try {
    if (updateReady) return apply();
    toast('Checking for updates…');
    const reg = await navigator.serviceWorker?.getRegistration();
    if (!reg) {                      // no offline copy: reload only if the site is reachable
      const r = await withTimeout(fetch('index.html', { cache: 'no-store' }), 15000);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return apply();
    }
    await withTimeout(reg.update(), 15000);
    const worker = reg.installing || reg.waiting;
    if (worker) { toast('Downloading update…'); await withTimeout(whenInstalled(worker), 30000); return apply(); }
    if (updateReady) return apply();
    toast('You have the latest version');
  } catch {
    toast(RIDE ? 'No connection for updates. Your ride continues.' : 'Could not check for updates. Try again with better signal.');
  } finally { updating = false; }
}

// ------------------------------------------------------------------ boot
async function boot() {
  checkNet();
  document.querySelectorAll('.refresh').forEach(b => { b.onclick = refreshApp; });
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    let hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadController) markUpdateReady(); hadController = true; });
    navigator.serviceWorker.register('sw.js').then(reg => {
      const set = () => { $('offlineBadge').textContent = navigator.serviceWorker.controller ? 'Ready offline' : 'Saving for offline…'; $('offlineBadge').className = 'pill ' + (navigator.serviceWorker.controller ? 'ok' : 'warn'); };
      set(); navigator.serviceWorker.addEventListener('controllerchange', set);
    }).catch(() => { $('offlineBadge').textContent = 'Online only'; });
  } else $('offlineBadge').textContent = 'Online only';

  const [n, t] = await Promise.all([fetch('data/network.json').then(r => r.json()), fetch('data/timetable.json').then(r => r.json())]);
  NET = decodeNetwork(n); TT = t;
  initSetup();
  $('connClear').onclick = clearConn; initExport();
  $('endBtn').onclick = () => { if (RIDE?.demo || confirm('End this ride?')) endRide(); };
  $('loading').hidden = true;

  // resume a ride that was running (page reloaded, phone killed the tab, …)
  const saved = JSON.parse(localStorage.getItem(LS_TRIP) || 'null');
  if (saved && Date.now() - saved.savedAt >= 3 * 3600000) {
    saveConn(saved.conn);
    if (saved.sids?.every(id => NET.byId.has(id))) keepLastRide(saved, buildRoute(saved.sids, saved.sched ? new Map(saved.sched) : null), saved.savedAt);
    localStorage.removeItem(LS_TRIP); renderConnSetup(); }   // never ended
  if (saved && Date.now() - saved.savedAt < 3 * 3600000) {
    Object.assign(sel, saved.sel);
    $('fromSel').value = sel.from; $('toSel').value = sel.to; $('viaSel').value = sel.via ?? '';
    rebuildRoute(); markTrains(); refreshSummary();
    if (saved.sids?.every(id => NET.byId.has(id))) ROUTE = buildRoute(saved.sids, saved.sched ? new Map(saved.sched) : null) || ROUTE;
    if (ROUTE) startRide(false, saved);
  }
}
boot().catch(err => { $('loading').textContent = 'Could not load the rail data: ' + err.message; });
