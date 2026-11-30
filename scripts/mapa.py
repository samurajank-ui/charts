#!/usr/bin/env python3
"""Dane do mapy (strona i aplikacja):
  site/data/mapa/lotniska.json – [icao, lat, lon, typ 0/1/2 (duże/średnie/małe), liczba kart, nazwa]
  site/data/mapa/sektory.json  – granice FIR/UIR (VATSpy) i TRACON (SimAware) + mapa prefiksów znaków wywoławczych
Sektory VATSpy/SimAware służą też dla IVAO (te same kody FIR)."""
import csv
import io
import json
import os
import re
import sys

import requests

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "site", "data", "mapa")
S = requests.Session()
S.headers["User-Agent"] = "Charty-builder (+https://github.com/samurajank-ui/charts)"
TYP = {"large_airport": 0, "medium_airport": 1, "small_airport": 2}


def log(*a):
    print(*a, flush=True)


def zaokr(geom, nd):
    """współrzędne GeoJSON -> zaokrąglone [lat, lon] (kolejność Leaflet), bez powtórzeń"""
    def pierscien(r):
        out = []
        for x, y, *_ in r:
            p = [round(y, nd), round(x, nd)]
            if not out or out[-1] != p:
                out.append(p)
        return out
    if not geom:
        return []
    if geom["type"] == "Polygon":
        return [[pierscien(r) for r in geom["coordinates"]]]
    if geom["type"] == "MultiPolygon":
        return [[pierscien(r) for r in poly] for poly in geom["coordinates"]]
    return []


def lotniska():
    karty = {}
    try:
        for w in json.load(open(os.path.join(ROOT, "site", "data", "airports.json"), encoding="utf-8")):
            karty[w[0]] = w[5]
    except Exception as e:  # noqa: BLE001
        log("  brak airports.json:", e)
    r = S.get("https://davidmegginson.github.io/ourairports-data/airports.csv", timeout=180)
    r.raise_for_status()
    wyn = []
    for w in csv.DictReader(io.StringIO(r.text)):
        typ = TYP.get(w.get("type"))
        if typ is None:
            continue
        icao = (w.get("icao_code") or w.get("gps_code") or w.get("ident") or "").strip().upper()
        if not re.fullmatch(r"[A-Z]{4}", icao):
            continue
        try:
            lat, lon = round(float(w["latitude_deg"]), 4), round(float(w["longitude_deg"]), 4)
        except (KeyError, ValueError):
            continue
        n = karty.get(icao, 0)
        if typ == 2 and not n and w.get("scheduled_service") != "yes" and not (w.get("icao_code") or "").strip():
            typ = 3   # małe lądowisko bez kodu ICAO w bazie – tylko przy dużym przybliżeniu
        wyn.append([icao, lat, lon, typ, n, w.get("name", "")])
    wyn.sort(key=lambda x: (x[3], -x[4]))
    log(f"  lotniska: {len(wyn)}")
    return wyn


def sektory():
    dat = S.get("https://raw.githubusercontent.com/vatsimnetwork/vatspy-data-project/master/VATSpy.dat", timeout=120).text
    sekcja, firs, uirs = None, [], []
    for linia in dat.splitlines():
        linia = linia.strip()
        if not linia or linia.startswith(";"):
            continue
        if linia.startswith("["):
            sekcja = linia.strip("[]")
            continue
        p = linia.split("|")
        if sekcja == "FIRs" and len(p) >= 4:
            firs.append(p)
        elif sekcja == "UIRs" and len(p) >= 3:
            uirs.append(p)
    gj = S.get("https://raw.githubusercontent.com/vatsimnetwork/vatspy-data-project/master/Boundaries.geojson", timeout=120).json()
    granice = {}
    for f in gj["features"]:
        pr = f["properties"]
        try:
            l = [round(float(pr["label_lat"]), 2), round(float(pr["label_lon"]), 2)]
        except (KeyError, TypeError, ValueError):
            l = None
        granice[pr["id"]] = {"g": zaokr(f["geometry"], 2), "l": l, "o": pr.get("oceanic") == "1"}
    # prefiks znaku wywoławczego -> [(id granicy, nazwa)]
    pref = {}
    for icao, nazwa, prefiks, gr in (p[:4] for p in firs):
        gid = gr or icao
        if gid not in granice:
            continue
        for k in {icao, prefiks.replace("-", "_")} - {""}:
            pref.setdefault(k, [])
            if gid not in [g for g, _n in pref[k]]:
                pref[k].append([gid, nazwa])
    for p in uirs:
        icao, nazwa, lista = p[0], p[1], p[2]
        ids = []
        for fir in lista.split(","):
            for gid, _n in pref.get(fir.strip(), []):
                if gid not in ids:
                    ids.append(gid)
        if ids and icao not in pref:
            pref[icao] = [[g, nazwa] for g in ids]
    tracon = []
    try:
        tj = S.get("https://github.com/vatsimnetwork/simaware-tracon-project/releases/latest/download/TRACONBoundaries.geojson",
                   timeout=120).json()
        for f in tj.get("features", []):
            pr = f.get("properties") or {}
            if not f.get("geometry"):
                continue
            p = pr.get("prefix") or []
            if isinstance(p, str):
                p = [p]
            tracon.append({"p": p, "s": pr.get("suffix") or "", "n": pr.get("name") or pr.get("id", ""), "g": zaokr(f["geometry"], 3)})
    except Exception as e:  # noqa: BLE001
        log("  TRACON niedostępne:", e)
    log(f"  FIR: {len(granice)}, prefiksów: {len(pref)}, TRACON: {len(tracon)}")
    return {"fir": granice, "prefiksy": pref, "tracon": tracon}


def main():
    os.makedirs(OUT, exist_ok=True)
    ok = True
    for nazwa, f in (("lotniska.json", lotniska), ("sektory.json", sektory)):
        try:
            dane = f()
            with open(os.path.join(OUT, nazwa), "w", encoding="utf-8") as fh:
                json.dump(dane, fh, ensure_ascii=False, separators=(",", ":"))
        except Exception as e:  # noqa: BLE001
            log(f"  {nazwa}: błąd {e}")
            ok = False
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
