/* global maplibregl, deck, TwinPhysics, TwinLive, TWIN_META, TWIN_BUILDINGS, TWIN_TREES, TWIN_PACKED, TWIN_GEO */
(async function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const P = TwinPhysics, G = TWIN_GEO;
  const nextFrame = () => new Promise((r) => setTimeout(r, 0));

  // ---------- 1. Data ----------
  async function gunzipBase64(b64) {
    const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const stream = new Blob([bin]).stream().pipeThrough(new DecompressionStream("gzip"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  let T;
  try { T = P.decodeLayers(TWIN_META, await gunzipBase64(TWIN_PACKED)); }
  catch (e) { $("loading-text").textContent = "This browser cannot open the data. Use a recent Chrome, Edge, Firefox or Safari."; throw e; }
  const { nx, ny } = T, res = T.meta.res, [HX, HY] = G.half;

  // Local metres (x east, y north, origin = model centre) <-> lon/lat (affine fit, < 0.3 m error)
  const toLL = (x, y) => [G.lon[0] + G.lon[1] * x + G.lon[2] * y, G.lat[0] + G.lat[1] * x + G.lat[2] * y];
  const det = G.lon[1] * G.lat[2] - G.lon[2] * G.lat[1];
  const toXY = (lon, lat) => {
    const a = lon - G.lon[0], b = lat - G.lat[0];
    return [(G.lat[2] * a - G.lon[2] * b) / det, (G.lon[1] * b - G.lat[1] * a) / det];
  };
  const cellAt = (lon, lat) => {
    const [x, y] = toXY(lon, lat);
    const c = Math.floor((x + HX) / res), r = Math.floor((HY - y) / res);
    return c < 0 || c >= nx || r < 0 || r >= ny ? null : r * nx + c;
  };
  const [NW, NE, SE, SW] = G.corners;

  // ---------- 2. Colour scales ----------
  const UTCI_FIXED = [[18, [49, 54, 149]], [26, [69, 117, 180]], [29, [116, 173, 209]], [32, [254, 224, 144]], [35, [253, 174, 97]],
    [38, [244, 109, 67]], [42, [215, 48, 39]], [46, [165, 0, 38]], [50, [103, 0, 31]], [54, [45, 0, 40]]];
  const SPECTRAL = [[0, [43, 131, 186]], [0.2, [128, 205, 193]], [0.4, [255, 255, 191]], [0.6, [253, 174, 97]], [0.8, [215, 25, 28]], [1, [110, 0, 60]]];
  const DIVERGE = [[0, [33, 102, 172]], [0.25, [146, 197, 222]], [0.5, [247, 247, 247]], [0.75, [244, 165, 130]], [1, [178, 24, 43]]];
  const MODES = {
    utci: { title: "Heat stress, UTCI", unit: "°C", fixed: UTCI_FIXED, fixedTicks: [18, 26, 32, 38, 46, 54] },
    cat: { title: "UTCI heat-stress category" },
    tmrt: { title: "Mean radiant temperature", unit: "°C", fixed: SPECTRAL.map(([t, c]) => [20 + t * 55, c]), fixedTicks: [20, 35, 50, 65, 75] },
    ts: { title: "Ground surface temperature", unit: "°C", fixed: SPECTRAL.map(([t, c]) => [25 + t * 45, c]), fixedTicks: [25, 40, 55, 70] },
    delta: { title: "Scenario − today's baseline, UTCI", unit: "°C", diverging: true },
    wind: { title: "Street-level wind (10 m equivalent)", unit: "m/s", fixed: [[0.5, [255, 255, 204]], [1, [199, 233, 180]], [1.5, [127, 205, 187]], [2, [65, 182, 196]], [3, [29, 145, 192]], [4, [34, 94, 168]], [6, [12, 44, 132]]], fixedTicks: [0.5, 1, 2, 3, 4, 6] },
    diff: { title: "Live twin − SOLWEIG-GPU, UTCI", unit: "°C", diverging: true, span: 6 },
  };
  function interp(stops, v) {
    if (v <= stops[0][0]) return stops[0][1];
    for (let k = 1; k < stops.length; k++) if (v <= stops[k][0]) {
      const [v0, a] = stops[k - 1], [v1, b] = stops[k], f = (v - v0) / (v1 - v0);
      return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
    }
    return stops[stops.length - 1][1];
  }
  function percentiles(arr, p0, p1) {
    const s = []; for (let i = 0; i < arr.length; i += 5) if (!Number.isNaN(arr[i])) s.push(arr[i]);
    s.sort((a, b) => a - b);
    return [s[Math.floor(s.length * p0)], s[Math.min(s.length - 1, Math.floor(s.length * p1))]];
  }
  function quantiles(arr, n) {
    const s = []; for (let i = 0; i < arr.length; i += 3) if (!Number.isNaN(arr[i])) s.push(arr[i]);
    s.sort((a, b) => a - b);
    return Array.from({ length: n + 1 }, (_, k) => s[Math.min(s.length - 1, Math.round((k / n) * 0.98 * (s.length - 1) + 0.01 * (s.length - 1)))]);
  }
  const ticksFor = (lo, hi, n = 5) => Array.from({ length: n }, (_, k) => lo + ((hi - lo) * k) / (n - 1));

  // ---------- 3. SOLWEIG-GPU stored layers ----------
  const SWM = T.meta.solweig, swCache = {};
  const swHas = (h) => !!(SWM && SRC === HW && SWM.hours.includes(h));
  function swLayer(kind, h) {
    const key = kind + h; if (swCache[key]) return swCache[key];
    const L = T.layers[`sw_${kind}_${h}`], [off, q] = SWM[`q_${kind}`], out = new Float32Array(T.n);
    for (let i = 0; i < T.n; i++) out[i] = T.lc[i] === 2 || L[i] === 255 ? NaN : L[i] / q + off;
    return (swCache[key] = out);
  }
  function statsOf(utci, tmrt, ts) {
    let su = 0, st = 0, ss = 0, n = 0; const cls = new Array(P.UTCI_CLASSES.length).fill(0);
    for (let i = 0; i < utci.length; i++) {
      const u = utci[i]; if (Number.isNaN(u)) continue;
      su += u; st += tmrt[i]; ss += ts[i]; n++; cls[P.utciClass(u)]++;
    }
    return { utci: su / n, tmrt: st / n, ts: ss / n, classShare: cls.map((c) => c / n) };
  }

  // ---------- 4. Map + basemaps ----------
  const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services";
  const rasterStyle = (base, labels, attribution) => ({
    version: 8,
    sources: {
      base: { type: "raster", tiles: base, tileSize: 256, maxzoom: 19, attribution },
      labels: { type: "raster", tiles: labels, tileSize: 256, maxzoom: 19 },
    },
    layers: [{ id: "base", type: "raster", source: "base" }, { id: "labels", type: "raster", source: "labels" }],
  });
  const BASEMAPS = {
    satellite: rasterStyle([`${ESRI}/World_Imagery/MapServer/tile/{z}/{y}/{x}`],
      [`${ESRI}/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}`],
      "Imagery © Esri, Maxar, Earthstar Geographics"),
    dark: rasterStyle(["a", "b", "c", "d"].map((s) => `https://${s}.basemaps.cartocdn.com/dark_nolabels/{z}/{x}/{y}@2x.png`),
      ["a", "b", "c", "d"].map((s) => `https://${s}.basemaps.cartocdn.com/dark_only_labels/{z}/{x}/{y}@2x.png`),
      "© OpenStreetMap contributors © CARTO"),
    streets: "https://tiles.openfreemap.org/styles/liberty",
  };
  let baseName = "satellite";
  const map = new maplibregl.Map({
    container: "map", style: BASEMAPS.satellite, center: G.center, zoom: 15.15, pitch: 55, bearing: -18,
    maxPitch: 80, minZoom: 9, maxZoom: 19.5, attributionControl: { compact: true }, antialias: true,
  });
  map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), "bottom-right");
  map.addControl(new maplibregl.ScaleControl({ unit: "metric" }), "bottom-right");
  function applyLabels() {
    const show = $("show-labels").checked;
    const style = map.getStyle(); if (!style) return;
    for (const l of style.layers) {
      if (l.id === "labels" || l.type === "symbol") map.setLayoutProperty(l.id, "visibility", show ? "visible" : "none");
      if (l.type === "fill-extrusion") map.setLayoutProperty(l.id, "visibility", "none");   // our own buildings instead
    }
  }
  map.on("styledata", applyLabels);
  document.querySelectorAll("[data-base]").forEach((b) => b.addEventListener("click", () => {
    baseName = b.dataset.base; map.setStyle(BASEMAPS[baseName]);
    document.querySelectorAll("[data-base]").forEach((x) => x.classList.toggle("active", x === b));
  }));
  $("show-labels").addEventListener("change", applyLabels);

  // ---------- 5. 3D content ----------
  $("loading-text").textContent = "Building 3D city…"; await nextFrame();
  const rnd = (k) => { const x = Math.sin(k * 12.9898 + 78.233) * 43758.5453; return x - Math.floor(x); };
  const buildings = [];
  const ringCells = [];          // outdoor 3 m cells within ~6 m of each building (its "surroundings")
  for (const [base, h, flat] of TWIN_BUILDINGS) {
    if (!Number.isFinite(h)) continue;
    const ring = []; let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (let k = 0; k < flat.length; k += 2) {
      ring.push(toLL(flat[k], flat[k + 1]));
      x0 = Math.min(x0, flat[k]); x1 = Math.max(x1, flat[k]); y0 = Math.min(y0, flat[k + 1]); y1 = Math.max(y1, flat[k + 1]);
    }
    const c0 = Math.max(0, Math.floor((x0 + HX) / res) - 2), c1 = Math.min(nx - 1, Math.floor((x1 + HX) / res) + 2);
    const r0 = Math.max(0, Math.floor((HY - y1) / res) - 2), r1 = Math.min(ny - 1, Math.floor((HY - y0) / res) + 2);
    const cells = [];
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) { const i = r * nx + c; if (T.lc[i] !== 2) cells.push(i); }
    ringCells.push(Int32Array.from(cells));
    const tone = [[232, 226, 214], [222, 212, 192], [214, 206, 194], [236, 232, 224], [206, 190, 168], [196, 150, 128]][Math.floor(rnd(buildings.length) * 6)];
    buildings.push({ ring, h, base: h > 30 ? [196, 208, 220] : tone, c: null, v: NaN, u: NaN, id: buildings.length });
  }
  // Colour each building by the mean of the shown variable in its surroundings
  function colourBuildings(arr, colourOf) {
    const heat = $("bld-colour").value === "heat";
    for (let b = 0; b < buildings.length; b++) {
      const cells = ringCells[b]; let s = 0, n = 0, su = 0;
      for (let k = 0; k < cells.length; k++) { const v = arr[cells[k]]; if (!Number.isNaN(v)) { s += v; su += current.utci[cells[k]]; n++; } }
      const B = buildings[b]; B.v = n ? s / n : NaN; B.u = n ? su / n : NaN;
    }
    // Rank buildings against each other (deciles), so the hottest and coolest surroundings stand out
    const vals = buildings.map((B) => B.v).filter((v) => !Number.isNaN(v)).sort((a, b) => a - b);
    const rankOf = (v) => { let lo = 0, hi = vals.length; while (lo < hi) { const m = (lo + hi) >> 1; if (vals[m] < v) lo = m + 1; else hi = m; } return lo / Math.max(1, vals.length - 1); };
    const diverging = MODES[$("colorby").value].diverging;
    for (const B of buildings) {
      B.rank = Number.isNaN(B.v) ? NaN : rankOf(B.v);
      B.c = !heat || Number.isNaN(B.v) ? B.base
        : (diverging || $("colorby").value === "cat" ? colourOf(B.v) : interp(SPECTRAL, Math.floor(B.rank * 9.999) / 9 )).map((x) => Math.round(x));
    }
    bldRange = [vals[Math.floor(vals.length * 0.1)], vals[Math.floor(vals.length * 0.9)]];
    bldVersion++;
  }
  let bldVersion = 0, bldRange = [NaN, NaN];
  // Tree mesh: a clump of smooth lobes on a trunk (unit size: 1 wide, 1 tall)
  function sphere(cx, cy, cz, rx, ry, rz, seg, P_, N_) {
    const lat = seg, lon = seg * 2;
    const pt = (i, j) => {
      const th = (i / lat) * Math.PI, ph = (j / lon) * 2 * Math.PI;
      const nx_ = Math.sin(th) * Math.cos(ph), ny_ = Math.sin(th) * Math.sin(ph), nz_ = Math.cos(th);
      return [[cx + rx * nx_, cy + ry * ny_, cz + rz * nz_], [nx_ / rx, ny_ / ry, nz_ / rz]];
    };
    for (let i = 0; i < lat; i++) for (let j = 0; j < lon; j++) {
      const a = pt(i, j), b = pt(i + 1, j), c = pt(i + 1, j + 1), d = pt(i, j + 1);
      for (const [p, n] of [a, b, c, a, c, d]) {
        const l = Math.hypot(n[0], n[1], n[2]) || 1;
        P_.push(...p); N_.push(n[0] / l, n[1] / l, n[2] / l);
      }
    }
  }
  function treeMesh() {
    const Pp = [], Nn = [];
    const s = 7;
    for (let k = 0; k < 6; k++) {                           // trunk: hexagonal prism
      const a0 = (k / 6) * 2 * Math.PI, a1 = ((k + 1) / 6) * 2 * Math.PI, r = 0.045;
      const p = (a, z) => [r * Math.cos(a), r * Math.sin(a), z], n = (a) => [Math.cos(a), Math.sin(a), 0];
      for (const [pp, nn] of [[p(a0, 0), n(a0)], [p(a1, 0), n(a1)], [p(a1, 0.55), n(a1)], [p(a0, 0), n(a0)], [p(a1, 0.55), n(a1)], [p(a0, 0.55), n(a0)]]) { Pp.push(...pp); Nn.push(...nn); }
    }
    sphere(0, 0, 0.62, 0.36, 0.36, 0.3, s, Pp, Nn);
    sphere(0.2, 0.08, 0.55, 0.25, 0.25, 0.22, s, Pp, Nn);
    sphere(-0.17, 0.14, 0.58, 0.24, 0.24, 0.22, s, Pp, Nn);
    sphere(-0.04, -0.21, 0.56, 0.25, 0.25, 0.21, s, Pp, Nn);
    sphere(0.06, 0.02, 0.8, 0.24, 0.24, 0.19, s, Pp, Nn);
    const nTrunk = 36, cols = new Float32Array(Pp.length).fill(1);
    for (let k = 0; k < nTrunk; k++) cols.set([0.62, 0.45, 0.4], 3 * k);   // trunk darker/browner than crown
    return { positions: { value: new Float32Array(Pp), size: 3 }, normals: { value: new Float32Array(Nn), size: 3 }, colors: { value: cols, size: 3 } };
  }
  const TR = window.TWIN_TREES || [], trees = [];
  for (let k = 0; k < TR.length / 5; k++) {
    const h = Math.min(TR[5 * k + 2], 30), r = Math.max(TR[5 * k + 3], 1.3), t = rnd(k);
    const col = t < 0.12 ? [96, 104, 52] : [34 + 30 * rnd(k + 3), 70 + 38 * rnd(k + 5), 32 + 20 * rnd(k + 7)];
    trees.push({ p: toLL(TR[5 * k], TR[5 * k + 1]), s: [2.1 * r, 2.1 * r * (0.9 + 0.2 * rnd(k + 9)), h], yaw: rnd(k + 11) * 360, c: col });
  }
  const TREE_MESH = treeMesh();

  // ---------- 6. State + compute ----------
  const state = { hour: 15, trees: true, dTa: 0, dRH: 0, dWind: 0, paveAlb: 0.15 };
  const DEFAULT = { ...state };
  let engine = "live", current = null, image = null, scale = null;
  let baseCache = {};

  // ---------- 6a. Weather sources: stored heatwave day, or live Islamabad (forecast + sensors) ----------
  const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const pkt = (d) => new Date(d.getTime() + 5 * 3600e3);          // Pakistan time, read with getUTC*
  const HW = { id: "hw", n: 24, wx: T.meta.wx, label: (i) => fmtH(i), utc: (i) => new Date(Date.UTC(2024, 5, 16, i - 5, 0)) };
  let SRC = HW, LIVE = null;
  const liveSrc = (L) => ({
    id: "live", n: L.F.times.length, wx: L.F.series,
    label: (i) => { const d = pkt(L.F.times[i]); return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} · ${fmtH(d.getUTCHours())}`; },
    utc: (i) => L.F.times[i],
  });
  // Shadows for any sun position, cast in a Web Worker and cached by sun position (reused across days)
  const sunCache = new Map(), sunWait = new Map();
  let worker = null;
  function startWorker() {
    if (worker) return;
    worker = new Worker("js/shadow-worker.js?v=6");
    worker.postMessage({ type: "init", geom: { n: T.n, nx, ny, meta: { res, tau: T.meta.tau }, lc: T.lc, dem: T.dem, zb: T.zb, vtop: T.vtop, vbot: T.vbot, zmax: T.zmax } });
    worker.onmessage = (e) => { sunCache.set(e.data.key, e.data.sun); const w = sunWait.get(e.data.key); sunWait.delete(e.data.key); if (w) w.forEach((f) => f(e.data.sun)); };
  }
  const sunKey = (alt, azi, trees) => `${alt.toFixed(1)}|${azi.toFixed(1)}|${trees ? 1 : 0}`;
  const NIGHT = new Float32Array(T.n);
  function sunFor(i, trees) {              // -> Float32Array or null (still computing)
    const w = SRC.wx; if (w.alt[i] <= 0.5) return NIGHT;
    return sunCache.get(sunKey(w.alt[i], w.azi[i], trees)) || null;
  }
  function needSun(i, trees) {             // -> Promise<Float32Array>
    const w = SRC.wx, have = sunFor(i, trees); if (have) return Promise.resolve(have);
    const key = sunKey(w.alt[i], w.azi[i], trees);
    return new Promise((res_) => {
      if (!sunWait.has(key)) { sunWait.set(key, []); startWorker(); worker.postMessage({ key, alt: w.alt[i], azi: w.azi[i], trees }); }
      sunWait.get(key).push(res_);
    });
  }
  const params = (i, p = state) => SRC === HW ? { ...p, hour: i } : { ...p, hour: i, series: SRC.wx, sun: sunFor(i, p.trees) };
  const baselineFor = (h) => (baseCache[h] ||= P.compute(T, params(h, DEFAULT)));
  const ready = (h) => SRC === HW || (sunFor(h, state.trees) && sunFor(h, true));

  function solve() {
    const h = state.hour;
    current = P.compute(T, params(h)); current.engine = "live";
    const base = baselineFor(h);
    const delta = new Float32Array(T.n);
    for (let i = 0; i < T.n; i++) delta[i] = current.utci[i] - base.utci[i];
    current.delta = delta;
    if (swHas(h)) {
      const su = swLayer("utci", h), d = new Float32Array(T.n);
      for (let i = 0; i < T.n; i++) d[i] = current.utci[i] - su[i];
      current.diff = d;
      if (engine === "solweig") {
        current.utci = su; current.tmrt = swLayer("tmrt", h); current.engine = "solweig";
        current.stats = statsOf(current.utci, current.tmrt, current.ts);
      }
    } else current.diff = null;
  }

  function buildImage() {
    let mode = $("colorby").value;
    if (mode === "diff" && !current.diff) { $("colorby").value = mode = "utci"; }
    const arr = { utci: current.utci, cat: current.utci, tmrt: current.tmrt, ts: current.ts, delta: current.delta, diff: current.diff, wind: current.wind }[mode];
    const M = MODES[mode], fit = $("fit").checked;
    let stops = null, ticks = null;
    if (mode === "cat") { /* categorical */ }
    else if (M.diverging) {
      let span = M.span;
      if (!span) { const [lo, hi] = percentiles(arr, 0.02, 0.98); span = Math.max(0.5, Math.abs(lo), Math.abs(hi)); }
      span = Math.ceil(span * 2) / 2;
      stops = DIVERGE.map(([t, c]) => [-span + 2 * span * t, c]); ticks = ticksFor(-span, span);
    } else if (fit && mode !== "wind") {
      // Quantile colours: each colour step covers the same share of the outdoor area at this hour,
      // so differences between streets, shade and parks stay visible even when the whole sector is hot.
      const q = quantiles(arr, 10);
      if (q[10] - q[0] < 1) { q[0] -= 0.5; q[10] += 0.5; }
      stops = q.map((v, k) => [v, interp(SPECTRAL, k / 10)]);
      for (let k = 1; k < stops.length; k++) if (stops[k][0] <= stops[k - 1][0]) stops[k][0] = stops[k - 1][0] + 1e-3;
      ticks = [q[0], q[3], q[5], q[7], q[10]];
    } else { stops = M.fixed; ticks = M.fixedTicks; }
    scale = { mode, stops, ticks, M, fit: fit && !M.diverging && mode !== "cat" };
    const data = new Uint8ClampedArray(nx * ny * 4);
    for (let i = 0; i < T.n; i++) {
      const v = arr[i], o = i * 4;
      if (Number.isNaN(v)) { data[o + 3] = 0; continue; }
      const rgb = mode === "cat" ? P.UTCI_CLASSES[P.utciClass(v)].color : interp(stops, v);
      data[o] = rgb[0]; data[o + 1] = rgb[1]; data[o + 2] = rgb[2]; data[o + 3] = 255;
    }
    image = new ImageData(data, nx, ny);
    colourBuildings(arr, (v) => (mode === "cat" ? P.UTCI_CLASSES[P.utciClass(v)].color : interp(stops, v)));
    renderLegend();
  }

  // ---------- 7. deck.gl layers ----------
  const fmtH = (h) => String(h).padStart(2, "0") + ":00";
  function lighting() {
    // Sun position for this hour on 16 June 2024 (PKT = UTC+5)
    const ts = SRC.utc(state.hour).getTime() - 1800e3;
    const day = current.wx.alt > 0;
    return new deck.LightingEffect({
      ambient: new deck.AmbientLight({ color: [255, 255, 255], intensity: day ? 0.55 : 0.35 }),
      sun: new deck._SunLight({ timestamp: ts, color: [255, 236, 210], intensity: day ? 1.35 : 0.15 }),
      fill: new deck.DirectionalLight({ color: [170, 190, 230], intensity: 0.25, direction: [1, 2, -1] }),
    });
  }
  const overlay = new deck.MapboxOverlay({ interleaved: false, layers: [] });
  map.addControl(overlay);
  function render() {
    const op = parseFloat($("opacity").value);
    overlay.setProps({
      effects: [lighting()],
      layers: [
        new deck.BitmapLayer({
          id: "heat", image, bounds: [SW, NW, NE, SE], opacity: op, visible: $("show-heat").checked,
          textureParameters: { minFilter: "linear", magFilter: "linear" },
          updateTriggers: { image: [image] },
        }),
        new deck.SimpleMeshLayer({
          id: "trees", data: trees, visible: $("show-trees").checked && state.trees, mesh: TREE_MESH,
          getPosition: (d) => d.p, getScale: (d) => d.s, getOrientation: (d) => [0, d.yaw, 0],
          getColor: (d) => d.c, material: { ambient: 0.5, diffuse: 0.75, shininess: 6, specularColor: [40, 50, 30] },
        }),
        new deck.PolygonLayer({
          id: "buildings", data: buildings, visible: $("show-bld").checked, extruded: true, wireframe: false,
          getPolygon: (d) => d.ring, getElevation: (d) => d.h,
          getFillColor: (d) => d.c, opacity: 1, updateTriggers: { getFillColor: [bldVersion] },
          material: { ambient: 0.45, diffuse: 0.7, shininess: 18, specularColor: [40, 40, 40] },
          pickable: true, autoHighlight: true, highlightColor: [255, 255, 255, 90],
        }),
        ...sensorLayers(),
      ],
    });
  }
  const ST_COL = { ok: [56, 217, 195], suspect: [255, 181, 71], bad: [150, 150, 150] };
  function sensorLayers() {
    if (!LIVE || !$("show-sensors").checked) return [];
    const data = LIVE.sensors;
    return [
      new deck.ScatterplotLayer({
        id: "sensors", data, pickable: true, stroked: true, filled: true, radiusUnits: "pixels",
        getPosition: (d) => [d.lon, d.lat], getRadius: (d) => (d.kind === "airport" ? 9 : 7),
        getFillColor: (d) => [...ST_COL[d.status], 235], getLineColor: (d) => (d.kind === "airport" ? [255, 255, 255] : [10, 20, 30]),
        lineWidthUnits: "pixels", getLineWidth: (d) => (d.kind === "airport" ? 3 : 1.5), parameters: { depthTest: false },
      }),
      new deck.TextLayer({
        id: "sensor-labels", data: data.filter((d) => d.T != null && d.status !== "bad"),
        getPosition: (d) => [d.lon, d.lat], getText: (d) => `${d.T.toFixed(1)}°`, getSize: 13, getPixelOffset: [0, -18],
        getColor: [255, 255, 255], fontWeight: 700, fontFamily: "Inter, Segoe UI, Roboto, Helvetica, Arial, sans-serif", characterSet: "0123456789.-−° ", background: true, getBackgroundColor: [12, 18, 28, 200], backgroundPadding: [5, 2],
        parameters: { depthTest: false },
      }),
    ];
  }

  // ---------- 8. Panel: KPIs, legend, timeline ----------
  function setDelta(el, d, suffix = "") {
    if (Math.abs(d) < 0.05) { el.textContent = "±0.0" + suffix; el.className = ""; return; }
    el.textContent = (d > 0 ? "+" : "−") + Math.abs(d).toFixed(1) + suffix; el.className = d > 0 ? "up" : "down";
  }
  function renderStats() {
    const s = current.stats, b = baselineFor(state.hour).stats, w = current.wx;
    $("k-utci").textContent = s.utci.toFixed(1) + "°"; $("k-tmrt").textContent = s.tmrt.toFixed(1) + "°"; $("k-ts").textContent = s.ts.toFixed(1) + "°";
    const sfx = current.engine === "solweig" ? " vs live" : "";
    setDelta($("k-dutci"), s.utci - b.utci, sfx); setDelta($("k-dtmrt"), s.tmrt - b.tmrt, sfx); setDelta($("k-dts"), s.ts - b.ts);
    $("timing").textContent = `· ${current.ms.toFixed(0)} ms`;
    const bar = $("classbar"), list = $("classlist"); bar.innerHTML = ""; list.innerHTML = "";
    P.UTCI_CLASSES.forEach((k, idx) => {
      const share = s.classShare[idx]; if (share <= 0.0005) return;
      const col = `rgb(${k.color})`;
      bar.insertAdjacentHTML("beforeend", `<span style="width:${(share * 100).toFixed(2)}%;background:${col}" title="${k.label}"></span>`);
      list.insertAdjacentHTML("beforeend", `<li><span class="sw" style="background:${col}"></span>${k.label}<span class="pc">${(share * 100).toFixed(0)}%</span></li>`);
    });
    $("tl-time").textContent = SRC.label(state.hour);
    const compass = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(w.wdir / 45) % 8];
    const srcTxt = SRC === HW ? "ERA5-Land" : state.hour <= LIVE.nudge.k ? (state.hour === LIVE.nudge.k ? "now, sensor-corrected" : "past, sensor-corrected") : "forecast";
    $("tl-wx").textContent = `Air ${w.Ta.toFixed(1)} °C · RH ${w.RH.toFixed(0)} % · wind ${w.wind.toFixed(1)} m/s from ${compass} (${srcTxt}) · sun ${Math.max(0, w.alt).toFixed(0)}° · ${w.G.toFixed(0)} W/m²`;
    const note = $("engine-note");
    if (engine === "solweig") note.textContent = swHas(state.hour)
      ? `Stored SOLWEIG 2022a run (${SWM.res} grid, ${SWM.runtime_min} min on ${SWM.device}). Real weather only, so the scenario is locked.`
      : `No SOLWEIG output for ${fmtH(state.hour)} (stored ${fmtH(SWM.hours[0])}–${fmtH(SWM.hours[SWM.hours.length - 1])}). Showing the live twin.`;
    else note.textContent = "Every change re-solves radiation, surface energy balance, Tmrt and UTCI in your browser.";
    $("scenario").classList.toggle("locked", current.engine === "solweig");
  }
  function renderLegend() {
    const el = $("legend"), { mode, stops, ticks, M } = scale;
    if (mode === "cat") {
      el.innerHTML = `<div class="lg-title">${M.title}</div><div class="lg-cats">` + P.UTCI_CLASSES.slice(1)
        .map((k) => `<span><i style="background:rgb(${k.color})"></i>${k.label.replace(" heat stress", "").replace("No thermal stress", "No stress")}</span>`).join("") + "</div>";
      return;
    }
    const lo = stops[0][0], hi = stops[stops.length - 1][0];
    const pct = scale.fit
      ? (v) => { for (let k = 1; k < stops.length; k++) if (v <= stops[k][0]) return (100 * (k - 1 + (v - stops[k - 1][0]) / (stops[k][0] - stops[k - 1][0]))) / (stops.length - 1); return 100; }
      : (v) => Math.min(100, Math.max(0, (100 * (v - lo)) / (hi - lo)));
    const grad = stops.map(([v, c]) => `rgb(${c.map(Math.round)}) ${pct(v).toFixed(1)}%`).join(",");
    const dec = hi - lo < 10 ? 1 : 0;
    const tk = ticks.map((v) => `<span style="left:${pct(v).toFixed(1)}%">${M.diverging && v > 0 ? "+" : ""}${v.toFixed(mode === "wind" ? 1 : dec)}${mode === "wind" ? "" : "°"}</span>`).join("");
    let bands = "";
    if (mode === "utci") {
      const lab = [[26, 32, "Moderate"], [32, 38, "Strong"], [38, 46, "Very strong"], [46, 54, "Extreme"]]
        .map(([a, b, t]) => [Math.max(a, lo), Math.min(b, hi), t]).filter(([a, b]) => b - a > (hi - lo) * 0.12);
      bands = `<div class="lg-bands">${lab.map(([a, b, t]) => `<span style="left:${pct(a)}%;width:${pct(b) - pct(a)}%">${t}</span>`).join("")}</div>`;
    }
    const bl = $("bld-colour").value === "heat" && !M.diverging && Number.isFinite(bldRange[0])
      ? `<div class="lg-bld"><span class="lg-bar" style="background:linear-gradient(90deg,${SPECTRAL.map(([t, c]) => `rgb(${c})`).join(",")})"></span>Buildings ranked by surroundings: coolest 10 % ≤ ${bldRange[0].toFixed(1)}° · hottest 10 % ≥ ${bldRange[1].toFixed(1)}°</div>` : "";
    el.innerHTML = bl + `<div class="lg-title">${M.title} ${scale.fit ? '<span class="muted">· equal-area colours for this hour</span>' : ""}</div>${bands}
      <div class="lg-ramp" style="background:linear-gradient(90deg,${grad})"></div><div class="lg-ticks">${tk}</div>`;
  }
  // Timeline chart (SVG, 1000 × 100 units)
  let Y0 = 15, Y1 = 55;
  const yOf = (v) => 100 - ((v - Y0) / (Y1 - Y0)) * 100, xOf = (h) => (h / (SRC.n - 1)) * 1000;
  function renderChart() {
    const svg = $("tl-chart"), wx = SRC.wx, N = SRC.n;
    const live = Array.from({ length: N }, (_, h) => (baseCache[h] ? baseCache[h].stats.utci : null));
    if (SRC === HW) { Y0 = 15; Y1 = 55; }
    else {
      const v = [...wx.Ta, ...live.filter((x) => x != null), current.stats.utci];
      if (LIVE) for (const o of LIVE.metarHist) if (o.T != null) v.push(o.T);
      Y0 = Math.floor(Math.min(...v) / 5) * 5 - 2; Y1 = Math.max(Y0 + 15, Math.ceil(Math.max(...v) / 5) * 5 + 2);
    }
    const path = (vals) => vals.map((v, h) => (v == null ? "" : `${h && vals[h - 1] != null ? "L" : "M"}${xOf(h).toFixed(1)},${yOf(v).toFixed(1)}`)).join("");
    let s = "";
    for (const [a, b, col] of [[46, 99, "rgba(165,0,38,.16)"], [38, 46, "rgba(244,109,67,.10)"], [-99, 9, "rgba(116,173,209,.08)"]]) {
      const lo = Math.max(a, Y0), hi = Math.min(b, Y1);
      if (hi > lo) s += `<rect x="0" y="${yOf(hi)}" width="1000" height="${yOf(lo) - yOf(hi)}" fill="${col}"/>`;
    }
    for (let g = Math.ceil(Y0 / 10) * 10; g <= Y1; g += 10) s += `<line x1="0" x2="1000" y1="${yOf(g)}" y2="${yOf(g)}" stroke="rgba(255,255,255,.07)" vector-effect="non-scaling-stroke"/>`;
    if (SRC !== HW) {   // midnights + "now"
      SRC.wx.Ta.forEach((_, i) => { if (pkt(LIVE.F.times[i]).getUTCHours() === 0 && i) s += `<line x1="${xOf(i)}" x2="${xOf(i)}" y1="0" y2="100" stroke="rgba(255,255,255,.18)" vector-effect="non-scaling-stroke"/>`; });
      const tx = (t) => xOf((t - LIVE.F.times[0]) / 3600e3);
      s += `<line x1="${tx(LIVE.now)}" x2="${tx(LIVE.now)}" y1="0" y2="100" stroke="#38d9c3" stroke-dasharray="3 3" vector-effect="non-scaling-stroke"/>`;
      for (const o of LIVE.metarHist) if (o.T != null && o.time >= LIVE.F.times[0]) s += `<ellipse cx="${tx(o.time)}" cy="${yOf(o.T)}" rx="2.4" ry="2.8" fill="#38d9c3" opacity=".8"/>`;
    }
    s += `<path d="${path(wx.Ta)}" fill="none" stroke="#8ea2b8" stroke-width="1.5" vector-effect="non-scaling-stroke" stroke-dasharray="4 3"/>`;
    s += `<path d="${path(live)}" fill="none" stroke="#ff7a3d" stroke-width="2.5" vector-effect="non-scaling-stroke"/>`;
    if (SWM && SRC === HW) for (const st of SWM.stats) s += `<ellipse cx="${xOf(st.h)}" cy="${yOf(st.utci)}" rx="3.2" ry="3.6" fill="#fff" opacity=".9"/>`;
    s += `<line x1="${xOf(state.hour)}" x2="${xOf(state.hour)}" y1="0" y2="100" stroke="rgba(255,255,255,.35)" vector-effect="non-scaling-stroke"/>`;
    s += `<ellipse cx="${xOf(state.hour)}" cy="${yOf(current.stats.utci)}" rx="6" ry="6.5" fill="#ffb547" stroke="#fff" stroke-width="2" vector-effect="non-scaling-stroke"/>`;
    svg.setAttribute("viewBox", "0 0 1000 100"); svg.innerHTML = s;
    $("tl-key").innerHTML = SRC === HW
      ? '<i class="k-ta"></i>Air temp. <i class="k-live"></i>Live UTCI <i class="k-sw"></i>SOLWEIG UTCI <i class="k-scn"></i>Your scenario'
      : '<i class="k-ta"></i>Air temp. (forecast + sensors) <i class="k-obs"></i>Airport obs. <i class="k-live"></i>UTCI <i class="k-scn"></i>Selected';
  }
  // Fill the baseline curve in the background, one hour per frame (live: after its shadows arrive)
  let fillToken = 0;
  function fillBaseline() {
    const tok = ++fillToken;
    (async function step(h) {
      if (tok !== fillToken || h >= SRC.n) return;
      if (SRC !== HW) await needSun(h, true);
      if (tok !== fillToken) return;
      baselineFor(h); if (current) renderChart();
      setTimeout(() => step(h + 1), SRC === HW ? 60 : 0);
    })(0);
  }

  // ---------- 9. Update loop ----------
  let pending = false;
  function update() {
    if (pending) return; pending = true;
    requestAnimationFrame(() => {
      pending = false;
      if (!ready(state.hour)) {
        $("timing").textContent = "· casting shadows…";
        const h = state.hour;
        Promise.all([needSun(h, state.trees), needSun(h, true)]).then(() => { if (state.hour === h) update(); });
        return;
      }
      solve(); buildImage(); render(); renderStats(); renderChart(); if (lastHover) showTip(lastHover);
    });
  }
  const repaint = () => { buildImage(); render(); };

  // ---------- 10. Controls ----------
  const fmtSigned = (v, d, u) => (v >= 0 ? "+" : "−") + Math.abs(v).toFixed(d) + u;
  const FMT = { dta: (v) => fmtSigned(v, 1, " °C"), drh: (v) => fmtSigned(v, 0, " %"), dwind: (v) => fmtSigned(v, 1, " m/s"), alb: (v) => v.toFixed(2) };
  const KEY = { dta: "dTa", drh: "dRH", dwind: "dWind", alb: "paveAlb" };
  for (const id of Object.keys(KEY)) {
    const el = $(id);
    el.addEventListener("input", () => { state[KEY[id]] = parseFloat(el.value); $(id + "-out").textContent = FMT[id](state[KEY[id]]); update(); });
  }
  $("hour").addEventListener("input", (e) => { state.hour = parseInt(e.target.value, 10); update(); });
  $("trees").addEventListener("change", (e) => { state.trees = e.target.checked; update(); });
  function resetScenario() {
    for (const id of Object.keys(KEY)) { state[KEY[id]] = DEFAULT[KEY[id]]; $(id).value = DEFAULT[KEY[id]]; $(id + "-out").textContent = FMT[id](DEFAULT[KEY[id]]); }
    state.trees = true; $("trees").checked = true;
  }
  $("reset").addEventListener("click", () => { resetScenario(); update(); });
  document.querySelectorAll('input[name="engine"]').forEach((el) => {
    if (!SWM && el.value === "solweig") el.disabled = true;
    el.addEventListener("change", () => { engine = el.value; if (engine === "solweig") resetScenario(); update(); });
  });
  if (!SWM) [...$("colorby").options].find((o) => o.value === "diff").disabled = true;
  $("colorby").addEventListener("change", repaint);
  $("opacity").addEventListener("input", (e) => { $("opacity-out").textContent = Math.round(e.target.value * 100) + " %"; render(); });
  $("bld-colour").addEventListener("change", repaint);
  for (const id of ["show-bld", "show-trees", "show-heat"]) $(id).addEventListener("change", render);
  $("collapse").addEventListener("click", () => { $("panel").classList.add("hidden"); $("expand").hidden = false; });
  $("expand").addEventListener("click", () => { $("panel").classList.remove("hidden"); $("expand").hidden = true; });

  // "Fit colours to this hour" switch, injected under the colour selector
  $("opacity").insertAdjacentHTML("afterend", '<label class="switch sm"><input id="fit" type="checkbox" checked><span class="track"></span>Fit colours to this hour</label>');
  $("fit").addEventListener("change", repaint);

  const VIEWS = {
    tilt: { center: G.center, zoom: 15.15, pitch: 55, bearing: -18 },
    top: { center: G.center, zoom: 14.7, pitch: 0, bearing: 0 },
    street: { center: toLL(250, -150), zoom: 17.6, pitch: 72, bearing: 35 },
    city: { center: [72.97, 33.64], zoom: 10.25, pitch: 30, bearing: 0 },
  };
  document.querySelectorAll("[data-view]").forEach((b) => b.addEventListener("click", () => map.flyTo({ ...VIEWS[b.dataset.view], duration: 1800, essential: true })));

  let playTimer = null;
  $("play").addEventListener("click", () => {
    const btn = $("play");
    if (playTimer) { clearInterval(playTimer); playTimer = null; btn.textContent = "▶"; btn.setAttribute("aria-label", "Play the day"); return; }
    btn.textContent = "❚❚"; btn.setAttribute("aria-label", "Pause");
    playTimer = setInterval(() => {
      const h = SRC === HW ? (state.hour >= 20 || state.hour < 5 ? 5 : state.hour + 1) : (state.hour + 1) % SRC.n;
      $("hour").value = h; state.hour = h; update();
    }, 1100);
  });

  // ---------- 11. Hover read-out ----------
  const LC = { 1: "Paved / road", 2: "Building", 5: "Grass / garden", 6: "Bare soil", 7: "Water" };
  let lastHover = null;
  function showTip(e) {
    const tip = $("tooltip");
    const sp = LIVE && $("show-sensors").checked ? overlay.pickObject({ x: e.point.x, y: e.point.y, radius: 6, layerIds: ["sensors"] }) : null;
    if (sp && sp.object) { tip.innerHTML = sensorTip(sp.object); placeTip(tip, e); return; }
    const pick = $("show-bld").checked ? overlay.pickObject({ x: e.point.x, y: e.point.y, layerIds: ["buildings"] }) : null;
    if (pick && pick.object) {
      const B = pick.object, k = Number.isFinite(B.u) ? P.UTCI_CLASSES[P.utciClass(B.u)] : null;
      tip.innerHTML = `<div class="tt-head">${k ? `<span class="dot" style="background:rgb(${k.color})"></span>` : ""}Building · ~${Math.max(1, Math.round(B.h / 3.3))} storey${B.h > 4.9 ? "s" : ""}, ${B.h.toFixed(1)} m</div>
        ${k ? `<div class="tt-big">${B.u.toFixed(1)} °C <span class="muted" style="font-size:12px;font-weight:400">mean UTCI around it</span></div>
        <table><tr><td>Stress at its doorstep</td><td>${k.label.replace(" heat stress", "")}</td></tr>
        <tr><td>Hotter surroundings than</td><td>${Math.round(B.rank * 100)} % of buildings</td></tr>
        ${$("colorby").value !== "utci" && $("colorby").value !== "cat" ? `<tr><td>${MODES[$("colorby").value].title}</td><td>${B.v.toFixed(1)} °C</td></tr>` : ""}</table>` : '<div class="muted">No outdoor cells around it.</div>'}
        <div class="muted" style="margin-top:6px">Outdoor conditions within ~6 m of the walls; indoor heat is not modelled.</div>`;
      tip.hidden = false;
      const x = e.point.x + 18, y = e.point.y + 18;
      tip.style.left = Math.min(x, innerWidth - tip.offsetWidth - 10) + "px"; tip.style.top = Math.min(y, innerHeight - tip.offsetHeight - 10) + "px";
      return;
    }
    const i = cellAt(e.lngLat.lng, e.lngLat.lat);
    if (i === null) { tip.hidden = true; return; }
    let html;
    if (T.lc[i] === 2) html = `<div class="tt-head">Building</div><div class="muted">Outdoor heat is modelled at street level.</div>`;
    else {
      const u = current.utci[i], k = P.UTCI_CLASSES[P.utciClass(u)];
      const sw = swHas(state.hour) ? swLayer("utci", state.hour)[i] : NaN;
      const svf = (state.trees ? T.svf_t[i] : T.svf_b[i]) / T.meta.q_svf;
      html = `<div class="tt-head"><span class="dot" style="background:rgb(${k.color})"></span>${k.label}</div>
        <div class="tt-big">${u.toFixed(1)} °C <span class="muted" style="font-size:12px;font-weight:400">UTCI · ${current.engine === "solweig" ? "SOLWEIG-GPU" : "live twin"}</span></div>
        <table><tr><td>Mean radiant temp.</td><td>${current.tmrt[i].toFixed(1)} °C</td></tr>
        <tr><td>Ground surface</td><td>${current.ts[i].toFixed(1)} °C</td></tr>
        <tr><td>In sun</td><td>${Math.round(current.sun[i] * 100)} %</td></tr>
        <tr><td>Wind here</td><td>${current.wind[i].toFixed(1)} m/s (${Math.round((current.wind[i] / Math.max(current.wx.wind, 0.01)) * 100)} % of open)</td></tr>
        <tr><td>Sky view factor</td><td>${svf.toFixed(2)}</td></tr>
        <tr><td>Tree canopy</td><td>${T.tree[i] > 0 ? T.tree[i].toFixed(1) + " m" : "none"}</td></tr>
        <tr><td>Surface</td><td>${LC[T.lc[i]] || "–"}</td></tr>
        ${Number.isFinite(sw) && current.engine !== "solweig" ? `<tr><td>SOLWEIG-GPU UTCI</td><td>${sw.toFixed(1)} °C</td></tr>` : ""}
        ${Math.abs(current.delta[i]) >= 0.05 ? `<tr><td>Change vs baseline</td><td>${current.delta[i] > 0 ? "+" : ""}${current.delta[i].toFixed(1)} °C</td></tr>` : ""}</table>`;
    }
    tip.innerHTML = html; tip.hidden = false;
    const x = e.point.x + 18, y = e.point.y + 18, w = tip.offsetWidth, h = tip.offsetHeight;
    tip.style.left = Math.min(x, innerWidth - w - 10) + "px"; tip.style.top = Math.min(y, innerHeight - h - 10) + "px";
  }
  function placeTip(tip, e) {
    tip.hidden = false;
    const x = e.point.x + 18, y = e.point.y + 18;
    tip.style.left = Math.min(x, innerWidth - tip.offsetWidth - 10) + "px"; tip.style.top = Math.min(y, innerHeight - tip.offsetHeight - 10) + "px";
  }
  const ago = (t) => { const m = Math.round((Date.now() - t) / 60000); return m < 60 ? `${m} min ago` : `${(m / 60).toFixed(1)} h ago`; };
  function sensorTip(s) {
    const st = { ok: "Passed quality checks · used", suspect: "Flagged · not used", bad: "Faulty reading · not used" }[s.status];
    const k = s.utci && P.UTCI_CLASSES[P.utciClass(s.utci.sun.utci)];
    return `<div class="tt-head"><span class="dot" style="background:rgb(${ST_COL[s.status]})"></span>${s.name}</div>
      <div class="muted">${s.net}${s.kind === "airport" ? " · " + s.id : ""} · ${s.dist.toFixed(1)} km from the F-7 twin · ${ago(s.time)}</div>
      ${s.T != null ? `<div class="tt-big">${s.T.toFixed(1)} °C <span class="muted" style="font-size:12px;font-weight:400">air temperature</span></div>` : ""}
      <table>
      ${s.RH != null ? `<tr><td>Humidity</td><td>${s.RH.toFixed(0)} %${s.rhNote ? " ⚠" : ""}</td></tr>` : ""}
      ${s.wind != null ? `<tr><td>Wind</td><td>${s.wind.toFixed(1)} m/s${s.wdir != null ? " from " + Math.round(s.wdir) + "°" : ""}</td></tr>` : ""}
      ${s.PM25 != null ? `<tr><td>PM2.5 / PM10</td><td>${s.PM25.toFixed(0)} / ${s.PM10 != null ? s.PM10.toFixed(0) : "–"} µg/m³</td></tr>` : ""}
      ${s.utci ? `<tr><td>UTCI in sun / shade</td><td>${s.utci.sun.utci.toFixed(1)} / ${s.utci.shade.utci.toFixed(1)} °C</td></tr>` : ""}
      ${k ? `<tr><td>Stress in the sun</td><td>${k.label}</td></tr>` : ""}
      <tr><td>Status</td><td>${st}</td></tr></table>
      ${s.flags.length ? `<div class="muted" style="margin-top:6px">⚠ ${s.flags.join("; ")}</div>` : ""}
      ${s.rhNote ? `<div class="muted">${s.rhNote}</div>` : ""}${s.note ? `<div class="muted">${s.note}</div>` : ""}
      ${s.raw ? `<div class="muted mono" style="margin-top:6px">${s.raw}</div>` : ""}`;
  }
  map.on("mousemove", (e) => { lastHover = e; showTip(e); });
  map.on("mouseout", () => { lastHover = null; $("tooltip").hidden = true; });

  // ---------- 12. Checks ----------
  async function verify() {
    if (SRC !== HW) { setTimeout(verify, 5000); return; }
    let maxd = 0;
    for (const r of T.meta.reference) {
      const s = P.compute(T, { hour: r.h, trees: r.trees ?? true, dTa: r.d_ta ?? 0, dRH: r.d_rh ?? 0, dWind: r.d_wind ?? 0, paveAlb: r.pave_alb ?? 0.15 }).stats;
      maxd = Math.max(maxd, Math.abs(s.utci - r.utci), Math.abs(s.tmrt - r.tmrt));
    }
    let html = `<b>Check 1</b> · browser physics vs Python reference: max difference ${maxd.toFixed(2)} °C.`;
    if (SWM) {
      const rows = [];
      for (const h of [9, 12, 15, 18]) {
        if (!swHas(h)) continue;
        const live = baselineFor(h), su = swLayer("utci", h); let n = 0, b = 0, se = 0;
        for (let i = 0; i < T.n; i++) { const d = live.utci[i] - su[i]; if (Number.isNaN(d)) continue; n++; b += d; se += d * d; }
        rows.push(`${fmtH(h)} bias ${(b / n >= 0 ? "+" : "−") + Math.abs(b / n).toFixed(1)}, RMSE ${Math.sqrt(se / n).toFixed(1)}`);
      }
      html += ` <b>Check 2</b> · live twin vs SOLWEIG-GPU, UTCI per 3 m cell (°C): ${rows.join(" · ")}.`;
    }
    $("verify").innerHTML = html + ` Model: ${buildings.length.toLocaleString()} buildings, ${trees.length.toLocaleString()} trees.`;
    if (!T.zb) return;
    // Check 3: shadows cast in the browser (used in live mode) vs the stored 1 m shadows, 16 June
    const rows3 = [];
    for (const h of [9, 15]) {
      const w = HW.wx, key = sunKey(w.alt[h], w.azi[h], true);
      const sun = sunCache.get(key) || await new Promise((ok) => {
        if (!sunWait.has(key)) { sunWait.set(key, []); startWorker(); worker.postMessage({ key, alt: w.alt[h], azi: w.azi[h], trees: true }); }
        sunWait.get(key).push(ok);
      });
      const L = T.layers["sh_t_" + h]; let n = 0, mae = 0;
      for (let i = 0; i < T.n; i++) if (T.lc[i] !== 2) { mae += Math.abs(sun[i] - L[i] / T.meta.q_sh); n++; }
      rows3.push(`${fmtH(h)} ${(mae / n).toFixed(3)}`);
    }
    $("verify").insertAdjacentHTML("beforeend", ` <b>Check 3</b> · browser shadows (live mode) vs stored 1 m shadows, mean absolute difference in sunlit fraction: ${rows3.join(" · ")}.`);
  }

  // ---------- 12a. Live mode ----------
  const twinLL = G.center;
  let liveError = "";
  function renderLiveStatus() {
    const el = $("live-status");
    if (SRC === HW) {
      el.innerHTML = "Stored heatwave day: ERA5 radiation and temperature, ERA5-Land wind. SOLWEIG-GPU reference available."
        + (liveError ? `<br><span class="warn">Live data unavailable: ${liveError}. Check the internet connection, or start the app with <code>python3 serve.py</code>.</span>` : "");
      return;
    }
    const L = LIVE, nd = L.nudge, ok = L.sensors.filter((s) => s.status === "ok").length;
    const fmt = (v, u, d = 1) => (v >= 0 ? "+" : "−") + Math.abs(v).toFixed(d) + u;
    const row = (s) => `<li><span class="sdot" style="background:rgb(${ST_COL[s.status]})"></span><span class="sn">${s.kind === "airport" ? s.id + " airport" : s.name.replace("Citizen sensor ", "Sensor ")}</span>
      <span class="sd">${s.dist.toFixed(0)} km</span><span class="sv">${s.T != null ? s.T.toFixed(1) + "°" : "–"}</span></li>`;
    el.innerHTML = `<b>Updated ${pkt(L.now).toISOString().slice(11, 16)}</b> PKT · forecast from Open-Meteo, corrected with ${nd.nT} of ${L.sensors.length} sensors
      (air ${fmt(nd.dT, " °C")}, dew point ${fmt(nd.dTd, " °C")}, wind ${fmt(nd.dW, " m/s")} at ${fmtH(pkt(L.F.times[nd.k]).getUTCHours())}).
      ${L.errors.length ? `<br><span class="warn">${L.errors.join(" · ")}</span>` : ""}
      <ul class="sensor-list">${L.sensors.map(row).join("")}</ul>
      <button class="link-btn" id="go-city">Show the Islamabad sensor network ›</button>`;
    $("go-city").onclick = () => map.flyTo({ ...VIEWS.city, duration: 2200, essential: true });
  }
  async function goLive(first) {
    $("live-status").innerHTML = "Fetching forecast and sensors…";
    try { LIVE = await TwinLive.load({ twinLL }); }
    catch (err) { liveError = err.message; document.querySelector('input[name="src"][value="hw"]').click(); return; }
    liveError = "";
    const keepIdx = !first && SRC !== HW;
    SRC = liveSrc(LIVE); baseCache = {};
    engine = "live"; document.querySelector('input[name="engine"][value="live"]').checked = true;
    document.querySelectorAll('input[name="engine"][value="solweig"]').forEach((el) => (el.disabled = true));
    [...$("colorby").options].find((o) => o.value === "diff").disabled = true;
    $("hour").max = SRC.n - 1;
    if (!keepIdx) { state.hour = LIVE.nudge.k; $("hour").value = state.hour; }
    $("subtitle").textContent = "Islamabad · live now + 48 h forecast";
    $("show-sensors-wrap").hidden = false;
    renderLiveStatus(); fillBaseline(); update();
  }
  let liveTimer = null;
  document.querySelectorAll('input[name="src"]').forEach((el) => el.addEventListener("change", () => {
    clearInterval(liveTimer); liveTimer = null;
    if (el.value === "live") { goLive(true); liveTimer = setInterval(() => SRC !== HW && goLive(false), 10 * 60e3); return; }
    SRC = HW; baseCache = {}; state.hour = 15; $("hour").max = 23; $("hour").value = 15;
    document.querySelectorAll('input[name="engine"][value="solweig"]').forEach((x) => (x.disabled = !SWM));
    if (SWM) [...$("colorby").options].find((o) => o.value === "diff").disabled = false;
    $("subtitle").textContent = "Islamabad · heatwave day 16 June 2024";
    renderLiveStatus(); fillBaseline(); update();
  }));
  $("show-sensors").addEventListener("change", render);

  // ---------- 13. Start ----------
  solve(); buildImage(); render(); renderStats(); renderChart(); renderLiveStatus(); fillBaseline();
  $("loading").hidden = true;
  if (new URLSearchParams(location.search).get("live") === "1") document.querySelector('input[name="src"][value="live"]').click();
  window.__twin = { map, overlay, state, update, get live() { return LIVE; }, get src() { return SRC.id; }, ready: () => ready(state.hour) };
  setTimeout(verify, 2500);
})();
