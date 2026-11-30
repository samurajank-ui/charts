#!/usr/bin/env python3
"""Test georeferencji (z OCR) na prawdziwych kartach: python scripts/georef_test.py EPKK EPWA ..."""
import json
import math
import sys
import time
from collections import Counter, defaultdict

import requests

sys.path.insert(0, "scripts")
from georef import georef  # noqa: E402

STRONA = "https://samurajank-ui.github.io/charts/"
S = requests.Session()
S.headers["User-Agent"] = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131 Safari/537.36"
lot = {a[0]: (a[1], a[2]) for a in S.get(STRONA + "data/mapa/lotniska.json", timeout=60).json()}
suma = defaultdict(Counter)
for icao in sys.argv[1:]:
    try:
        apt = S.get(STRONA + f"data/apt/{icao}.json", timeout=60).json()
    except Exception:  # noqa: BLE001
        print(icao, "brak"); continue
    for k in [k for k in apt["karty"] if k["c"] in ("GND", "SID", "STAR", "APP")][:12]:
        t0 = time.time()
        try:
            r = S.get(k["u"], timeout=90)
            g = georef(r.content) if r.content[:4] == b"%PDF" else "nie PDF"
        except Exception as e:  # noqa: BLE001
            g = f"błąd {e}"[:60]
        if isinstance(g, list):
            s, tx, ty, kk = g
            a = lot.get(icao)
            x, y = (s * a[1] * kk + tx, -s * a[0] + ty) if a else (None, None)
            opis = f"OK skala 1:{round(111320 / (s / 72 * 0.0254))} ARP x={x:.0f} y={y:.0f}" if a else "OK"
            suma[k["c"]]["ok"] += 1
        else:
            opis = str(g); suma[k["c"]][opis.split()[0]] += 1
        print(f"{icao:5} {k['c']:5} {k['n'][:40]:40} {opis} ({time.time() - t0:.1f}s)", flush=True)
print("PODSUMOWANIE", json.dumps(suma))
