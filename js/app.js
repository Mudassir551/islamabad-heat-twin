/* global THREE, TwinPhysics, TWIN_META, TWIN_BUILDINGS, TWIN_PACKED */
(async function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const P = TwinPhysics;
  const loadingText = $("loading-text");
  const nextFrame = () => new Promise((r) => setTimeout(r, 0));

  // ---------- 1. Decode data ----------
  async function gunzipBase64(b64) {
    const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const stream = new Blob([bin]).stream().pipeThrough(new DecompressionStream("gzip"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  let T;
  try {
    T = P.decodeLayers(TWIN_META, await gunzipBase64(TWIN_PACKED));
  } catch (e) {
    loadingText.textContent = "This browser cannot open the data (needs a recent Chrome, Edge, Firefox or Safari).";
    throw e;
  }
  const { nx, ny } = T, res = T.meta.res;
  const Wm = nx * res, Hm = ny * res;
  let demMin = Infinity;
  for (let i = 0; i < T.n; i++) if (T.dem[i] < demMin) demMin = T.dem[i];
  const groundAt = (i) => T.dem[i] - demMin;

  // ---------- 2. Renderer, scene, camera ----------
  const canvas = $("canvas");
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputEncoding = THREE.sRGBEncoding;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.95;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const scene = new THREE.Scene();
  const dark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  function skyTexture() {
    const c = document.createElement("canvas"); c.width = 4; c.height = 256;
    const g = c.getContext("2d"), grad = g.createLinearGradient(0, 0, 0, 256);
    if (dark) { grad.addColorStop(0, "#0b1220"); grad.addColorStop(1, "#24344a"); }
    else { grad.addColorStop(0, "#9cc3e6"); grad.addColorStop(0.6, "#d7e6f3"); grad.addColorStop(1, "#eef2f5"); }
    g.fillStyle = grad; g.fillRect(0, 0, 4, 256);
    const t = new THREE.CanvasTexture(c); t.encoding = THREE.sRGBEncoding; return t;
  }
  scene.background = skyTexture();
  scene.fog = new THREE.Fog(dark ? 0x1a2433 : 0xe4ecf3, 3500, 9000);

  const camera = new THREE.PerspectiveCamera(40, 1, 2, 15000);
  const controls = new THREE.OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.maxPolarAngle = Math.PI * 0.495;
  controls.minDistance = 30;
  controls.maxDistance = 7000;

  const VIEWS = {
    overview: { pos: [-1250, 1500, 1900], target: [0, 10, -80] },
    top: { pos: [0, 4300, 1], target: [0, 0, 0] },
    street: { pos: [-420, 110, 520], target: [120, 5, 20] },
  };
  function setView(name) {
    const v = VIEWS[name];
    camera.position.set(...v.pos); controls.target.set(...v.target); controls.update();
    document.querySelectorAll("[data-view]").forEach((b) => b.classList.toggle("active", b.dataset.view === name));
  }

  const hemi = new THREE.HemisphereLight(0xdfeeff, 0x6b5f4d, 0.4);
  scene.add(hemi);
  const sun = new THREE.DirectionalLight(0xfff2dc, 1.6);
  sun.castShadow = true;
  sun.shadow.mapSize.set(4096, 4096);
  const sc = sun.shadow.camera;
  sc.left = -Wm * 0.6; sc.right = Wm * 0.6; sc.top = Hm * 0.6; sc.bottom = -Hm * 0.6;
  sc.near = 100; sc.far = 9000; sc.updateProjectionMatrix();
  sun.shadow.bias = -0.00004; sun.shadow.normalBias = 0.25; sun.shadow.radius = 2;
  scene.add(sun); scene.add(sun.target);

  // ---------- 3. Ground (terrain at 6 m, coloured with the 3 m result texture) ----------
  const step = 2, gx = Math.floor((nx - 1) / step) + 1, gy = Math.floor((ny - 1) / step) + 1;
  const groundGeo = new THREE.PlaneGeometry(Wm, Hm, gx - 1, gy - 1);
  groundGeo.rotateX(-Math.PI / 2);
  const pos = groundGeo.attributes.position;
  for (let j = 0; j < gy; j++) for (let i = 0; i < gx; i++) {
    const r = Math.min(j * step, ny - 1), c = Math.min(i * step, nx - 1);
    pos.setY(j * gx + i, groundAt(r * nx + c));
  }
  groundGeo.computeVertexNormals();
  const texData = new Uint8Array(nx * ny * 4);
  const tex = new THREE.DataTexture(texData, nx, ny, THREE.RGBAFormat);
  tex.flipY = false; tex.encoding = THREE.sRGBEncoding;
  tex.magFilter = THREE.LinearFilter; tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true; tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
  const ground = new THREE.Mesh(groundGeo, new THREE.MeshLambertMaterial({ map: tex }));
  ground.receiveShadow = true;
  scene.add(ground);

  // Base slab under the model, so the edges do not float
  const slab = new THREE.Mesh(new THREE.BoxGeometry(Wm + 2, 30, Hm + 2),
    new THREE.MeshLambertMaterial({ color: dark ? 0x2b3442 : 0xb9b2a5 }));
  slab.position.y = -16; scene.add(slab);

  // ---------- 4. Buildings: textured façades (one window bay per 3 m, one row per storey) ----------
  const rnd = (k) => { const x = Math.sin(k * 12.9898 + 78.233) * 43758.5453; return x - Math.floor(x); };
  function facadeTexture() {
    const c = document.createElement("canvas"); c.width = 64; c.height = 64;
    const g = c.getContext("2d");
    g.fillStyle = "#ffffff"; g.fillRect(0, 0, 64, 64);
    g.fillStyle = "#e9e6e0"; g.fillRect(0, 56, 64, 8);                  // floor slab band
    g.fillStyle = "#3d4a57"; g.fillRect(14, 16, 36, 30);                 // window
    g.fillStyle = "#6f8396"; g.fillRect(14, 16, 36, 9);                  // sky reflection
    g.fillStyle = "#d9d4cb"; g.fillRect(12, 46, 40, 3);                  // sill
    g.fillStyle = "#ffffff"; g.fillRect(31, 16, 2, 30);                  // mullion
    const t = new THREE.CanvasTexture(c);
    t.wrapS = t.wrapT = THREE.RepeatWrapping; t.encoding = THREE.sRGBEncoding;
    t.anisotropy = renderer.capabilities.getMaxAnisotropy();
    return t;
  }
  function roofTexture() {
    const c = document.createElement("canvas"); c.width = 128; c.height = 128;
    const g = c.getContext("2d");
    g.fillStyle = "#ffffff"; g.fillRect(0, 0, 128, 128);
    for (let k = 0; k < 900; k++) {                                       // weathered concrete speckle
      const v = 215 + Math.floor(rnd(k) * 40); g.fillStyle = `rgb(${v},${v},${v - 4})`;
      g.fillRect(Math.floor(rnd(k + 1) * 128), Math.floor(rnd(k + 2) * 128), 2, 2);
    }
    const t = new THREE.CanvasTexture(c);
    t.wrapS = t.wrapT = THREE.RepeatWrapping; t.encoding = THREE.sRGBEncoding;
    return t;
  }
  // Islamabad palette: whitewash, cream, sand, pale stone, a few brick-red houses
  const WALLS = [0xf1ece2, 0xe8dcc3, 0xdcc9a6, 0xd6cfc2, 0xefe6d2, 0xc9b79a, 0xb7705a, 0xe4ddd0];
  const ROOFS = [0xc9c4ba, 0xbdb6aa, 0xd3cdc1, 0xa9a397, 0xc4b8a4];
  function buildBuildings() {
    const W_ = { v: [], c: [], uv: [] }, R_ = { v: [], c: [], uv: [] };
    const col = new THREE.Color(), rcol = new THREE.Color();
    let id = 0;
    for (const [base, h, flat] of TWIN_BUILDINGS) {
      id++;
      if (!Number.isFinite(base) || !Number.isFinite(h)) continue;
      let pts = [];
      for (let k = 0; k < flat.length; k += 2) pts.push([flat[k], flat[k + 1]]);
      let area = 0;
      for (let k = 0; k < pts.length; k++) {
        const [x1, y1] = pts[k], [x2, y2] = pts[(k + 1) % pts.length];
        area += x1 * y2 - x2 * y1;
      }
      if (area < 0) pts = pts.reverse();
      const b = base - demMin - 0.5, t = base - demMin + h;
      col.setHex(h > 30 ? 0xb9c6d2 : WALLS[Math.floor(rnd(id) * WALLS.length)]);
      col.offsetHSL(0, 0, (rnd(id + 7) - 0.5) * 0.06);
      rcol.setHex(ROOFS[Math.floor(rnd(id + 3) * ROOFS.length)]);
      const storey = h > 30 ? 3.6 : 3.3, bay = h > 30 ? 2.4 : 3.2;
      let run = rnd(id + 9) * 3;
      for (let k = 0; k < pts.length; k++) {
        const [px, py] = pts[k], [qx, qy] = pts[(k + 1) % pts.length];
        const len = Math.hypot(qx - px, qy - py), u0 = run / bay, u1 = (run + len) / bay;
        run += len;
        const v0 = -0.5 / storey, v1 = (t - b - 0.5) / storey;
        W_.v.push(px, b, -py, qx, b, -qy, qx, t, -qy, px, b, -py, qx, t, -qy, px, t, -py);
        W_.uv.push(u0, v0, u1, v0, u1, v1, u0, v0, u1, v1, u0, v1);
        for (let q = 0; q < 6; q++) W_.c.push(col.r, col.g, col.b);
      }
      const contour = pts.map(([x, y]) => new THREE.Vector2(x, y));
      for (const [i0, i1, i2] of THREE.ShapeUtils.triangulateShape(contour, [])) {
        let a = pts[i0], c1 = pts[i1], c2 = pts[i2];
        const cr = (c1[0] - a[0]) * (c2[1] - a[1]) - (c1[1] - a[1]) * (c2[0] - a[0]);
        if (cr < 0) [c1, c2] = [c2, c1];
        for (const q of [a, c1, c2]) { R_.v.push(q[0], t, -q[1]); R_.uv.push(q[0] / 9, q[1] / 9); R_.c.push(rcol.r, rcol.g, rcol.b); }
      }
    }
    const mk = (d) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.Float32BufferAttribute(d.v, 3));
      g.setAttribute("color", new THREE.Float32BufferAttribute(d.c, 3));
      g.setAttribute("uv", new THREE.Float32BufferAttribute(d.uv, 2));
      g.computeVertexNormals(); return g;
    };
    const wallGeo = mk(W_), roofGeo = mk(R_);
    const walls = new THREE.Mesh(wallGeo, new THREE.MeshStandardMaterial({ map: facadeTexture(), vertexColors: true, roughness: 0.8, metalness: 0.02 }));
    const roofs = new THREE.Mesh(roofGeo, new THREE.MeshStandardMaterial({ map: roofTexture(), vertexColors: true, roughness: 0.95 }));
    for (const m of [walls, roofs]) { m.castShadow = true; m.receiveShadow = true; }
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(roofGeo, 35),
      new THREE.LineBasicMaterial({ color: 0x5a5650, transparent: true, opacity: 0.35 }));
    const grp = new THREE.Group(); grp.add(walls); grp.add(roofs); grp.add(edges);
    return grp;
  }
  loadingText.textContent = "Building 3D city…"; await nextFrame();
  const buildings = buildBuildings();
  scene.add(buildings);

  // ---------- 5. Trees: one crown per tree detected in the Meta/WRI 1 m canopy height map ----------
  function leafyGeometry(seed) {
    const g = new THREE.IcosahedronGeometry(1, 2), p = g.attributes.position, v = new THREE.Vector3();
    for (let k = 0; k < p.count; k++) {
      v.fromBufferAttribute(p, k);
      const n = 0.82 + 0.3 * rnd(seed * 101 + Math.round((v.x * 7 + v.y * 13 + v.z * 17) * 10));
      p.setXYZ(k, v.x * n, v.y * n * 0.95, v.z * n);
    }
    g.computeVertexNormals(); return g;
  }
  function buildTrees() {
    const D = window.TWIN_TREES || [], n = D.length / 5;
    const grp = new THREE.Group();
    const variants = [leafyGeometry(1), leafyGeometry(2), leafyGeometry(3)];
    const crownMat = new THREE.MeshStandardMaterial({ roughness: 0.92, flatShading: true });
    const counts = [0, 0, 0];
    for (let k = 0; k < n; k++) counts[k % 3]++;
    const crowns = variants.map((g, v) => new THREE.InstancedMesh(g, crownMat, counts[v]));
    const trunkGeo = new THREE.CylinderGeometry(0.18, 0.32, 1, 6); trunkGeo.translate(0, 0.5, 0);
    const trunks = new THREE.InstancedMesh(trunkGeo, new THREE.MeshStandardMaterial({ color: 0x5b4636, roughness: 1 }), n);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3(), col = new THREE.Color(), e = new THREE.Euler();
    const idx = [0, 0, 0];
    for (let k = 0; k < n; k++) {
      const x = D[5 * k], y = D[5 * k + 1], h = Math.min(D[5 * k + 2], 30), r = D[5 * k + 3], base = D[5 * k + 4] - demMin;
      const cr = Math.max(r, 1.2), ch = Math.min(Math.max(0.55 * h, 1.7 * cr, 2), 0.8 * h + 1);
      const v = k % 3, j = idx[v]++;
      e.set(0, rnd(k + 5) * 6.28, 0); q.setFromEuler(e);
      p.set(x, base + h - ch * 0.5, -y); s.set(cr, ch * 0.5, cr * (0.9 + 0.2 * rnd(k + 6)));
      m.compose(p, q, s); crowns[v].setMatrixAt(j, m);
      // Islamabad mix: dark mango/ficus greens, olive pines, a few lighter amaltas/neem
      const tone = rnd(k + 11);
      if (tone < 0.12) col.setHSL(0.17 + 0.03 * rnd(k + 2), 0.42, 0.28);
      else col.setHSL(0.24 + 0.08 * rnd(k + 13), 0.38 + 0.2 * rnd(k + 17), 0.13 + 0.09 * rnd(k + 19));
      crowns[v].setColorAt(j, col);
      q.identity(); p.set(x, base, -y); s.set(1 + 0.4 * (h / 20), Math.max(h - ch * 0.75, 1), 1 + 0.4 * (h / 20));
      m.compose(p, q, s); trunks.setMatrixAt(k, m);
    }
    for (const c of crowns) { c.castShadow = true; c.receiveShadow = true; grp.add(c); }
    trunks.castShadow = true; grp.add(trunks);
    grp.userData.count = n;
    return grp;
  }
  loadingText.textContent = "Planting trees…"; await nextFrame();
  const trees = buildTrees();
  scene.add(trees);

  // Probe pin
  const pin = new THREE.Group();
  const pinHead = new THREE.Mesh(new THREE.SphereGeometry(4, 16, 12), new THREE.MeshStandardMaterial({ color: 0x1d4ed8, emissive: 0x0b2a7a }));
  const pinStem = new THREE.Mesh(new THREE.CylinderGeometry(0.6, 0.6, 30, 8), new THREE.MeshStandardMaterial({ color: 0x1d4ed8 }));
  pinStem.position.y = 15; pinHead.position.y = 32; pin.add(pinStem); pin.add(pinHead); pin.visible = false;
  scene.add(pin);

  function resize() {
    const w = canvas.clientWidth, h = canvas.clientHeight, pr = renderer.getPixelRatio();
    if (canvas.width !== Math.floor(w * pr) || canvas.height !== Math.floor(h * pr)) {
      renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix();
    }
  }
  const compass = $("compass-needle");
  function loop() {
    resize(); controls.update();
    compass.style.transform = `rotate(${(-controls.getAzimuthalAngle() * 180) / Math.PI}deg)`;
    renderer.render(scene, camera); requestAnimationFrame(loop);
  }

  // ---------- 6. Colour scales ----------
  // UTCI ramp anchored to the official stress-category boundaries (26/32/38/46 °C)
  const UTCI_STOPS = [
    [20, [69, 117, 180]], [26, [171, 217, 233]], [29, [255, 255, 191]], [32, [254, 224, 144]],
    [35, [253, 174, 97]], [38, [244, 109, 67]], [42, [215, 48, 39]], [46, [165, 0, 38]],
    [50, [103, 0, 13]], [54, [64, 0, 75]],
  ];
  const INFERNO = [[0, [0, 0, 4]], [0.14, [40, 11, 84]], [0.29, [101, 21, 110]], [0.43, [159, 42, 99]],
    [0.57, [212, 72, 66]], [0.71, [245, 125, 21]], [0.86, [250, 193, 39]], [1, [252, 255, 164]]];
  const CIVIDIS = [[0, [0, 34, 78]], [0.25, [61, 77, 110]], [0.5, [125, 124, 120]], [0.75, [190, 175, 111]], [1, [253, 234, 69]]];
  const MODES = {
    utci: { stops: UTCI_STOPS, unit: "°C", title: "UTCI (°C)", ticks: [20, 26, 32, 38, 46, 54] },
    cat: { title: "UTCI heat-stress category" },
    tmrt: { stops: INFERNO.map(([t, c]) => [20 + t * 55, c]), unit: "°C", title: "Mean radiant temperature (°C)", ticks: [20, 35, 50, 65, 75] },
    ts: { stops: INFERNO.map(([t, c]) => [25 + t * 45, c]), unit: "°C", title: "Ground surface temperature (°C)", ticks: [25, 40, 55, 70] },
    sun: { stops: CIVIDIS, unit: "", title: "Sunlit fraction", ticks: [0, 0.5, 1] },
    diff: { stops: [[-6, [33, 102, 172]], [-3, [146, 197, 222]], [0, [247, 247, 247]], [3, [244, 165, 130]], [6, [178, 24, 43]]],
      unit: "°C", title: "Live twin − SOLWEIG-GPU, UTCI (°C)", ticks: [-6, -3, 0, 3, 6] },
    real: { title: "Natural colours" },
  };
  // Natural ground colours by land cover (UMEP classes)
  const NATURAL = { 1: [128, 124, 118], 2: [214, 210, 202], 5: [118, 140, 78], 6: [184, 165, 128], 7: [82, 120, 150] };

  // ---------- SOLWEIG-GPU reference layers ----------
  const SWM = T.meta.solweig;
  const swCache = {};
  const swHas = (h) => !!(SWM && SWM.hours.includes(h));
  function swLayer(kind, h) {
    const key = kind + h;
    if (swCache[key]) return swCache[key];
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
  function interp(stops, v) {
    if (v <= stops[0][0]) return stops[0][1];
    for (let k = 1; k < stops.length; k++) if (v <= stops[k][0]) {
      const [v0, a] = stops[k - 1], [v1, b] = stops[k], f = (v - v0) / (v1 - v0);
      return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
    }
    return stops[stops.length - 1][1];
  }
  const ROOF = [214, 210, 202];

  // ---------- 7. State, compute, paint ----------
  const state = { hour: 15, trees: true, dTa: 0, dRH: 0, dWind: 0, paveAlb: 0.15 };
  const DEFAULT = { ...state };
  let engine = "live";
  let current = null; const baselineCache = {};
  const colorBy = $("colorby");
  const baselineFor = (hour) => (baselineCache[hour] ||= P.compute(T, { ...DEFAULT, hour }).stats);

  // Auto-contrast: stretch a sequential palette over the 2nd–98th percentile of the current values
  const STRETCH = [[0, [255, 247, 188]], [0.2, [254, 217, 118]], [0.4, [254, 153, 41]], [0.6, [236, 92, 39]],
    [0.8, [189, 30, 36]], [1, [92, 0, 52]]];
  function percentileRange(arr) {
    const sample = [];
    for (let i = 0; i < arr.length; i += 7) if (!Number.isNaN(arr[i])) sample.push(arr[i]);
    sample.sort((a, b) => a - b);
    let lo = sample[Math.floor(sample.length * 0.02)], hi = sample[Math.floor(sample.length * 0.98)];
    if (hi - lo < 0.5) { lo -= 0.25; hi += 0.25; }
    return [lo, hi];
  }
  function niceTicks(lo, hi, n) {
    const out = []; for (let k = 0; k < n; k++) out.push(+(lo + ((hi - lo) * k) / (n - 1)).toFixed(hi - lo < 5 ? 1 : 0));
    return out;
  }
  function paint() {
    const mode = colorBy.value, stretch = $("stretch").checked && !["cat", "sun", "diff", "real"].includes(mode);
    const arr = { cat: current.utci, utci: current.utci, tmrt: current.tmrt, ts: current.ts, sun: current.sun, diff: current.diff, real: current.utci }[mode];
    if (mode === "diff" && !arr) { colorBy.value = "utci"; return paint(); }
    let M = MODES[mode];
    if (stretch) {
      const [lo, hi] = percentileRange(arr);
      M = { ...M, stops: STRETCH.map(([t, c]) => [lo + t * (hi - lo), c]), ticks: niceTicks(lo, hi, 5), stretched: true };
    }
    currentScale = M;
    for (let r = 0; r < ny; r++) {
      const tr = ny - 1 - r;
      for (let c = 0; c < nx; c++) {
        const i = r * nx + c, o = (tr * nx + c) * 4, v = arr[i];
        const rgb = mode === "real" ? NATURAL[T.lc[i]] || ROOF : Number.isNaN(v) ? ROOF : mode === "cat" ? P.UTCI_CLASSES[P.utciClass(v)].color : interp(M.stops, v);
        texData[o] = rgb[0]; texData[o + 1] = rgb[1]; texData[o + 2] = rgb[2]; texData[o + 3] = 255;
      }
    }
    tex.needsUpdate = true;
    renderLegend(mode, M);
  }

  let currentScale = null;
  function renderLegend(mode, M) {
    const el = $("map-legend");
    if (mode === "real") { el.innerHTML = `<div class="lg-title">Natural colours · shadows for ${String(state.hour).padStart(2, "0")}:00</div>`; return; }
    if (mode === "cat") {
      el.innerHTML = `<div class="lg-title">${M.title}</div><div class="lg-cats">` +
        P.UTCI_CLASSES.slice(2).map((k) => `<span><i style="background:rgb(${k.color})"></i>${k.label.replace(" heat stress", "")}</span>`).join("") + "</div>";
      return;
    }
    const lo = M.stops[0][0], hi = M.stops[M.stops.length - 1][0];
    const grad = M.stops.map(([v, c]) => `rgb(${c.map(Math.round)}) ${((100 * (v - lo)) / (hi - lo)).toFixed(1)}%`).join(",");
    const ticks = M.ticks.map((v) => `<span style="left:${Math.min(100, Math.max(0, (100 * (v - lo)) / (hi - lo))).toFixed(1)}%">${v}${M.unit === "°C" ? "°" : ""}</span>`).join("");
    let cats = "";
    if (mode === "utci" && !M.stretched) {
      const lab = [[26, 32, "Moderate"], [32, 38, "Strong"], [38, 46, "Very strong"], [46, 54, "Extreme"]];
      cats = `<div class="lg-bands">${lab.map(([a, b, t]) => `<span style="left:${(100 * (a - lo)) / (hi - lo)}%;width:${(100 * (b - a)) / (hi - lo)}%">${t}</span>`).join("")}</div>`;
    }
    el.innerHTML = `<div class="lg-title">${M.title}${M.stretched ? ' <span class="lg-note">auto-contrast</span>' : ''}</div>${cats}<div class="lg-ramp" style="background:linear-gradient(90deg,${grad})"></div><div class="lg-ticks">${ticks}</div>`;
  }

  function setDelta(el, d) {
    if (Math.abs(d) < 0.05) { el.textContent = "no change"; el.className = "kpi-delta"; return; }
    el.textContent = (d > 0 ? "+" : "−") + Math.abs(d).toFixed(1) + " °C";
    el.className = "kpi-delta " + (d > 0 ? "up" : "down");
  }

  function renderStats() {
    const s = current.stats, b = baselineFor(state.hour), w = current.wx;
    $("k-utci").textContent = s.utci.toFixed(1) + "°"; setDelta($("k-dutci"), s.utci - b.utci);
    $("k-tmrt").textContent = s.tmrt.toFixed(1) + "°"; setDelta($("k-dtmrt"), s.tmrt - b.tmrt);
    if (current.engine === "solweig") {
      for (const [id, d] of [["k-dutci", s.utci - b.utci], ["k-dtmrt", s.tmrt - b.tmrt]]) {
        $(id).textContent = `${d >= 0 ? "+" : "−"}${Math.abs(d).toFixed(1)}° vs live`; $(id).className = "kpi-delta";
      }
    }
    $("k-ts").textContent = s.ts.toFixed(1) + "°"; setDelta($("k-dts"), s.ts - b.ts);
    $("timing").textContent = `· ${current.ms.toFixed(0)} ms`;
    const bar = $("classbar"), list = $("classlist");
    bar.innerHTML = ""; list.innerHTML = "";
    P.UTCI_CLASSES.forEach((k, idx) => {
      const share = s.classShare[idx];
      if (share <= 0.0005) return;
      const col = `rgb(${k.color})`;
      bar.insertAdjacentHTML("beforeend", `<span style="width:${(share * 100).toFixed(2)}%;background:${col}" title="${k.label}"></span>`);
      list.insertAdjacentHTML("beforeend", `<li><span class="sw" style="background:${col}"></span>${k.label}<span class="pc">${(share * 100).toFixed(0)}%</span></li>`);
    });
    $("weather").innerHTML = `
      <span>Air temp. <b>${w.Ta.toFixed(1)} °C</b></span><span>Humidity <b>${w.RH.toFixed(0)} %</b></span>
      <span>Wind (10 m) <b>${w.wind.toFixed(1)} m/s</b></span><span>Solar <b>${w.G.toFixed(0)} W/m²</b></span>
      <span>Sun height <b>${Math.max(w.alt, 0).toFixed(0)}°</b></span><span>Source <b>ERA5</b></span>`;
    $("hud-time").textContent = String(state.hour).padStart(2, "0") + ":00";
    $("hud-ta").textContent = w.Ta.toFixed(1) + " °C air";
  }

  function placeSun() {
    const w = current.wx;
    if (w.alt > 0) {
      const a = (w.alt * Math.PI) / 180, z = (w.azi * Math.PI) / 180;
      sun.position.set(Math.sin(z) * Math.cos(a), Math.sin(a), -Math.cos(z) * Math.cos(a)).multiplyScalar(4000);
      sun.intensity = 0.7 + 1.3 * Math.sin(a); sun.castShadow = true;
      const warm = Math.max(0, 1 - a / 0.6);
      sun.color.setRGB(1, 0.95 - 0.15 * warm, 0.86 - 0.3 * warm);
      hemi.intensity = 0.4;
    } else {
      sun.position.set(-1000, 3000, 1000); sun.intensity = 0.12; sun.castShadow = false;
      sun.color.setRGB(0.7, 0.78, 1); hemi.intensity = 0.35;
    }
  }

  let pending = false;
  function update() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      current = P.compute(T, state);
      current.engine = "live";
      const h = state.hour;
      if (swHas(h)) {
        const su = swLayer("utci", h), d = new Float32Array(T.n);
        for (let i = 0; i < T.n; i++) d[i] = current.utci[i] - su[i];
        current.diff = d;
        if (engine === "solweig") {
          current.utci = su; current.tmrt = swLayer("tmrt", h); current.engine = "solweig";
          current.stats = statsOf(current.utci, current.tmrt, current.ts);
        }
      }
      const note = $("engine-note");
      if (engine === "solweig") {
        note.textContent = swHas(h)
          ? `Stored SOLWEIG 2022a result (${SWM.res} grid, ${SWM.device}, ${SWM.runtime_min} min). Baseline weather only: scenario sliders apply to the live twin.`
          : `No SOLWEIG output stored for ${String(h).padStart(2, "0")}:00 (available ${SWM.hours[0]}:00–${SWM.hours[SWM.hours.length - 1]}:00). Showing the live twin.`;
      } else note.textContent = "Every change re-solves the radiation and heat balance in your browser.";
      $("scenario-block").classList.toggle("locked", current.engine === "solweig");
      paint(); renderStats(); placeSun();
      if (probeCell !== null) renderProbe(probeCell);
    });
  }

  // ---------- 8. Controls ----------
  const fmtSigned = (v, d, u) => (v >= 0 ? "+" : "−") + Math.abs(v).toFixed(d) + u;
  const bind = (id, key, fmt) => {
    const el = $(id), out = $(id + "-out");
    el.addEventListener("input", () => { state[key] = parseFloat(el.value); out.textContent = fmt(state[key]); update(); });
    out.textContent = fmt(parseFloat(el.value));
  };
  bind("hour", "hour", (v) => String(v).padStart(2, "0") + ":00");
  bind("dta", "dTa", (v) => fmtSigned(v, 1, " °C"));
  bind("drh", "dRH", (v) => fmtSigned(v, 0, " %"));
  bind("dwind", "dWind", (v) => fmtSigned(v, 1, " m/s"));
  bind("alb", "paveAlb", (v) => v.toFixed(2));
  document.querySelectorAll('input[name="engine"]').forEach((el) => {
    if (!SWM && el.value === "solweig") el.disabled = true;
    el.addEventListener("change", () => {
      engine = el.value;
      if (engine === "solweig") for (const [id, key] of [["dta", "dTa"], ["drh", "dRH"], ["dwind", "dWind"], ["alb", "paveAlb"]]) {
        state[key] = DEFAULT[key]; $(id).value = DEFAULT[key]; $(id + "-out").textContent = $(id).value;
      }
      if (engine === "solweig") { state.trees = true; $("trees").checked = true; }
      update();
    });
  });
  if (!SWM) [...colorBy.options].find((o) => o.value === "diff").disabled = true;
  $("trees").addEventListener("change", (e) => { state.trees = e.target.checked; trees.visible = e.target.checked && $("show-trees").checked; update(); });
  colorBy.addEventListener("change", paint);
  $("stretch").addEventListener("change", paint);
  $("show-trees").addEventListener("change", (e) => { trees.visible = e.target.checked && state.trees; });
  $("show-bld").addEventListener("change", (e) => { buildings.visible = e.target.checked; });
  $("reset").addEventListener("click", () => {
    const hour = state.hour;
    Object.assign(state, DEFAULT, { hour });
    for (const [id, key] of [["dta", "dTa"], ["drh", "dRH"], ["dwind", "dWind"], ["alb", "paveAlb"]]) {
      $(id).value = state[key]; $(id).dispatchEvent(new Event("input"));
    }
    $("trees").checked = true; trees.visible = $("show-trees").checked; update();
  });
  $("toggle-panel").addEventListener("click", () => { $("app").classList.add("collapsed"); });
  $("open-panel").addEventListener("click", () => { $("app").classList.remove("collapsed"); });
  document.querySelectorAll("[data-view]").forEach((b) => b.addEventListener("click", () => setView(b.dataset.view)));

  // Play the daily cycle 05:00 → 20:00
  let playTimer = null;
  $("play").addEventListener("click", () => {
    const btn = $("play");
    if (playTimer) { clearInterval(playTimer); playTimer = null; btn.textContent = "▶"; btn.setAttribute("aria-label", "Play daily cycle"); return; }
    btn.textContent = "❚❚"; btn.setAttribute("aria-label", "Pause");
    playTimer = setInterval(() => {
      const h = state.hour >= 20 || state.hour < 5 ? 5 : state.hour + 1;
      const el = $("hour"); el.value = h; el.dispatchEvent(new Event("input"));
    }, 900);
  });

  // ---------- 9. Point inspection ----------
  const ray = new THREE.Raycaster(), mouse = new THREE.Vector2();
  let probeCell = null, downAt = null;
  canvas.addEventListener("pointerdown", (e) => { downAt = [e.clientX, e.clientY]; });
  canvas.addEventListener("pointerup", (e) => {
    if (!downAt || Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) > 4) return;
    const rect = canvas.getBoundingClientRect();
    mouse.set(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
    ray.setFromCamera(mouse, camera);
    const hit = ray.intersectObject(ground)[0];
    if (!hit) return;
    const c = Math.floor((hit.point.x + Wm / 2) / res), r = Math.floor((hit.point.z + Hm / 2) / res);
    if (c < 0 || c >= nx || r < 0 || r >= ny) return;
    probeCell = r * nx + c;
    pin.position.set(hit.point.x, hit.point.y, hit.point.z); pin.visible = true;
    renderProbe(probeCell);
  });
  $("probe-close").addEventListener("click", () => { $("probe").hidden = true; pin.visible = false; probeCell = null; });
  const LC = { 1: "Paved", 2: "Building", 5: "Grass / vegetated", 6: "Bare soil", 7: "Water" };
  function renderProbe(i) {
    const el = $("probe-body");
    $("probe").hidden = false;
    if (T.lc[i] === 2) { el.innerHTML = "<h3>Building roof</h3><p class='small muted'>Heat stress is computed for outdoor ground only.</p>"; return; }
    const u = current.utci[i], k = P.UTCI_CLASSES[P.utciClass(u)];
    const swRow = swHas(state.hour) ? (() => {
      const su = swLayer("utci", state.hour)[i], st = swLayer("tmrt", state.hour)[i];
      return current.engine === "solweig"
        ? `<tr><td>Live twin UTCI</td><td class="sw">${(su + current.diff[i]).toFixed(1)} °C</td></tr>`
        : `<tr><td>SOLWEIG-GPU UTCI / Tmrt</td><td class="sw">${su.toFixed(1)} / ${st.toFixed(1)} °C</td></tr>`;
    })() : "";
    const svf = (state.trees ? T.svf_t[i] : T.svf_b[i]) / T.meta.q_svf;
    el.innerHTML = `<h3><i class="dot" style="background:rgb(${k.color})"></i>${k.label}</h3><table>
      <tr><td>UTCI</td><td>${u.toFixed(1)} °C</td></tr>
      <tr><td>Mean radiant temp.</td><td>${current.tmrt[i].toFixed(1)} °C</td></tr>
      <tr><td>Ground surface</td><td>${current.ts[i].toFixed(1)} °C</td></tr>
      <tr><td>Sunlit fraction</td><td>${current.sun[i].toFixed(2)}</td></tr>
      <tr><td>Sky view factor</td><td>${svf.toFixed(2)}</td></tr>
      <tr><td>Tree height</td><td>${T.tree[i] > 0 ? T.tree[i].toFixed(1) + " m" : "–"}</td></tr>
      <tr><td>Land cover</td><td>${LC[T.lc[i]] || "–"}</td></tr>${swRow}
      <tr><td>Engine</td><td>${current.engine === "solweig" ? "SOLWEIG-GPU" : "Live twin"}</td></tr></table>`;
  }

  // ---------- 10. Self-check against the Python reference ----------
  function verify() {
    let maxd = 0;
    for (const r of T.meta.reference) {
      const p = { hour: r.h, trees: r.trees ?? true, dTa: r.d_ta ?? 0, dRH: r.d_rh ?? 0, dWind: r.d_wind ?? 0, paveAlb: r.pave_alb ?? 0.15 };
      const s = P.compute(T, p).stats;
      maxd = Math.max(maxd, Math.abs(s.utci - r.utci), Math.abs(s.tmrt - r.tmrt));
    }
    let html = `<strong>Check 1:</strong> browser physics vs its Python reference (${T.meta.reference.length} scenarios): max difference ${maxd.toFixed(2)} °C.`;
    if (SWM) {
      const rows = [];
      for (const h of [9, 12, 15, 18]) {
        if (!swHas(h)) continue;
        const live = P.compute(T, { ...DEFAULT, hour: h }), su = swLayer("utci", h);
        let n = 0, bias = 0, se = 0;
        for (let i = 0; i < T.n; i++) { const d = live.utci[i] - su[i]; if (Number.isNaN(d)) continue; n++; bias += d; se += d * d; }
        rows.push(`${String(h).padStart(2, "0")}:00 bias ${(bias / n >= 0 ? "+" : "−") + Math.abs(bias / n).toFixed(1)}, RMSE ${Math.sqrt(se / n).toFixed(1)}`);
      }
      html += ` <strong>Check 2:</strong> live twin vs SOLWEIG-GPU, UTCI per 3 m cell (°C): ${rows.join(" · ")}.`;
    }
    trees.userData.count && (html += ` ${trees.userData.count.toLocaleString()} trees and ${TWIN_BUILDINGS.length.toLocaleString()} buildings in the 3D model.`);
    $("verify").innerHTML = html;
  }

  window.__twin = { renderer, scene, sun, camera, controls };
  setView("overview");
  update();
  $("loading").hidden = true;
  loop();
  setTimeout(verify, 400);
})();
