#!/usr/bin/env python3
"""Georeferencja kart PDF (strona 1) z napisów na karcie: współrzędne przy punktach, siatka geograficzna,
nazwy punktów z tabeli współrzędnych. Słowa z warstwy tekstowej (pdftotext -bbox), a gdy jej brak – z OCR (tesseract TSV).

Model (układ widoku pdf.js w skali 1: punkty PDF, początek w lewym górnym rogu, y w dół, z uwzględnieniem /Rotate):
    x = s * lon * k + tx,   y = -s * lat + ty,   k = cos(lat0)
Wynik: [s, tx, ty, k] albo None (brak współrzędnych / karta nie w skali). Ta sama logika co site/georef.js."""
import math
import os
import re
import shutil
import subprocess
import tempfile
from html import unescape

ST = r"[°º˚*o]"          # znak stopnia (OCR myli go z * i o)
MI = r"['′’`´]"
SE = r"[\"″”]|''"
LAT = (rf"(?:([NS])\s*(\d{{2}})\s*{ST}?\s*(\d{{2}})(?:\s*{MI}?\s*(\d{{2}}(?:[.,]\d+)?)\s*(?:{SE})?|[.,](\d+)\s*{MI}?)?\s*{MI}?"
       rf"|(\d{{2}})\s*{ST}\s*(\d{{2}})\s*{MI}\s*(?:(\d{{2}}(?:[.,]\d+)?)\s*(?:{SE}))?\s*([NS])"
       rf"|(\d{{2}})(\d{{2}})(\d{{2}}(?:[.,]\d+)?)\s*([NS])"
       rf"|(\d{{2}})\s(\d{{2}})\s(\d{{2}}(?:[.,]\d+)?)\s*([NS]))")
LON = (rf"(?:([EW])\s*(\d{{3}})\s*{ST}?\s*(\d{{2}})(?:\s*{MI}?\s*(\d{{2}}(?:[.,]\d+)?)\s*(?:{SE})?|[.,](\d+)\s*{MI}?)?\s*{MI}?"
       rf"|(\d{{3}})\s*{ST}\s*(\d{{2}})\s*{MI}\s*(?:(\d{{2}}(?:[.,]\d+)?)\s*(?:{SE}))?\s*([EW])"
       rf"|(\d{{3}})(\d{{2}})(\d{{2}}(?:[.,]\d+)?)\s*([EW])"
       rf"|(\d{{3}})\s(\d{{2}})\s(\d{{2}}(?:[.,]\d+)?)\s*([EW]))")
RE_LAT, RE_LON = re.compile(LAT), re.compile(LON)
NIE_NAZWY = re.compile(r"^(LAT|LONG?|N|E|RWY|THR|ARP|DME|VOR|NDB|FAF|MAPT?|IAF|IF|ELEV|AD|AIP|AMDT|AIRAC|CHART|ICAO)$")


def _num(x):
    return float(str(x).replace(",", ".")) if x not in (None, "") else 0.0


def wartosc(m, dl):
    g = m.groups()
    ul = None
    if g[0]:
        znak, d, mi, s, ul = g[0], g[1], g[2], g[3], g[4]
    elif g[5]:
        d, mi, s, znak = g[5], g[6], g[7], g[8]
    elif g[9]:
        d, mi, s, znak = g[9], g[10], g[11], g[12]
    elif g[13]:
        d, mi, s, znak = g[13], g[14], g[15], g[16]
    else:
        return None
    if mi is None:
        return None
    if _num(mi) >= 60 or _num(s) >= 60:
        return None
    v = _num(d) + _num(mi) / 60 + _num(s) / 3600
    if ul:
        v = _num(d) + _num(f"{mi}.{ul}") / 60
    if v > (180 if dl else 90):
        return None
    return -v if znak in "SW" else v


# ------------------------------------------------------------------ słowa z pozycjami
def _slowa_tekst(pdf, strona=1):
    """[(tekst, x0, y0, x1, y1)] w punktach, z warstwy tekstowej"""
    try:
        out = subprocess.run(["pdftotext", "-bbox", "-f", str(strona), "-l", str(strona), pdf, "-"], capture_output=True, text=True, timeout=60).stdout
    except Exception:  # noqa: BLE001
        return [], None
    m = re.search(r'<page width="([\d.]+)" height="([\d.]+)"', out)
    roz = (float(m.group(1)), float(m.group(2))) if m else None
    sl = [(unescape(t), float(a), float(b), float(c), float(d)) for a, b, c, d, t in
          re.findall(r'<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">(.*?)</word>', out)]
    return sl, roz


def _slowa_ocr(pdf, dpi=200, strona=1):
    with tempfile.TemporaryDirectory() as d:
        try:
            subprocess.run(["pdftoppm", "-r", str(dpi), "-f", str(strona), "-l", str(strona), "-gray", "-png", pdf, os.path.join(d, "s")],
                           check=True, timeout=120, capture_output=True)
            png = sorted(x for x in os.listdir(d) if x.endswith(".png"))
            if not png:
                return [], None
            out = subprocess.run(["tesseract", os.path.join(d, png[0]), "-", "--psm", "11", "-l", "eng", "tsv"],
                                 timeout=240, capture_output=True, text=True).stdout
        except Exception:  # noqa: BLE001
            return [], None
    f = 72.0 / dpi
    sl, W, H = [], 0, 0
    for linia in out.splitlines()[1:]:
        p = linia.split("\t")
        if len(p) < 12:
            continue
        if p[0] == "1":
            W, H = int(p[8]) * f, int(p[9]) * f
        t = p[11].strip()
        if not t or float(p[10] or -1) < 20:
            continue
        x, y, w, h = (int(p[i]) * f for i in (6, 7, 8, 9))
        sl.append((t, x, y, x + w, y + h))
    return sl, (W, H) if W else None


def _linie(slowa):
    """słowa -> linie [(tekst, [pozycje znaków (x, y)])]"""
    el = sorted(slowa, key=lambda s: ((s[2] + s[4]) / 2, s[1]))
    L = []
    for t, x0, y0, x1, y1 in el:
        h = max(1.0, y1 - y0)
        cy = (y0 + y1) / 2
        for l in L:
            if abs(l["cy"] - cy) < max(2.0, h * 0.4) and -1 <= x0 - l["x1"] < max(15.0, h * 6):
                l["el"].append((t, x0, x1, cy)); l["x1"] = x1
                break
        else:
            L.append({"cy": cy, "x1": x1, "el": [(t, x0, x1, cy)]})
    wyn = []
    for l in L:
        tekst, poz = "", []
        for t, x0, x1, cy in l["el"]:
            if tekst:
                tekst += " "; poz.append(None)
            n = len(t)
            for i, _c in enumerate(t):
                poz.append((x0 + (x1 - x0) * ((i + 0.5) / n), cy))
            tekst += t
        wyn.append((tekst, poz))
    return wyn


def _srodek(poz, a, b):
    p = [q for q in poz[a:b] if q]
    if not p:
        return None
    return ((p[0][0] + p[-1][0]) / 2, sum(q[1] for q in p) / len(p))


def _wys(poz):
    p = [q for q in poz if q]
    return max(4.0, (p[-1][0] - p[0][0]) / max(1, len(p)) * 1.6) if p else 8.0


def obserwacje(slowa, slownik=None):
    """slownik: {NAZWA: (lat, lon)} z innych stron karty / bazy punktów – nazwy narysowane na karcie stają się punktami"""
    obs, nazwy = [], {}
    L = _linie(slowa)
    for t, poz in L:
        laty = [(wartosc(m, False), m.start(), m.end()) for m in RE_LAT.finditer(t)]
        lony = [(wartosc(m, True), m.start(), m.end()) for m in RE_LON.finditer(t)]
        laty = [q for q in laty if q[0] is not None]
        lony = [q for q in lony if q[0] is not None]
        uzyte = set()
        for v, i, j in laty:
            b = next((q for q in lony if q not in uzyte and j <= q[1] <= j + 6), None)
            if b:
                uzyte.add(b)
                c = _srodek(poz, i, b[2])
                if not c:
                    continue
                obs.append({"x": c[0], "y": c[1], "lat": v, "lon": b[0]})
                m = re.search(r"\b([A-Z]{2,5}\d{0,3})\b[^A-Z]*$", t[max(0, i - 30):i])
                if m and not NIE_NAZWY.match(m.group(1)):
                    nazwy[m.group(1)] = (v, b[0], c[1])
            else:
                c = _srodek(poz, i, j)
                if c:
                    p0 = next((q for q in poz[i:j] if q), c)
                    obs.append({"y": c[1], "lat": v, "_x": c[0], "_x0": p0[0], "_h": _wys(poz)})
        for q in lony:
            if q not in uzyte:
                c = _srodek(poz, q[1], q[2])
                if c:
                    p0 = next((z for z in poz[q[1]:q[2]] if z), c)
                    obs.append({"x": c[0], "lon": q[0], "_y": c[1], "_x0": p0[0]})
    # etykiety w dwóch liniach: szerokość nad długością (Polska, Czechy…) -> punkt
    sam_lat = [o for o in obs if "lat" in o and "x" not in o and "_x" in o]
    sam_lon = [o for o in obs if "lon" in o and "y" not in o and "_y" in o]
    for a in sam_lat:
        b = min((q for q in sam_lon if 0 < q["_y"] - a["y"] < 3.2 * a["_h"] and abs(q["_x0"] - a["_x0"]) < 6 * a["_h"]),
                key=lambda q: q["_y"] - a["y"], default=None)
        if b:
            obs.append({"x": (a["_x"] + b["x"]) / 2, "y": (a["y"] + b["_y"]) / 2, "lat": a["lat"], "lon": b["lon"]})
    for n, (la, lo) in (slownik or {}).items():
        nazwy.setdefault(n, (la, lo, -1e9))
    if nazwy:
        for t, poz in L:
            for m in re.finditer(r"\b([A-Z]{2,5}\d{0,3})\b", t):
                w = nazwy.get(m.group(1))
                if not w:
                    continue
                c = _srodek(poz, m.start(), m.end())
                if not c or abs(c[1] - w[2]) < 4:
                    continue
                obs.append({"x": c[0], "y": c[1], "lat": w[0], "lon": w[1]})
    return obs


def skala_z_tekstu(tekst, lat):
    """'SCALE 1:750 000' / 'SCALE 750 000' / '1 : 25 000' -> punkty PDF na stopień szerokości"""
    T = tekst.upper()
    m = (re.search(r"SCALE\s*1\s*[:/ ]\s*(\d{1,3}(?:[ ,.]?\d{3}){1,2})\b", T) or re.search(r"\b1\s*:\s*(\d{1,3}(?:[ ,.]\d{3}){1,2})\b", T)
         or re.search(r"SCALE\s*(\d{1,3}(?:[ ,.]?\d{3}){1,2})\b", T))
    if not m:
        return None
    mian = int(re.sub(r"\D", "", m.group(1)))
    if not 2000 <= mian <= 2_000_000:
        return None
    return 111320.0 / mian * 72 / 0.0254 * (1.0 if lat is None else 1.0)


def dopasuj(obs, W, H, s_znane=None):
    # nagłówek i stopka karty (ramki z ARP, częstotliwościami) – współrzędne tam nie leżą w swoim miejscu
    obs = [o for o in obs if not ("x" in o and "y" in o and (o["y"] < H * 0.11 or o["y"] > H * 0.95))]
    lats = sorted(o["lat"] for o in obs if "lat" in o)
    if len(lats) < (1 if s_znane else 2):
        return None
    lat0 = lats[len(lats) // 2]
    k = math.cos(math.radians(lat0))
    X = [(o["x"], o["lon"] * k) for o in obs if "x" in o and "lon" in o]
    Y = [(o["y"], o["lat"]) for o in obs if "y" in o and "lat" in o]
    if s_znane:
        # znana skala: wystarczy przesunięcie (konsensus z punktów)
        tol = max(6.0, math.hypot(W, H) * 0.012)
        txs = [x - s_znane * Xv for x, Xv in X]
        tys = [y + s_znane * Yv for y, Yv in Y]
        if txs and tys:
            bx = max(txs, key=lambda t: sum(1 for u in txs if abs(u - t) < tol))
            by = max(tys, key=lambda t: sum(1 for u in tys if abs(u - t) < tol))
            px = [u for u in txs if abs(u - bx) < tol]; py = [u for u in tys if abs(u - by) < tol]
            if len(px) >= 2 and len(py) >= 2:
                return [round(s_znane, 4), round(sum(px) / len(px), 3), round(sum(py) / len(py), 3), round(k, 6)]
    if len(X) < 2 or len(Y) < 2:
        return None
    kand = []
    for i in range(len(X)):
        for j in range(i + 1, len(X)):
            d = X[j][1] - X[i][1]
            if abs(d) > 1e-4:
                s = (X[j][0] - X[i][0]) / d
                if 50 < s < 2e5:
                    kand.append(s)
    for i in range(len(Y)):
        for j in range(i + 1, len(Y)):
            d = Y[j][1] - Y[i][1]
            if abs(d) > 1e-4:
                s = -(Y[j][0] - Y[i][0]) / d
                if 50 < s < 2e5:
                    kand.append(s)
    if not kand:
        return None
    if len(kand) > 400:
        kand = kand[::math.ceil(len(kand) / 400)]
    tol = max(6.0, math.hypot(W, H) * 0.012)

    def konsensus(arr):
        best = None
        for t in arr:
            n = sum(1 for u in arr if abs(u - t) < tol)
            if not best or n > best[1]:
                best = (t, n)
        return best
    naj = None
    for s in kand:
        tx, nx = konsensus([x - s * Xv for x, Xv in X])
        ty, ny = konsensus([y + s * Yv for y, Yv in Y])
        if nx < 2 or ny < 2:
            continue
        if not naj or nx + ny > naj[3]:
            naj = (s, tx, ty, nx + ny)
    if not naj:
        return None
    s0, tx0, ty0, _ = naj
    inX = [(x, Xv) for x, Xv in X if abs(x - s0 * Xv - tx0) < tol]
    inY = [(y, Yv) for y, Yv in Y if abs(y + s0 * Yv - ty0) < tol]
    mX = sum(v for _, v in inX) / len(inX); mx = sum(x for x, _ in inX) / len(inX)
    mY = sum(v for _, v in inY) / len(inY); my = sum(y for y, _ in inY) / len(inY)
    licz = sum((v - mX) * (x - mx) for x, v in inX) - sum((v - mY) * (y - my) for y, v in inY)
    mian = sum((v - mX) ** 2 for _, v in inX) + sum((v - mY) ** 2 for _, v in inY)
    s = licz / mian if mian > 0 else s0
    tx, ty = mx - s * mX, my + s * mY
    if (max(x for x, _ in inX) - min(x for x, _ in inX) < W * 0.15) or (max(y for y, _ in inY) - min(y for y, _ in inY) < H * 0.12):
        return None
    return [round(s, 4), round(tx, 3), round(ty, 3), round(k, 6)]


def slownik_ze_slow(slowa):
    """wiersze tabel 'NAZWA ... 50°04'40"N 019°47'05"E' -> {NAZWA: (lat, lon)}"""
    wyn = {}
    for t, _poz in _linie(slowa):
        for ml in RE_LAT.finditer(t):
            la = wartosc(ml, False)
            if la is None:
                continue
            mo = RE_LON.search(t, ml.end())
            if not mo or mo.start() - ml.end() > 8:
                continue
            lo = wartosc(mo, True)
            n = re.search(r"\b([A-Z]{2,5}\d{0,3})\b[^A-Z]*$", t[max(0, ml.start() - 40):ml.start()])
            if lo is not None and n and not NIE_NAZWY.match(n.group(1)):
                wyn[n.group(1)] = (la, lo)
    return wyn


def _slowa(pdf, strona, wymus_ocr=False):
    sl, roz = ([], None) if wymus_ocr else _slowa_tekst(pdf, strona)
    if (wymus_ocr or sum(1 for q in sl if re.search(r"\d", q[0])) < 40) and shutil.which("tesseract"):
        sl2, roz2 = _slowa_ocr(pdf, strona=strona)
        if len(sl2) > len(sl):
            return sl2, roz2
    return sl, roz


def georef(dane: bytes, baza=None, stron=4):
    """baza: {NAZWA: (lat, lon)} – znane punkty (np. VOR/punkty VFR z OpenAIP)"""
    if not (shutil.which("pdftotext") and shutil.which("pdftoppm")):
        return None
    with tempfile.TemporaryDirectory() as d:
        pdf = os.path.join(d, "k.pdf")
        with open(pdf, "wb") as f:
            f.write(dane)
        sl, roz = _slowa(pdf, 1)
        if not roz:
            return None
        sk0 = skala_z_tekstu(" ".join(q[0] for q in sl), None)
        g = dopasuj(obserwacje(sl), *roz)
        if g and not (sk0 and abs(g[0] / sk0 - 1) > 0.15):
            return g
        # nazwy punktów: tabele z tej i kolejnych stron + baza znanych punktów
        slownik = dict(baza or {})
        slownik.update(slownik_ze_slow(sl))
        try:
            n = int(re.search(r"Pages:\s+(\d+)", subprocess.run(["pdfinfo", pdf], capture_output=True, text=True, timeout=30).stdout).group(1))
        except Exception:  # noqa: BLE001
            n = 1
        for st in range(2, min(n, stron) + 1):
            slownik.update(slownik_ze_slow(_slowa(pdf, st)[0]))
        obs = obserwacje(sl, slownik)
        sk = skala_z_tekstu(" ".join(q[0] for q in sl), None)
        g = dopasuj(obs, *roz)
        if g and sk and abs(g[0] / sk - 1) > 0.15:
            return None       # skala z dopasowania nie zgadza się z napisaną na karcie – nie zgadujemy
        if g:
            return g
        return dopasuj(obs, *roz, s_znane=sk) if sk else None



if __name__ == "__main__":
    import sys
    for p in sys.argv[1:]:
        print(p, georef(open(p, "rb").read()))
