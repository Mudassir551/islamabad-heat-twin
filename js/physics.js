// Browser physics for the F-7 heat digital twin.
// Mirrors the Python model in notebooks/02 and the reference in notebooks/03:
// SOLWEIG-type radiation budget with precomputed sky view factors and sunlit fractions,
// linearised surface energy balance (daytime), six-directional Tmrt, official UTCI.
/* global utciPolynomial, satVapourPressure */
(function (root) {
  "use strict";
  const SIGMA = 5.67e-8;
  // Ground properties by UMEP land-cover class: 1 paved, 2 building, 5 grass, 6 bare soil, 7 water
  const ALB = { 1: 0.15, 2: 0.2, 5: 0.2, 6: 0.25, 7: 0.06 };
  const GSTORE = { 1: 0.35, 2: 0.35, 5: 0.6, 6: 0.4, 7: 0.9 };
  const NIGHT_DT = { 1: 2.0, 2: 2.0, 5: -1.0, 6: 0.5, 7: 1.0 };
  const EPS_G = 0.95, EPS_W = 0.9, ALB_W = 0.2, ABS_K = 0.7, EPS_P = 0.97;

  const UTCI_CLASSES = [
    { lo: -Infinity, hi: 9, label: "Slight cold or colder", color: [116, 173, 209] },
    { lo: 9, hi: 26, label: "No thermal stress", color: [102, 189, 99] },
    { lo: 26, hi: 32, label: "Moderate heat stress", color: [254, 224, 139] },
    { lo: 32, hi: 38, label: "Strong heat stress", color: [253, 174, 97] },
    { lo: 38, hi: 46, label: "Very strong heat stress", color: [215, 48, 39] },
    { lo: 46, hi: Infinity, label: "Extreme heat stress", color: [103, 0, 13] },
  ];
  const utciClass = (u) => {
    for (let k = 0; k < UTCI_CLASSES.length; k++) if (u < UTCI_CLASSES[k].hi) return k;
    return UTCI_CLASSES.length - 1;
  };

  // Decode the packed layers written by notebooks/03_web_export.py
  function decodeLayers(meta, raw) {
    const L = {};
    for (const [name, [off, len, dtype]] of Object.entries(meta.index)) {
      if (dtype === "uint16") L[name] = new Uint16Array(raw.buffer, raw.byteOffset + off, len / 2);
      else L[name] = new Uint8Array(raw.buffer, raw.byteOffset + off, len);
    }
    const n = meta.nx * meta.ny;
    const dem = new Float32Array(n), tree = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      dem[i] = L.dem[i] / meta.dem_scale + meta.dem_offset;
      tree[i] = L.tree[i] / meta.q_tree;
    }
    // Shadow geometry (live mode): roof top on building cells, tree crown top/bottom elsewhere
    let zb = null, vtop = null, vbot = null, zmax = 0;
    if (L.bh && L.ttop) {
      zb = new Float32Array(n); vtop = new Float32Array(n); vbot = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        zb[i] = L.lc[i] === 2 ? dem[i] + L.bh[i] / meta.q_bh : -1e4;
        const t = L.ttop[i] / meta.q_ttop;
        vtop[i] = t > 0 ? dem[i] + t : -1e4; vbot[i] = t > 0 ? dem[i] + 0.25 * t : -1e4;
        zmax = Math.max(zmax, zb[i], vtop[i]);
      }
    }
    return { meta, n, nx: meta.nx, ny: meta.ny, lc: L.lc, dem, tree,
             svf_t: L.svf_t, svf_b: L.svf_b, layers: L, zb, vtop, vbot, zmax };
  }

  // Sun position (NOAA approximation, same as notebooks/03). dateUTC: JS Date. Returns degrees.
  function sunPosition(dateUTC, lat, lon) {
    const start = Date.UTC(dateUTC.getUTCFullYear(), 0, 1);
    const doy = Math.floor((dateUTC.getTime() - start) / 864e5) + 1;
    const hr = dateUTC.getUTCHours() + dateUTC.getUTCMinutes() / 60;
    const g = (2 * Math.PI / 365) * (doy - 1 + (hr - 12) / 24);
    const eqt = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g) - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
    const dec = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g)
      + 0.000907 * Math.sin(2 * g) - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
    const ha = ((hr * 60 + eqt + 4 * lon) / 4 - 180) * Math.PI / 180, phi = lat * Math.PI / 180;
    const e = -Math.cos(dec) * Math.sin(ha);
    const nn = Math.cos(phi) * Math.sin(dec) - Math.sin(phi) * Math.cos(dec) * Math.cos(ha);
    const u = Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(ha);
    return { alt: Math.asin(u) * 180 / Math.PI, azi: ((Math.atan2(e, nn) * 180 / Math.PI) % 360 + 360) % 360 };
  }

  // Sunlit fraction of every 3 m cell for any sun position: 4 rays per cell (2 × 2 sub-points) marched
  // towards the sun over buildings (opaque) and tree crowns (transmissivity tau). Checked against the
  // stored 1 m shadows for 16 June: mean absolute difference ≈ 0.045 sunlit fraction.
  function shadowMap(T, alt, azi, trees) {
    const n = T.n, nx = T.nx, ny = T.ny, out = new Float32Array(n);
    if (alt <= 0.5 || !T.zb) return out;
    const res = T.meta.res, tau = T.meta.tau, step = 1.5, ta = Math.tan(alt * Math.PI / 180);
    const sx = Math.sin(azi * Math.PI / 180), sy = Math.cos(azi * Math.PI / 180);
    const zb = T.zb, vt = T.vtop, vb = T.vbot, dem = T.dem, lc = T.lc;
    // Two-level maxima (8 × 8 cells = 24 m and 32 × 32 cells = 96 m): a ray already above a block's tallest
    // roof / crown jumps straight to where it leaves that block.
    if (!T._bm) {
      T._bm = [8, 32].map((B) => {
        const bnx = Math.ceil(nx / B), bny = Math.ceil(ny / B), bm = new Float32Array(bnx * bny).fill(-1e4);
        for (let r = 0; r < ny; r++) for (let c = 0; c < nx; c++) {
          const i = r * nx + c, j = Math.floor(r / B) * bnx + Math.floor(c / B), z = Math.max(zb[i], vt[i]);
          if (z > bm[j]) bm[j] = z;
        }
        return { B, bnx, bm };
      });
    }
    const [L1, L2] = T._bm, zmax = T.zmax;
    const ux = sx, uy = -sy;                    // direction in (column, row) cell units per cell travelled
    const ox = [-0.25, 0.25, -0.25, 0.25], oy = [-0.25, -0.25, 0.25, 0.25];
    const exitDist = (fx, fy, B, bx, by) => {
      const tx = ux > 1e-9 ? ((bx + 1) * B - fx) / ux : ux < -1e-9 ? (bx * B - fx) / ux : Infinity;
      const ty = uy > 1e-9 ? ((by + 1) * B - fy) / uy : uy < -1e-9 ? (by * B - fy) / uy : Infinity;
      return Math.max(Math.min(tx, ty) * res, 0) + 0.01;
    };
    for (let r = 0; r < ny; r++) for (let c = 0; c < nx; c++) {
      const i = r * nx + c; if (lc[i] === 2) continue;
      const z0 = dem[i], dmax = Math.min(400, (zmax - z0) / ta);
      let acc = 0;
      for (let q = 0; q < 4; q++) {
        const x0 = c + 0.5 + ox[q], y0 = r + 0.5 + oy[q];
        let v = 1, d = step;
        while (d < dmax) {
          const fx = x0 + ux * d / res, fy = y0 + uy * d / res;
          const cc = Math.floor(fx), rr = Math.floor(fy);
          if (cc < 0 || cc >= nx || rr < 0 || rr >= ny) break;
          const zr = z0 + d * ta;
          let bx = Math.floor(cc / 32), by = Math.floor(rr / 32);
          if (L2.bm[by * L2.bnx + bx] < zr) { d += exitDist(fx, fy, 32, bx, by); continue; }
          bx = cc >> 3; by = rr >> 3;
          if (L1.bm[by * L1.bnx + bx] < zr) { d += exitDist(fx, fy, 8, bx, by); continue; }
          const j = rr * nx + cc;
          if (zb[j] > zr) { v = 0; break; }
          if (trees && v === 1 && vt[j] > zr && vb[j] < zr) v = tau;
          d += step;
        }
        acc += v;
      }
      out[i] = acc / 4;
    }
    return out;
  }

  // Scenario parameters: { hour, trees, dTa, dRH, dWind, paveAlb, series?, sun? }
  // series: optional weather series (same fields as meta.wx) replacing the stored heatwave day; hour indexes it.
  // sun: optional Float32Array sunlit fraction (from shadowMap) replacing the stored shadow layers.
  function weatherFor(T, p) {
    const w = p.series || T.meta.wx, h = p.hour;
    const TaBase = w.Ta[h], Ta = TaBase + p.dTa;
    const TaK = Ta + 273.15;
    const esBase = satVapourPressure(TaBase + 273.15), esNew = satVapourPressure(TaK);
    const eHpa = Math.min(esBase * w.RH[h] / 100 + (p.dRH / 100) * esNew, esNew);
    // Background 10 m wind (ERA5-Land); street-level wind = background × local shelter factor (see windFactor)
    const wind = Math.max(w.wind10[h] + p.dWind, 0);
    const day = w.alt[h] > 2 && w.G[h] > 5;
    return {
      Ta, TaK, eHpa, RH: 100 * eHpa / esNew, wind, day, wdir: w.wdir ? w.wdir[h] : 0,
      Ldown: w.Ldown[h] * Math.pow(TaK / (TaBase + 273.15), 4),
      Ih: day ? w.Idir_h[h] : 0, D: w.G[h] > 0 ? w.D[h] : 0,
      alt: w.alt[h], azi: w.azi[h], G: w.G[h],
    };
  }

  // Street-level wind factor from the upwind shelter index Sx (Winstral et al. 2002), precomputed for
  // 8 directions; interpolated to the hourly wind direction. f = max(fmin, 1 / (1 + k·tan Sx)), × under_tree below canopy.
  function windFactor(T, wdir) {
    const m = T.meta, n = T.n, f = new Float32Array(n);
    if (!m.sx_dirs || !T.layers["sx_0"]) { f.fill(1); return f; }
    const S = m.shelter, th = ((wdir % 360) + 360) % 360, k0 = Math.floor(th / 45) % 8, k1 = (k0 + 1) % 8, w1 = (th - 45 * k0) / 45;
    const A = T.layers["sx_" + m.sx_dirs[k0]], B = T.layers["sx_" + m.sx_dirs[k1]];
    for (let i = 0; i < n; i++) {
      const tx = ((1 - w1) * A[i] + w1 * B[i]) / m.q_sx;
      let v = Math.max(S.fmin, 1 / (1 + S.k * tx));
      if (T.tree[i] >= S.tree_min) v *= S.under_tree;
      f[i] = v;
    }
    return f;
  }
  const wfCache = {};
  function windFactorFor(T, wdir) {
    const k = Math.round(wdir || 0) % 360;
    return (wfCache[k] ||= windFactor(T, k));
  }

  function compute(T, p) {
    const t0 = (typeof performance !== "undefined" ? performance : Date).now();
    const n = T.n, m = T.meta, wx = weatherFor(T, p);
    const svfArr = p.trees ? T.svf_t : T.svf_b;
    const shKey = (p.trees ? "sh_t_" : "sh_b_") + p.hour;
    const shArr = p.sun ? null : (T.layers[shKey] || null), sunF = p.sun || null;
    const tmrt = new Float32Array(n), utci = new Float32Array(n), ts = new Float32Array(n);
    const sun = new Float32Array(n);

    const TaK = wx.TaK, Tw = TaK + (wx.day ? 2.0 : 1.0), Lw = EPS_W * SIGMA * Tw ** 4;
    const rad4 = 4 * EPS_G * SIGMA * TaK ** 3, emitA = EPS_G * SIGMA * TaK ** 4;
    const wf = windFactorFor(T, wx.wdir), windLocal = new Float32Array(n);
    let fpIn = 0;
    if (wx.day) {
      const a = wx.alt;
      const fp = 0.308 * Math.cos((a * (0.998 - (a * a) / 50000)) * Math.PI / 180);
      const In = Math.min(wx.Ih / Math.max(Math.sin(a * Math.PI / 180), 0.05), 1100);
      fpIn = ABS_K * fp * In;
    }
    const wvp = wx.eHpa / 10, Ta = wx.Ta;

    let sumU = 0, sumT = 0, sumS = 0, cnt = 0;
    const classCount = new Float64Array(UTCI_CLASSES.length);
    for (let i = 0; i < n; i++) {
      const lc = T.lc[i];
      if (lc === 2) { tmrt[i] = NaN; utci[i] = NaN; ts[i] = NaN; sun[i] = NaN; windLocal[i] = NaN; continue; }
      const ws = Math.max(wx.wind * wf[i], 0.5);
      const lin = rad4 + 5.7 + 3.8 * 0.5 * ws;
      const svf = svfArr[i] / m.q_svf;
      const sh = sunF ? (wx.day ? sunF[i] : 0) : shArr ? shArr[i] / m.q_sh : 0;
      const alb = lc === 1 ? p.paveAlb : (ALB[lc] ?? ALB[1]);
      const Kdn = wx.D * svf + ALB_W * (1 - svf) * (wx.Ih + wx.D);
      const Kin = wx.Ih * sh + Kdn;
      const Ldn = svf * wx.Ldown + (1 - svf) * Lw;
      let Tsk;
      if (wx.day) {
        const Rabs = (1 - alb) * Kin + EPS_G * Ldn;
        Tsk = TaK + (1 - (GSTORE[lc] ?? GSTORE[1])) * (Rabs - emitA) / lin;
      } else {
        Tsk = TaK + (NIGHT_DT[lc] ?? NIGHT_DT[1]);
      }
      const Kup = alb * Kin, Lup = EPS_G * SIGMA * Tsk ** 4;
      let S = ABS_K * (0.06 * (Kdn + Kup) + 0.88 * 0.5 * (Kdn + Kup))
            + EPS_P * (0.06 * (Ldn + Lup) + 0.88 * 0.5 * (Ldn + Lup));
      S += fpIn * sh;
      const tm = Math.pow(S / (EPS_P * SIGMA), 0.25) - 273.15;
      const u = utciPolynomial(Ta, tm, Math.min(ws, 17), wvp);
      windLocal[i] = ws;
      tmrt[i] = tm; utci[i] = u; ts[i] = Tsk - 273.15; sun[i] = sh;
      sumU += u; sumT += tm; sumS += Tsk - 273.15; cnt++;
      classCount[utciClass(u)]++;
    }
    const ms = (typeof performance !== "undefined" ? performance : Date).now() - t0;
    return {
      tmrt, utci, ts, sun, wx, ms, wind: windLocal,
      stats: { utci: sumU / cnt, tmrt: sumT / cnt, ts: sumS / cnt, cells: cnt,
               classShare: Array.from(classCount, (c) => c / cnt) },
    };
  }

  // Same physics for one open point (used at sensor locations): paved ground, sky view factor svf, sunlit fraction sh.
  // w: { Ta, TaK, eHpa, wind, day, Ldown, Ih, D, alt }
  function pointUTCI(w, sh, svf, alb = 0.15) {
    const TaK = w.TaK, Tw = TaK + (w.day ? 2.0 : 1.0), Lw = EPS_W * SIGMA * Tw ** 4;
    const ws = Math.max(w.wind, 0.5), lin = 4 * EPS_G * SIGMA * TaK ** 3 + 5.7 + 3.8 * 0.5 * ws;
    const Ih = w.day ? w.Ih : 0, D = w.D > 0 ? w.D : 0;
    const Kdn = D * svf + ALB_W * (1 - svf) * (Ih + D), Kin = Ih * sh + Kdn, Ldn = svf * w.Ldown + (1 - svf) * Lw;
    const Tsk = w.day ? TaK + (1 - GSTORE[1]) * ((1 - alb) * Kin + EPS_G * Ldn - EPS_G * SIGMA * TaK ** 4) / lin : TaK + NIGHT_DT[1];
    const Kup = alb * Kin, Lup = EPS_G * SIGMA * Tsk ** 4;
    let S = ABS_K * (0.06 * (Kdn + Kup) + 0.88 * 0.5 * (Kdn + Kup)) + EPS_P * (0.06 * (Ldn + Lup) + 0.88 * 0.5 * (Ldn + Lup));
    if (w.day) {
      const a = w.alt, fp = 0.308 * Math.cos((a * (0.998 - (a * a) / 50000)) * Math.PI / 180);
      S += ABS_K * fp * Math.min(Ih / Math.max(Math.sin(a * Math.PI / 180), 0.05), 1100) * sh;
    }
    const tm = Math.pow(S / (EPS_P * SIGMA), 0.25) - 273.15;
    return { utci: utciPolynomial(w.Ta, tm, Math.min(ws, 17), w.eHpa / 10), tmrt: tm };
  }

  const api = { decodeLayers, compute, weatherFor, windFactor, sunPosition, shadowMap, pointUTCI, utciClass, UTCI_CLASSES };
  if (typeof module !== "undefined") module.exports = api;
  else root.TwinPhysics = api;
})(typeof window !== "undefined" ? window : globalThis);
