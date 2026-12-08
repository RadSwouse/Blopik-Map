/* Pikmin Bloom Decor Finder — app/UI */
(function () {
  'use strict';
  const E = window.PBEngine;
  const $ = (s) => document.querySelector(s);
  const html = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const APP_VERSION = '3.0.0';
  // Official decor icons (Pikipedia), inlined by build.py; emoji is the fallback
  const ICONS = window.PB_ICONS || {};
  const ICON_IMG = {};
  for (const [id, src] of Object.entries(ICONS)) { const im = new Image(); im.src = src; ICON_IMG[id] = im; }
  function emojiOf(id) { return id === 'roadside' ? E.ROADSIDE.icon : (E.CAT[id] ? E.CAT[id].icon : '?'); }
  function ic(id) {
    const src = ICONS[id];
    return src ? `<img class="di" src="${src}" alt="${emojiOf(id)}" onerror="this.replaceWith(this.alt)">` : emojiOf(id);
  }
  const LS_KEY = 'pbdecor.v1';
  const MIN_LOAD_ZOOM = 14.5;
  const MAX_VIEW_M = 3200;
  const BASEMAPS = {
    openfreemap: { attr: '© OpenFreeMap · © OpenMapTiles · © OpenStreetMap contributors', label: 'OpenFreeMap (drawn from the decor data)' },
    osm: { url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', sub: ['a'], attr: '© OpenStreetMap contributors', label: 'OpenStreetMap standard tiles' },
  };
  const LEVEL_COLORS = ['#16a34a', '#eab308', '#f97316', '#ef4444'];

  // --------------------------------------------------------------------------
  // State + persistence
  // --------------------------------------------------------------------------
  const saved = load();
  const state = {
    target: saved.target || null,
    opts: (() => {
      const o = Object.assign({}, E.DEFAULT_OPTS, saved.opts || {});
      if (!saved.migrated24) { o.areaRule = E.DEFAULT_OPTS.areaRule; o.hypotheses = []; } // 2.4: new default from calibration
      if (!saved.migrated26) { // 2.6: reach and cuisine rule from 12 readings (only if still on the old defaults)
        if (o.radius === 100) o.radius = E.DEFAULT_OPTS.radius;
        if (o.cuisineMode === 'both') o.cuisineMode = E.DEFAULT_OPTS.cuisineMode;
      }
      if (!Array.isArray(o.hypotheses)) o.hypotheses = [];
      return o;
    })(),
    settings: Object.assign({
      basemap: 'openfreemap', cuisine: 'auto',
      showCells: true, showHeat: true, heatOpacity: 0.5,
    }, saved.settings || {}),
    view: saved.view || { lat: 35.6812, lon: 139.7671, zoom: 16 },
    nearest: null, searchPin: null,
    readings: Array.isArray(saved.readings) ? saved.readings : [],
    store: new E.FeatureStore(),
    index: null, ig: null, spots: [], heat: null,
    probe: null, probeDet: null, me: null, live: false,
    cal: { lat: null, lon: null, src: null, sel: new Set(), note: '' },
    calResults: null, calReport: null, calJob: null, isolatable: null, failedTiles: new Set(),
    tab: 'spots',
  };
  function load() { try { return JSON.parse(localStorage.getItem(LS_KEY)) || {}; } catch (e) { return {}; } }
  function persist() {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({
        target: state.target, opts: state.opts, settings: state.settings,
        view: { lat: map.lat, lon: map.lon, zoom: map.zoom }, readings: state.readings, migrated24: true, migrated26: true,
      }));
    } catch (e) { /* storage unavailable: fine */ }
  }

  // --------------------------------------------------------------------------
  // Map data: OpenFreeMap vector tiles (fast, cached by a CDN, no limits)
  // --------------------------------------------------------------------------
  const vt = new window.PBVector.VectorTiles('https://tiles.openfreemap.org/planet');
  const tileJobs = new Map();
  function getTile(key) {
    if (state.store.has(key)) return Promise.resolve(true);
    if (tileJobs.has(key)) return tileJobs.get(key);
    const [x, y] = key.split('/').map(Number);
    const p = vt.get(E.DATA_Z, x, y).then((layers) => {
      state.store.addTile(E.vtileToRecord(layers || {}, x, y));
      state.failedTiles.delete(key);
      return true;
    });
    tileJobs.set(key, p);
    p.catch(() => state.failedTiles.add(key)).finally(() => tileJobs.delete(key));
    return p;
  }
  async function ensureTiles(keys, onProgress) {
    let done = 0;
    const errors = [];
    await Promise.all(keys.map((k) => getTile(k).catch((e) => errors.push(e)).finally(() => { done++; onProgress && onProgress(done, keys.length); })));
    return errors;
  }

  // --------------------------------------------------------------------------
  // Top-up from Overpass for data OpenFreeMap lacks (cuisine; appliance,
  // pastry and craft shops) — polite: one request at a time, 30 s+ pause after
  // any "busy" answer, give up after 3 failures (user can retry).
  // --------------------------------------------------------------------------
  const CUISINE_ENDPOINTS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
  const cuisineQ = { queue: [], running: false, cooldownUntil: 0, failures: 0, epIndex: 0, lastError: '', stopped: false };
  function needCuisine() {
    const m = state.settings.cuisine;
    if (m === 'never') return false;
    return m === 'always' || !!(state.target && E.TOPUP_CATS.has(state.target));
  }
  function queueCuisine(keys) {
    for (const k of keys) if (state.store.has(k) && !state.store.hasTopup(k) && !cuisineQ.queue.includes(k)) cuisineQ.queue.push(k);
    runCuisine();
  }
  async function runCuisine() {
    if (cuisineQ.running || cuisineQ.stopped) return;
    cuisineQ.running = true;
    try {
      while (cuisineQ.queue.length) {
        const wait = cuisineQ.cooldownUntil - Date.now();
        if (wait > 0) { renderStatus(); await new Promise((r) => setTimeout(r, Math.min(wait, 1000))); continue; }
        const key = cuisineQ.queue[0];
        if (state.store.hasTopup(key)) { cuisineQ.queue.shift(); continue; }
        const ep = CUISINE_ENDPOINTS[cuisineQ.epIndex % CUISINE_ENDPOINTS.length];
        renderStatus();
        try {
          const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 40000);
          let res;
          try {
            res = await fetch(ep, { method: 'POST', signal: ctl.signal, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'data=' + encodeURIComponent(E.topupQuery(key)) });
          } finally { clearTimeout(timer); }
          if (!res.ok) throw new Error(ep.split('/')[2] + ' answered HTTP ' + res.status);
          const pts = E.parseTopup(await res.json(), key);
          state.store.setTopup(key, pts);
          cuisineQ.queue.shift(); cuisineQ.failures = 0; cuisineQ.lastError = '';
          scheduleAnalyze();
          await new Promise((r) => setTimeout(r, 1500)); // spacing between requests
        } catch (e) {
          cuisineQ.failures++; cuisineQ.epIndex++;
          cuisineQ.lastError = e.name === 'AbortError' ? 'request timed out' : (e.message || String(e));
          cuisineQ.cooldownUntil = Date.now() + 30000 * cuisineQ.failures;
          if (cuisineQ.failures >= 3) { cuisineQ.stopped = true; cuisineQ.queue = []; break; }
        }
      }
    } finally { cuisineQ.running = false; renderStatus(); renderSpots(); }
  }
  function retryCuisine() { cuisineQ.stopped = false; cuisineQ.failures = 0; cuisineQ.cooldownUntil = 0; lastIndexKey = ''; analyze(); }

  // --------------------------------------------------------------------------
  // Map
  // --------------------------------------------------------------------------
  if (!BASEMAPS[state.settings.basemap]) state.settings.basemap = 'openfreemap';
  const map = new window.SlippyMap($('#map'), { lat: state.view.lat, lon: state.view.lon, zoom: state.view.zoom, maxZoom: 20.5 });
  function applyBasemap() {
    const b = state.settings.basemap;
    map.setSource(b === 'osm' ? window.PBVector.rasterSource(BASEMAPS.osm.url, BASEMAPS.osm.sub, () => map.redraw()) : window.PBVector.vectorSource(vt, () => map.redraw()));
  }
  applyBasemap();
  const attr = document.createElement('div');
  attr.style.cssText = 'position:fixed;right:62px;z-index:4;font-size:10px;background:rgba(255,255,255,.8);padding:1px 5px;border-radius:4px;color:#333;white-space:nowrap;max-width:calc(100% - 70px);overflow:hidden;text-overflow:ellipsis';
  document.body.appendChild(attr);
  function placeAttr() {
    const full = (BASEMAPS[state.settings.basemap] || BASEMAPS.openfreemap).attr;
    attr.textContent = innerWidth < 600 ? full.replace(' · © OpenMapTiles', '').replace('OpenStreetMap contributors', 'OSM contributors') : full;
    $('#legend').style.marginBottom = innerWidth < 900 ? '14px' : ''; attr.style.bottom = `calc(${getComputedStyle(document.documentElement).getPropertyValue('--sheet-h')} + 2px)`; if (innerWidth >= 900) attr.style.bottom = '2px'; }

  function sheetPx() { return innerWidth >= 900 ? 0 : sheetFrac * innerHeight; }
  /** Animate so (lat, lon) sits in the middle of the map area not covered by the sheet. */
  function frame(lat, lon, zoom) {
    const z = zoom == null ? map.zoom : zoom;
    const visibleCy = (map.h - sheetPx()) / 2;
    const [px, py] = map.project(lat, lon, z);
    const [clat, clon] = map.unproject(px, py + (map.h / 2 - visibleCy), z);
    map.animateTo(clat, clon, z);
  }

  function viewBBox() {
    const b = map.getBounds();
    const midLat = (b.s + b.n) / 2;
    const wM = E.distM(midLat, b.w, midLat, b.e), hM = E.distM(b.s, b.w, b.n, b.w);
    if (wM <= MAX_VIEW_M && hM <= MAX_VIEW_M) return b;
    const c = { s: map.lat, n: map.lat, w: map.lon, e: map.lon };
    return E.expandBBox(c, MAX_VIEW_M / 2);
  }

  // ---- layers ----
  function poly(ctx, pts) {
    ctx.beginPath();
    pts.forEach(([la, lo], i) => { const [x, y] = map.toScreen(la, lo); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
    ctx.closePath();
  }
  function circle(ctx, lat, lon, rM) {
    const [x, y] = map.toScreen(lat, lon);
    ctx.beginPath(); ctx.arc(x, y, Math.max(1, rM / map.metersPerPixel(lat)), 0, Math.PI * 2);
  }
  map.layers.push(function heatLayer(ctx) {
    if (!state.settings.showHeat || !state.heat || !state.ig) return;
    const b = state.ig.bbox;
    const [x0, y0] = map.toScreen(b.n, b.w), [x1, y1] = map.toScreen(b.s, b.e);
    ctx.globalAlpha = state.settings.heatOpacity;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(state.heat, x0, y0, x1 - x0, y1 - y0);
  });
  map.layers.push(function cellLayer(ctx) {
    if (!state.settings.showCells || !state.index || map.zoom < 14.5) return;
    const vb = map.getBounds();
    const t = state.target;
    const cellPx = state.index.grid.edge / map.metersPerPixel();
    ctx.lineWidth = 1;
    for (const c of state.index.cells.values()) {
      if (c.bbox.n < vb.s || c.bbox.s > vb.n || c.bbox.e < vb.w || c.bbox.w > vb.e) continue;
      const isT = t && c.cats.includes(t);
      const h = E.CAT[c.cats[0]].hue;
      poly(ctx, c.corners);
      ctx.fillStyle = isT ? 'rgba(22,163,74,.38)' : (t ? 'rgba(100,116,139,.16)' : `hsla(${h},75%,55%,.22)`);
      ctx.strokeStyle = isT ? '#15803d' : (t ? 'rgba(71,85,105,.55)' : `hsla(${h},70%,35%,.7)`);
      ctx.fill(); ctx.stroke();
    }
    if (cellPx >= 20) {
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      const sz = Math.max(12, Math.min(22, cellPx / 3.4));
      ctx.font = `${sz * 0.85}px system-ui, "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji", sans-serif`;
      for (const c of state.index.cells.values()) {
        if (c.bbox.n < vb.s || c.bbox.s > vb.n || c.bbox.e < vb.w || c.bbox.w > vb.e) continue;
        const [x, y] = map.toScreen(c.lat, c.lon);
        const ids = c.cats.slice(0, 3);
        const gap = sz + 3, x0 = x - ((ids.length - 1) * gap) / 2;
        ids.forEach((id, i) => {
          const cx = x0 + i * gap, isT = id === t;
          ctx.globalAlpha = t && !isT ? 0.75 : 1;
          ctx.beginPath(); ctx.arc(cx, y, sz / 2 + 2.5, 0, Math.PI * 2);
          ctx.fillStyle = isT ? '#dcfce7' : '#fff'; ctx.fill();
          ctx.lineWidth = 1.5; ctx.strokeStyle = isT ? '#15803d' : 'rgba(71,85,105,.6)'; ctx.stroke();
          const im = ICON_IMG[id];
          if (im && im.complete && im.naturalWidth) ctx.drawImage(im, cx - sz * 0.38, y - sz * 0.38, sz * 0.76, sz * 0.76);
          else { ctx.fillStyle = '#111'; ctx.fillText(emojiOf(id), cx, y + 1); }
        });
        if (c.cats.length > 3) {
          ctx.globalAlpha = 1; ctx.fillStyle = '#334155'; ctx.font = `bold ${sz * 0.6}px system-ui, sans-serif`;
          ctx.fillText('+' + (c.cats.length - 3), x0 + 3 * gap - 4, y);
          ctx.font = `${sz * 0.85}px system-ui, sans-serif`;
        }
      }
      ctx.globalAlpha = 1;
    }
  });
  map.layers.push(function spotLayer(ctx) {
    if (!state.target || !state.spots.length) return;
    state.spots.forEach((s, i) => {
      const col = LEVEL_COLORS[Math.min(3, s.level)];
      if (s.safe > 3) {
        circle(ctx, s.lat, s.lon, s.safe);
        ctx.strokeStyle = col; ctx.setLineDash([4, 4]); ctx.lineWidth = 1.5; ctx.stroke(); ctx.setLineDash([]);
      }
      const [x, y] = map.toScreen(s.lat, s.lon);
      ctx.beginPath(); ctx.arc(x, y, 12, 0, Math.PI * 2);
      ctx.fillStyle = col; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = '#fff'; ctx.stroke();
      ctx.fillStyle = s.level === 1 ? '#422006' : '#fff';
      ctx.font = 'bold 12px system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(String(i + 1), x, y + 0.5);
    });
  });
  map.layers.push(function probeLayer(ctx) {
    const p = state.probe; if (!p) return;
    const r = state.opts.radius;
    circle(ctx, p.lat, p.lon, r);
    ctx.fillStyle = 'rgba(37,99,235,.07)'; ctx.fill();
    ctx.strokeStyle = '#2563eb'; ctx.lineWidth = 2; ctx.setLineDash([6, 5]); ctx.stroke(); ctx.setLineDash([]);
    if (state.probeDet) {
      for (const { cell } of state.probeDet.inRange) {
        poly(ctx, cell.corners); ctx.strokeStyle = '#2563eb'; ctx.lineWidth = 2.2; ctx.stroke();
        const [x, y] = map.toScreen(cell.lat, cell.lon);
        ctx.beginPath(); ctx.arc(x, y, 3, 0, Math.PI * 2); ctx.fillStyle = '#2563eb'; ctx.fill();
      }
    }
    const [x, y] = map.toScreen(p.lat, p.lon);
    ctx.beginPath(); ctx.arc(x, y, 7, 0, Math.PI * 2); ctx.fillStyle = '#fff'; ctx.fill();
    ctx.beginPath(); ctx.arc(x, y, 4.5, 0, Math.PI * 2); ctx.fillStyle = '#2563eb'; ctx.fill();
  });
  map.layers.push(function searchPinLayer(ctx) {
    const p = state.searchPin; if (!p) return;
    const [x, y] = map.toScreen(p.lat, p.lon);
    ctx.beginPath();
    ctx.moveTo(x, y); ctx.bezierCurveTo(x - 11, y - 14, x - 11, y - 30, x, y - 30); ctx.bezierCurveTo(x + 11, y - 30, x + 11, y - 14, x, y);
    ctx.fillStyle = '#dc2626'; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = '#fff'; ctx.stroke();
    ctx.beginPath(); ctx.arc(x, y - 20, 4, 0, Math.PI * 2); ctx.fillStyle = '#fff'; ctx.fill();
  });
  map.layers.push(function meLayer(ctx) {
    const m = state.me; if (!m) return;
    if (m.acc) { circle(ctx, m.lat, m.lon, m.acc); ctx.fillStyle = 'rgba(14,165,233,.12)'; ctx.fill(); }
    const [x, y] = map.toScreen(m.lat, m.lon);
    ctx.beginPath(); ctx.arc(x, y, 8, 0, Math.PI * 2); ctx.fillStyle = '#fff'; ctx.fill();
    ctx.beginPath(); ctx.arc(x, y, 5.5, 0, Math.PI * 2); ctx.fillStyle = '#0ea5e9'; ctx.fill();
  });

  // --------------------------------------------------------------------------
  // Analysis pipeline
  // --------------------------------------------------------------------------
  let analyzeToken = 0, lastIndexKey = '';
  function setStatus(msg, cls) {
    const el = $('#status');
    if (!msg) { el.hidden = true; return; }
    el.hidden = false; el.className = 'pill ' + (cls || ''); el.innerHTML = msg;
  }
  const statusState = { main: '', cls: '', failed: 0, need: 0, err: '' };
  function renderStatus() {
    let msg = statusState.main, cls = statusState.cls;
    if (statusState.failed) {
      msg = `⚠️ ${statusState.failed} of ${statusState.need} map squares failed (${html(statusState.err || 'network')}). <button class="btn sm" id="retry">Retry</button>`;
      cls = 'warn';
    }
    if (needCuisine() && msg && !statusState.failed) {
      const left = cuisineQ.queue.length;
      if (cuisineQ.stopped) { msg += ` · <span title="${html(cuisineQ.lastError)}">extra lookup failed</span> <button class="btn sm" id="retryCu">Retry</button>`; cls = 'warn'; }
      else if (left) {
        const wait = Math.ceil((cuisineQ.cooldownUntil - Date.now()) / 1000);
        msg += wait > 0 ? ` · extra-data server busy, retry in ${wait}s` : ` · loading extra data (${left} left)`;
        cls = 'busy';
      }
    }
    setStatus(msg, cls);
    const b = $('#retry'); if (b) b.onclick = () => { lastIndexKey = ''; analyze(); };
    const c = $('#retryCu'); if (c) c.onclick = retryCuisine;
  }
  let schedT = 0;
  function scheduleAnalyze() { clearTimeout(schedT); schedT = setTimeout(analyze, 250); }
  async function analyze() {
    persist();
    const token = ++analyzeToken;
    if (map.zoom < MIN_LOAD_ZOOM) {
      statusState.main = 'Zoom in to load decor data'; statusState.cls = ''; statusState.failed = 0;
      renderStatus(); renderLegend();
      return;
    }
    const vb = viewBBox();
    const grid = E.getGrid(state.opts.grid);
    const need = E.tilesForBBox(E.expandBBox(vb, state.opts.radius + grid.edge + 40));
    const missing = need.filter((k) => !state.store.has(k));
    if (missing.length) { statusState.main = `Loading map data… 0/${missing.length}`; statusState.cls = 'busy'; statusState.failed = 0; renderStatus(); }
    const errors = await ensureTiles(missing, (d, t) => { if (token === analyzeToken) { statusState.main = `Loading map data… ${d}/${t}`; renderStatus(); } });
    if (token !== analyzeToken) return;
    const failed = need.filter((k) => !state.store.has(k));
    if (needCuisine()) queueCuisine(need);
    const key = [state.store.version, JSON.stringify(state.opts), vb.s.toFixed(5), vb.w.toFixed(5), vb.n.toFixed(5), vb.e.toFixed(5)].join('|');
    if (key !== lastIndexKey) {
      statusState.main = 'Analysing…'; statusState.cls = 'busy'; renderStatus();
      await new Promise((r) => setTimeout(r, 0));
      if (token !== analyzeToken) return;
      state.index = E.buildCellIndex(state.store, E.expandBBox(vb, state.opts.radius), state.opts);
      state.index.view = vb;
      state.isolatable = null;
      lastIndexKey = key;
      runTarget();
    }
    await refreshProbe();
    const nTarget = state.target ? [...state.index.cells.values()].filter((c) => c.cats.includes(state.target)).length : 0;
    statusState.failed = failed.length; statusState.need = need.length;
    statusState.err = errors[0] ? (errors[0].message || String(errors[0])) : '';
    statusState.cls = '';
    if (state.target) {
      const pure = state.spots.filter((x) => x.level === 0).length;
      statusState.main = `${ic(state.target)} ${nTarget} cell${nTarget === 1 ? '' : 's'} · ${pure} pure spot${pure === 1 ? '' : 's'}`;
    } else statusState.main = `${state.index.cells.size} decor cells in view`;
    renderStatus();
    renderAll();
    map.redraw();
  }
  function runTarget() {
    state.ig = null; state.spots = []; state.heat = null;
    if (!state.target || !state.index) return;
    const samples = Math.min(120000, Math.max(30000, map.w * map.h / 6));
    state.ig = E.isolationGrid(state.index, state.index.view, state.target, samples);
    state.spots = E.rankSpots(state.index, state.ig, 10);
    state.heat = heatCanvas(state.ig);
  }
  function heatCanvas(ig) {
    const c = document.createElement('canvas');
    c.width = ig.cols; c.height = ig.rows;
    const cx = c.getContext('2d'), img = cx.createImageData(ig.cols, ig.rows);
    const cols = [[22, 163, 74], [234, 179, 8], [249, 115, 22], [239, 68, 68]];
    for (let k = 0; k < ig.val.length; k++) {
      const v = ig.val[k]; if (v < 0) continue;
      const [r, g, b] = cols[Math.min(3, v)];
      img.data[k * 4] = r; img.data[k * 4 + 1] = g; img.data[k * 4 + 2] = b; img.data[k * 4 + 3] = v === 0 ? 255 : 190;
    }
    cx.putImageData(img, 0, 0);
    return c;
  }
  let moveTimer = 0;
  map.on('moveend', () => { clearTimeout(moveTimer); moveTimer = setTimeout(analyze, 350); });

  // detector at the probe point
  async function refreshProbe() {
    const p = state.probe;
    if (!p) { state.probeDet = null; return; }
    const idx = state.index;
    const inner = idx && E.expandBBox(idx.bbox, -state.opts.radius);
    if (idx && inner.s < inner.n && E.bboxContains(inner, p.lat, p.lon)) {
      state.probeDet = E.detect(idx, p.lat, p.lon);
    } else {
      const grid = E.getGrid(state.opts.grid);
      const b = E.expandBBox({ s: p.lat, n: p.lat, w: p.lon, e: p.lon }, state.opts.radius + grid.edge);
      await ensureTiles(E.tilesForBBox(E.expandBBox(b, 40)));
      const local = E.buildCellIndex(state.store, b, state.opts);
      state.probeDet = E.detect(local, p.lat, p.lon);
    }
  }
  async function setProbe(lat, lon, openTab) {
    state.probe = { lat, lon };
    await refreshProbe();
    if (openTab) showTab('detector');
    renderDetector(); renderLegend(); map.redraw();
  }
  map.on('click', (e) => {
    if (state.tab === 'calibrate') {
      state.cal.lat = e.lat; state.cal.lon = e.lon; state.cal.src = 'map';
      setProbe(e.lat, e.lon, false).then(renderCalibrate);
      return;
    }
    setProbe(e.lat, e.lon, true);
  });

  // --------------------------------------------------------------------------
  // UI rendering
  // --------------------------------------------------------------------------
  function toast(msg, ms) {
    const t = $('#toast'); t.textContent = msg; t.classList.add('on');
    clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('on'), ms || 2600);
  }
  function catLabel(id) { return id === 'roadside' ? ic('roadside') + ' Roadside' : `${ic(id)} ${html(E.CAT[id].name)}`; }
  function fmtDist(m) { return m < 1000 ? Math.round(m) + ' m' : m < 100000 ? (m / 1000).toFixed(1) + ' km' : Math.round(m / 1000).toLocaleString('en-US') + ' km'; }
  function refPoint() { return state.me || { lat: map.lat, lon: map.lon }; }
  function dirLink(lat, lon, mode) { return `https://www.google.com/maps/dir/?api=1&destination=${lat.toFixed(6)},${lon.toFixed(6)}&travelmode=${mode || 'walking'}`; }

  function renderAll() { renderPickLabel(); renderSpots(); renderDetector(); renderLegend(); if (state.tab === 'calibrate') renderCalibrate(); }
  function renderPickLabel() {
    $('#pickLabel').textContent = state.target ? E.CAT[state.target].name : 'Choose a decor type';
    $('#pick .ico').innerHTML = state.target ? ic(state.target) : '🎯';
  }
  function renderLegend() {
    const el = $('#legend');
    if (state.target && state.settings.showHeat && state.ig) {
      el.innerHTML = `<span><i style="background:${LEVEL_COLORS[0]}"></i>Only ${html(E.CAT[state.target].name)}</span>` +
        `<span><i style="background:${LEVEL_COLORS[1]}"></i>+1 other</span><span><i style="background:${LEVEL_COLORS[2]}"></i>+2</span><span><i style="background:${LEVEL_COLORS[3]}"></i>+3 or more</span>`;
      el.hidden = false;
    } else if (state.probe) {
      el.innerHTML = '<span><i style="background:#2563eb"></i>Detector range · cells whose centre (dot) is inside count</span>';
      el.hidden = false;
    } else el.hidden = true;
  }

  function renderSpots() {
    const el = $('#p-spots');
    if (!state.target) {
      el.innerHTML = `<h3>Find a spot for one decor type</h3>
        <p class="muted">Tap <b>🎯 Choose a decor type</b> at the top. The map turns <b style="color:${LEVEL_COLORS[0]}">green</b> wherever that type is the <i>only</i> one the detector should find, so its seedling is guaranteed to be that decor.</p>
        ${isolatableHtml()}`;
      bindIsolatable(el);
      return;
    }
    const c = E.CAT[state.target];
    if (map.zoom < MIN_LOAD_ZOOM) { el.innerHTML = `<p class="muted">Zoom in to search for ${html(c.name)} spots.</p>`; return; }
    if (!state.index) { el.innerHTML = '<p class="muted">Loading…</p>'; return; }
    const nCells = [...state.index.cells.values()].filter((x) => x.cats.includes(state.target)).length;
    const ref = refPoint();
    let out = `<div class="row" style="justify-content:space-between"><h3>${ic(c.id)} ${html(c.name)}</h3><span class="muted small">${nCells} cell${nCells === 1 ? '' : 's'} in view</span></div>`;
    out += nearestHtml();
    const cuisinePending = E.TOPUP_CATS.has(c.id) && state.settings.cuisine !== 'never' && (cuisineQ.queue.length || cuisineQ.running);
    if (!nCells && cuisinePending) {
      out += `<p class="muted">⏳ Loading extra data for ${html(c.name)} from the Overpass server. This can take a while when it's busy.</p>`;
      el.innerHTML = out; bindNearest(el); return;
    }
    if (!nCells && E.TOPUP_CATS.has(c.id) && (cuisineQ.stopped || state.settings.cuisine === 'never')) {
      out += `<p class="muted">Extra data for ${html(c.name)} isn't available right now (${state.settings.cuisine === 'never' ? 'turned off in Settings' : 'the Overpass server is busy'}). Try <b>📍 Find nearest</b>, or retry later.</p>`;
      el.innerHTML = out; bindNearest(el); return;
    }
    if (!nCells) {
      out += `<p class="muted">No ${html(c.name)} locations in OpenStreetMap in this view. Try <b>📍 Find nearest</b>, or pan the map.</p>${isolatableHtml()}`;
      el.innerHTML = out; bindIsolatable(el); bindNearest(el); return;
    }
    if (!state.spots.length) out += '<p class="muted">The target shows up here, but always alongside many other types.</p>';
    const pureCount = state.spots.filter((s) => s.level === 0).length;
    if (!pureCount && state.spots.length) out += `<p class="muted">No pure spot in this view. These have the fewest other types. Try panning to nearby areas.</p>`;
    state.spots.forEach((s, i) => {
      const d = E.distM(ref.lat, ref.lon, s.lat, s.lon);
      const others = s.otherCats.map((id) => ic(id)).join(' ');
      out += `<div class="card ${s.level === 0 ? 'pure' : ''}">
        <div class="spot-h"><span class="num l${Math.min(3, s.level)}">${i + 1}</span>
          <span>${s.level === 0 ? `Only ${ic(c.id)} ${html(c.name)}` : `${ic(c.id)} + ${s.level} other${s.level > 1 ? 's' : ''}: <span class="icons">${others}</span>`}</span></div>
        <div class="muted small" style="margin:4px 0 8px">
          ${s.level === 0 ? 'Guaranteed decor if the map data matches the game.' : `Your guaranteed seedling is one of ${s.level + 1} types.`}
          Safe zone ±${Math.round(s.safe)} m · ${fmtDist(d)} away · ${s.targetCells} ${html(c.name)} cell${s.targetCells === 1 ? '' : 's'} in range</div>
        <div class="row"><button class="btn sm" data-go="${i}">Show</button>
          <a class="btn sm" href="${dirLink(s.lat, s.lon)}" target="_blank" rel="noopener">Walk there ↗</a>
          <button class="btn sm" data-copy="${s.lat.toFixed(6)}, ${s.lon.toFixed(6)}">Copy coords</button></div></div>`;
    });
    out += `<p class="muted small">Safe zone = how far you can drift (GPS error) and still be in the same zone. Prefer spots with ±15 m or more.</p>`;
    el.innerHTML = out;
    el.querySelectorAll('[data-go]').forEach((b) => b.onclick = () => {
      const s = state.spots[+b.dataset.go];
      if (innerWidth < 900) setSheet(0.3);
      frame(s.lat, s.lon, Math.max(map.zoom, 17));
      setProbe(s.lat, s.lon, false);
    });
    el.querySelectorAll('[data-copy]').forEach((b) => b.onclick = () => copyText(b.dataset.copy));
    bindNearest(el);
  }

  // ---- find nearest (with deep search) ----
  // 1) one Overpass query lists every place of the type within 25 km (point types);
  // 2) check the area around you exhaustively out to 2 km;
  // 3) then check each listed place nearest-first until one has a pure spot.
  //    If Overpass is busy (or the type is an area like Park), scan map squares
  //    outward instead (up to 15 km).
  let nearestToken = 0;
  const DEEP_MAX_OVERPASS = 25000, DEEP_MAX_TILES = 15000, LOCAL_MAX = 2000;
  function nearestHtml() {
    const n = state.nearest, c = E.CAT[state.target];
    let out = `<div class="row" style="margin:2px 0 8px"><button class="btn primary sm" id="findNearest" ${n && n.busy ? 'disabled' : ''}>📍 Find nearest</button>
      ${n && n.busy ? '<button class="btn sm" id="stopNearest">Stop</button>' : `<span class="muted small">${state.me ? 'from your location' : 'from the map centre (tap ◎ to use GPS)'}</span>`}</div>`;
    if (!n) return out + farHtml();
    if (n.busy) return out + `<div class="card"><span class="muted small">⏳ ${html(n.msg)}</span></div>` + farHtml();
    if (n.error) return out + `<div class="card"><span class="small">⚠️ ${html(n.error)}</span></div>` + farHtml();
    const sp = n.spot;
    const note = n.note ? `<div class="muted small" style="margin-top:6px">${html(n.note)}</div>` : '';
    if (!sp) return out + `<div class="card"><span class="small">${n.stopped ? 'Search stopped.' : `No ${ic(c.id)} ${html(c.name)} spot found within ${fmtDist(n.radius)}.`}</span>${note}</div>` + farHtml();
    const others = sp.level === 0 ? '' : ` (+${sp.level} other type${sp.level > 1 ? 's' : ''})`;
    return out + `<div class="card ${sp.level === 0 ? 'pure' : ''}"><div class="spot-h"><span class="num l${Math.min(3, sp.level)}">📍</span>
      <span>${sp.level === 0 ? `Nearest spot with only ${ic(c.id)}` : `No pure spot found${n.radius ? ' within ' + fmtDist(n.radius) : ''}. Nearest with fewest others${others}`}</span></div>
      <div class="muted small" style="margin:4px 0 8px">${fmtDist(sp.distance)} away · safe zone ±${Math.round(sp.safe)} m${sp.name ? ' · near ' + html(sp.name) : ''}</div>
      <div class="row"><button class="btn sm" id="nearShow">Show</button><a class="btn sm" href="${dirLink(sp.lat, sp.lon, sp.distance > 20000 ? 'driving' : 'walking')}" target="_blank" rel="noopener">${sp.distance > 20000 ? 'Directions' : 'Walk there'} ↗</a></div>${note}</div>` + farHtml();
  }
  // ---- far search: rare types hundreds of km away ----
  let farToken = 0;
  function farHtml() {
    const f = state.far, c = E.CAT[state.target];
    if (!c || c.kind === 'line') return '';
    let out = `<div class="row" style="margin:10px 0 6px"><button class="btn sm" id="farSearch" ${f && f.busy ? 'disabled' : ''}>🌍 Far search</button>
      ${f && f.busy ? '<button class="btn sm" id="stopFar">Stop</button>' : `<span class="muted small">up to ${E.FAR_RINGS_KM[E.FAR_RINGS_KM.length - 1].toLocaleString('en-US')} km, for rare types</span>`}</div>`;
    if (!f) return out;
    if (f.busy) return out + `<div class="card"><span class="muted small">⏳ ${html(f.msg)}</span></div>`;
    if (f.error) return out + `<div class="card"><span class="small">⚠️ ${html(f.error)}</span></div>`;
    if (!f.list.length) return out + `<div class="card"><span class="small">No ${ic(c.id)} ${html(c.name)} found within ${fmtDist(f.radius)}.</span>${f.note ? `<div class="muted small" style="margin-top:6px">${html(f.note)}</div>` : ''}</div>`;
    out += `<div class="card"><div class="small" style="margin-bottom:6px">Nearest ${ic(c.id)} ${html(c.name)} places (${html(f.source)}):</div>`;
    out += f.list.slice(0, f.shown || 8).map((x, i) => `<div class="row far-item" style="justify-content:space-between;margin:4px 0;gap:6px">
      <span class="small" style="flex:1;min-width:0">${html(x.name || '(no name)')}${x.ele != null ? ` <span class="muted">${x.ele.toLocaleString('en-US')} m</span>` : ''}<br><span class="muted">${fmtDist(x.d)}</span></span>
      <button class="btn sm" data-far-show="${i}">Show</button><button class="btn sm" data-far-check="${i}">Find spot</button></div>`).join('');
    if (f.list.length > (f.shown || 8)) out += `<button class="btn sm" id="farMore" style="margin-top:4px">Show more</button>`;
    out += `<div class="muted small" style="margin-top:6px">“Find spot” loads that area and looks for a spot where only ${html(c.name)} shows.${f.note ? ' ' + html(f.note) : ''}</div></div>`;
    return out;
  }
  async function farSearch() {
    const t = state.target; if (!t) return;
    const token = ++farToken, live = () => token === farToken;
    const c = E.CAT[t], origin = refPoint();
    const set = (o) => { if (live()) { state.far = o; renderSpots(); } };
    let note = '';
    for (const km of E.FAR_RINGS_KM) {
      const wait = cuisineQ.cooldownUntil - Date.now();
      if (wait > 0) {
        for (let s = Math.ceil(wait / 1000); s > 0; s--) { if (!live()) return; set({ busy: true, msg: `Waiting ${s} s for the place-list server…` }); await new Promise((r) => setTimeout(r, 1000)); }
      }
      set({ busy: true, msg: `Looking for ${c.name} within ${km.toLocaleString('en-US')} km… (big areas can take a minute)` });
      try {
        const list = E.parseFar(await overpassOnce(E.farQuery(t, origin.lat, origin.lon, km * 1000), 190000), t, origin.lat, origin.lon, state.opts, 40);
        if (!live()) return;
        // a box reaches further in its corners: only trust places inside the circle unless it's the last ring
        const inCircle = list.filter((x) => x.d <= km * 1000);
        if (inCircle.length || (list.length && km === E.FAR_RINGS_KM[E.FAR_RINGS_KM.length - 1])) {
          set({ list, source: 'OpenStreetMap', radius: km * 1000, note }); return;
        }
      } catch (e) {
        if (!live()) return;
        note = `The place-list server stopped at ${km.toLocaleString('en-US')} km (${e.message}), so these come from place-name search and may miss unnamed places.`;
        break;
      }
      if (km === E.FAR_RINGS_KM[E.FAR_RINGS_KM.length - 1]) { set({ list: [], radius: km * 1000, note }); return; }
    }
    // backup: Photon place search filtered to the type
    const pts = [];
    const urls = E.farPhotonUrls(t, origin.lat, origin.lon);
    for (let i = 0; i < urls.length; i++) {
      if (!live()) return;
      set({ busy: true, msg: `Searching place names (${i + 1} of ${urls.length})…` });
      const wait = 1100 - (Date.now() - lastGeo); if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      lastGeo = Date.now();
      try { pts.push(...E.parsePhotonFar(await fetchJson(urls[i], 15000), t, origin.lat, origin.lon, state.opts, 50)); } catch (e) { /* try the next word */ }
    }
    if (!live()) return;
    const list = E.farList(pts.map((x) => ({ lat: x.lat, lon: x.lon, tags: Object.assign({ name: x.name, ele: x.ele }, Object.fromEntries(E.CAT[t].tags.slice(0, 1))) })), t, origin.lat, origin.lon, state.opts, 40);
    set({ list, source: 'place-name search', radius: 20000000, note: note || 'Place-name search only finds named places.' });
  }
  async function farCheck(i) {
    const f = state.far, cand = f && f.list[i]; if (!cand) return;
    const t = state.target, c = E.CAT[t], origin = refPoint();
    const token = ++nearestToken, live = () => token === nearestToken;
    state.nearest = { busy: true, msg: `Loading the area around ${cand.name || 'that ' + c.name} (${fmtDist(cand.d)} away)…` }; renderSpots();
    try {
      const r = await checkAround(t, origin, cand);
      if (!live()) return;
      if (r.err) throw new Error(`Couldn't load the map there (${r.err.message || r.err})`);
      const spot = r.pure || r.fb;
      if (spot) spot.name = cand.name;
      state.nearest = { spot, radius: null, note: spot ? (r.pure ? '' : `No spot near ${cand.name || 'it'} has ${c.name} alone; this one has the fewest others. Try another place in the list.`) : `Nothing usable near ${cand.name || 'it'}; try another place in the list.` };
      renderSpots();
      if (spot) showNearest(); else frame(cand.lat, cand.lon, 15);
    } catch (e) { if (live()) { state.nearest = { error: e.message || String(e) }; renderSpots(); } }
  }
  function bindNearest(el) {
    const fs = el.querySelector('#farSearch'); if (fs) fs.onclick = farSearch;
    const sf = el.querySelector('#stopFar'); if (sf) sf.onclick = () => { farToken++; state.far = null; renderSpots(); };
    const fm = el.querySelector('#farMore'); if (fm) fm.onclick = () => { state.far.shown = (state.far.shown || 8) + 8; renderSpots(); };
    el.querySelectorAll('[data-far-show]').forEach((b) => b.onclick = () => { const x = state.far.list[+b.dataset.farShow]; if (innerWidth < 900) setSheet(0.3); frame(x.lat, x.lon, 15); });
    el.querySelectorAll('[data-far-check]').forEach((b) => b.onclick = () => farCheck(+b.dataset.farCheck));
    const b = el.querySelector('#findNearest'); if (b) b.onclick = findNearest;
    const st = el.querySelector('#stopNearest'); if (st) st.onclick = () => { nearestToken++; state.nearest = { stopped: true, spot: state.nearest && state.nearest.best || null }; renderSpots(); };
    const s2 = el.querySelector('#nearShow'); if (s2) s2.onclick = () => showNearest();
  }
  function showNearest() {
    const sp = state.nearest && state.nearest.spot; if (!sp) return;
    if (innerWidth < 900) setSheet(0.3);
    frame(sp.lat, sp.lon, Math.max(map.zoom, 16.5));
    setProbe(sp.lat, sp.lon, false);
  }
  /** One polite Overpass request (shares the top-up cooldown). */
  async function overpassOnce(query, ms) {
    if (cuisineQ.cooldownUntil > Date.now()) throw new Error('Overpass busy (cooling down)');
    const ep = CUISINE_ENDPOINTS[cuisineQ.epIndex % CUISINE_ENDPOINTS.length];
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), ms || 40000);
    try {
      const res = await fetch(ep, { method: 'POST', signal: ctl.signal, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'data=' + encodeURIComponent(query) });
      if (!res.ok) throw new Error(ep.split('/')[2] + ' answered HTTP ' + res.status);
      return await res.json();
    } catch (e) {
      cuisineQ.epIndex++; cuisineQ.cooldownUntil = Date.now() + 30000;
      throw e.name === 'AbortError' ? new Error('Overpass timed out') : e;
    } finally { clearTimeout(timer); }
  }
  function better(a, b) { return !a ? b : !b ? a : (b.level < a.level || (b.level === a.level && b.distance < a.distance)) ? b : a; }
  /** Analyse the neighbourhood of one candidate place. */
  async function checkAround(t, origin, cand) {
    let local = cand.bbox ? E.expandBBox(cand.bbox, 150) : E.expandBBox({ s: cand.lat, n: cand.lat, w: cand.lon, e: cand.lon }, 250);
    const grid = E.getGrid(state.opts.grid);
    if (E.distM(local.s, local.w, local.n, local.e) > 3000) local = E.expandBBox({ s: cand.lat, n: cand.lat, w: cand.lon, e: cand.lon }, 1000);
    const keys = E.tilesForBBox(E.expandBBox(local, state.opts.radius + grid.edge + 40));
    const errs = await ensureTiles(keys);
    if (errs.length) return { err: errs[0] };
    const idx = E.buildCellIndex(state.store, E.expandBBox(local, state.opts.radius), state.opts);
    const ig = E.isolationGrid(idx, local, t, 15000);
    let fb = null;
    for (const lv of [1, 2, 3]) { fb = E.nearestSpot(ig, origin.lat, origin.lon, lv, 8); if (fb) break; }
    const keep = new Set([...keys, ...E.tilesForBBox(viewBBox())]);
    state.store.prune(70, keep);
    return { pure: E.nearestSpot(ig, origin.lat, origin.lon, 0, 8), fb };
  }
  async function findNearest() {
    const t = state.target; if (!t) return;
    const token = ++nearestToken;
    const origin = refPoint();
    const grid = E.getGrid(state.opts.grid);
    const c = E.CAT[t];
    let best = null;
    const live = () => token === nearestToken;
    const set = (o) => { if (live()) { state.nearest = Object.assign({ best }, o); renderSpots(); } };
    const done = (spot, radius, note) => { set({ spot: spot ? Object.assign({}, spot) : null, radius, note }); if (spot) showNearest(); };
    try {
      // 1) candidate list from Overpass (one request) for point types
      let cands = null, note = '';
      const q = E.candidateQuery(t, origin.lat, origin.lon, DEEP_MAX_OVERPASS);
      if (q && state.settings.cuisine !== 'never') {
        set({ busy: true, msg: `Looking up every ${c.name} within ${fmtDist(DEEP_MAX_OVERPASS)}…` });
        try {
          cands = E.parseCandidates(await overpassOnce(q), t, origin.lat, origin.lon, state.opts);
          state.store.addExtra(cands.filter((x) => x.topupPoint).map((x) => x.topupPoint));
        } catch (e) {
          note = `The place list server was busy (${e.message}), so this used a slower map scan${E.TOPUP_CATS.has(t) ? ' and may miss some ' + c.name + ' places' : ''}.`;
        }
        if (!live()) return;
        if (cands && !cands.length) { done(null, DEEP_MAX_OVERPASS, `OpenStreetMap lists no ${c.name} within ${fmtDist(DEEP_MAX_OVERPASS)} of here.`); return; }
      }
      // 2) exhaustive check near you
      for (const R of [500, 1000, LOCAL_MAX]) {
        if (cands && !cands.some((x) => x.d <= R + 150)) continue; // nothing of this type that close
        set({ busy: true, msg: `Checking within ${fmtDist(R)}…` });
        const area = E.expandBBox({ s: origin.lat, n: origin.lat, w: origin.lon, e: origin.lon }, R);
        const errs = await ensureTiles(E.tilesForBBox(E.expandBBox(area, state.opts.radius + grid.edge + 40)), (d, n) => set({ busy: true, msg: `Checking within ${fmtDist(R)}… map data ${d}/${n}` }));
        if (!live()) return;
        if (errs.length) throw new Error(`Couldn't load part of the map (${errs[0].message || errs[0]})`);
        await new Promise((r) => setTimeout(r, 20));
        const idx = E.buildCellIndex(state.store, E.expandBBox(area, state.opts.radius), state.opts);
        const ig = E.isolationGrid(idx, area, t, 150000);
        const pure = E.nearestSpot(ig, origin.lat, origin.lon, 0, 8);
        if (pure && pure.distance <= R) { done(pure, R, note); return; }
        for (const lv of [1, 2, 3]) { const f = E.nearestSpot(ig, origin.lat, origin.lon, lv, 8); if (f && f.distance <= R) { best = better(best, f); break; } }
        state.store.prune(70, new Set(E.tilesForBBox(E.expandBBox(area, state.opts.radius + grid.edge + 40))));
      }
      // 3) deep search
      const checked = [];
      const tryCand = async (cand) => {
        if (checked.some((p) => E.distM(p.lat, p.lon, cand.lat, cand.lon) < 150)) return null;
        checked.push(cand);
        const r = await checkAround(t, origin, cand);
        if (r.err) throw new Error(`Couldn't load part of the map (${r.err.message || r.err})`);
        if (r.fb) best = better(best, Object.assign(r.fb, { name: cand.name }));
        return r.pure ? Object.assign(r.pure, { name: cand.name }) : null;
      };
      if (cands) {
        const far = cands.filter((x) => x.d > LOCAL_MAX - 100);
        for (let i = 0; i < far.length; i++) {
          if (!live()) return;
          set({ busy: true, msg: `Deep search: checking ${c.name} ${i + 1} of ${far.length} (${fmtDist(far[i].d)} away)…` });
          const pure = await tryCand(far[i]);
          if (!live()) return;
          if (pure) { done(pure, DEEP_MAX_OVERPASS, note); return; }
        }
        done(best, DEEP_MAX_OVERPASS, note || `Checked all ${cands.length} ${c.name} places within ${fmtDist(DEEP_MAX_OVERPASS)}; none has a spot where it's the only type.`);
        return;
      }
      // fallback: scan map squares in rings outward
      const ox = E.lonToTileX(origin.lon, E.DATA_Z), oy = E.latToTileY(origin.lat, E.DATA_Z);
      const tileM = (40075016 * Math.cos(origin.lat * Math.PI / 180)) / Math.pow(2, E.DATA_Z);
      let scanned = 0;
      for (let k = Math.max(1, Math.floor(LOCAL_MAX / tileM)); k * tileM <= DEEP_MAX_TILES; k++) {
        const ring = [];
        for (let dy = -k; dy <= k; dy++) for (let dx = -k; dx <= k; dx++) if (Math.max(Math.abs(dx), Math.abs(dy)) === k) ring.push([ox + dx, oy + dy]);
        const found = [];
        for (let i = 0; i < ring.length; i += 6) {
          if (!live()) return;
          set({ busy: true, msg: `Deep search: scanning ${fmtDist(k * tileM)} out (${scanned} map squares checked)…` });
          await Promise.all(ring.slice(i, i + 6).map(async ([x, y]) => {
            try {
              const layers = await vt.get(E.DATA_Z, x, y);
              const rec = E.vtileToRecord(layers || {}, x, y);
              for (const cand of E.tileCandidates(rec, t, state.opts)) found.push(Object.assign(cand, { d: E.distM(origin.lat, origin.lon, cand.lat, cand.lon) }));
            } catch (e) { /* skip a failed square */ }
            scanned++;
          }));
        }
        found.sort((a, b) => a.d - b.d);
        for (const cand of found) {
          if (cand.d <= LOCAL_MAX - 100) continue;
          if (!live()) return;
          set({ busy: true, msg: `Deep search: checking a ${c.name} ${fmtDist(cand.d)} away (${scanned} map squares scanned)…` });
          const pure = await tryCand(cand);
          if (!live()) return;
          if (pure) { done(pure, Math.round(k * tileM), note); return; }
        }
      }
      done(best, DEEP_MAX_TILES, note);
    } catch (e) {
      set({ error: e.message || String(e) });
    }
  }
  function isolatableHtml() {
    if (!state.index || map.zoom < MIN_LOAD_ZOOM) return '';
    if (!state.isolatable) {
      const present = new Map();
      for (const c of state.index.cells.values()) for (const id of c.cats) present.set(id, (present.get(id) || 0) + 1);
      const list = [];
      for (const [id, n] of present) {
        const ig = E.isolationGrid(state.index, state.index.view, id, 5000);
        let pure = 0; for (const v of ig.val) if (v === 0) pure++;
        list.push({ id, n, pureM2: pure * ig.step * ig.step });
      }
      list.sort((a, b) => b.pureM2 - a.pureM2 || b.n - a.n);
      state.isolatable = list;
    }
    if (!state.isolatable.length) return '<p class="muted">No decor locations in this view.</p>';
    return `<h3 style="margin-top:14px">In this view</h3><div class="chips">` + state.isolatable.map((x) =>
      `<button class="chip ${x.pureM2 > 0 ? 'target' : ''}" data-t="${x.id}" title="${x.n} cells">${ic(x.id)} ${html(E.CAT[x.id].name)}${x.pureM2 > 0 ? ' ★' : ''}</button>`).join('') +
      `</div><p class="muted small">★ = has at least one spot where it is the only type.</p>`;
  }
  function bindIsolatable(el) { el.querySelectorAll('[data-t]').forEach((b) => b.onclick = () => setTarget(b.dataset.t)); }

  function renderDetector() {
    const el = $('#p-detector');
    const p = state.probe, d = state.probeDet;
    if (!p) {
      el.innerHTML = `<h3>Detector preview</h3><p class="muted">Tap anywhere on the map to see what the detector should show there. Turn on 📡 to follow your GPS while walking.</p>`;
      return;
    }
    if (!d) { el.innerHTML = '<p class="muted">Loading…</p>'; return; }
    const t = state.target;
    let out = `<div class="row" style="justify-content:space-between"><h3>Detector here</h3>
      <span class="muted small">${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}${state.live ? ' · live' : ''}</span></div>`;
    if (t) {
      const only = d.shown.length === 1 && d.shown[0] === t;
      out += only ? `<p><span class="badge ok">Only ${ic(t)} ${html(E.CAT[t].name)} — guaranteed!</span></p>`
        : d.shown.includes(t) ? `<p><span class="badge no">${ic(t)} plus ${d.shown.length - 1} other type${d.shown.length > 2 ? 's' : ''}</span></p>`
          : `<p><span class="badge no">${ic(t)} ${html(E.CAT[t].name)} not in range</span></p>`;
    }
    out += '<div class="detlist">';
    if (d.roadside) out += `<div class="dt"><span>${ic('roadside')}</span><span>Roadside</span></div>`;
    d.shown.forEach((id) => { out += `<div class="dt ${id === t ? 't' : ''}"><span>${ic(id)}</span><span>${html(E.CAT[id].name)}</span></div>`; });
    d.hidden.forEach((id) => { out += `<div class="dt hid" title="Beyond the ${state.opts.maxShown}-icon limit"><span>${ic(id)}</span><span>${html(E.CAT[id].name)}</span></div>`; });
    out += '</div>';
    if (d.hidden.length) out += `<p class="muted small">Faded icons are further away than the ${state.opts.maxShown} nearest types, so they probably won't show.</p>`;
    if (d.inRange.length) {
      out += `<details><summary>Why? ${d.inRange.length} cell${d.inRange.length === 1 ? '' : 's'} in range</summary><table><tr><th>Dist.</th><th>Decor · source</th></tr>`;
      for (const { cell, d: dist } of d.inRange) {
        const seen = new Set();
        const src = cell.src.filter((s) => { const k = s.cat + s.name; if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 6)
          .map((s) => `${ic(s.cat)} ${html(s.name || E.CAT[s.cat].name)} <a class="small" href="https://www.openstreetmap.org/${{ n: 'node', w: 'way', r: 'relation' }[s.id[0]]}/${s.id.slice(1)}" target="_blank" rel="noopener">osm</a>`).join('<br>');
        out += `<tr><td>${Math.round(dist)} m</td><td>${src}</td></tr>`;
      }
      out += '</table></details>';
    }
    out += `<div class="row" style="margin-top:10px"><button class="btn sm" id="logHere">Log a real detector reading here</button>
      <button class="btn sm" id="clearProbe">Clear</button></div>`;
    el.innerHTML = out;
    $('#logHere').onclick = () => { state.cal.lat = p.lat; state.cal.lon = p.lon; state.cal.src = state.live ? 'gps' : 'map'; showTab('calibrate'); };
    $('#clearProbe').onclick = () => { state.probe = null; state.probeDet = null; renderDetector(); renderLegend(); map.redraw(); };
  }

  // ---- calibration ----
  function renderCalibrate() {
    const el = $('#p-calibrate');
    const c = state.cal;
    const all = [...E.CATEGORIES.map((x) => x.id), 'roadside'];
    let out = `<h3>Log a real detector reading</h3>
      <p class="muted small">Stand still, open the detector and wait for the icons. Then tap the map where you are (or use GPS), tick exactly the icons the game showed, and save. A few readings in varied places let the tool test which cell model matches the game.</p>
      <div class="row" style="margin-bottom:8px"><button class="btn sm" id="calGps">📍 Use my GPS</button>
      <span class="muted small">${c.lat != null ? `Location: ${c.lat.toFixed(5)}, ${c.lon.toFixed(5)} (${{ gps: 'GPS', typed: 'typed' }[c.src] || 'map tap'})` : 'Tap the map, use GPS, or type coordinates'}</span></div>
      <form id="calCoordsForm" class="row" style="margin-bottom:8px;flex-wrap:nowrap" autocomplete="off">
        <input id="calCoords" inputmode="decimal" placeholder="or type coordinates: 41.8318949, -88.1030305" style="flex:1;min-width:0;padding:6px 8px;border:1px solid var(--line);border-radius:8px">
        <button class="btn sm" type="submit">Set</button></form>
      <input id="calFilter" placeholder="Filter icons…" style="width:100%;padding:6px 8px;border:1px solid var(--line);border-radius:8px;margin-bottom:6px">
      <div class="chips" id="calChips">${all.map((id) => `<button class="chip ${c.sel.has(id) ? 'on' : ''}" data-id="${id}">${catLabel(id)}</button>`).join('')}</div>
      <input id="calNote" placeholder="Note (optional), e.g. 'icons appeared after 3 s'" value="${html(c.note)}" style="width:100%;padding:6px 8px;border:1px solid var(--line);border-radius:8px;margin-top:8px">
      <div class="row" style="margin-top:8px"><button class="btn primary" id="calSave" ${c.lat == null || !c.sel.size ? 'disabled' : ''}>Save reading</button>
      <span class="muted small">${c.sel.size} selected</span></div>`;
    out += `<h3 style="margin-top:16px">Readings (${state.readings.length})</h3>`;
    if (state.readings.length) {
      out += '<table>' + state.readings.slice().reverse().map((r) => `<tr><td class="small">${new Date(r.t).toLocaleDateString()}<br>${r.lat.toFixed(4)}, ${r.lon.toFixed(4)}</td><td class="icons">${r.observed.map((id) => (id === 'roadside' || E.CAT[id] ? ic(id) : '?')).join(' ')}</td><td><button class="btn sm" data-show="${r.id}">Show</button> <button class="btn sm" data-del="${r.id}">✕</button></td></tr>`).join('') + '</table>';
      const busy = !!state.calJob;
      out += `<div class="row" style="margin-top:10px"><button class="btn primary" id="calTest" ${busy ? 'disabled' : ''}>Test cell models against my readings</button>
        <button class="btn" id="calReport" ${busy ? 'disabled' : ''}>📋 Report for Claude</button></div>`;
      if (busy) out += jobCardHtml();
      if (state.calReport) out += `<div class="card"><p class="small" style="margin:0 0 6px">Report ready: tap <b>Copy</b> and paste it into your chat with Claude. It lists your readings, what the tool predicts there, and every mapped place within 200 m.</p>
        <textarea id="calReportText" readonly>${html(state.calReport)}</textarea>
        <div class="row"><button class="btn sm primary" id="calReportCopy">Copy</button><a class="btn sm" id="calReportDl" download="pikmin-decor-report.json">Download</a></div></div>`;
    }
    if (!state.readings.length) {
      out += `<p class="muted small">No readings yet. Save one above, then use these:</p>
      <div class="row"><button class="btn primary" disabled>Test cell models against my readings</button>
        <button class="btn" disabled>📋 Report for Claude</button></div>`;
    }
    if (state.calResults) out += calResultsHtml();
    out += `<details><summary>Export / import readings</summary>
      <p class="muted small">Export to back up your readings or send them to whoever is tuning the tool.</p>
      <textarea id="calExport" readonly>${html(exportJson())}</textarea>
      <div class="row"><button class="btn sm" id="calCopy">Copy</button><a class="btn sm" id="calDl" download="pikmin-decor-readings.json">Download</a></div>
      <p class="muted small" style="margin-top:10px">Import (paste exported JSON):</p>
      <textarea id="calImport" placeholder='{"readings":[…]}'></textarea>
      <button class="btn sm" id="calImportBtn">Import</button></details>`;
    el.innerHTML = out;
    const filt = $('#calFilter');
    filt.oninput = () => { const q = filt.value.toLowerCase(); el.querySelectorAll('#calChips .chip').forEach((b) => { b.style.display = b.textContent.toLowerCase().includes(q) ? '' : 'none'; }); };
    el.querySelectorAll('#calChips .chip').forEach((b) => b.onclick = () => {
      const id = b.dataset.id;
      if (c.sel.has(id)) c.sel.delete(id); else {
        if (id === 'roadside') c.sel.clear(); else c.sel.delete('roadside');
        c.sel.add(id);
      }
      c.note = $('#calNote').value; renderCalibrate();
    });
    $('#calNote').oninput = (e) => { c.note = e.target.value; };
    $('#calCoordsForm').onsubmit = (e) => {
      e.preventDefault();
      const r = parseCoords($('#calCoords').value);
      if (!r) { toast('Type coordinates as "latitude, longitude"'); return; }
      c.lat = r[0].lat; c.lon = r[0].lon; c.src = 'typed';
      frame(c.lat, c.lon, Math.max(map.zoom, 17));
      setProbe(c.lat, c.lon, false).then(renderCalibrate);
    };
    $('#calGps').onclick = () => locate((pos) => { c.lat = pos.lat; c.lon = pos.lon; c.src = 'gps'; c.acc = pos.acc; setProbe(pos.lat, pos.lon, false); frame(pos.lat, pos.lon, Math.max(map.zoom, 17)); renderCalibrate(); });
    $('#calSave').onclick = () => {
      state.readings.push({ id: Date.now(), t: new Date().toISOString(), lat: +c.lat.toFixed(7), lon: +c.lon.toFixed(7), src: c.src, acc: c.acc || null, observed: [...c.sel], note: c.note || '' });
      c.sel = new Set(); c.note = ''; state.calResults = null; state.calReport = null; persist(); toast('Reading saved'); renderCalibrate();
    };
    el.querySelectorAll('[data-del]').forEach((b) => b.onclick = () => { state.readings = state.readings.filter((r) => String(r.id) !== b.dataset.del); state.calResults = null; persist(); renderCalibrate(); });
    el.querySelectorAll('[data-show]').forEach((b) => b.onclick = () => { const r = state.readings.find((x) => String(x.id) === b.dataset.show); frame(r.lat, r.lon, 17.5); setProbe(r.lat, r.lon, false); });
    const t = $('#calTest'); if (t) t.onclick = () => runCalJob('test');
    const rp = $('#calReport'); if (rp) rp.onclick = () => runCalJob('report');
    bindJobCard();
    const rc = $('#calReportCopy'); if (rc) rc.onclick = () => copyText(state.calReport);
    try { const dl = $('#calReportDl'); if (dl) dl.href = URL.createObjectURL(new Blob([state.calReport], { type: 'application/json' })); } catch (e) { /* */ }
    $('#calCopy').onclick = () => copyText($('#calExport').value);
    try { $('#calDl').href = URL.createObjectURL(new Blob([exportJson()], { type: 'application/json' })); } catch (e) { /* */ }
    $('#calImportBtn').onclick = () => {
      try {
        const data = JSON.parse($('#calImport').value);
        const arr = Array.isArray(data) ? data : data.readings;
        let added = 0;
        for (const r of arr || []) {
          if (typeof r.lat !== 'number' || !Array.isArray(r.observed)) continue;
          if (!r.id) r.id = Date.now() + added;
          if (state.readings.some((x) => x.id === r.id)) continue;
          state.readings.push(r); added++;
        }
        persist(); state.calResults = null; toast(`Imported ${added} reading${added === 1 ? '' : 's'}`); renderCalibrate();
      } catch (e) { toast('Could not read that JSON'); }
    };
    el.querySelectorAll('[data-use]').forEach((b) => b.onclick = () => {
      const r = state.calResults.list[+b.dataset.use];
      Object.assign(state.opts, { grid: r.opts.grid, areaRule: r.opts.areaRule, radius: r.opts.radius, cuisineMode: r.opts.cuisineMode, hypotheses: (r.opts.hypotheses || []).slice() });
      toast('Model applied'); lastIndexKey = ''; state.calResults = null; renderSettings(); renderCalibrate(); analyze();
    });
  }
  function exportJson() {
    return JSON.stringify({ app: 'pikmin-decor-finder', version: APP_VERSION, exported: new Date().toISOString(), model: state.opts, mapData: 'OpenFreeMap ' + (vt.version || '?'), readings: state.readings }, null, 1);
  }
  // ---- long calibration jobs (Test models / Report for Claude) with live progress ----
  function jobCardHtml() {
    const j = state.calJob;
    return `<div class="card jobcard" id="jobCard" aria-live="polite">
      <div class="row" style="flex-wrap:nowrap"><span class="spinner" aria-hidden="true"></span>
        <b id="jobStage" style="flex:1;font-size:14px;line-height:1.3">${html(j.stage)}</b><span class="muted small" id="jobTime">0 s</span></div>
      <div class="bar ${j.pct == null ? 'ind' : ''}" id="jobBarWrap"><i id="jobBar" style="width:${j.pct == null ? 30 : Math.round(j.pct * 100)}%"></i></div>
      <div class="muted small" id="jobNote">${html(j.note || '')}</div>
      <div class="row" style="margin-top:6px"><button class="btn sm" id="jobSkip" ${j.canSkip ? '' : 'hidden'}>Skip extra data</button>
        <button class="btn sm" id="jobCancel">Cancel</button></div></div>`;
  }
  function bindJobCard() {
    const j = state.calJob; if (!j) return;
    const sk = $('#jobSkip'); if (sk) sk.onclick = () => { j.skip = true; if (j.onSkip) j.onSkip(); };
    const cc = $('#jobCancel'); if (cc) cc.onclick = () => { j.cancelled = true; if (j.onSkip) j.onSkip(); };
  }
  /** Update the progress card in place (cheap, no full re-render). */
  function jobUpdate(patch) {
    const j = state.calJob; if (!j) return;
    Object.assign(j, patch);
    const st = $('#jobStage'); if (st) st.textContent = j.stage;
    const bw = $('#jobBarWrap'), bar = $('#jobBar');
    if (bw && bar) { bw.classList.toggle('ind', j.pct == null); bar.style.width = (j.pct == null ? 30 : Math.round(j.pct * 100)) + '%'; }
    const nt = $('#jobNote'); if (nt) nt.textContent = j.note || '';
    const sk = $('#jobSkip'); if (sk) sk.hidden = !j.canSkip;
  }
  const tick = () => new Promise((r) => setTimeout(r, 0));
  async function runCalJob(kind) {
    if (state.calJob || !state.readings.length) return;
    const job = state.calJob = { kind, stage: 'Starting…', pct: null, t0: Date.now(), note: '', canSkip: false, skip: false, cancelled: false };
    renderCalibrate();
    if (innerWidth < 900 && sheetFrac < 0.42) setSheet(0.5);
    const card = $('#jobCard'); if (card && card.scrollIntoView) card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    const clock = setInterval(() => {
      const el = $('#jobTime'); if (el) el.textContent = Math.round((Date.now() - job.t0) / 1000) + ' s';
    }, 250);
    try {
      // 1) map data around every reading
      const keys = new Set();
      for (const r of state.readings) E.tilesForBBox(E.expandBBox({ s: r.lat, n: r.lat, w: r.lon, e: r.lon }, 320)).forEach((k) => keys.add(k));
      jobUpdate({ stage: 'Loading map data…', pct: 0 });
      const errs = await ensureTiles([...keys], (d, n) => jobUpdate({ stage: `Loading map data… ${d}/${n}`, pct: d / n }));
      if (job.cancelled) throw new Error('cancelled');
      // 2) extra data OpenFreeMap lacks — ONE request for all readings, skippable
      let extra = 'off';
      if (state.settings.cuisine !== 'never') {
        jobUpdate({ stage: 'Asking for extra data (cuisines; appliance, pastry & craft shops)…', pct: null, canSkip: true,
          note: 'This uses the busy public Overpass server and can take up to 40 s. You can skip it.' });
        const skipped = new Promise((res) => { job.onSkip = () => res('skip'); });
        // the server recently said "busy": wait out the pause (with a countdown) instead of giving up
        while (cuisineQ.cooldownUntil > Date.now() && !job.skip && !job.cancelled) {
          const left = Math.ceil((cuisineQ.cooldownUntil - Date.now()) / 1000);
          jobUpdate({ stage: `Extra-data server asked us to wait… retrying in ${left} s`, pct: null });
          await Promise.race([new Promise((r) => setTimeout(r, 500)), skipped]);
        }
        if (!job.skip && !job.cancelled) jobUpdate({ stage: 'Asking for extra data (cuisines; appliance, pastry & craft shops)…' });
        try {
          if (job.skip || job.cancelled) throw Object.assign(new Error('skip'), { skip: true });
          const ans = await Promise.race([overpassOnce(E.topupAroundQuery(state.readings, 260)), skipped]);
          if (ans === 'skip') extra = job.cancelled ? 'cancelled' : 'skipped';
          else { state.store.addExtra(E.parseTopupAround(ans)); extra = 'loaded'; }
        } catch (e) { extra = e.skip ? (job.cancelled ? 'cancelled' : 'skipped') : 'unavailable (' + (e.message || e) + ')'; }
        job.onSkip = null;
        jobUpdate({ canSkip: false, note: '' });
        if (job.cancelled) throw new Error('cancelled');
      }
      // 3) score every model variant without freezing the page
      const variants = E.modelVariants(state.opts);
      jobUpdate({ stage: `Scoring ${variants.length} cell models…`, pct: 0, note: `${state.readings.length} reading${state.readings.length === 1 ? '' : 's'}` });
      await tick();
      const list = await E.evaluateModelsAsync(state.store, state.readings, variants,
        (f) => jobUpdate({ stage: `Scoring ${variants.length} cell models… ${Math.round(f * 100)}%`, pct: f }), () => job.cancelled);
      if (!list) throw new Error('cancelled');
      const current = E.evaluateModels(state.store, state.readings, [state.opts])[0];
      state.calResults = { list, current, errs: errs.length };
      if (kind === 'report') {
        jobUpdate({ stage: 'Writing report…', pct: 1 });
        await tick();
        const report = {
          app: 'pikmin-decor-finder', version: APP_VERSION, engine: E.ENGINE_VERSION, made: new Date().toISOString(),
          mapData: 'OpenFreeMap ' + (vt.version || '?'), extraLookups: extra, seconds: Math.round((Date.now() - job.t0) / 1000),
          model: state.opts,
          readings: state.readings.map((r) => {
            const pred = E.predictAt(state.store, r.lat, r.lon, state.opts);
            const sc = E.scoreReading(pred, r.observed);
            return { lat: r.lat, lon: r.lon, note: r.note || undefined, observed: r.observed, predicted: pred, gameOnly: sc.missing, toolOnly: sc.extra,
              nearby: E.nearbyPlaces(state.store, r.lat, r.lon, 200, state.opts).slice(0, 80).map((x) => `${x.d}m ${x.name || '(no name)'} [${x.osm}] -> ${x.decor.join(',') || '-'}`) };
          }),
          ranking: list.slice(0, 10).map((x) => ({ score: Math.round(x.score * 100), exact: `${x.exact}/${x.n}`, model: x.label })),
        };
        state.calReport = JSON.stringify(report, null, 1);
      }
      toast(kind === 'report' ? 'Report ready' : 'Models tested');
    } catch (e) {
      if (e.message !== 'cancelled') toast((kind === 'report' ? 'Report' : 'Test') + ' failed: ' + (e.message || e)); else toast('Cancelled');
    } finally {
      clearInterval(clock);
      state.calJob = null;
      renderCalibrate();
    }
  }
  function calResultsHtml() {
    const { list, current, errs } = state.calResults;
    const top = list.slice(0, 8);
    let out = `<h3 style="margin-top:14px">Model fit</h3>
      <p class="muted small">Score = average overlap between predicted and observed icons (100% = identical). Exact = readings matched perfectly.${errs ? ` ⚠️ ${errs} map area(s) failed to load.` : ''}</p>
      <table><tr><th>Score</th><th>Exact</th><th>Model</th><th></th></tr>`;
    top.forEach((r, i) => {
      out += `<tr><td><b>${Math.round(r.score * 100)}%</b></td><td>${r.exact}/${r.n}</td><td class="small">${html(r.label)}</td><td><button class="btn sm" data-use="${i}">Use</button></td></tr>`;
    });
    out += '</table>';
    if (current) {
      out += `<p class="small">Current model: <b>${Math.round(current.score * 100)}%</b> (${current.exact}/${current.n} exact)</p>`;
      const bad = current.details.filter((d) => d.missing.length || d.extra.length);
      if (bad.length) {
        out += `<details><summary>Mismatches with the current model (${bad.length})</summary><table>`;
        for (const d of bad) {
          const r = state.readings.find((x) => x.id === d.id);
          out += `<tr><td class="small">${r ? r.lat.toFixed(4) + ', ' + r.lon.toFixed(4) : ''}</td><td class="small">${d.missing.length ? 'Game showed, tool missed: ' + d.missing.map(catLabel).join(', ') + '<br>' : ''}${d.extra.length ? 'Tool predicted, game didn\'t: ' + d.extra.map(catLabel).join(', ') : ''}</td></tr>`;
        }
        out += '</table><p class="muted small">"Game showed, tool missed" often means the game has a place (from Foursquare or older OSM data) that today\'s OSM lacks. "Tool predicted" can mean the place was added to OSM after the game\'s last map update.</p></details>';
      }
    }
    return out;
  }

  // ---- settings ----
  function renderSettings() {
    const el = $('#p-settings');
    const o = state.opts, s = state.settings;
    const opt = (v, label, cur) => `<option value="${html(v)}" ${String(v) === String(cur) ? 'selected' : ''}>${html(label)}</option>`;
    el.innerHTML = `<h3>Cell model</h3>
      <div class="kv">
        <label for="sGrid">Cell grid</label><select id="sGrid">${Object.entries(E.GRID_LABELS).map(([k, v]) => opt(k, v, o.grid)).join('')}</select>
        <label for="sArea">Parks, water…</label><select id="sArea">${opt('center', 'Count a cell if its centre is inside', o.areaRule)}${opt('overlap', 'Count a cell if any part overlaps', o.areaRule)}</select>
        <label for="sCuis">Cuisine places</label><select id="sCuis">${opt('both', 'Also count as Restaurant/Burger', o.cuisineMode)}${opt('specific', 'Cuisine decor only', o.cuisineMode)}</select>
        <label for="sBridge">Bridges</label><select id="sBridge">${opt('named', 'Named bridges only', o.bridgeMode)}${opt('all', 'All bridge=yes ways', o.bridgeMode)}${opt('off', 'Ignore bridges', o.bridgeMode)}</select>
        <label for="sRad">Detector range (m)</label><input id="sRad" type="number" min="20" max="300" step="5" value="${o.radius}">
        <label for="sMax">Max icons shown</label><input id="sMax" type="number" min="1" max="12" value="${o.maxShown}">
      </div>
      <p class="small" style="margin:10px 0 4px"><b>Unconfirmed rules</b> (Calibrate tests these for you):</p>
      ${Object.entries(E.HYPOTHESES).filter(([, H]) => !H.untested).map(([k, H]) => `<label class="small" style="display:flex;gap:8px;align-items:center;margin:4px 0"><input type="checkbox" data-hyp="${k}" ${(o.hypotheses || []).includes(k) ? 'checked' : ''}> ${ic(H.cat)} ${html(H.label)}</label>`).join('')}
      <p class="muted small">Defaults come from Pikipedia (100 m range, cell centre must be in range). S2 level 17 is the best guess so far: about 6 of its cells fit in the 100 m circle, matching the 6–7 icon limit. Use Calibrate to check.</p>
      <h3 style="margin-top:14px">Data</h3>
      <p class="small">Places, parks and water come from <b>OpenFreeMap</b> (OpenStreetMap data${vt.version ? `, extract of <b>${html(vt.version)}</b>` : ''}, refreshed weekly). The game refreshed its own map in October 2026, so places added to OSM since then can show here but not in the game.</p>
      <div class="kv">
        <label for="sCuisine">Extra lookups</label><select id="sCuisine">${opt('auto', 'Only when a decor that needs them is chosen', s.cuisine)}${opt('always', 'Always (more accurate overlaps, slower)', s.cuisine)}${opt('never', 'Never', s.cuisine)}</select>
      </div>
      <p class="muted small">OpenFreeMap's data leaves out restaurant cuisines and three shop types (appliance, pastry, craft). Sushi, Italian, Ramen, Curry, Mexican, Korean, Sweetshop, Appliances Store and Stationery Store therefore use a small extra lookup on the public Overpass server, which is often busy. The app sends one request at a time and waits at least 30 s after a busy answer. With "Always", other decor types also count these places as overlaps.</p>
      <div class="row"><button class="btn sm" id="sClear">Reload map data</button></div>
      <h3 style="margin-top:14px">Display</h3>
      <div class="kv">
        <label for="sBase">Base map</label><select id="sBase">${Object.entries(BASEMAPS).map(([k, v]) => opt(k, v.label, s.basemap)).join('')}</select>
        <label for="sOp">Heatmap opacity</label><input id="sOp" type="range" min="0.15" max="0.9" step="0.05" value="${s.heatOpacity}">
      </div>
      <p class="muted small" style="margin-top:14px">v${APP_VERSION} · engine ${E.ENGINE_VERSION}</p>`;
    const on = (id, fn) => { $(id).onchange = fn; };
    const remodel = () => { lastIndexKey = ''; persist(); analyze(); };
    on('#sGrid', (e) => { o.grid = e.target.value; remodel(); });
    el.querySelectorAll('[data-hyp]').forEach((cb) => cb.onchange = () => {
      const set = new Set(o.hypotheses || []); if (cb.checked) set.add(cb.dataset.hyp); else set.delete(cb.dataset.hyp);
      o.hypotheses = [...set]; remodel();
    });
    on('#sArea', (e) => { o.areaRule = e.target.value; remodel(); });
    on('#sCuis', (e) => { o.cuisineMode = e.target.value; remodel(); });
    on('#sBridge', (e) => { o.bridgeMode = e.target.value; remodel(); });
    on('#sRad', (e) => { o.radius = Math.max(20, Math.min(300, +e.target.value || 100)); remodel(); });
    on('#sMax', (e) => { o.maxShown = Math.max(1, Math.min(12, +e.target.value || 6)); remodel(); });
    on('#sCuisine', (e) => { s.cuisine = e.target.value; retryCuisine(); });
    on('#sBase', (e) => { s.basemap = e.target.value; applyBasemap(); placeAttr(); persist(); });
    $('#sOp').oninput = (e) => { s.heatOpacity = +e.target.value; map.redraw(); persist(); };
    $('#sClear').onclick = () => { state.store.clear(); vt.data.clear(); vt.order = []; applyBasemap(); toast('Reloading map data'); remodel(); };
  }

  function renderHelp() {
    $('#p-help').innerHTML = `<h3>How it works</h3>
      <p class="small">The game decides a seedling's decor from the map <b>cell</b> it was found in. The detector looks at every cell whose <b>centre</b> is within <b>100 m</b> of you and shows the decor types in those cells. One seedling is always one of the shown types. So if only one type is in range, that seedling is guaranteed to be that type.</p>
      <p class="small">This tool loads OpenStreetMap data for the area from OpenFreeMap's ready-made map files (fast, no limits). It works out each cell's decor types, then tests every point on the map to see which types the detector would list there. <b>📍 Find nearest</b> finds the closest spot where only your chosen type shows. It checks everything within 2 km of you, then (deep search) goes through every place of that type within 25 km, nearest first, until one works; press Stop any time. <b>🌍 Far search</b> is for rare types like Mountain, Beach, Zoo or Theme Park: it looks further and further out (up to 3,000 km) and lists the nearest places of that type; tap <b>Find spot</b> on one to check it. <b>🔍</b> jumps to an address, place name or coordinates.</p>
      <h3>Colours</h3>
      <p class="small"><b style="color:${LEVEL_COLORS[0]}">Green</b>: only your decor type in range. <b style="color:#a16207">Yellow</b>/<b style="color:${LEVEL_COLORS[2]}">orange</b>/<b style="color:${LEVEL_COLORS[3]}">red</b>: 1/2/3+ other types too. Uncoloured: your type is out of range. Cells with your type are outlined green; other decor cells are grey.</p>
      <h3>Tips in the game</h3>
      <ul class="small">
        <li>The detector's icon list stays fixed until you move <b>25 m</b> from where it last scanned. Open the detector only once you're standing in the green zone. If the icons look stale, walk 25 m away and come back.</li>
        <li>Check the icons the game shows before using the detector. If only your type appears, you're set.</li>
        <li>Choose spots with a big safe zone so GPS drift doesn't push you out.</li>
      </ul>
      <h3>Limits</h3>
      <ul class="small">
        <li>The game also uses Foursquare and maybe other sources, so some decor places aren't in OSM. The game also updates its map copy only occasionally (most recently October 2026).</li>
        <li>Cuisine decor (Sushi, Italian, Ramen, Curry, Mexican, Korean) needs an extra lookup on the busy public Overpass server, so it can be slow or unavailable.</li>
        <li>Waterside covers lakes, ponds and rivers. The sea isn't counted, which may not match the game.</li>
        <li>The cell grid and the polygon rules aren't published. Use <b>Calibrate</b> to log real detector readings and test which model matches.</li>
        <li>Weather and event decor don't depend on location and aren't covered.</li>
      </ul>
      <p class="muted small">Data © OpenStreetMap contributors (ODbL), served by OpenFreeMap (OpenMapTiles schema); cuisine lookups via the Overpass API; address search by Photon (komoot) with Nominatim as backup. Tag mapping from Pikipedia's Decor Pikmin page. Unofficial fan tool; not affiliated with Niantic or Nintendo.</p>`;
  }

  // ---- picker ----
  function openPicker() {
    $('#picker').classList.add('on');
    const s = $('#pickSearch'); s.value = ''; renderPicker(''); setTimeout(() => s.focus(), 50);
  }
  function renderPicker(q) {
    const counts = new Map();
    if (state.index) for (const c of state.index.cells.values()) for (const id of c.cats) counts.set(id, (counts.get(id) || 0) + 1);
    q = q.toLowerCase();
    const items = E.CATEGORIES.filter((c) => !q || c.name.toLowerCase().includes(q) || c.tags.some(([k, v]) => (k + '=' + v).includes(q)) || c.cuisine.some((x) => x.includes(q)))
      .slice().sort((a, b) => (counts.get(b.id) || 0) - (counts.get(a.id) || 0) || a.index - b.index);
    $('#pickList').innerHTML = (state.target ? `<button class="pi" data-id=""><span class="ico">🗺️</span><span>Explore all (no target)</span></button>` : '') +
      items.map((c) => `<button class="pi ${c.id === state.target ? 'on' : ''}" data-id="${c.id}"><span class="ico">${ic(c.id)}</span><span>${html(c.name)}<br><span class="muted small">${html([...c.tags.map((t) => t.join('=')), ...(c.cuisine.length ? ['cuisine=' + c.cuisine.join('/')] : [])].join(', ') + (E.TOPUP_CATS.has(c.id) ? ' · extra lookup, can be slow' : ''))}</span></span>
        <span class="cnt">${counts.get(c.id) ? `<b>${counts.get(c.id)}</b> in view` : ''}</span></button>`).join('');
    $('#pickList').querySelectorAll('.pi').forEach((b) => b.onclick = () => { $('#picker').classList.remove('on'); setTarget(b.dataset.id || null); });
  }
  function setTarget(id) {
    state.target = id;
    state.nearest = null; nearestToken++;
    state.far = null; farToken++;
    runTarget(); persist(); renderAll(); map.redraw(); showTab('spots');
    if (map.zoom < MIN_LOAD_ZOOM) toast('Zoom in to search');
    analyze();
  }

  // ---- tabs + sheet ----
  function showTab(name) {
    state.tab = name;
    document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
    document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('on', p.id === 'p-' + name));
    if (name === 'calibrate') renderCalibrate();
    if (name === 'settings') renderSettings();
    if (innerWidth < 900 && sheetFrac < 0.3) setSheet(0.42);
  }
  let sheetFrac = 0.42;
  function setSheet(f) {
    sheetFrac = Math.max(0.12, Math.min(0.88, f));
    document.documentElement.style.setProperty('--sheet-h', (sheetFrac * 100).toFixed(1) + 'vh');
    placeAttr();
  }
  (function bindGrab() {
    const g = $('#grab'); let start = null;
    g.addEventListener('pointerdown', (e) => { g.setPointerCapture(e.pointerId); start = { y: e.clientY, f: sheetFrac, moved: false }; });
    g.addEventListener('pointermove', (e) => { if (!start) return; const dy = e.clientY - start.y; if (Math.abs(dy) > 4) start.moved = true; setSheet(start.f - dy / innerHeight); });
    g.addEventListener('pointerup', () => { if (start && !start.moved) setSheet(sheetFrac > 0.3 ? 0.14 : 0.42); start = null; });
  })();

  // ---- geolocation ----
  function locate(cb) {
    if (!navigator.geolocation) { toast('Location is not available in this browser'); return; }
    navigator.geolocation.getCurrentPosition((p) => {
      const pos = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy };
      state.me = pos; cb(pos); map.redraw();
    }, (err) => toast('Location error: ' + err.message), { enableHighAccuracy: true, timeout: 15000, maximumAge: 5000 });
  }
  let watchId = null;
  function toggleLive() {
    state.live = !state.live;
    $('#btnLive').classList.toggle('on', state.live);
    if (!state.live) { if (watchId != null) navigator.geolocation.clearWatch(watchId); watchId = null; toast('Live detector off'); return; }
    if (!navigator.geolocation) { toast('Location is not available'); state.live = false; $('#btnLive').classList.remove('on'); return; }
    toast('Live detector on: following your GPS');
    let first = true;
    watchId = navigator.geolocation.watchPosition((p) => {
      state.me = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy };
      const sx = map.toScreen(state.me.lat, state.me.lon);
      if (first || sx[0] < map.w * 0.2 || sx[0] > map.w * 0.8 || sx[1] < map.h * 0.15 || sx[1] > map.h * 0.6) {
        map.setView(state.me.lat, state.me.lon, first ? Math.max(map.zoom, 17) : null);
        first = false;
      }
      setProbe(state.me.lat, state.me.lon, false).then(() => {
        const d = state.probeDet;
        if (d && state.target) {
          const only = d.shown.length === 1 && d.shown[0] === state.target;
          statusState.main = only ? `✅ Here: only ${ic(state.target)} ${html(E.CAT[state.target].name)}` : `Here: ${d.roadside ? ic('roadside') : d.shown.map((id) => ic(id)).join(' ')}`;
          renderStatus();
        }
      });
    }, (err) => toast('Location error: ' + err.message), { enableHighAccuracy: true, maximumAge: 2000 });
  }

  function copyText(t) {
    const done = () => toast('Copied');
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(t).then(done, () => fallback());
    else fallback();
    function fallback() {
      const ta = document.createElement('textarea'); ta.value = t; document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); done(); } catch (e) { toast('Copy failed: select and copy manually'); }
      ta.remove();
    }
  }

  // --------------------------------------------------------------------------
  // Address search: Photon (komoot) with Nominatim as backup. Searches only
  // on submit, at most one request per second, results cached.
  // --------------------------------------------------------------------------
  const geoCache = new Map();
  let lastGeo = 0;
  function parseCoords(q) {
    const m = q.trim().match(/^(-?\d{1,2}(?:\.\d+)?)\s*[,;\s]\s*(-?\d{1,3}(?:\.\d+)?)$/);
    if (!m) return null;
    const lat = +m[1], lon = +m[2];
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
    return [{ lat, lon, title: `${lat.toFixed(5)}, ${lon.toFixed(5)}`, sub: 'Coordinates' }];
  }
  async function fetchJson(url, ms) {
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), ms || 10000);
    try {
      const res = await fetch(url, { signal: ctl.signal, headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    } finally { clearTimeout(timer); }
  }
  async function geocode(q) {
    const key = q.trim().toLowerCase();
    if (geoCache.has(key)) return geoCache.get(key);
    const wait = 1100 - (Date.now() - lastGeo);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastGeo = Date.now();
    let results;
    try {
      const u = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=6&lat=${map.lat.toFixed(4)}&lon=${map.lon.toFixed(4)}`;
      const j = await fetchJson(u, 10000);
      results = (j.features || []).map((f) => {
        const p = f.properties || {}, [lon, lat] = f.geometry.coordinates;
        const street = [p.housenumber, p.street].filter(Boolean).join(' ');
        const title = p.name || street || p.city || p.state || q;
        const sub = [p.name ? street : '', p.district, p.city, p.state, p.country].filter((x, i, a) => x && x !== title && a.indexOf(x) === i).join(', ');
        return { lat, lon, title, sub };
      });
    } catch (e) {
      // backup: Nominatim (OpenStreetMap's own search)
      await new Promise((r) => setTimeout(r, 1100));
      const j = await fetchJson(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&q=${encodeURIComponent(q)}`, 12000);
      results = (j || []).map((r) => {
        const parts = String(r.display_name || '').split(', ');
        return { lat: +r.lat, lon: +r.lon, title: r.name || parts[0], sub: parts.slice(r.name ? 1 : 1).join(', ') };
      });
    }
    geoCache.set(key, results);
    return results;
  }
  function openSearch() {
    $('#search').hidden = false;
    const inp = $('#searchInput'); inp.focus(); inp.select();
  }
  function closeSearch() { $('#search').hidden = true; $('#searchResults').innerHTML = ''; }
  function goTo(r) {
    closeSearch();
    state.searchPin = { lat: r.lat, lon: r.lon };
    frame(r.lat, r.lon, Math.max(16.5, Math.min(map.zoom, 17.5)));
    toast(r.title);
  }
  async function runSearch(q) {
    const box = $('#searchResults');
    if (!q.trim()) return;
    const coords = parseCoords(q);
    if (coords) { goTo(coords[0]); return; }
    box.innerHTML = '<div class="note">Searching…</div>';
    try {
      const res = await geocode(q);
      if (!res.length) { box.innerHTML = '<div class="note">No places found. Try adding a city or postcode.</div>'; return; }
      if (res.length === 1) { goTo(res[0]); return; }
      box.innerHTML = res.map((r, i) => `<button class="sr" data-i="${i}">${html(r.title)}<small>${html(r.sub)}</small></button>`).join('');
      box.querySelectorAll('.sr').forEach((b) => b.onclick = () => goTo(res[+b.dataset.i]));
    } catch (e) {
      box.innerHTML = `<div class="note">⚠️ Search is unavailable right now (${html(e.name === 'AbortError' ? 'timed out' : e.message)}). You can also type coordinates, e.g. 41.8536, -87.7367.</div>`;
    }
  }

  // --------------------------------------------------------------------------
  // Wire up
  // --------------------------------------------------------------------------
  $('#pick').onclick = openPicker;
  $('#pickClose').onclick = () => $('#picker').classList.remove('on');
  $('#picker').onclick = (e) => { if (e.target.id === 'picker') $('#picker').classList.remove('on'); };
  $('#pickSearch').oninput = (e) => renderPicker(e.target.value);
  document.querySelectorAll('#tabs button').forEach((b) => b.onclick = () => showTab(b.dataset.tab));
  $('#btnLocate').onclick = () => locate((pos) => { frame(pos.lat, pos.lon, Math.max(map.zoom, 16.5)); });
  $('#btnLive').onclick = toggleLive;
  $('#btnSearch').onclick = openSearch;
  $('#searchClose').onclick = closeSearch;
  $('#searchForm').onsubmit = (e) => { e.preventDefault(); runSearch($('#searchInput').value); };
  $('#searchInput').onkeydown = (e) => { if (e.key === 'Escape') closeSearch(); };
  $('#btnCells').classList.toggle('on', state.settings.showCells);
  $('#btnHeat').classList.toggle('on', state.settings.showHeat);
  $('#btnCells').onclick = () => { state.settings.showCells = !state.settings.showCells; $('#btnCells').classList.toggle('on', state.settings.showCells); persist(); map.redraw(); };
  $('#btnHeat').onclick = () => { state.settings.showHeat = !state.settings.showHeat; $('#btnHeat').classList.toggle('on', state.settings.showHeat); persist(); renderLegend(); map.redraw(); };
  addEventListener('resize', placeAttr);

  setSheet(innerWidth < 900 ? 0.42 : 0.42);
  renderHelp(); renderSettings(); renderAll();
  if (!saved.view) toast('Tap ◎ to jump to your location', 4000);
  analyze();
  window.PBApp = { state, map, analyze, setTarget, setProbe };
})();
