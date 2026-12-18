// Live weather + sensor network for the heat twin (Islamabad / Rawalpindi).
//
// 1. Open-Meteo forecast (no key): hourly air temperature, dew point, wind, global / direct / diffuse solar
//    radiation and cloud cover for yesterday, today and tomorrow at the twin's location.
// 2. Sensor.Community citizen sensors (no key) within 35 km of Zero Point, and METAR reports from the two
//    airports (OPIS Islamabad International, OPRN Nur Khan) through the local server (serve.py).
// 3. Automatic quality control of every sensor, then the model is nudged towards the observations around
//    "now" (the correction fades out with a 4-hour e-folding time into the past and future).
// 4. Downward longwave radiation (not provided by Open-Meteo) from Brutsaert (1975) clear-sky emissivity with a
//    cloud factor fitted to ERA5 at Islamabad (600 h across 2023): bias +1 W/m², RMSE 16 W/m².
/* global TwinPhysics */
(function (root) {
  "use strict";
  const SIGMA = 5.67e-8, PKT = 5;     // Pakistan Standard Time = UTC+5
  const CENTRE = [33.65, 73.05], RADIUS_KM = 35;
  const SC_URL = `https://data.sensor.community/airrohr/v1/filter/area=${CENTRE[0]},${CENTRE[1]},${RADIUS_KM}`;
  const AIRPORTS = { OPIS: "Islamabad International Airport", OPRN: "Nur Khan Airbase, Rawalpindi" };
  const es = (tc) => 6.112 * Math.exp((17.67 * tc) / (tc + 243.5));          // hPa
  const dewFrom = (tc, rh) => { const g = Math.log(Math.max(rh, 1) / 100) + (17.67 * tc) / (tc + 243.5); return (243.5 * g) / (17.67 - g); };
  const ldown = (tc, tdc, cloud) => {
    const T = tc + 273.15, eps = 1.24 * Math.pow(es(tdc) / T, 1 / 7);
    return eps * (0.964 + 0.077 * cloud) * SIGMA * T ** 4;
  };
  const km = (a, b, c, d) => Math.hypot((a - c) * 111.0, (b - d) * 111.0 * Math.cos((a * Math.PI) / 180));
  const median = (v) => { const s = [...v].sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : NaN; };

  async function getJSON(url, ms = 20000) {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), ms);
    try { const r = await fetch(url, { signal: ctl.signal, cache: "no-store" }); if (!r.ok) throw new Error(r.status + " " + r.statusText); return await r.json(); }
    finally { clearTimeout(t); }
  }

  // ---------- Open-Meteo forecast -> weather series in the twin's format ----------
  async function forecast(lat, lon) {
    const vars = "temperature_2m,relative_humidity_2m,dew_point_2m,wind_speed_10m,wind_direction_10m,shortwave_radiation,direct_radiation,diffuse_radiation,cloud_cover";
    const q = `latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}&hourly=${vars}`
      + "&wind_speed_unit=ms&timezone=Asia%2FKarachi&past_days=1&forecast_days=2";
    // Through the local server (cached, see serve.py) if it runs, otherwise straight from Open-Meteo
    const j = await getJSON("/api/forecast?" + q).catch(() => getJSON("https://api.open-meteo.com/v1/forecast?" + q));
    if (!j.hourly) throw new Error(j.reason || j.error || "no forecast returned");
    const H = j.hourly, off = j.utc_offset_seconds ?? PKT * 3600;
    const times = H.time.map((s) => { const [d, hm] = s.split("T"), [y, m, dd] = d.split("-").map(Number); return new Date(Date.UTC(y, m - 1, dd, +hm.slice(0, 2)) - off * 1000); });
    const n = times.length, S = { Ta: [], Td: [], RH: [], wind10: [], wdir: [], G: [], Idir_h: [], D: [], Ldown: [], cloud: [], alt: [], azi: [] };
    for (let i = 0; i < n; i++) {
      const Ta = H.temperature_2m[i], Td = Math.min(H.dew_point_2m[i] ?? dewFrom(Ta, H.relative_humidity_2m[i]), Ta), cl = (H.cloud_cover[i] ?? 0) / 100;
      // Radiation values are means over the preceding hour -> sun position at mid-hour (same convention as ERA5 in notebooks/03)
      const sp = TwinPhysics.sunPosition(new Date(times[i].getTime() - 1800e3), lat, lon);
      S.Ta.push(Ta); S.Td.push(Td); S.RH.push(100 * es(Td) / es(Ta)); S.wind10.push(H.wind_speed_10m[i] ?? 1); S.wdir.push(H.wind_direction_10m[i] ?? 0);
      S.G.push(H.shortwave_radiation[i] ?? 0); S.Idir_h.push(H.direct_radiation[i] ?? 0); S.D.push(H.diffuse_radiation[i] ?? 0);
      S.cloud.push(cl); S.Ldown.push(ldown(Ta, Td, cl)); S.alt.push(sp.alt); S.azi.push(sp.azi);
    }
    return { times, series: S, model: JSON.parse(JSON.stringify(S)), source: "Open-Meteo (" + (j.generationtime_ms != null ? "best-match NWP" : "forecast") + ")" };
  }

  // ---------- Sensors ----------
  function parseSensorCommunity(rows) {
    const byLoc = new Map();
    for (const r of rows || []) {
      const L = r.location || {}, id = "SC-" + L.id;
      const s = byLoc.get(id) || { id, kind: "citizen", net: "Sensor.Community", name: "Citizen sensor #" + L.id, lat: +L.latitude, lon: +L.longitude,
        indoor: !!L.indoor, types: new Set(), v: {}, t: 0 };
      const t = Date.parse(r.timestamp.replace(" ", "T") + "Z");
      s.types.add(r.sensor?.sensor_type?.name || "?");
      for (const x of r.sensordatavalues || []) {
        const k = x.value_type, val = parseFloat(x.value);
        if (!Number.isFinite(val)) continue;
        if (!s.v[k] || t >= s.v[k].t) s.v[k] = { val, t, type: r.sensor?.sensor_type?.name };
      }
      s.t = Math.max(s.t, t); byLoc.set(id, s);
    }
    return [...byLoc.values()].map((s) => ({
      ...s, types: [...s.types],
      T: s.v.temperature?.val, Ttype: s.v.temperature?.type, RH: s.v.humidity?.val, PM25: s.v.P2?.val, PM10: s.v.P1?.val, P: s.v.pressure?.val,
      time: new Date(s.t),
    }));
  }
  function parseMetar(rows) {
    const latest = new Map(), hist = [];
    for (const m of rows || []) {
      const t = new Date((m.obsTime || 0) * 1000);
      const o = { id: m.icaoId, kind: "airport", net: "METAR", name: AIRPORTS[m.icaoId] || m.name, lat: m.lat, lon: m.lon, T: m.temp, Td: m.dewp,
        RH: m.temp != null && m.dewp != null ? (100 * es(m.dewp)) / es(m.temp) : undefined,
        wind: m.wspd != null ? m.wspd * 0.5144 : undefined, wdir: typeof m.wdir === "number" ? m.wdir : null, raw: m.rawOb, time: t, types: ["METAR"] };
      hist.push(o);
      if (!latest.has(o.id) || latest.get(o.id).time < t) latest.set(o.id, o);
    }
    return { latest: [...latest.values()], hist };
  }

  // Quality control: plausible range, frozen / saturated humidity, staleness, and agreement with the network median
  function qc(sensors, now) {
    for (const s of sensors) {
      s.flags = []; s.useT = false; s.useRH = false;
      if (s.indoor) s.flags.push("indoor sensor");
      const ageMin = (now - s.time) / 60000;
      if (ageMin > (s.kind === "airport" ? 90 : 30)) s.flags.push(`last reading ${Math.round(ageMin)} min ago`);
      if (s.T == null) s.flags.push("no temperature");
      else if (s.T < -15 || s.T > 55) s.flags.push("temperature out of range (" + s.T.toFixed(1) + " °C)");
      s.useT = !s.flags.length;
      if (s.RH != null) {
        if (s.RH >= 99.5) s.rhNote = "humidity 100 % (sensor wet or fog) – not used";
        else if (s.RH < 2) s.rhNote = "humidity implausible – not used";
        else s.useRH = s.useT;
      }
      if (s.kind === "citizen" && /BMP|BME/.test(s.Ttype || "")) s.note = "Low-cost board sensor (" + s.Ttype + "): can read warm in sunshine.";
    }
    const ok = sensors.filter((s) => s.useT).map((s) => s.T), med = median(ok);
    if (ok.length >= 3) for (const s of sensors) if (s.useT && Math.abs(s.T - med) > 5) {
      s.useT = false; s.useRH = false; s.flags.push(`differs from network median (${med.toFixed(1)} °C) by ${(s.T - med).toFixed(1)} °C`);
    }
    for (const s of sensors) s.status = s.useT ? "ok" : s.T == null || s.T < -15 || s.T > 55 ? "bad" : "suspect";
    return { median: med };
  }

  // Nudge the model towards observations (inverse-distance weights to the twin centre), fading with |Δt|
  function assimilate(F, sensors, twinLL, now) {
    const S = F.series, n = F.times.length;
    let k = 0, best = Infinity;
    F.times.forEach((t, i) => { const d = Math.abs(t - now); if (d < best) { best = d; k = i; } });
    const w = (s) => 1 / (km(s.lat, s.lon, twinLL[1], twinLL[0]) + 3) ** 2;
    const avg = (list, f) => { let a = 0, b = 0; for (const s of list) { a += w(s) * f(s); b += w(s); } return b ? a / b : NaN; };
    const tObs = sensors.filter((s) => s.useT), rhObs = sensors.filter((s) => s.useRH), wObs = sensors.filter((s) => s.kind === "airport" && s.useT && s.wind != null);
    const Tobs = avg(tObs, (s) => s.T), TdObs = avg(rhObs, (s) => dewFrom(s.T, s.RH)), Wobs = avg(wObs, (s) => s.wind);
    const clamp = (v, a) => Math.max(-a, Math.min(a, v));
    const dT = Number.isFinite(Tobs) ? clamp(Tobs - S.Ta[k], 6) : 0;
    const dTd = Number.isFinite(TdObs) ? clamp(TdObs - S.Td[k], 8) : 0;
    const dW = Number.isFinite(Wobs) ? clamp(Wobs - S.wind10[k], 4) : 0;
    for (let i = 0; i < n; i++) {
      const f = Math.exp(-Math.abs(i - k) / 4);
      const Ta = F.model.Ta[i] + dT * f, Td = Math.min(F.model.Td[i] + dTd * f, Ta);
      S.Ta[i] = Ta; S.Td[i] = Td; S.RH[i] = (100 * es(Td)) / es(Ta);
      S.wind10[i] = Math.max(0, F.model.wind10[i] + dW * f);
      S.Ldown[i] = ldown(Ta, Td, S.cloud[i]);
    }
    return { k, dT, dTd, dW, nT: tObs.length, nRH: rhObs.length, nW: wObs.length, Tobs, TdObs, Wobs, modelT: F.model.Ta[k], modelW: F.model.wind10[k] };
  }

  // Heat stress at a sensor: open street (sky view 0.6), in full sun and in shade, with the local air temperature
  function sensorComfort(s, F, k) {
    const S = F.series, Ta = s.useT ? s.T : S.Ta[k];
    const Td = s.useRH ? dewFrom(s.T, s.RH) : Math.min(S.Td[k], Ta);
    const w = { Ta, TaK: Ta + 273.15, eHpa: es(Td), wind: Math.max(S.wind10[k] * 0.6, 0.5), day: S.alt[k] > 2 && S.G[k] > 5,
      Ldown: ldown(Ta, Td, S.cloud[k]), Ih: S.Idir_h[k], D: S.D[k], alt: S.alt[k] };
    return { sun: TwinPhysics.pointUTCI(w, 1, 0.6), shade: TwinPhysics.pointUTCI(w, 0, 0.6) };
  }

  async function load(opts) {
    const now = new Date(), out = { now, errors: [] };
    const [lon, lat] = opts.twinLL;
    const [fc, sc, mt] = await Promise.allSettled([
      forecast(lat, lon),
      getJSON("/api/sensors").catch(() => getJSON(SC_URL)),
      getJSON("/api/metar?hours=30"),
    ]);
    if (fc.status !== "fulfilled") throw new Error("Weather forecast unavailable: " + fc.reason.message);
    out.F = fc.value;
    const citizens = sc.status === "fulfilled" ? parseSensorCommunity(sc.value) : (out.errors.push("Sensor.Community: " + sc.reason.message), []);
    const met = mt.status === "fulfilled" && Array.isArray(mt.value) ? parseMetar(mt.value) : (out.errors.push("Airport reports need serve.py"), { latest: [], hist: [] });
    out.sensors = [...met.latest, ...citizens];
    out.metarHist = met.hist;
    out.qc = qc(out.sensors, now);
    out.nudge = assimilate(out.F, out.sensors, opts.twinLL, now);
    for (const s of out.sensors) {
      s.dist = km(s.lat, s.lon, lat, lon);
      s.utci = sensorComfort(s, out.F, out.nudge.k);
    }
    out.sensors.sort((a, b) => a.dist - b.dist);
    return out;
  }

  root.TwinLive = { load, ldown, es, dewFrom, CENTRE, RADIUS_KM };
})(typeof window !== "undefined" ? window : globalThis);
