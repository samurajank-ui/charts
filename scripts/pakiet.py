#!/usr/bin/env python3
"""Pakiet danych dla aplikacji (działanie offline i niezależnie od strony):
pakiet/dane.zip – cały site/data + aip-linki.json, pakiet/dane.json – {wersja (SHA-256 zipa), airac, zbudowano, rozmiar}.
Do GitHub Releases (tag „dane”) trafia tylko, gdy zmienił się AIRAC albo poprzedni pakiet ma ponad 20 h – ustawia PAKIET=1 w $GITHUB_ENV."""
import datetime as dt
import hashlib
import json
import os
import sys
import time
import urllib.request
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SITE = os.path.join(ROOT, "site")
OUT = os.path.join(ROOT, "pakiet")
URL_INFO = "https://github.com/samurajank-ui/charts/releases/download/dane/dane.json"


def main():
    status = json.load(open(os.path.join(SITE, "data", "status.json"), encoding="utf-8"))
    airac = status.get("airac", "")
    try:
        stary = json.load(urllib.request.urlopen(URL_INFO, timeout=30))
    except Exception:  # noqa: BLE001
        stary = {}
    wiek_h = (time.time() - stary.get("czas", 0)) / 3600
    if stary and stary.get("airac") == airac and wiek_h < 20 and "--wymus" not in sys.argv:
        print(f"pakiet aktualny (AIRAC {airac}, {wiek_h:.1f} h) – bez wysyłania")
        return
    os.makedirs(OUT, exist_ok=True)
    zp = os.path.join(OUT, "dane.zip")
    n = 0
    with zipfile.ZipFile(zp, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        for kat, _, pliki in os.walk(os.path.join(SITE, "data")):
            for f in pliki:
                pelna = os.path.join(kat, f)
                z.write(pelna, os.path.relpath(pelna, SITE).replace(os.sep, "/"))
                n += 1
        z.write(os.path.join(SITE, "aip-linki.json"), "aip-linki.json")
    h = hashlib.sha256(open(zp, "rb").read()).hexdigest()
    info = {"wersja": h, "airac": airac, "zbudowano": status.get("zbudowano", ""), "czas": int(time.time()),
            "rozmiar": os.path.getsize(zp), "plikow": n}
    json.dump(info, open(os.path.join(OUT, "dane.json"), "w"), indent=1)
    print(f"pakiet: {n} plików, {info['rozmiar'] / 1e6:.1f} MB, AIRAC {airac}")
    if os.environ.get("GITHUB_ENV"):
        with open(os.environ["GITHUB_ENV"], "a") as f:
            f.write("PAKIET=1\n")


if __name__ == "__main__":
    main()
