// Background shadow casting for live mode (keeps the map responsive while rays are marched).
/* global TwinPhysics */
self.window = self;
importScripts("utci.js", "physics.js");
let G = null;
self.onmessage = (e) => {
  const m = e.data;
  if (m.type === "init") { G = m.geom; G._bm = null; return; }
  const t0 = performance.now();
  const sun = TwinPhysics.shadowMap(G, m.alt, m.azi, m.trees);
  self.postMessage({ key: m.key, sun, ms: performance.now() - t0 }, [sun.buffer]);
};
