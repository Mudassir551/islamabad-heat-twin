#!/usr/bin/env python3
"""Local server for the F-7 heat twin (live mode).

    python3 serve.py            # then open http://localhost:8000

Serves the website folder and adds three small endpoints the page uses in live mode:

  /api/metar     latest METAR reports for Islamabad airports OPIS and OPRN (aviationweather.gov does not
                 allow web pages to read it directly, so the server fetches it)
  /api/sensors   latest Sensor.Community readings in Islamabad / Rawalpindi (35 km around Zero Point)
  /api/forecast  Open-Meteo forecast (query passed through, cached 30 min to stay inside the free daily limit)
  /api/history   readings this server has logged so far (website/live/log/*.jsonl)

Every 10 minutes the server polls both feeds and appends them to website/live/log/YYYY-MM-DD.jsonl, so a record
of observations builds up while it runs (useful later to validate the twin). Only the Python standard library is used.
The page still works with a plain `python3 -m http.server`; it then skips the airport reports and the log.
"""
import json, os, sys, threading, time, urllib.request, urllib.parse
from datetime import datetime, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
LOG = ROOT / "live" / "log"
PORT = int(os.environ.get("PORT", sys.argv[1] if len(sys.argv) > 1 else 8000))
CENTRE, RADIUS_KM = (33.65, 73.05), 35          # Islamabad Capital Territory + Rawalpindi
METAR_IDS = "OPIS,OPRN"                         # Islamabad International, Nur Khan (Rawalpindi)
URLS = {
    "metar": f"https://aviationweather.gov/api/data/metar?ids={METAR_IDS}&format=json&hours=30",
    "sensors": f"https://data.sensor.community/airrohr/v1/filter/area={CENTRE[0]},{CENTRE[1]},{RADIUS_KM}",
}
POLL_S, CACHE_S = 600, 240
FORECAST = "https://api.open-meteo.com/v1/forecast?"
_cache, _lock = {}, threading.Lock()


def fetch(kind, max_age=CACHE_S, url=None):
    with _lock:
        hit = _cache.get(kind)
        if hit and time.time() - hit[0] < max_age:
            return hit[1]
    req = urllib.request.Request(url or URLS[kind], headers={"User-Agent": "f7-heat-twin/1.0 (research prototype)"})
    with urllib.request.urlopen(req, timeout=30) as r:
        body = r.read()
    json.loads(body or b"[]")                    # validate
    with _lock:
        _cache[kind] = (time.time(), body)
    return body


def poll_forever():
    LOG.mkdir(parents=True, exist_ok=True)
    while True:
        now = datetime.now(timezone.utc)
        rec = {"polled_utc": now.isoformat(timespec="seconds")}
        for kind in URLS:
            try:
                rec[kind] = json.loads(fetch(kind, max_age=60))
            except Exception as e:  # noqa: BLE001 - keep polling whatever happens
                rec[kind + "_error"] = str(e)[:200]
        with open(LOG / f"{now:%Y-%m-%d}.jsonl", "a") as f:
            f.write(json.dumps(rec, separators=(",", ":")) + "\n")
        time.sleep(POLL_S)


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **k):
        super().__init__(*a, directory=str(ROOT), **k)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def _json(self, body, code=200):
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = urllib.parse.urlparse(self.path).path
        if path in ("/api/metar", "/api/sensors"):
            try:
                return self._json(fetch(path.rsplit("/", 1)[1]))
            except Exception as e:  # noqa: BLE001
                return self._json(json.dumps({"error": str(e)[:200]}).encode(), 502)
        if path == "/api/forecast":
            q = urllib.parse.urlparse(self.path).query
            disk = ROOT / "live" / "cache" / "forecast.json"
            try:
                body = fetch("forecast?" + q, max_age=1800, url=FORECAST + q)
                disk.parent.mkdir(parents=True, exist_ok=True)
                disk.write_bytes(body)
                return self._json(body)
            except Exception as e:  # noqa: BLE001 - fall back to the last good forecast (< 12 h old)
                if disk.exists() and time.time() - disk.stat().st_mtime < 12 * 3600:
                    return self._json(disk.read_bytes())
                return self._json(json.dumps({"error": str(e)[:200]}).encode(), 502)
        if path == "/api/history":
            rows = []
            for p in sorted(LOG.glob("*.jsonl"))[-3:]:
                rows += [json.loads(l) for l in p.read_text().splitlines() if l.strip()]
            return self._json(json.dumps(rows[-500:]).encode())
        if path == "/api/ping":
            return self._json(b'{"ok":true}')
        return super().do_GET()

    def log_message(self, fmt, *args):
        if "/api/" in (args[0] if args else ""):
            return
        super().log_message(fmt, *args)


if __name__ == "__main__":
    threading.Thread(target=poll_forever, daemon=True).start()
    print(f"F-7 heat twin on http://localhost:{PORT}  (live feeds + logging to {LOG})")
    ThreadingHTTPServer(("", PORT), Handler).serve_forever()
