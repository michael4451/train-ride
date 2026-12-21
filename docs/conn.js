/* Connection log: how good the internet and GPS are at each point of the line.
 * While a ride is on screen every internet check is stored with the position on the track.
 * Samples keep lat/lon, so past rides also show up on other trains and the return trip.
 * The log stays in this browser (localStorage); nothing is sent anywhere. */
'use strict';

const LS_CONN = 'trainride.conn.v1';
const CONN_MAX = 15000;              // about 35 rides
const SPEED_EVERY = 60000;           // one 100 KB download test a minute
const MS_NONE = 8000;                // "no answer" sits at the bottom of the scale
let connStore = null, connPast = { route: null, pts: [] }, speedAt = 0;

// stored sample: [time, lat, lon, ms (-1 no internet), Mbps (null not tested), GPS m (-1 no fix, null off), estimated position]
function connHistory() {
  if (!connStore) { try { connStore = JSON.parse(localStorage.getItem(LS_CONN)) || []; } catch { connStore = []; } }
  return connStore;
}
function saveConn(samples) {
  if (!samples?.length) return;
  const have = new Set(connHistory().map(s => s[0]));
  connStore = connHistory().concat(samples.map(p => [p.t, p.la, p.lo, p.ms, p.mbps, p.acc, p.est ? 1 : 0]).filter(s => !have.has(s[0])))
    .sort((a, b) => a[0] - b[0]).slice(-CONN_MAX);
  connPast.route = null;
  try { localStorage.setItem(LS_CONN, JSON.stringify(connStore)); } catch { /* storage full: keep it for this visit */ }
}
/** stored samples that lie on this route, whatever train or direction they came from */
function pastPoints(route) {
  if (connPast.route !== route) {
    const pts = [];
    for (const [t, la, lo, ms, mbps, acc, est] of connHistory()) {
      const pr = projectOnRoute(route, la, lo, 0, route.total);
      if (pr.dist < 0.3) pts.push({ t, km: pr.km, ms, mbps, acc, est });
    }
    connPast = { route, pts };
  }
  return connPast.pts;
}

// ------------------------------------------------------------------ recording
function recordConn(ms) {
  if (!RIDE || RIDE.demo || RIDE.km == null || RIDE.offRoute || RIDE.est?.stale) return null;
  const now = Date.now(), [la, lo] = pointAt(ROUTE, RIDE.km), f = RIDE.fix;
  const p = { t: now, km: +RIDE.km.toFixed(3), la: +la.toFixed(5), lo: +lo.toFixed(5), ms: Math.round(ms), mbps: null,
    acc: RIDE.gpsError ? null : f && now - f.t < 30000 ? Math.round(f.accuracy) : -1, est: !!RIDE.estimated };
  (RIDE.conn ||= []).push(p);
  return p;
}
/** download speed in Mbps from a 100 KB file; 0 when it does not finish */
async function measureSpeed() {
  const ctl = new AbortController(), kill = setTimeout(() => ctl.abort(), NET_TIMEOUT), t0 = performance.now();
  try {
    const r = await fetch('speed.bin?t=' + Date.now(), { cache: 'no-store', signal: ctl.signal });
    if (!r.ok) return 0;
    const n = (await r.arrayBuffer()).byteLength;
    return +(n * 8 / 1000 / Math.max(1, performance.now() - t0)).toFixed(2);
  } catch { return 0; } finally { clearTimeout(kill); }
}
/** made-up values so the demo shows what the chart looks like */
function demoConn() {
  const c = (RIDE.conn ||= []), from = c.length ? c[c.length - 1].km : -1;
  for (let km = Math.max(0, from + 0.4); km <= (RIDE.km ?? -1); km += 0.4) {
    const w = Math.sin(km / 4) + 0.6 * Math.sin(km / 1.7), bad = w > 1.25;
    c.push({ t: 0, km, ms: bad ? -1 : Math.round(180 * Math.exp(Math.max(0, w) * 1.6)), mbps: Math.round(km / 0.4) % 6 ? null : bad ? 0 : +(25 * Math.exp(-Math.max(0, w) * 2)).toFixed(1),
      acc: Math.round(12 * Math.exp(2.2 * Math.max(0, Math.sin(km / 6)))), est: false });
  }
}

// ------------------------------------------------------------------ summarising
const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
const msVal = p => p.ms < 0 ? MS_NONE : p.ms;
const connState = ms => ms == null ? null : ms >= MS_NONE ? 'none' : ms >= 800 ? 'weak' : 'good';
const STATE = { good: ['Good', '#3fb950'], weak: ['Weak', '#d29922'], none: ['No internet', '#f85149'] };

/** one summary per km of track */
function connBins(pts, total) {
  const n = Math.ceil(total), g = Array.from({ length: n }, () => []);
  for (const p of pts) g[Math.min(n - 1, Math.floor(p.km))].push(p);
  return g.map((b, i) => {
    const ms = median(b.map(msVal));
    return { km: Math.min(total, i + 0.5), n: b.length, ms, state: connState(ms),
      mbps: median(b.filter(p => p.mbps != null).map(p => p.mbps)),
      acc: median(b.filter(p => p.acc != null).map(p => p.acc < 0 ? 6000 : p.acc)) };
  });
}
/** stretches with weak or no internet, joined over single unmeasured kilometres */
function connZones(bins) {
  const out = [];
  bins.forEach((b, i) => {
    if (b.state !== 'weak' && b.state !== 'none') return;
    const z = out[out.length - 1];
    if (z && z.state === b.state && i - z.to <= 1 && bins.slice(z.to, i).every(x => !x.state)) z.to = i + 1;
    else out.push({ state: b.state, from: i, to: i + 1 });
  });
  return out;
}
function betweenStations(km) {
  const st = ROUTE.stations.filter(s => s.stop), near = st.find(s => Math.abs(s.km - km) < 0.5);
  if (near) return near.en;
  const i = st.findIndex(s => s.km > km);
  return i > 0 ? `${st[i - 1].en} → ${st[i].en}` : st[st.length - 1].en;
}
const fmtMs = ms => ms < 0 || ms >= MS_NONE ? 'no answer' : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
const fmtAcc = a => a < 0 || a >= 6000 ? 'no fix' : a < 1000 ? `±${Math.round(a)} m` : `±${(a / 1000).toFixed(1)} km`;
const fmtMbps = v => v <= 0 ? 'failed' : `${v < 10 ? v.toFixed(1) : Math.round(v)} Mbps`;

// ------------------------------------------------------------------ chart
// Three rows share the km axis. Every row is a log scale with "better" at the top.
const LANES = [
  { key: 'ms', title: 'Internet response time', best: 50, worst: MS_NONE, val: msVal, ticks: [[100, '0.1 s'], [1000, '1 s']] },
  { key: 'mbps', title: 'Download speed', best: 100, worst: 0.1, val: p => p.mbps, ticks: [[10, '10 Mb'], [1, '1 Mb']] },
  { key: 'acc', title: 'GPS accuracy', best: 5, worst: 6000, val: p => p.acc == null ? null : p.acc < 0 ? 6000 : p.acc, ticks: [[10, '±10 m'], [100, '±100 m'], [1000, '±1 km']] },
];
/** box: container element; pts: this ride (or null); past: samples of earlier rides */
function drawConn(box, pts, past, kmNow, note) {
  const total = ROUTE.total, W = Math.max(260, box.clientWidth), L = 50, R = 6, LH = 62, TH = 20;
  const key = [W, pts?.length, pts?.[pts.length - 1]?.mbps, past.length, kmNow?.toFixed(1), box._km, total].join();
  if (box._key === key && box._route === ROUTE) return;
  if (box._route !== ROUTE) box._km = null;
  box._key = key; box._route = ROUTE;
  const nowBins = pts ? connBins(pts, total) : null, pastBins = past.length ? connBins(past, total) : null;
  const x = km => L + km / total * (W - L - R);
  let y = 0, g = '';
  const strip = (bins, label) => {
    g += `<text x="0" y="${y + 11}" class="cx">${label}</text><rect x="${L}" y="${y}" width="${W - L - R}" height="14" fill="#21262d"/>` +
      bins.map((b, i) => b.state ? `<rect x="${x(i).toFixed(1)}" y="${y}" width="${(x(Math.min(total, i + 1)) - x(i) + 0.3).toFixed(1)}" height="14" fill="${STATE[b.state][1]}"/>` : '').join('');
    y += 18;
  };
  if (nowBins) strip(nowBins, 'This ride');
  if (pastBins) strip(pastBins, 'Before');
  const top = y;
  const H = top + LANES.length * (LH + TH) + 16;
  g += ROUTE.stations.filter(s => s.stop).map(s => `<line x1="${x(s.km)}" x2="${x(s.km)}" y1="${top}" y2="${H - 14}" stroke="#30363d" stroke-dasharray="2 3"/>`).join('');
  for (const ln of LANES) {
    const y0 = y + TH, span = Math.log(ln.worst / ln.best);
    const ly = v => y0 + Math.min(1, Math.max(0, Math.log(Math.max(v, 1e-6) / ln.best) / span)) * LH;
    g += `<text x="${L}" y="${y + 14}" class="ct">${ln.title}</text>` + ln.ticks.map(([v, t]) =>
      `<line x1="${L}" x2="${W - R}" y1="${ly(v)}" y2="${ly(v)}" stroke="#21262d"/><text x="${L - 5}" y="${ly(v) + 3}" text-anchor="end" class="cx">${t}</text>`).join('');
    const line = (rows, val, gap, style) => {
      const runs = []; let last = null;
      for (const p of rows) { const v = val(p); if (v == null) continue; if (last == null || Math.abs(p.km - last) > gap) runs.push([]); runs[runs.length - 1].push([x(p.km), ly(v)]); last = p.km; }
      return runs.map(r => r.length > 1 ? `<polyline points="${r.map(q => q[0].toFixed(1) + ',' + q[1].toFixed(1)).join(' ')}" fill="none" ${style}/>`
        : `<circle cx="${r[0][0].toFixed(1)}" cy="${r[0][1].toFixed(1)}" r="1.8" ${style.replace(/stroke-dasharray="[^"]*"/, '')}/>`).join('');
    };
    const gap = ln.key === 'mbps' ? 8 : 3;
    if (pastBins) g += line(pastBins, b => b[ln.key], gap, `stroke="#8b949e" stroke-width="1.5"${pts ? ' stroke-dasharray="4 3"' : ''}`);
    if (pts) g += line(pts, ln.val, gap, 'stroke="#58a6ff" stroke-width="2" stroke-linejoin="round"');
    y += TH + LH;
  }
  const step = total > 150 ? 50 : total > 60 ? 20 : total > 25 ? 10 : 5;
  for (let k = 0; k <= total; k += step) g += `<text x="${x(k)}" y="${H - 2}" text-anchor="${k ? 'middle' : 'start'}" class="cx">${k}${k ? '' : ' km'}</text>`;
  if (kmNow != null) g += `<line x1="${x(kmNow)}" x2="${x(kmNow)}" y1="0" y2="${H - 14}" stroke="#e6edf3" stroke-width="1"/>`;
  if (box._km != null) g += `<line x1="${x(box._km)}" x2="${x(box._km)}" y1="0" y2="${H - 14}" stroke="#e6edf3" stroke-width="1.5" stroke-dasharray="3 2"/>`;

  // reading at the tapped place, or the overall picture
  const all = pts?.length ? pts : past, bins = pts?.length ? nowBins : pastBins;
  let read;
  if (box._km != null) {
    const near = all.filter(p => Math.abs(p.km - box._km) < 1).sort((a, b) => Math.abs(a.km - box._km) - Math.abs(b.km - box._km));
    const b = pts?.length ? near[0] : bins?.[Math.min(bins.length - 1, Math.floor(box._km))];
    const sp = median(all.filter(p => p.mbps != null && Math.abs(p.km - box._km) < 2).map(p => p.mbps));
    read = `<b>km ${box._km.toFixed(1)}</b> · ${esc(betweenStations(box._km))}<br>` + (b && b.ms != null
      ? `${STATE[connState(msVal(b))][0]} · ${fmtMs(b.ms)}${sp != null && msVal(b) < MS_NONE ? ` · about ${fmtMbps(sp)}` : ''} · GPS ${b.acc == null ? 'not measured' : fmtAcc(b.acc)}${b.est ? ' · position estimated' : ''}` : 'Nothing measured here');
  } else if (all.length) {
    const ok = Math.round(all.filter(p => p.ms >= 0).length / all.length * 100), sp = median(all.filter(p => p.mbps != null).map(p => p.mbps)), ac = median(all.filter(p => p.acc != null).map(p => p.acc < 0 ? 6000 : p.acc));
    read = `<b>Internet worked in ${ok}% of ${all.length} checks</b><br>Typical: ${fmtMs(median(all.map(msVal)))}${sp != null ? ` · ${fmtMbps(sp)}` : ''}${ac != null ? ` · GPS ${fmtAcc(ac)}` : ''}. Tap the chart for details.`;
  } else read = 'Fills in as you ride, while the app is on screen.';

  const zones = bins ? connZones(bins) : [];
  let ahead = '';
  if (pts && pastBins && kmNow != null) {
    const z = connZones(pastBins).find(q => q.to > kmNow + 0.5);
    if (z) ahead = `<p class="conn-next">${z.from <= kmNow ? 'Usually' : `In ${Math.max(1, Math.round(z.from - kmNow))} km, usually`} <b>${z.state === 'none' ? 'no internet' : 'weak internet'}</b> until km ${Math.min(z.to, Math.round(total))}</p>`;
  }
  box.innerHTML = `${note ? `<p class="hint">${note}</p>` : ''}<div class="conn-read">${read}</div>${ahead}
    <svg class="conn-svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Internet and GPS quality along the line">${g}</svg>
    <div class="conn-legend">${Object.values(STATE).map(([t, c]) => `<span><i style="background:${c}"></i>${t}</span>`).join('')}<span><i style="background:#21262d"></i>No data</span>${pts && pastBins ? '<span><i class="ln"></i>This ride</span><span><i class="ln past"></i>Earlier rides</span>' : ''}<span>Higher line = better</span></div>
    ${zones.length ? `<h3>Weak or no internet</h3><ul class="conn-zones">${zones.map(z => `<li><i style="background:${STATE[z.state][1]}"></i><span>${esc(z.to - z.from > 1 && betweenStations(z.from) !== betweenStations(Math.min(total, z.to)) ? betweenStations(z.from).split(' → ')[0] + ' → ' + betweenStations(Math.min(total, z.to)).split(' → ').pop() : betweenStations((z.from + Math.min(total, z.to)) / 2))}</span><span>${STATE[z.state][0]} · km ${z.from}–${Math.min(z.to, Math.round(total))}</span></li>`).join('')}</ul>` : ''}`;
  const svg = box.querySelector('svg');
  svg.onclick = e => {
    const r = svg.getBoundingClientRect(), km = ((e.clientX - r.left) * W / r.width - L) / (W - L - R) * total;
    box._km = km < 0 ? null : Math.min(total, km);       // tap the labels on the left to clear
    drawConn(box, pts, past, kmNow, note);
  };
}

/** log of earlier rides for the route chosen on the setup screen */
function renderConnSetup() {
  const past = ROUTE ? pastPoints(ROUTE) : [];
  $('connSection').hidden = !past.length;
  if (past.length) drawConn($('connPast'), null, past, null, '');
}
function drawConnLive() {
  if (RIDE.demo) demoConn();
  drawConn($('connLive'), RIDE.conn ||= [], RIDE.demo ? [] : pastPoints(ROUTE), RIDE.km, RIDE.demo ? 'Demo: these values are made up.' : '');
}
function clearConn() {
  if (!confirm('Delete the connection log of all past rides from this phone?')) return;
  connStore = []; connPast.route = null; localStorage.removeItem(LS_CONN); renderConnSetup();
}
