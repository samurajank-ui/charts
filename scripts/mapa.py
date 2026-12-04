#!/usr/bin/env python3
"""Dane do mapy (strona i aplikacja):
  site/data/mapa/lotniska.json – [icao, lat, lon, typ 0/1/2 (duże/średnie/małe), liczba kart, nazwa]
  site/data/mapa/sektory.json  – granice FIR/UIR (VATSpy) i TRACON (SimAware) + mapa prefiksów znaków wywoławczych
Sektory VATSpy/SimAware służą też dla IVAO (te same kody FIR)."""
import csv
import io
import json
import math
import os
import re
import sys
import time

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
        try:
            elev = int(float(w.get("elevation_ft") or ""))
        except ValueError:
            elev = None
        wyn.append([icao, lat, lon, typ, n, w.get("name", ""), elev])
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


# ------------------------------------------------------------------ OpenAIP: przestrzenie, punkty VFR, pomoce
# Europa i kraje dookoła (ISO 3166-1 alfa-2)
KRAJE_VFR = """AL AD AT BY BE BA BG HR CY CZ DK EE FO FI FR DE GI GR GL HU IS IE IM IT XK LV LI LT LU MT MD MC ME NL MK NO PL PT RO
RU SM RS SK SI ES SE CH UA GB VA TR GE AM AZ KZ MA DZ TN LY EG IL LB JO SY IQ IR SA PS GG JE""".split()
OAIP = "https://api.core.openaip.net/api"
CACHE_OAIP = os.path.join(ROOT, "cache", "openaip.json")
WAZNOSC = 7 * 86400     # dane OpenAIP odświeżane raz w tygodniu


def _dp(pts, tol):
    """Douglas-Peucker na [lat, lon]"""
    if len(pts) < 3:
        return pts
    (y1, x1), (y2, x2) = pts[0], pts[-1]
    dx, dy = x2 - x1, y2 - y1
    dl = math.hypot(dx, dy) or 1e-12
    imax, dmax = 0, 0.0
    for i in range(1, len(pts) - 1):
        y, x = pts[i]
        d = abs(dy * (x - x1) - dx * (y - y1)) / dl
        if d > dmax:
            imax, dmax = i, d
    if dmax <= tol:
        return [pts[0], pts[-1]]
    return _dp(pts[:imax + 1], tol)[:-1] + _dp(pts[imax:], tol)


def uprosc(geom, tol):
    """uproszczenie pierścieni wielokątów (pierścień zamknięty dzielony na dwie połowy)"""
    wyn = []
    for poly in geom:
        np_ = []
        for r in poly:
            if len(r) < 10:
                np_.append(r); continue
            pol = len(r) // 2
            nr = _dp(r[:pol + 1], tol)[:-1] + _dp(r[pol:], tol)
            np_.append(nr if len(nr) >= 4 else r)
        wyn.append(np_)
    return wyn


def _granica(l):
    """{value, unit, referenceDatum} -> 'GND' / '2500 ft MSL' / 'FL95'"""
    if not isinstance(l, dict):
        return ""
    v, u, r = l.get("value"), l.get("unit"), l.get("referenceDatum")
    if u == 6:
        return f"FL{v}"
    if v in (0, None) and r == 0:
        return "GND"
    jedn = {0: "m", 1: "ft"}.get(u, "ft")
    return f"{v} {jedn} {({0: 'AGL', 1: 'MSL', 2: 'STD'}).get(r, '')}".strip()


def _pobierz_oaip(klucz, zasob, kraj):
    wyn, strona = [], 1
    while True:
        for proba in range(4):
            r = S.get(f"{OAIP}/{zasob}", params={"country": kraj, "page": strona, "limit": 1000},
                      headers={"x-openaip-api-key": klucz}, timeout=120)
            if r.status_code == 429:
                time.sleep(5 * (proba + 1))
                continue
            break
        r.raise_for_status()
        d = r.json()
        wyn += d.get("items", [])
        if strona >= (d.get("totalPages") or 1):
            return wyn
        strona += 1


def _dane_oaip():
    try:
        c = json.load(open(CACHE_OAIP, encoding="utf-8"))
        if time.time() - c.get("czas", 0) < WAZNOSC and c.get("kraje"):
            log(f"  OpenAIP: z pamięci ({len(c['kraje'])} krajów)")
            return c
    except Exception:  # noqa: BLE001
        c = None
    klucz = os.environ.get("OPENAIP_API_KEY", "").strip()
    if not klucz:
        log("  OpenAIP: brak klucza OPENAIP_API_KEY – warstwa VFR pominięta")
        return c
    nowe = {"czas": time.time(), "kraje": {}}
    for kraj in KRAJE_VFR:
        try:
            nowe["kraje"][kraj] = {z: _pobierz_oaip(klucz, z, kraj) for z in ("airspaces", "reporting-points", "navaids")}
            log(f"  OpenAIP {kraj}: " + ", ".join(f"{z} {len(v)}" for z, v in nowe["kraje"][kraj].items()))
        except Exception as e:  # noqa: BLE001
            log(f"  OpenAIP {kraj}: błąd {e}")
            if c and kraj in c.get("kraje", {}):
                nowe["kraje"][kraj] = c["kraje"][kraj]
    os.makedirs(os.path.dirname(CACHE_OAIP), exist_ok=True)
    with open(CACHE_OAIP, "w", encoding="utf-8") as f:
        json.dump(nowe, f, separators=(",", ":"))
    return nowe


def vfr():
    """site/data/mapa/vfr/{lat}_{lon}.json – kafle 10°×10°: a = przestrzenie, p = punkty VFR, n = pomoce"""
    c = _dane_oaip()
    if not c:
        return
    kafle = {}
    kafel = lambda lat, lon: f"{int((lat + 90) // 10) * 10 - 90}_{int((lon + 180) // 10) * 10 - 180}"   # noqa: E731
    widziane = set()
    for kraj, d in c["kraje"].items():
        for a in d.get("airspaces", []):
            g = uprosc(zaokr(a.get("geometry"), 3), 0.0008)
            if not g or a.get("_id") in widziane:
                continue
            widziane.add(a.get("_id"))
            wsp = [p for poly in g for ring in poly for p in ring]
            la0, la1 = min(p[0] for p in wsp), max(p[0] for p in wsp)
            lo0, lo1 = min(p[1] for p in wsp), max(p[1] for p in wsp)
            rek = {"i": a.get("_id"), "n": a.get("name", ""), "t": a.get("type"), "k": a.get("icaoClass"),
                   "d": _granica(a.get("lowerLimit")), "g": _granica(a.get("upperLimit")), "x": g}
            for la in range(int((la0 + 90) // 10), int((la1 + 90) // 10) + 1):
                for lo in range(int((lo0 + 180) // 10), int((lo1 + 180) // 10) + 1):
                    kafle.setdefault(f"{la * 10 - 90}_{lo * 10 - 180}", {"a": [], "p": [], "n": []})["a"].append(rek)
        for p in d.get("reporting-points", []):
            try:
                lon, lat = p["geometry"]["coordinates"][:2]
            except (KeyError, TypeError, ValueError):
                continue
            kafle.setdefault(kafel(lat, lon), {"a": [], "p": [], "n": []})["p"].append(
                [p.get("name", ""), round(lat, 4), round(lon, 4), 1 if p.get("compulsory") else 0])
        for n in d.get("navaids", []):
            try:
                lon, lat = n["geometry"]["coordinates"][:2]
            except (KeyError, TypeError, ValueError):
                continue
            f = n.get("frequency") or {}
            czest = f"{f.get('value')} {'kHz' if f.get('unit') == 1 else 'MHz'}" if f.get("value") else ""
            kafle.setdefault(kafel(lat, lon), {"a": [], "p": [], "n": []})["n"].append(
                [n.get("identifier", ""), n.get("name", ""), n.get("type"), czest, round(lat, 4), round(lon, 4)])
    kat = os.path.join(OUT, "vfr")
    os.makedirs(kat, exist_ok=True)
    for k, v in kafle.items():
        with open(os.path.join(kat, f"{k}.json"), "w", encoding="utf-8") as f:
            json.dump(v, f, ensure_ascii=False, separators=(",", ":"))
    with open(os.path.join(kat, "indeks.json"), "w", encoding="utf-8") as f:
        json.dump({"kafle": sorted(kafle), "czas": int(c["czas"]), "kraje": sorted(c["kraje"])}, f, separators=(",", ":"))
    log(f"  VFR: {len(kafle)} kafli, {len(widziane)} przestrzeni")


# ------------------------------------------------------------------ stanowiska lotnisk (OpenStreetMap / Overpass), raz w tygodniu
# Aplikacja nie musi pytać Overpass na żywo (limity, blokady) – stanowiska są w danych strony i w pakiecie offline.
OBSZARY_ST = [  # (lat_od, lat_do, lon_od, lon_do) – kafle 10°×10°
    (30, 72, -30, 50),     # Europa, Afryka Płn., Bliski Wschód
    (20, 50, -130, -60),   # USA
    (-10, 30, 90, 130),    # Azja Płd.-Wsch.
    (35, 55, 50, 90),      # Kazachstan, Uzbekistan
    (-60, 10, -85, -30),   # Ameryka Płd.
]
OVERPASS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"]
CACHE_ST = os.path.join(ROOT, "cache", "stanowiska.json")
WAZNOSC_ST = 7 * 86400
MINUT_ST = 22


def _zap_st(s, w, n, e):
    b = f"({s},{w},{n},{e})"
    return (f"[out:json][timeout:240][maxsize:1073741824];("
            f'nwr["aeroway"~"^(parking_position|stand)$"]{b};node["aeroway"="holding_position"]{b};way["aeroway"="runway"]{b};'
            ");out geom qt;")


def _przetworz_st(el):
    st, hp, rw = [], [], []
    for e in el:
        t = e.get("tags") or {}
        a, ref = t.get("aeroway"), (t.get("ref") or t.get("name") or "").strip()[:8]
        if e["type"] == "node":
            p = [round(e["lat"], 6), round(e["lon"], 6)]
        else:
            g = [[q["lat"], q["lon"]] for q in (e.get("geometry") or []) if q]
            if not g:
                continue
            if a == "runway":
                cz = ref.split("/")
                if len(cz) == 2:
                    rw += [[cz[0], round(g[0][0], 6), round(g[0][1], 6)], [cz[1], round(g[-1][0], 6), round(g[-1][1], 6)]]
                continue
            if len(g) > 3 and g[0] == g[-1]:
                p = [round(sum(q[0] for q in g[:-1]) / (len(g) - 1), 6), round(sum(q[1] for q in g[:-1]) / (len(g) - 1), 6)]
                prio = 1          # obrys stanowiska – środek
            else:
                q = g[len(g) // 2] if len(g) > 2 else [(g[0][0] + g[-1][0]) / 2, (g[0][1] + g[-1][1]) / 2]
                p = [round(q[0], 6), round(q[1], 6)]
                prio = 2          # linia dojazdu – środek linii
        if e["type"] == "node":
            prio = 0              # punkt stanowiska
        if a in ("parking_position", "stand"):
            st.append([ref] + p + [prio])
        elif a == "holding_position":
            hp.append([ref] + p)
    # ten sam numer w tym samym miejscu (np. kilka linii jednego stanowiska) – jeden wpis
    def bez_powt(lista):
        out, byly = [], set()
        for r, la, lo in lista:
            k = (r, round(la, 3), round(lo, 3))
            if k not in byly:
                byly.add(k); out.append([r, la, lo])
        return out
    # jedno położenie na numer stanowiska w promieniu ~300 m (węzeł > obrys > linia)
    st.sort(key=lambda x: x[3])
    wybrane = []
    for r, la, lo, _p in st:
        if r and any(w[0] == r and abs(w[1] - la) < 0.003 and abs(w[2] - lo) < 0.005 for w in wybrane):
            continue
        wybrane.append([r, la, lo])
    return wybrane, bez_powt(hp), rw


def stanowiska():
    try:
        c = json.load(open(CACHE_ST, encoding="utf-8"))
    except Exception:  # noqa: BLE001
        c = {}
    kafle10 = sorted({(la, lo) for la0, la1, lo0, lo1 in OBSZARY_ST for la in range(la0, la1, 10) for lo in range(lo0, lo1, 10)})
    koniec = time.time() + MINUT_ST * 60
    nowe = 0
    for la, lo in sorted(kafle10, key=lambda k: c.get(f"{k[0]}_{k[1]}", {}).get("czas", 0)):
        k = f"{la}_{lo}"
        if time.time() - c.get(k, {}).get("czas", 0) < WAZNOSC_ST:
            continue
        if time.time() > koniec:
            log("  stanowiska: koniec czasu – reszta w następnym przebiegu")
            break
        for proba in range(4):
            try:
                r = S.post(OVERPASS[proba % 2], data={"data": _zap_st(la, lo, la + 10, lo + 10)}, timeout=300)
                if r.status_code == 200:
                    d = r.json()
                    if d.get("remark") and re.search(r"error|timed out|timeout", d["remark"], re.I):
                        raise RuntimeError(d["remark"][:80])
                    st, hp, rw = _przetworz_st(d.get("elements", []))
                    c[k] = {"czas": time.time(), "s": st, "h": hp, "r": rw}
                    nowe += 1
                    log(f"  stanowiska {k}: {len(st)} stanowisk, {len(hp)} linii oczekiwania, {len(rw) // 2} pasów")
                    break
                raise RuntimeError(f"HTTP {r.status_code}")
            except Exception as e:  # noqa: BLE001
                log(f"  stanowiska {k}: {e} – ponawiam")
                time.sleep(20 * (proba + 1))
    os.makedirs(os.path.dirname(CACHE_ST), exist_ok=True)
    with open(CACHE_ST, "w", encoding="utf-8") as f:
        json.dump(c, f, separators=(",", ":"))
    # kafle 1°×1° do pobierania przez mapę
    wyj = {}
    for v in c.values():
        for nazwa, lista in (("s", v.get("s", [])), ("h", v.get("h", [])), ("r", v.get("r", []))):
            for x in lista:
                wyj.setdefault(f"{math.floor(x[1])}_{math.floor(x[2])}", {"s": [], "h": [], "r": []})[nazwa].append(x)
    kat = os.path.join(OUT, "stanowiska")
    os.makedirs(kat, exist_ok=True)
    for k, v in wyj.items():
        with open(os.path.join(kat, f"{k}.json"), "w", encoding="utf-8") as f:
            json.dump(v, f, ensure_ascii=False, separators=(",", ":"))
    with open(os.path.join(kat, "indeks.json"), "w", encoding="utf-8") as f:
        json.dump({"kafle": sorted(wyj), "obszary": OBSZARY_ST}, f, separators=(",", ":"))
    log(f"  stanowiska: {len(wyj)} kafli, nowych kafli 10° w tym przebiegu: {nowe}")


# ------------------------------------------------------------------ informacje o lotniskach: pasy i częstotliwości (OurAirports)
def info_lotnisk():
    """data/mapa/info/XX.json (XX = 2 pierwsze litery ICAO): {ICAO: {"p": [[pas1, pas2, dł_ft, szer_ft, nawierzchnia, kurs1, kurs2, oświetl., lat1, lon1, lat2, lon2]], "c": [[typ, opis, MHz]]}}"""
    ap = S.get("https://davidmegginson.github.io/ourairports-data/airports.csv", timeout=180).text
    ident2icao = {}
    for w in csv.DictReader(io.StringIO(ap)):
        icao = (w.get("icao_code") or w.get("gps_code") or w.get("ident") or "").strip().upper()
        if re.fullmatch(r"[A-Z]{4}", icao):
            ident2icao[w["ident"]] = icao
    wyn = {}
    def liczba(x, typ=float):
        try:
            return typ(float(x))
        except (TypeError, ValueError):
            return None
    rw = S.get("https://davidmegginson.github.io/ourairports-data/runways.csv", timeout=180).text
    for w in csv.DictReader(io.StringIO(rw)):
        icao = ident2icao.get(w.get("airport_ident"))
        if not icao or w.get("closed") == "1":
            continue
        wyn.setdefault(icao, {"p": [], "c": []})["p"].append([
            w.get("le_ident", ""), w.get("he_ident", ""), liczba(w.get("length_ft"), int), liczba(w.get("width_ft"), int),
            (w.get("surface") or "")[:12], liczba(w.get("le_heading_degT")), liczba(w.get("he_heading_degT")), 1 if w.get("lighted") == "1" else 0,
            liczba(w.get("le_latitude_deg")), liczba(w.get("le_longitude_deg")), liczba(w.get("he_latitude_deg")), liczba(w.get("he_longitude_deg"))])
    fr = S.get("https://davidmegginson.github.io/ourairports-data/airport-frequencies.csv", timeout=180).text
    for w in csv.DictReader(io.StringIO(fr)):
        icao = ident2icao.get(w.get("airport_ident"))
        if not icao:
            continue
        wyn.setdefault(icao, {"p": [], "c": []})["c"].append([(w.get("type") or "")[:8], (w.get("description") or "")[:40], liczba(w.get("frequency_mhz"))])
    kat = os.path.join(OUT, "info")
    os.makedirs(kat, exist_ok=True)
    grupy = {}
    for icao, v in wyn.items():
        grupy.setdefault(icao[:2], {})[icao] = v
    for k, v in grupy.items():
        with open(os.path.join(kat, f"{k}.json"), "w", encoding="utf-8") as f:
            json.dump(v, f, ensure_ascii=False, separators=(",", ":"))
    log(f"  info o lotniskach: {len(wyn)} lotnisk, {len(grupy)} plików")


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
    try:
        vfr()
    except Exception as e:  # noqa: BLE001
        log(f"  VFR: błąd {e}")
    try:
        info_lotnisk()
    except Exception as e:  # noqa: BLE001
        log(f"  info o lotniskach: błąd {e}")
    try:
        stanowiska()
    except Exception as e:  # noqa: BLE001
        log(f"  stanowiska: błąd {e}")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
