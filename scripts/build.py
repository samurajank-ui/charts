#!/usr/bin/env python3
"""
Buduje bazę kart do folderu site/data:
  data/airports.json      – lista lotnisk do wyszukiwarki
  data/apt/<ICAO>.json    – karty danego lotniska (nazwa, kategoria, pasy, link do PDF)
  data/status.json        – stan źródeł (cykl AIRAC, liczba lotnisk, błędy)

Źródła (tylko darmowe, oficjalne):
  * FAA d-TPP (USA) – plik metadanych XML z listą wszystkich kart
  * eAIP poszczególnych krajów (format Eurocontrol) – crawler z pliku zrodla.json

Uruchomienie:  python scripts/build.py [--tylko FAA,PL] [--limit 5]
"""
import argparse
import csv
import hashlib
import datetime as dt
import io
import json
import os
import re
import sys
import threading
import time
import traceback
import xml.etree.ElementTree as ET
from collections import Counter, deque
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import quote, unquote, urljoin, urlparse, urldefrag

import logging
import requests
from bs4 import BeautifulSoup

logging.getLogger("pypdf").setLevel(logging.ERROR)   # ostrzeżenia o czcionkach zalewały log

sys.path.insert(0, os.path.dirname(__file__))
from procedury import z_nazwy_faa, z_tekstu  # noqa: E402
from tytuly import _ocr, analiza, ocr_obrazu, tekst_pdf  # noqa: E402
from kategorie import FAA, KOLEJNOSC, kategoria, ladna_nazwa, pasy, z_kodu, z_nazwy_pliku  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "site", "data")
S = requests.Session()
S.headers["User-Agent"] = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36"
S.headers["Accept-Language"] = "en-GB,en;q=0.9"


_watek = threading.local()


def log(*a):
    bufor = getattr(_watek, "bufor", None)
    if bufor is not None:
        bufor.append(" ".join(str(x) for x in a))
    else:
        print(*a, flush=True)


def _bez_gzip(url, timeout):
    """Serwer (skeyes) deklaruje gzip, ale wysyła coś innego – pobierz surowe bajty i rozpakuj, jeśli się da."""
    import zlib
    r = S.get(url, timeout=timeout, stream=True, headers={"Accept-Encoding": "identity"})
    surowe = r.raw.read(decode_content=False)
    for wb in (31, 15, -15):           # gzip, zlib, deflate bez nagłówka
        try:
            surowe = zlib.decompress(surowe, wb)
            break
        except zlib.error:
            pass
    r._content = surowe
    r._content_consumed = True
    return r


def get(url, tries=3, **kw):
    last = None
    timeout = kw.pop("timeout", 60)
    for i in range(tries):
        try:
            try:
                r = S.get(url, timeout=timeout, **kw)
            except requests.exceptions.ContentDecodingError:
                r = _bez_gzip(url, timeout)
            if r.status_code == 404:
                return r
            r.raise_for_status()
            if "charset" not in r.headers.get("content-type", "").lower():
                m = re.search(rb'charset=["\']?([\w-]+)', r.content[:3000])
                r.encoding = m.group(1).decode() if m else "utf-8"
            return r
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(1.5 * (i + 1))
    raise last


# ---------------------------------------------------------------- AIRAC
REF_AIRAC = dt.date(2025, 1, 23)  # AIRAC 2501


def airac(d: dt.date):
    """Zwraca (data_wejścia, 'RRNN') cyklu obowiązującego w dniu d."""
    n = (d - REF_AIRAC).days // 28
    start = REF_AIRAC + dt.timedelta(days=28 * n)
    idx, first = 1, start
    while (first - dt.timedelta(days=28)).year == start.year:
        first -= dt.timedelta(days=28)
        idx += 1
    return start, f"{start.year % 100:02d}{idx:02d}"


# ---------------------------------------------------------------- FAA d-TPP
def zrodlo_faa(limit=None):
    today = dt.date.today()
    for d in (today, today - dt.timedelta(days=28)):
        start, cyc = airac(d)
        for name in ("d-tpp_Metafile.xml", "d-TPP_Metafile.xml"):
            url = f"https://aeronav.faa.gov/d-tpp/{cyc}/xml_data/{name}"
            try:
                r = get(url, timeout=300)
            except Exception as e:  # noqa: BLE001
                log("  FAA", url, "->", e)
                continue
            log("  FAA", url, "->", r.status_code, len(r.content), "B")
            if r.ok and b"<digital_tpp" in r.content[:5000]:
                return _parsuj_faa(r.content, cyc, start, limit)
    raise RuntimeError("Nie znaleziono pliku metadanych d-TPP")


def _parsuj_faa(xml, cyc, start, limit):
    root = ET.fromstring(xml)
    lotniska = {}
    for state in root.iter("state_code"):
        for city in state.iter("city_name"):
            for apt in city.iter("airport_name"):
                icao = (apt.get("icao_ident") or "").strip() or (apt.get("apt_ident") or "").strip()
                if not icao:
                    continue
                karty = []
                for rec in apt.iter("record"):
                    pdf = (rec.findtext("pdf_name") or "").strip()
                    akcja = (rec.findtext("useraction") or "").strip().upper()
                    if not pdf or akcja == "D" or pdf.upper().startswith("DELETED"):
                        continue
                    nazwa = (rec.findtext("chart_name") or "").strip()
                    kod = (rec.findtext("chart_code") or "").strip().upper()
                    proc = z_nazwy_faa(nazwa) if kod in ("DP", "STAR") else None
                    karty.append({
                        "n": nazwa,
                        "c": FAA.get(kod) or kategoria(nazwa),
                        "r": pasy(nazwa),
                        "k": kod,
                        "u": f"https://aeronav.faa.gov/d-tpp/{cyc}/{pdf}",
                        "s": int(rec.findtext("chartseq") or 0),
                        **({"p": [proc]} if proc else {}),
                    })
                if karty:
                    karty.sort(key=lambda k: (KOLEJNOSC.index(k["c"]), k["s"], k["n"]))
                    lotniska[icao] = {
                        "icao": icao,
                        "nazwa": (apt.get("ID") or "").title(),
                        "miasto": (city.get("ID") or "").title(),
                        "kraj": "US",
                        "karty": karty,
                    }
                if limit and len(lotniska) >= limit:
                    return {"cykl": cyc, "od": start.isoformat(), "lotniska": lotniska}
    return {"cykl": cyc, "od": start.isoformat(), "lotniska": lotniska}


# ---------------------------------------------------------------- eAIP (Eurocontrol)
DATA_W_URL = re.compile(r"(20\d\d)[-_](\d\d)[-_](\d\d)")
KOD_KARTY = re.compile(r"\bAD\s*2[\s.\-_]*[A-Z]{4}[\s.\-_]*\d+(?:[\s.\-_]+\d+)*", re.I)


def _linki(base, html):
    soup = BeautifulSoup(html, "lxml")
    out = []
    for tag, attr in (("a", "href"), ("frame", "src"), ("iframe", "src"), ("area", "href")):
        for t in soup.find_all(tag):
            v = t.get(attr)
            if v and not v.startswith(("javascript:", "mailto:", "#")):
                out.append((urldefrag(urljoin(base, v.strip().replace("\\", "/")))[0], t.get_text(" ", strip=True)))
    # przekierowania <meta refresh> i window.location
    for m in soup.find_all("meta", attrs={"http-equiv": re.compile("refresh", re.I)}):
        c = m.get("content", "")
        if "url=" in c.lower():
            out.append((urljoin(base, c.split("=", 1)[1].strip(" '\"")), ""))
    for m in re.finditer(r"""(?:location(?:\.href)?\s*=|location\.replace\()\s*['"]([^'"]+)['"]""", html):
        out.append((urljoin(base, m.group(1)), ""))
    # adresy zapisane w skryptach (np. menu eAIP generowane przez JavaScript)
    bazy = [base]
    if urlparse(base).path.lower().endswith(".js"):   # eAIP v2: adresy w menu JS są względne do <wydanie>/eAIP/
        katalog = re.sub(r"(v2/)?js/[^/]*$|[^/]*$", "", base, count=1)
        bazy.append(katalog + "eAIP/")
    for m in re.finditer(r"""["']([^"'<>\n]{2,250}?\.(?:html?|js)(?:#[^"'<>\s]*)?)["']""", html):
        for b in bazy:
            out.append((urldefrag(urljoin(b, m.group(1).replace("\\", "/")))[0], ""))
    out = [(u.replace(" ", "%20"), t) for u, t in out]
    return soup, out


def _wybierz_wydanie(url, html, filtr=None):
    """Jeśli strona startowa listuje wydania z datami, zwraca link do obowiązującego (najnowsze <= dziś)."""
    _, linki = _linki(url, html)
    dzis = dt.date.today()
    kandydaci = []
    for u, _t in linki:
        if filtr and not re.search(filtr, u):
            continue
        d = None
        for m in DATA_W_URL.finditer(unquote(urlparse(u).path)):     # Tajwan: 'AMDT%2005-26_2026_10_29'
            try:
                d = dt.date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
                break
            except ValueError:
                continue
        if d and d <= dzis:
            kandydaci.append((d, u))
    if not kandydaci:
        return None
    d, u = max(kandydaci)
    log(f"    wydanie: {d} -> {u}")
    return d, u


def _jest_ad2(u, prefiksy):
    p = urlparse(u).path.upper()
    if "/ESEARCH/" in p:          # wyniki wyszukiwarki eAIP (Bośnia, Kazachstan) – nie strony lotnisk
        return None
    sekcje = getattr(_watek, "sekcje", "2")     # AIP VFR Polski: lotniska w rozdziale AD 4
    m = re.search(rf"AD[\s_\-.%20]*[{sekcje}][\s_\-.]*(?:%20)*([A-Z]{{4}})(?![A-Z])", p)
    if m and m.group(1)[:2] in prefiksy and m.group(1) not in ("TEXT",):
        return m.group(1)
    return None


JEZYKI_OK = set()   # dodatkowe języki dozwolone dla bieżącego źródła (np. {"fr"} dla Francji)


def _jezyk_ok(u):
    p = u.lower()
    m = re.search(r"-(pl|de|fr|es|it|nl|cs|sk|hu|ro|lt|lv|et|fi|sv|no|nb|da|zh|ru|kk|th|ar|he|ms|pt|tr|el)-[a-z]{2}\.html?$", p)
    return not m or m.group(1) in getattr(_watek, "jezyki", ())


def zrodlo_eaip(cfg, limit=None):
    prefiksy = set(cfg["prefiksy"])
    _watek.jezyki = set(cfg.get("jezyki", []))
    _watek.sekcje = cfg.get("sekcje", "2")
    d0 = airac(dt.date.today())[0]
    start = cfg["start"].replace("{DATA_SIA}", d0.strftime("%d_%b_%Y").upper()).replace("{DATA_ISO}", d0.isoformat())
    r = get(start)
    log("  start", start, "->", r.status_code, r.url)
    wydanie = _wybierz_wydanie(r.url, r.text, cfg.get("filtr_wydania"))
    if not wydanie and cfg.get("wydanie_link"):
        # ZEA: pakiety bez dat w adresie (AIRACs/2026-P12/...), najnowszy jest pierwszy na liście
        _, lk = _linki(r.url, r.text)
        for u_, _t in lk:
            if re.search(cfg["wydanie_link"], u_):
                wydanie = (dt.date.today(), u_)
                log(f"    wydanie (pierwszy link): {u_}")
                break
    if not wydanie and "amdts" in r.text:
        log("    amdts w stronie:", re.findall(r"var\s+amdts[^\n]{0,160}", r.text)[:1])
    if not wydanie:
        # Brazylia: lista wydań w skrypcie strony: var amdts = [{"effective": {...}, "dir": "20-2026_2026_10_01"}, ...]
        ma = re.search(r"var\s+amdts\s*=\s*(\[.*?\])\s*;?\s*(?:\n|</script>|var\s)", r.text, re.S)
        if ma:
            try:
                lista = json.loads(ma.group(1))
                kand = []
                for a_ in lista:
                    e = a_.get("effective") or {}
                    d_ = dt.date(int(e["year"]), int(e["month"]), int(e["day"]))
                    if d_ <= dt.date.today():
                        kand.append((d_, urljoin(r.url, "/eaip/" + a_["dir"] + "/index.html")))
                if kand:
                    wydanie = max(kand)
                    log(f"    wydanie (amdts): {wydanie[0]} -> {wydanie[1]}")
            except Exception as e:  # noqa: BLE001
                log("    ! amdts:", e, ma.group(1)[:200])
    if not wydanie and cfg.get("wydanie_post"):
        # Serbia/Czarnogóra (SMATSA): POST /hph/aip/publikacija.php folderName=aip -> ścieżka eAIP względem /upload
        wp = cfg["wydanie_post"]
        try:
            rp = S.post(wp["url"], data=wp.get("dane", {}), timeout=30)
            sciezka = rp.text.strip().strip('"')
            log("    wydanie (post):", rp.status_code, sciezka[:200])
            if rp.ok and sciezka:
                wydanie = (dt.date.today(), wp.get("prefiks", "") + sciezka)
        except Exception as e:  # noqa: BLE001
            log("    ! wydanie_post:", e)
    if not wydanie and cfg.get("wydanie_json"):
        # Hongkong: ais.json -> amdt[{pubDate, effDate}] ; wydanie: eaip_<pubDate bez ->/<effDate>-000000/html/index-en-US.html
        try:
            js = get(cfg["wydanie_json"], timeout=30).json()
            kand = []
            lista_amdt = js.get("amdt", [])
            pub0 = str(lista_amdt[0]["pubDate"]).replace("-", "") if lista_amdt else ""   # strona: eaipLoc = "eaip_" + amdt[0].pubDate
            for a_ in lista_amdt:
                try:
                    d_ = dt.date.fromisoformat(str(a_["effDate"])[:10])
                except Exception:  # noqa: BLE001
                    continue
                if d_ <= dt.date.today():
                    kand.append((d_, urljoin(cfg["wydanie_json"], f"eaip_{pub0}/{a_['effDate']}-000000/html/index-en-US.html")))
            if kand:
                wydanie = max(kand)
                log(f"    wydanie (json): {wydanie[0]} -> {wydanie[1]}")
            else:
                log("    ! wydanie_json bez dat:", str(js.get("amdt"))[:300])
        except Exception as e:  # noqa: BLE001
            log("    ! wydanie_json:", e)
    od = None
    if wydanie:
        od, url0 = wydanie
        od = od.isoformat()
        url0 = url0.replace(" ", "%20")
        try:                      # przekierowanie na inny host (Islandia: isavia.is -> avians.is)
            url0 = get(url0, tries=2, timeout=30).url
        except Exception:  # noqa: BLE001
            pass
    else:
        url0 = r.url
    # Zakres crawla: katalog wydania (lub host)
    zakres = (cfg.get("zakres") or "").replace("{DATA_SIA}", d0.strftime("%d_%b_%Y").upper()).replace("{DATA_ISO}", d0.isoformat()) or None
    if not zakres:
        m = DATA_W_URL.search(url0)
        zakres = url0[: url0.find("/", m.end()) + 1] if m and "/" in url0[m.end():] else f"{urlparse(url0).scheme}://{urlparse(url0).netloc}/"
    if cfg.get("zakres_z_wydania") and "/html/" in url0:
        zakres = url0.rsplit("/html/", 1)[0] + "/"       # ZEA: tylko bieżący pakiet
    elif cfg.get("zakres_z_wydania") and wydanie:
        zakres = url0.rsplit("/", 1)[0] + "/"            # katalog wydania
    zakres = zakres.replace(" ", "%20")
    log("    zakres crawla:", zakres)

    kolejka, widziane, ad2 = deque([url0]), {url0}, {}
    wzor_pdf = re.compile(cfg["wzor_pdf"]) if cfg.get("wzor_pdf") else None
    zbiorcze = set()     # ASECNA: jedna strona AD 2 na kraj, lotniska jako sekcje
    pdfy = {}            # Islandia: karty jako bezpośrednie PDF (bez stron AD 2 w HTML)
    stron, t0 = 0, time.time()
    budzet = cfg.get("max_sekund", 300)

    def pobierz(u):
        try:
            rr = get(u, tries=2, timeout=30)
            ct = rr.headers.get("content-type", "html")
            if not rr.ok or ("html" not in ct and not urlparse(u).path.lower().endswith(".js")):
                return u, None
            return u, rr
        except Exception as e:  # noqa: BLE001
            log("    !", u, e)
            return u, None

    with ThreadPoolExecutor(8) as ex:
        while kolejka and stron < cfg.get("max_stron", 600) and time.time() - t0 < budzet:
            if limit and len(ad2) >= limit * 3:
                break
            partia = [kolejka.popleft() for _ in range(min(16, len(kolejka)))]
            for u, rr in ex.map(pobierz, partia):
                stron += 1
                if rr is None:
                    continue
                if stron <= 3:
                    log(f"    [{stron}] {u} -> {len(rr.text)} B")
                _, linki = _linki(rr.url, rr.text)
                for v, _t in linki:
                    if v in widziane or not v.startswith(zakres):
                        continue
                    widziane.add(v)
                    if wzor_pdf and urlparse(v).path.lower().endswith(".pdf"):
                        mp = wzor_pdf.search(v)
                        if mp and mp.group("icao")[:2] in prefiksy:
                            pdfy.setdefault(mp.group("icao"), {})[v] = mp.groupdict()
                        continue
                    if re.search(r"-\d*-?AD-2(-[a-z]{2}-[A-Z]{2})?\.html?$", urlparse(v).path) and _jezyk_ok(v):
                        zbiorcze.add(v)          # strona AD 2 całego kraju (ASECNA)
                    icao = _jest_ad2(v, prefiksy)
                    if icao:
                        if re.search(r"\.html?$", v, re.I) and _jezyk_ok(v):
                            lst = ad2.setdefault(icao, [])
                            if len(lst) < 40:
                                lst.append(v)
                        continue
                    path = urlparse(v).path.lower()
                    if wzor_pdf and path.endswith(".pdf"):
                        mp = wzor_pdf.search(v)
                        if mp and mp.group("icao")[:2] in prefiksy:
                            pdfy.setdefault(mp.group("icao"), {})[v] = mp.groupdict()
                        continue
                    if re.search(r"\.(pdf|png|jpe?g|gif|css|zip|xml|docx?|xlsx?)$", path) or re.search(r"(jquery|knockout|split|bootstrap)[^/]*\.js$", path):
                        continue
                    if re.search(r"(gen|enr)[\s_\-.]*\d", path) and not re.search(r"menu|toc|index|frame", path):
                        continue
                    if not _jezyk_ok(v) or "/esearch/" in path:
                        continue
                    kolejka.append(v)
    if pdfy and not ad2:
        log(f"    przejrzano {stron} stron, znaleziono PDF kart dla {len(pdfy)} lotnisk")
        return {"cykl": airac(dt.date.fromisoformat(od))[1] if od else airac(dt.date.today())[1], "od": od,
                "lotniska": _lotniska_z_pdf(pdfy, cfg, limit)}
    zbiorcze_lotniska = {}
    if zbiorcze and not ad2:
        for zu in sorted(zbiorcze):
            try:
                zr = get(zu, timeout=60)
            except Exception:  # noqa: BLE001
                continue
            if not zr.ok:
                continue
            znaczniki = [(m.start(), m.group(1)) for m in re.finditer(r"""(?:id|name)\s*=\s*["'][_\d]*AD-2\.([A-Z]{4})["']""", zr.text)]
            znaczniki = [(p, i) for p, i in znaczniki if i[:2] in prefiksy]
            for n, (poz, icao) in enumerate(znaczniki):
                koniec = znaczniki[n + 1][0] if n + 1 < len(znaczniki) else len(zr.text)
                zbiorcze_lotniska[icao] = (zr.url, zr.text[poz:koniec])
        log(f"    strony zbiorcze AD 2: {len(zbiorcze)}, lotnisk w nich: {len(zbiorcze_lotniska)}")
        if not zbiorcze_lotniska and zbiorcze:
            try:
                zr = get(sorted(zbiorcze)[0], timeout=60)
                log("    próbka strony zbiorczej:", re.findall(r"[^<>]{0,80}AD-2\.[A-Z]{4}[^<>]{0,80}", zr.text)[:5], len(zr.text))
            except Exception:  # noqa: BLE001
                pass
        if zbiorcze_lotniska:
            lotniska = {}
            for icao, (zu, frag) in sorted(zbiorcze_lotniska.items())[: limit or None]:
                w = _karty_ad2(icao, zu, html=frag)
                if w and w["karty"]:
                    w["kraj"] = cfg["kraj"]
                    lotniska[icao] = w
            return {"cykl": airac(dt.date.fromisoformat(od))[1] if od else airac(dt.date.today())[1], "od": od, "lotniska": lotniska}
    if not ad2:
        log("    przykładowe linki:", sorted(widziane)[:25])
    log(f"    przejrzano {stron} stron, znaleziono AD 2 dla {len(ad2)} lotnisk")
    for icao, u in list(sorted(ad2.items()))[:2]:
        log(f"      np. {icao}: {u}")
    if not ad2:
        raise RuntimeError("Nie znaleziono stron AD 2")

    wazne = "EPWA EPKK EPGD EGLL EGKK EGCC EHAM EBBR ELLX EFHK ESSA EETN EVRA LOWW LPPT LZIB".split()
    pozycje = sorted(ad2.items(), key=lambda p: (p[0] not in wazne, p[0]))[: limit or None]
    lotniska = {}
    with ThreadPoolExecutor(6) as ex:
        for icao, wynik in zip([p[0] for p in pozycje], ex.map(lambda p: _karty_wiele(*p), pozycje)):
            if wynik and wynik["karty"]:
                wynik["kraj"] = cfg["kraj"]
                lotniska[icao] = wynik
    return {"cykl": airac(dt.date.fromisoformat(od))[1] if od else airac(dt.date.today())[1], "od": od, "lotniska": lotniska}


_CZESC = {"5": "STAR", "6": "APP", "7": "SID"}


def _lotniska_z_pdf(pdfy, cfg, limit=None):
    """Karty z samych nazw plików PDF, np. BIAR_6_RNP_Y_RWY_19.pdf -> APP 'RNP Y RWY 19'."""
    lotniska = {}
    for icao in sorted(pdfy)[: limit or None]:
        karty = []
        for u, g in sorted(pdfy[icao].items()):
            opis = re.sub(r"[_]+", " ", g.get("opis") or "").strip()
            opis = re.sub(r"\bRWY ?(\d)", r"RWY \1", opis)
            opis = re.sub(r"\bCAT-([A-D])", r"CAT \1", opis)
            kat = _CZESC.get(g.get("czesc") or "") or kategoria(opis)
            if re.search(r"coding|tables|wpt|waypoint", opis, re.I):
                kat = "REF"
            n = ladna_nazwa(opis, kat) if kat in ("APP", "GND", "REF") else (opis if re.search(rf"\b{kat}\b", opis) else f"{kat} {opis}")
            if smieciowa(n) or re.fullmatch(r"[\d\s\-.]*", n):
                n = ZAPASOWE[kat] if re.fullmatch(r"[\d\s\-.]*", opis) else opis
            if kat == "APP":
                cat = re.findall(r"CAT ([A-D])", opis)
                if cat:
                    n += f" (CAT {'/'.join(cat)})"
                if re.search(r"\bAR\b", opis) and "AR" not in n:
                    n += " (AR)"
            n = re.sub(r"\bRNAV WPT\b", "RNAV Waypoints", n)
            karty.append({"n": n, "o": opis, "c": kat, "r": pasy(opis), "k": g.get("czesc") or (opis if re.fullmatch(r"[\d\-.]+", opis) else ""), "u": u})
        karty.sort(key=lambda k: (KOLEJNOSC.index(k["c"]), k["n"]))
        lotniska[icao] = {"icao": icao, "nazwa": "", "miasto": "", "kraj": cfg["kraj"], "karty": karty}
    return lotniska


def _karty_wiele(icao, adresy):
    """Łączy karty ze wszystkich znalezionych stron AD 2 lotniska (eAIP v2 dzieli je na kilka plików)."""
    wynik = None

    def przyszle(u):     # strony następnego wydania (np. Słowacja: .../AIP_SR_EFF_24DEC2026/...) na koniec
        m = re.search(r"(\d{2})(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)(\d{4})", u.upper())
        if not m:
            return False
        d = dt.datetime.strptime("".join(m.groups()), "%d%b%Y").date()
        return d > dt.date.today()
    adresy = sorted(adresy, key=przyszle)
    for u in adresy:
        w = _karty_ad2(icao, u)
        if not w:
            continue
        if wynik is None:
            wynik = w
            continue
        znane = {k["u"] for k in wynik["karty"]} | {(k["k"], k["o"]) for k in wynik["karty"] if k["k"]}
        wynik["karty"] += [k for k in w["karty"] if k["u"] not in znane and (k["k"], k["o"]) not in znane]
        wynik["nazwa"] = wynik["nazwa"] or w["nazwa"]
    if wynik:
        wynik["karty"].sort(key=lambda k: (KOLEJNOSC.index(k["c"]), _klucz_kodu(k["k"]), k["n"]))
    return wynik


def _czysc(t):
    t = re.sub(r"\s+", " ", t or "").strip(" -–|:;,")
    return t


# Portugalia: numer rozdziału AD 2.24.NN w nazwie pliku LP_AD_2_LPPT_08-1_en.pdf
_PT_AD224 = {"01": ("GND", "Aerodrome Chart"), "02": ("GND", "Parking/Docking Chart"), "03": ("GND", "Ground Movement Chart"),
             "04": ("REF", "Aerodrome Obstacle Chart Type A"), "08": ("SID", "SID"), "10": ("STAR", "STAR"),
             "12": ("APP", "Instrument Approach Chart"), "13": ("REF", "Visual Approach Chart")}
_PT_SLOWA = {"HEL": "Helicopter", "TKOF": "Take-off", "RCF": "Radio Communication Failure", "NON": "Non", "RNAV": "RNAV",
             "RWY": "RWY", "AND": "and", "OF": "of", "SID": "SID", "STAR": "STAR", "VFR": "VFR", "ATC": "ATC"}


def _pt_z_pliku(plik, icao):
    m = re.fullmatch(rf"LP_AD_2(?:_\d{{2}})?_{icao}_(.+?)(?:_en|_pt)?", plik, re.I)
    if not m:
        return None
    reszta = m.group(1)
    n = re.fullmatch(r"(\d{2})-\d+[A-Z]?", reszta)
    if n:
        return _PT_AD224.get(n.group(1))
    if re.fullmatch(r"[\d_-]+", reszta):
        return None
    reszta = re.sub(r"RWY_?(\d)", r"RWY \1", reszta, flags=re.I)
    slowa = [_PT_SLOWA.get(w.upper(), w.capitalize() if not re.match(r"\d", w) else w) for w in re.split(r"[_ ]", reszta) if w]
    t = re.sub(r"\bRWY(\d)", r"RWY \1", " ".join(slowa))
    t = t.replace("Non RNAV", "Non-RNAV")
    if re.search(r"\bSID\b", t):
        return "SID", t
    if re.search(r"\bSTAR\b", t):
        return "STAR", t
    return "REF", t


class _Strona:
    def __init__(self, url, text):
        self.url, self.text, self.ok = url, text, True


def _karty_ad2(icao, url, html=None):
    if html is not None:
        r = _Strona(url, html)       # fragment strony zbiorczej (ASECNA: wszystkie lotniska kraju na jednej stronie)
    else:
        try:
            r = get(url)
        except Exception as e:  # noqa: BLE001
            log("    !", icao, e)
            return None
        if not r.ok:
            return None
    soup = BeautifulSoup(r.text, "lxml")
    nazwa_lot = ""
    for h in soup.find_all(re.compile("^(h[1-4]|title|p|span|div)$"), limit=60):
        t = h.get_text(" ", strip=True)
        m = re.search(rf"{icao}\s*[-–—]\s*([^\n]{{3,80}})", t)
        if m:
            nazwa_lot = _czysc(m.group(1)).title()
            break
    karty, widziane = [], set()
    # linki do PDF: zwykłe href albo ukryte w innych atrybutach (onclick, data-*, javascript:)
    kandydaci = []
    for el in soup.find_all(True):
        for at, val in el.attrs.items():
            if not isinstance(val, str) or ".pdf" not in val.lower():
                continue
            v = val.strip()
            if at in ("href", "src", "data") and re.search(r"\.pdf(?:[?#].*)?$", v, re.I):
                kandydaci.append((el, v))          # cały atrybut – adresy mogą zawierać spacje
                continue
            m = re.search(r"""["']([^"']+?\.pdf)(?:[?#][^"']*)?["']""", v, re.I) or \
                re.search(r"""([^"'\s()]+\.pdf)(?:[?#][^"'\s()]*)?""", v, re.I)
            if m:
                kandydaci.append((el, m.group(1)))
    for a, href in kandydaci:
        u = urljoin(r.url, href.strip().replace("\\", "/")).replace(" ", "%20")
        if u in widziane:
            continue
        widziane.add(u)
        wiersz = a.find_parent("tr")
        tekst = wiersz.get_text(" | ", strip=True) if wiersz else a.get_text(" ", strip=True)
        tekst = _czysc(tekst)
        kod_m = KOD_KARTY.search(tekst) or KOD_KARTY.search(a.get_text(" ", strip=True))
        kod = _czysc(kod_m.group(0)) if kod_m else ""
        opis = _czysc(KOD_KARTY.sub("", tekst).replace("|", " - "))
        opis = re.sub(r"(\s*-\s*){2,}", " - ", opis).strip(" -")
        opis = re.sub(rf"\b{icao}\b\s*[-–:]?\s*", "", opis).strip(" -–")   # "EPGD - AERODROME CHART" -> "AERODROME CHART"
        if re.fullmatch(r"(click\s+)?here\.?|link|tutaj|ici", opis, re.I) and not KOD_KARTY.search(tekst):
            continue          # odnośnik w tekście (np. instrukcja narzędzia), nie karta
        if not opis or len(opis) < 3:
            opis = _czysc(a.get_text(" ", strip=True)) or os.path.basename(urlparse(u).path)
        plik = os.path.splitext(os.path.basename(urlparse(u).path))[0]
        if re.fullmatch(rf"[A-Z]{{2}}[-_ ]?AD[-_ ]?2[-_. ]{icao}([-_][a-z]{{2}}[-_][A-Z]{{2}})?", plik, re.I):
            continue          # PDF całego rozdziału AD 2 (tekst), a nie karta
        zp = z_nazwy_pliku(opis, icao) or _pt_z_pliku(plik, icao)
        if not zp and (smieciowa(ladna_nazwa(opis, kategoria(opis))) or len(opis) < 12):
            zp = z_nazwy_pliku(plik, icao) or z_kodu(opis, icao) or z_kodu(plik, icao)
        if zp and zp[0] == "POMIN":
            continue
        if zp:
            kat, n = zp
            karty.append({"n": n, "o": opis, "c": kat, "r": pasy(n), "k": kod, "u": u})
            continue
        kat = kategoria(opis)
        if kat in ("SID", "STAR") and re.search(r"significant\s+points|coding\s+tables?|waypoint\s+list|ARINC", opis, re.I):
            # tabela punktów/kodowania do procedury, nie karta procedury (Norwegia: '... RWY 06 Significant points')
            n = ladna_nazwa(re.sub(r"\s*-?\s*(significant\s+points|coding\s+tables?|waypoint\s+list).*$", "", opis, flags=re.I), kat)
            karty.append({"n": f"{n} – Significant Points", "o": opis, "c": "REF", "r": pasy(opis), "k": kod, "u": u})
            continue
        if kat == "APP" and re.search(r"VISUAL\s+APPROACH\s+CHART", opis, re.I) and not re.search(r"\bRWY\b", opis, re.I):
            kat = "REF"
        karty.append({"n": ladna_nazwa(opis, kat), "o": opis, "c": kat, "r": pasy(opis), "k": kod, "u": u})
    if not karty:
        log(f"      {icao}: 0 kart na {r.url} ({len(r.text)} B, title={soup.title.get_text(strip=True)[:60] if soup.title else ''})")
    karty.sort(key=lambda k: (KOLEJNOSC.index(k["c"]), _klucz_kodu(k["k"]), k["n"]))
    return {"icao": icao, "nazwa": nazwa_lot, "miasto": "", "karty": karty, "zrodlo_url": r.url}


def _klucz_kodu(k):
    return [int(x) for x in re.findall(r"\d+", k)[1:]] or [9999]


# ---------------------------------------------------------------- AIP z listą PDF (np. Hiszpania)
KODY_KART = {
    "ADC": ("GND", "Aerodrome Chart"), "APDC": ("GND", "Parking/Docking Chart"), "PDC": ("GND", "Parking/Docking Chart"),
    "GMC": ("GND", "Ground Movement Chart"), "HS": ("GND", "Hot Spot Chart"), "HOTSPOT": ("GND", "Hot Spot Chart"),
    "IAC": ("APP", "Instrument Approach Chart"), "SID": ("SID", "SID"), "STAR": ("STAR", "STAR"),
    "AOC": ("REF", "Aerodrome Obstacle Chart"), "ATCSMAC": ("REF", "ATC Surveillance Minimum Altitude Chart"),
    "PATC": ("REF", "Precision Approach Terrain Chart"), "VAC": ("REF", "Visual Approach Chart"),
    "ARC": ("REF", "Area Chart"), "TMA": ("REF", "Area Chart"), "VFR": ("REF", "VFR Chart"),
}


def zrodlo_vac_fr(cfg, limit=None):
    """Francja: atlas VAC (karty podejścia z widocznością) dla wszystkich lotnisk, także aeroklubowych.
    Lista lotnisk jest w Javascript/AeroArraysVac.js, karta to PDF_AIPparSSection/VAC/AD/AD-2.LFxx.pdf."""
    d0 = airac(dt.date.today())[0]
    baza = f"https://www.sia.aviation-civile.gouv.fr/media/dvd/eAIP_{d0.strftime('%d_%b_%Y').upper()}/Atlas-VAC/"
    r = get(baza + "Javascript/AeroArraysVac.js")
    log("  start", r.url, "->", r.status_code, len(r.text), "B")
    if not r.ok:
        raise RuntimeError(f"Brak listy VAC ({r.status_code})")
    t = r.text
    pliki = sorted(set(re.findall(r"AD-[23]\.(LF[A-Z0-9]{2})\.pdf", t)))
    kody = pliki or sorted(set(re.findall(r"\b(LF[A-Z]{2})\b", t)))
    log(f"    w atlasie: {len(kody)} lotnisk, np. {kody[:8]} | próbka: {t[:300]!r}")
    lotniska = {}
    for icao in kody[: limit or None]:
        m = re.search(rf"AD-([23])\.{icao}\.pdf", t)
        sekcja = m.group(1) if m else "2"
        nazwa = ""
        mn = re.search(rf"{icao}[\"',\s:\-]+([A-ZÀ-Ÿ][A-ZÀ-Ÿa-zà-ÿ' \-/]{{2,50}})", t)
        if mn:
            nazwa = mn.group(1).strip(" -/").title()
        lotniska[icao] = {"icao": icao, "nazwa": nazwa, "miasto": "", "kraj": cfg["kraj"], "karty": [
            {"n": "Visual Approach Chart", "o": "VAC", "c": "REF", "r": [], "k": "VAC",
             "u": f"{baza}PDF_AIPparSSection/VAC/AD/AD-{sekcja}.{icao}.pdf"}]}
    if not lotniska:
        raise RuntimeError("Pusta lista VAC")
    return {"cykl": airac(d0)[1], "od": d0.isoformat(), "lotniska": lotniska}


def zrodlo_vfrmanual_cz(cfg, limit=None):
    """Czechy: VFR Manual (ŘLP) – wszystkie lotniska VFR, SLZ i lądowiska. Lista na gen_1_en.html,
    każde lotnisko: pdf/ad-{kod}_map_en.pdf (VOC + ADC) i opcjonalnie pdf/ad-{kod}_text_en.pdf."""
    baza = cfg.get("start", "https://aim.rlp.cz/vfrmanual/actual/")
    r = get(baza + "gen_1_en.html")
    log("  start", r.url, "->", r.status_code, len(r.text), "B")
    if not r.ok:
        raise RuntimeError(f"Brak listy VFR Manual ({r.status_code})")
    s = BeautifulSoup(r.content, "lxml")
    lotniska = {}
    for a in s.find_all("a", href=True):
        m = re.match(r"^(lk[a-z]{2,4})_text_en\.html$", a["href"].split("/")[-1])
        if not m:
            continue
        kod = m.group(1).upper()
        if kod in lotniska:
            continue
        nazwa = re.sub(rf"^{kod}\s*[–-]?\s*", "", a.get_text(" ", strip=True)).strip()
        lotniska[kod] = {"icao": kod, "nazwa": nazwa, "miasto": "", "kraj": cfg["kraj"], "karty": [
            {"n": "Visual Operation Chart / Aerodrome Chart", "o": "VOC/ADC", "c": "REF", "r": [], "k": "VOC",
             "u": f"{baza}pdf/ad-{m.group(1)}_map_en.pdf"}]}
        if limit and len(lotniska) >= limit:
            break
    log(f"    w VFR Manual: {len(lotniska)} lotnisk, np. {list(lotniska)[:8]}")
    if not lotniska:
        raise RuntimeError("Pusta lista VFR Manual")
    d0 = airac(dt.date.today())[0]
    return {"cykl": airac(d0)[1], "od": d0.isoformat(), "lotniska": lotniska}


def _dfs_linki(url):
    """Podrozdziały (chapter) i strony (pages) z jednej strony drzewa AIP DFS: [(url, tekst)]."""
    try:
        r = get(url)
    except Exception:  # noqa: BLE001
        return []
    if not r.ok:
        return []
    out, byly = [], set()
    for a in BeautifulSoup(r.content, "lxml").find_all("a", href=True):
        u = urljoin(r.url, a["href"]).split("#")[0]
        if ("/chapter/" not in u and "/pages/" not in u) or u in byly or u == r.url:
            continue
        byly.add(u)
        t = re.sub(r"\s*»\s*$", "", a.get_text(" ", strip=True))
        polowa = len(t) // 2
        if len(t) > 3 and t[:polowa].strip() == t[polowa:].strip():
            t = t[:polowa].strip()            # tytuł po niemiecku i angielsku jest często identyczny
        out.append((u, t))
    return out


_DFS_TABELA = [(r"TABULAR\s+DESCRIPTION", "Tabular Description"), (r"FAS\s+DATA\s+BLOCK", "FAS Data Block"),
               (r"(DEPARTURE|ARRIVAL)\s+ROUTES", "Route Description"), (r"CODING", "Coding Table")]


def _dfs_karta(tytul, icao, u):
    m = re.match(rf"^\s*(?:AD\s*2\s+)?{icao}\s+([\d]+(?:-[\dA-Z]+)*)\s*(.*)$", tytul)
    kod, opis = (m.group(1), m.group(2).strip()) if m else ("", tytul)
    opis = re.sub(rf"^\s*{icao}\s*$", "", opis).strip(" -")
    if not opis:
        return None if not kod.startswith("1-1") else {
            "n": "Aerodrome Data (AD 2 text)", "o": tytul, "c": "REF", "r": [], "k": kod, "u": u}
    kat = kategoria(opis)
    for wz, dop in _DFS_TABELA:
        if re.search(wz, opis, re.I) and kat in ("SID", "STAR", "APP"):
            baza = ladna_nazwa(re.sub(r"STANDARD\s+INSTRUMENT\s+(DEPARTURE|ARRIVAL)\s+ROUTES|INSTRUMENT\s+APPROACH\s+PROCEDURE|"
                                      + wz, " ", opis, flags=re.I), kat)
            return {"n": f"{baza} – {dop}", "o": opis, "c": "REF", "r": pasy(opis), "k": kod, "u": u}
    k = {"n": ladna_nazwa(opis, kat), "o": opis, "c": kat, "r": pasy(opis), "k": kod, "u": u}
    if kat in ("SID", "STAR"):
        p = z_tekstu(opis)
        if p:
            k["p"] = p
    return k


def zrodlo_dfs(cfg, limit=None):
    """Niemcy: AIP IFR/VFR DFS (aip.dfs.de) – drzewo stron HTML; każda karta to strona z obrazem.
    Nazwy i oznaczenia procedur biorę z tytułów stron (np. 'AD 2 EDDB 3-1-1 STANDARD ARRIVAL CHART ... ATGUP 1A')."""
    r = get(cfg["start"])
    log("  start", cfg["start"], "->", r.status_code, r.url)
    korzen = _dfs_linki(r.url)
    ad = [u for u, t in korzen if re.match(r"^AD\b", t) and re.search(r"Aerodromes|Flugpl", t)]
    if not ad:
        raise RuntimeError("Brak rozdziału AD")
    # IFR: 'AD 2 Flugplätze'; VFR: rozdziały literowe 'A', 'B', 'C-D' ...
    grupy = [u for u, t in _dfs_linki(ad[0]) if "/chapter/" in u and (re.match(r"^AD\s*2\s+Flugpl", t) or re.fullmatch(r"[A-Z](-[A-Z])?", t))]
    lotniska_rozdz = []
    for g in grupy:
        lotniska_rozdz += [(u, t) for u, t in _dfs_linki(g) if "/chapter/" in u]
    log(f"    rozdziałów lotnisk: {len(lotniska_rozdz)} w {len(grupy)} grupach")
    if limit:
        lotniska_rozdz = lotniska_rozdz[:limit]
    lotniska = {}

    def jedno(arg):
        u, nazwa = arg
        strony = [(pu, t) for pu, t in _dfs_linki(u) if "/pages/" in pu]
        kody = Counter(m.group(1) for _pu, t in strony for m in [re.search(r"\b(E[DT][A-Z]{2})\b", t)] if m)
        if not kody:
            return None
        icao = kody.most_common(1)[0][0]
        karty = [dict(k, html=1) for pu, t in strony for k in [_dfs_karta(t, icao, pu)] if k]
        return icao, nazwa, karty

    with ThreadPoolExecutor(8) as ex:
        for w in ex.map(jedno, lotniska_rozdz):
            if not w or not w[2]:
                continue
            icao, nazwa, karty = w
            l = lotniska.setdefault(icao, {"icao": icao, "nazwa": nazwa, "miasto": "", "kraj": cfg["kraj"], "karty": []})
            znane = {k["u"] for k in l["karty"]}
            l["karty"] += [k for k in karty if k["u"] not in znane]
    for l in lotniska.values():
        l["karty"].sort(key=lambda k: (KOLEJNOSC.index(k["c"]), _klucz_kodu("x " + k["k"].replace("-", " ")), k["n"]))
    log(f"    lotnisk: {len(lotniska)}, kart: {sum(len(l['karty']) for l in lotniska.values())}")
    if not lotniska:
        raise RuntimeError("DFS: 0 lotnisk")
    d0 = airac(dt.date.today())[0]
    return {"cykl": airac(d0)[1], "od": d0.isoformat(), "lotniska": lotniska}


def zrodlo_statyczne(cfg, limit=None):
    """Kraje z kilkoma lotniskami, których AIP to pojedyncze PDF (np. Macedonia Płn.) – lista w zrodla.json."""
    lotniska = {}
    for icao, karty in cfg["lotniska"].items():
        lotniska[icao] = {"icao": icao, "nazwa": "", "miasto": "", "kraj": cfg["kraj"],
                          "karty": [{"n": n, "o": n, "c": c, "r": [], "k": "", "u": u, "staly": 1} for n, c, u in karty]}
    d0 = airac(dt.date.today())[0]
    return {"cykl": airac(d0)[1], "od": d0.isoformat(), "lotniska": lotniska}


_NZ_FOLDER = {"Approach": "APP", "Arrival": "STAR", "Departure": "SID", "Ground": "GND"}


def zrodlo_nz(cfg, limit=None):
    """Nowa Zelandia: aip.net.nz (aplikacja Next.js) – lista dokumentów zapisana w danych strony.
    Plik: /files/<katalogi ścieżki bez 2 ostatnich>/<nazwa pliku> (jak w kodzie strony)."""
    baza = cfg.get("start", "https://www.aip.net.nz/")
    r = get(baza, timeout=90)
    log("  start", baza, "->", r.status_code, len(r.text), "B")
    if not r.ok:
        raise RuntimeError(f"AIP NZ: {r.status_code}")
    t = r.text.replace('\\"', '"')
    lotniska, widziane = {}, set()
    for m in re.finditer(r'"compiledDocumentName":"((?:[^"\\]|\\.)*)".{0,600}?"currentStorageBlobPath":"(CHARTS/([A-Z]{4})/[^"]+)","currentStorageFileName":"([^"]+)"', t):
        nazwa, sciezka, icao, plik = m.group(1), m.group(2), m.group(3), m.group(4)
        if sciezka in widziane or icao[:2] not in cfg["prefiksy"]:
            continue
        widziane.add(sciezka)
        czesci = sciezka.split("/")
        folder = czesci[2].split("-", 1)[-1] if len(czesci) > 2 else ""
        u = "https://www.aip.net.nz/files/" + "/".join(quote(c) for c in czesci[:-2]) + "/" + quote(plik)
        nazwa = re.sub(r"\\u0026", "&", re.sub(r"\s+", " ", nazwa)).strip()
        nazwa = re.sub(rf"^[A-Z .'/-]*?\b{icao}\b\s*[-–]?\s*", "", nazwa).strip() or nazwa
        nazwa = re.sub(r"^[A-Z][A-Za-z .'/()]{1,40}?\s+-\s+", "", nazwa).strip() or nazwa   # 'Ardmore - SID RWY 21' -> 'SID RWY 21'
        nazwa = re.sub(r"\s*\(\d+\)\s*(&\s*\(\d+\))?\s*$", "", nazwa).strip() or nazwa          # '(1) & (2)' – numery stron
        kat = kategoria(nazwa)
        if kat == "REF" and folder in _NZ_FOLDER and not re.search(r"noise|arrival.?departure|operational|data|apron", nazwa, re.I):
            kat = _NZ_FOLDER[folder]
        l = lotniska.setdefault(icao, {"icao": icao, "nazwa": "", "miasto": "", "kraj": cfg["kraj"], "karty": []})
        k = {"n": ladna_nazwa(nazwa, kat), "o": nazwa, "c": kat, "r": pasy(nazwa), "k": plik.rsplit(".", 1)[0], "u": u,
             "staly": 1}       # serwer NZ nie wydaje plików automatom (403) – nazwa z danych strony, bez czytania PDF
        if kat in ("SID", "STAR") and z_tekstu(nazwa):
            k["p"] = z_tekstu(nazwa)
        l["karty"].append(k)
    for l in lotniska.values():
        l["karty"].sort(key=lambda k: (KOLEJNOSC.index(k["c"]), _klucz_kodu("x " + re.sub(r"[_.]", " ", k["k"])), k["n"]))
    if limit:
        lotniska = dict(sorted(lotniska.items())[:limit])
    log(f"    lotnisk: {len(lotniska)}, kart: {sum(len(l['karty']) for l in lotniska.values())}, np. {[(k['n'], k['u']) for l in list(lotniska.values())[:1] for k in l['karty'][:3]]}")
    if not lotniska:
        raise RuntimeError("AIP NZ: 0 kart")
    d0 = airac(dt.date.today())[0]
    return {"cykl": airac(d0)[1], "od": d0.isoformat(), "lotniska": lotniska}


_AR_RODZAJ = [
    (r"aproximaci[oó]n por instrumentos", "APP", "Instrument Approach Chart"),
    (r"salida normalizada|salidas? por instrumentos|\bSID\b", "SID", "SID"),
    (r"llegada normalizada|llegadas? por instrumentos|\bSTAR\b", "STAR", "STAR"),
    (r"estacionamiento y atraque", "GND", "Parking/Docking Chart"),
    (r"movimiento en (la )?superficie|movimientos? en tierra", "GND", "Ground Movement Chart"),
    (r"plano de a[eé]r[oó]dromo", "GND", "Aerodrome Chart"),
    (r"obst[aá]culos.*Tipo A", "REF", "Aerodrome Obstacle Chart Type A"),
    (r"obst[aá]culos.*Tipo B", "REF", "Aerodrome Obstacle Chart Type B"),
    (r"obst[aá]culos", "REF", "Aerodrome Obstacle Chart"),
    (r"terreno para aproximaciones de precisi[oó]n", "REF", "Precision Approach Terrain Chart"),
    (r"aproximaci[oó]n visual", "REF", "Visual Approach Chart"),
    (r"altitud m[ií]nima.*vigilancia|radar", "REF", "ATC Surveillance Minimum Altitude Chart"),
    (r"[aá]rea", "REF", "Area Chart"),
    (r"Datos del AD", "REF", "Aerodrome Data (AD 2 text)"),
]


def zrodlo_ar(cfg, limit=None):
    """Argentina: ais.anac.gob.ar/aip/ad (tabela ładowana AJAX-em) – wiersz 'SAAC-AD-2.A Cartas ... - Plano de aeródromo',
    w drugiej kolumnie wersje (link /descarga/... z datą); biorę najnowszą obowiązującą."""
    r = get(cfg.get("start", "https://ais.anac.gob.ar/aip/ad"), timeout=120,
            headers={"X-Requested-With": "XMLHttpRequest", "Referer": "https://ais.anac.gob.ar/aip"})
    log("  start ->", r.status_code, len(r.text), "B")
    if not r.ok or len(r.text) < 10000:
        raise RuntimeError(f"AIP Argentyna: {r.status_code}, {len(r.text)} B")
    mies = {m: i for i, m in enumerate("Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(), 1)}
    dzis = dt.date.today()
    lotniska = {}
    for tr in BeautifulSoup(r.content, "lxml").find_all("tr"):
        td = tr.find_all("td")
        if len(td) < 2:
            continue
        opis = _czysc(td[0].get_text(" ", strip=True))
        m = re.match(r"^([A-Z]{4})-AD-2\.(\w+)\s+(.*)$", opis)
        if not m or m.group(1)[:2] not in cfg["prefiksy"]:
            continue
        icao, kod, reszta = m.groups()
        wersje = []
        for a in td[1].find_all("a", href=True):
            md = re.search(r"(\d{2})-([A-Z][a-z]{2})-(\d{2})", a.get_text(" ", strip=True))
            if md and md.group(2) in mies:
                d = dt.date(2000 + int(md.group(3)), mies[md.group(2)], int(md.group(1)))
                wersje.append((d, urljoin(r.url, a["href"])))
        obow = [w for w in wersje if w[0] <= dzis]
        if not obow:
            continue
        u = max(obow)[1]
        kat, nazwa = "REF", None
        for wz, k, n in _AR_RODZAJ:
            if re.search(wz, reszta, re.I):
                kat, nazwa = k, n
                break
        if not nazwa:
            nazwa = reszta.split(" - ")[-1].strip() or reszta
        l = lotniska.setdefault(icao, {"icao": icao, "nazwa": "", "miasto": "", "kraj": cfg["kraj"], "karty": []})
        if kod == "0":
            md = re.search(r"Datos del AD\s+(.*)$", reszta)
            l["nazwa"] = md.group(1).strip().title() if md else ""
        l["karty"].append({"n": nazwa, "o": reszta, "c": kat, "r": pasy(reszta), "k": f"AD 2.{kod}", "u": u})
    for l in lotniska.values():
        l["karty"].sort(key=lambda k: (KOLEJNOSC.index(k["c"]), k["k"], k["n"]))
    if limit:
        lotniska = dict(sorted(lotniska.items())[:limit])
    log(f"    lotnisk: {len(lotniska)}, kart: {sum(len(l['karty']) for l in lotniska.values())}")
    if not lotniska:
        raise RuntimeError("AIP Argentyna: 0 kart")
    d0 = airac(dzis)[0]
    return {"cykl": airac(d0)[1], "od": d0.isoformat(), "lotniska": lotniska}


_DK_SKROTY = [(r"\bAPDC\b", "Aircraft Parking/Docking Chart"), (r"\bADC\b", "Aerodrome Chart"),
              (r"\bGMC\b", "Ground Movement Chart"), (r"\bVAC\b", "Visual Approach Chart"),
              (r"\bIAC\b", "Instrument Approach Chart"), (r"\bAOC\b", "Aerodrome Obstacle Chart"),
              (r"\bPATC\b", "Precision Approach Terrain Chart"), (r"\bARC\b", "Area Chart"),
              (r"\bMRVA\b|\bATCSMAC\b", "ATC Surveillance Minimum Altitude Chart")]


def zrodlo_dk(cfg, limit=None):
    """Dania (Naviair AIM): API drzewa plików /umbraco/api/naviairapi/getsearch -> węzły
    {name: 'EK_AD_2_EKCH_ADC_en.pdf', title: '02. EKCH ADC', href: '/media/files/.../...pdf', publishAt}."""
    baza = cfg.get("start", "https://aim.naviair.dk/")
    teraz = dt.datetime.now(dt.timezone.utc).isoformat()
    wezly, skip = [], 0
    while True:
        r = get(urljoin(baza, "/umbraco/api/naviairapi/getsearch"), params={"criterion": cfg.get("szukaj", "EK_AD_"), "skip": skip, "take": 200}, timeout=60)
        js = r.json()
        nowe = js.get("nodes") or []
        wezly += nowe
        skip += len(nowe)
        if not nowe or skip >= int(js.get("total") or 0) or skip > 20000:
            break
    log(f"  węzłów: {len(wezly)} (total {js.get('total')})")
    najnowsze = {}
    for w in wezly:
        m = re.match(r"^EK_AD_([234])_(EK[A-Z]{2})_(.*?)_en\.pdf$", w.get("name") or "", re.I)
        if not m or w.get("isDir") or not w.get("href"):
            continue
        if (w.get("publishAt") or "") > teraz:          # wersja przyszła (AIRAC jeszcze nie obowiązuje)
            continue
        klucz = (m.group(2).upper(), m.group(3).upper())
        if klucz not in najnowsze or (w.get("publishAt") or "") > (najnowsze[klucz].get("publishAt") or ""):
            najnowsze[klucz] = w
    lotniska = {}
    for (icao, typ), w in najnowsze.items():
        if icao[:2] not in cfg["prefiksy"]:
            continue
        opis = re.sub(rf"^\s*\d+\.\s*|\bAD\s*[234]\b|\b{icao}\b", " ", w.get("title") or typ.replace("_", " "))
        opis = _czysc(re.sub(r"\s+", " ", opis)).strip(" -")
        if re.fullmatch(r"(?i)text|tekst", opis):
            opis = "AD 2 Text"
        pelny = opis
        for wz, za in _DK_SKROTY:
            pelny = re.sub(wz, za, pelny)
        kat = kategoria(pelny)
        k = {"n": ladna_nazwa(pelny, kat), "o": w.get("title") or "", "c": kat, "r": pasy(pelny), "k": "", "u": urljoin(baza, w["href"])}
        lotniska.setdefault(icao, {"icao": icao, "nazwa": "", "miasto": "", "kraj": cfg["kraj"], "karty": []})["karty"].append(k)
    for l in lotniska.values():
        l["karty"].sort(key=lambda k: (KOLEJNOSC.index(k["c"]), k["n"]))
    if limit:
        lotniska = dict(sorted(lotniska.items())[:limit])
    log(f"    lotnisk: {len(lotniska)}, kart: {sum(len(l['karty']) for l in lotniska.values())}")
    if not lotniska:
        raise RuntimeError("AIM DK: 0 kart")
    d0 = airac(dt.date.today())[0]
    return {"cykl": airac(d0)[1], "od": d0.isoformat(), "lotniska": lotniska}


_BR_TYP = {"SID": "SID", "STAR": "STAR", "IAC": "APP", "ADC": "GND", "AGMC": "GND", "PDC": "GND", "GMC": "GND"}
_BR_OPIS = {"ADC": "Aerodrome Chart", "AGMC": "Aerodrome Ground Movement Chart", "PDC": "Aircraft Parking/Docking Chart",
            "AOC": "Aerodrome Obstacle Chart", "ARC": "Area Chart", "ATCSMAC": "ATC Surveillance Minimum Altitude Chart",
            "PATC": "Precision Approach Terrain Chart", "VAC": "Visual Approach Chart", "LC": "Landing Chart"}


def zrodlo_br(cfg, limit=None):
    """Brazylia: eAIP odsyła po karty do AISWEB (?i=cartas&codigo=ICAO) – tabela:
    ICAO | typ (ADC/IAC/SID/STAR...) | nazwa | AMDT | data | Ostensivo | link download/?arquivo=..."""
    baza = cfg.get("start", "https://aisweb.decea.mil.br/?i=cartas")
    r = get(baza, timeout=90)
    log("  start ->", r.status_code, len(r.text), "B")
    kody = sorted(set(re.findall(r"""<option[^>]*value=["']?(S[BDINSW][A-Z0-9]{2})["'\s>]""", r.text)))
    kody = set(kody) | set(re.findall(r"<td>\s*(S[BDINSW][A-Z0-9]{2})\s*</td>", r.text))
    if len(kody) < 60:      # lista wyboru niedostępna – lotniska z kodem IATA z bazy OurAirports
        kody |= {i for i, l in lista_lotnisk().items() if l.get("kraj") == "BR" and l.get("iata")}
    kody = sorted(kody)
    log(f"    kodów ICAO do sprawdzenia: {len(kody)}")
    if limit:
        kody = kody[:limit]
    dzis = dt.date.today().isoformat()

    token = (re.search(r'name="busca"\s+value="([^"]+)"', r.text) or re.search(r'value="([^"]+)"\s+name="busca"', r.text))
    token = token.group(1) if token else ""
    log(f"    token formularza: {'jest' if token else 'brak'}")

    def wiersze(html, dozwolone):
        out, byly = [], set()
        for tr in BeautifulSoup(html, "lxml").find_all("tr"):
            tds = tr.find_all("td")
            a = tr.find("a", href=re.compile(r"download/\?arquivo="))
            if len(tds) < 6 or not a:
                continue
            tx = [_czysc(td.get_text(" ", strip=True)) for td in tds]
            icao = tx[1]
            if icao not in dozwolone:
                continue
            typ, nazwa, data = tx[2].upper(), tx[3], tx[5]
            if re.match(r"\d{4}-\d\d-\d\d$", data) and data > dzis:
                continue
            u = a["href"].replace("&amp;", "&")
            if u in byly:
                continue
            byly.add(u)
            opis = _czysc(re.sub(rf"^\s*{icao}\s*", "", nazwa)) or typ
            if opis.upper() == typ and typ in _BR_OPIS:
                opis = _BR_OPIS[typ]
            kat = _BR_TYP.get(typ) or kategoria(f"{typ} {opis}")
            k = {"n": ladna_nazwa(opis, kat), "o": f"{typ} {nazwa}", "c": kat, "r": pasy(opis), "k": tx[4], "u": u}
            if kat in ("SID", "STAR"):
                p_ = z_tekstu(opis)
                if p_:
                    k["p"] = p_
            out.append((icao, k))
        return out

    def paczka(kod_lista):
        dane = {"icaocode": ",".join(kod_lista), "tipo": "0", "carta": "", "pe": "0", "amdt": "0", "uso": "all", "busca": token}
        for proba in range(3):
            try:
                rr = S.post(baza, data=dane, timeout=90)
                if rr.ok:
                    return wiersze(rr.content, set(kod_lista))
            except Exception:  # noqa: BLE001
                time.sleep(2 * (proba + 1))
        return []

    paczki = [kody[i_:i_ + 18] for i_ in range(0, len(kody), 18)]
    lotniska, uzyte = {}, set()
    with ThreadPoolExecutor(4) as ex:
        wyniki = list(ex.map(paczka, paczki))
    wyniki.append(wiersze(r.content, set(kody)))      # tabela ze strony startowej (zapas, gdyby POST nie działał)
    for wyn in wyniki:
            for icao, k in wyn:
                if k["u"] in uzyte:
                    continue
                uzyte.add(k["u"])
                lotniska.setdefault(icao, {"icao": icao, "nazwa": "", "miasto": "", "kraj": cfg["kraj"], "karty": []})["karty"].append(k)
    for l in lotniska.values():
        l["karty"].sort(key=lambda k: (KOLEJNOSC.index(k["c"]), k["n"]))
    log(f"    lotnisk: {len(lotniska)} z {len(kody)}, kart: {sum(len(l['karty']) for l in lotniska.values())}")
    if not lotniska:
        raise RuntimeError("AISWEB BR: 0 kart")
    d0 = airac(dt.date.today())[0]
    return {"cykl": airac(d0)[1], "od": d0.isoformat(), "lotniska": lotniska}


def zrodlo_uz(cfg, limit=None):
    """Uzbekistan: uzaeronavigation.com/ais – drzewo AIP, karta to <a onclick="FileView('/media/file/...pdf')">tytuł</a>,
    ICAO w nazwie pliku (np. 10_utst16_17_18_19.pdf)."""
    r = get(cfg.get("start", "https://uzaeronavigation.com/ais/"), timeout=90)
    log("  start ->", r.status_code, len(r.text), "B")
    if not r.ok:
        raise RuntimeError(f"AIP UZ: {r.status_code}")
    lotniska, byly = {}, set()
    for a in BeautifulSoup(r.content, "lxml").find_all("a", onclick=True):
        m = re.search(r"""FileView\(['"]([^'"]+\.pdf)['"]\)""", a["onclick"])
        if not m:
            continue
        plik = m.group(1)
        mi = re.search(r"(?i)(?<![a-z])(ut[a-z]{2})(?=[_\d])", os.path.basename(plik))
        if not mi:
            continue
        icao = mi.group(1).upper()
        if icao[:2] not in cfg["prefiksy"]:
            continue
        tytul = _czysc(a.get_text(" ", strip=True))
        kod_m = re.match(r"^\(([^)]*)\)\s*", tytul)
        kod = kod_m.group(1) if kod_m else ""
        opis = tytul[kod_m.end():] if kod_m else tytul
        if (icao, opis.upper()) in byly or not opis:
            continue
        byly.add((icao, opis.upper()))
        kat = kategoria(opis)
        l = lotniska.setdefault(icao, {"icao": icao, "nazwa": "", "miasto": "", "kraj": cfg["kraj"], "karty": []})
        l["karty"].append({"n": ladna_nazwa(opis, kat), "o": tytul, "c": kat, "r": pasy(opis), "k": kod, "u": urljoin(r.url, plik)})
    for l in lotniska.values():
        l["karty"].sort(key=lambda k: (KOLEJNOSC.index(k["c"]), k["k"], k["n"]))
    if limit:
        lotniska = dict(sorted(lotniska.items())[:limit])
    log(f"    lotnisk: {len(lotniska)}, kart: {sum(len(l['karty']) for l in lotniska.values())}")
    if not lotniska:
        raise RuntimeError("AIP UZ: 0 kart")
    d0 = airac(dt.date.today())[0]
    return {"cykl": airac(d0)[1], "od": d0.isoformat(), "lotniska": lotniska}


def zrodlo_ec(cfg, limit=None):
    """Ekwador: IFIS3 (ais.aviacioncivil.gob.ec/ifis3) – drzewo AIP; strona lotniska 'AD 2 SEGU' z listą kart
    'AD 2 SEGU 28.4 RNAV SID 4 - RNAV BIVAN 1, USOGI 1 RWY 21' (karta to strona z podglądem)."""
    baza = cfg.get("start", "https://www.ais.aviacioncivil.gob.ec/ifis3/")
    r = get(baza, timeout=60)
    log("  start ->", r.status_code, len(r.text), "B")
    if not r.ok:
        raise RuntimeError(f"IFIS EC: {r.status_code}")
    _, linki = _linki(r.url, r.text)
    rozdz = sorted({(u, m.group(1)) for u, _t in linki for m in [re.search(r"/aip/AD%202%20([A-Z]{4})$", u)] if m})
    if limit:
        rozdz = rozdz[:limit]
    lotniska = {}

    def jedno(arg):
        u, icao = arg
        try:
            rr = get(u, timeout=60)
        except Exception:  # noqa: BLE001
            return icao, None
        if not rr.ok:
            return icao, None
        soup = BeautifulSoup(rr.content, "lxml")
        karty, byly = [], set()
        pozycje = []                                   # (tekst, adres, kod, opis)
        # opisy z drzewa spisu (zawierają nazwy procedur, np. „RNAV SID 4 - RNAV BIVAN 1, USOGI 1 RWY 21”)
        z_drzewa = {}
        for a in soup.find_all("a", href=True):
            m = re.match(rf"^AD\s*2\s+{icao}\s+([\d.]+)_?\s+(.+)$", _czysc(a.get_text(" ", strip=True)))
            if m and re.search(rf"/aip/AD%202%20{icao}%20", a["href"]):
                z_drzewa[m.group(1)] = m.group(2)
        # 1) tabela AD 2.24 „Cartas relativas al aeródromo”: opis | AD 2 SEQM 28.3-1 -> obraz /aip/download/s/...
        bazy = set()
        for tr in soup.find_all("tr"):
            tds = [_czysc(td.get_text(" ", strip=True)) for td in tr.find_all("td")]
            if len(tds) < 2:
                continue
            m = re.match(rf"^AD\s*2\s+{icao}\s+([\d.]+(?:-\d+)?)$", tds[-1])
            if not m:
                continue
            kod = m.group(1)
            opis = re.sub(r"[.…_\s]+$", "", tds[0]).strip()
            if not opis:
                continue
            if kod.split("-")[0] in z_drzewa and not re.match(r"(?i)tabla", opis):
                opis = z_drzewa[kod.split("-")[0]]
            ku = urljoin(rr.url, f"/ifis3/aip/download/s/AD%202%20{icao}%20{kod}?inline=true")
            if ku in byly:
                continue
            byly.add(ku)
            bazy.add(kod.split("-")[0])
            pozycje.append((f"AD 2 {icao} {kod} {opis}", ku, kod, opis))
        # 2) karty w drzewie spisu (strony z podglądem) – tylko te, których nie ma w tabeli
        for a in soup.find_all("a", href=True):
            ku = urljoin(rr.url, a["href"]).split("#")[0]
            if not re.search(rf"/aip/AD%202%20{icao}%20[\d.]+", ku) or ku in byly:
                continue
            byly.add(ku)
            t = _czysc(a.get_text(" ", strip=True))
            m = re.match(rf"^AD\s*2\s+{icao}\s+([\d._]+)\s*(.*)$", t)
            kod, opis = (m.group(1).strip("_"), m.group(2)) if m else ("", t)
            if not opis or kod in bazy:
                continue
            pozycje.append((t, ku, kod, opis))
        for t, ku, kod, opis in pozycje:
            if re.match(r"(?i)tabla\s+de\s+procedimiento", opis):
                opis = re.sub(r"(?i)^tabla\s+de\s+procedimiento\s*-?\s*(ruta\s+de\s+(salida|llegada)\s+)?", "", opis) + " (tabla)"
            opis = re.sub(r"(?i)^carta\s+de\s+(salida|llegada)\s+normalizada\s*-\s*vuelo\s+por\s+instrumentos\s*-\s*(OACI\s*-\s*)?", "", opis)
            kat = kategoria(opis)
            n = ladna_nazwa(opis, kat)
            for wz, k_, n_ in _AR_RODZAJ:            # nazwy hiszpańskie (jak w Argentynie)
                if kat == "REF" and re.search(wz, opis, re.I):
                    kat, n = k_, n_
                    break
            k = {"n": n, "o": t, "c": kat, "r": pasy(opis), "k": kod, "u": ku}
            if "/download/" not in ku:
                k["html"] = 1                      # strona z podglądem (drzewo spisu), nie plik
            if kat in ("SID", "STAR"):
                p = z_tekstu(opis.replace(",", " ")) or [re.sub(r"\s+", "", x) for x in re.findall(r"\b([A-Z]{3,5}\s?\d[A-Z]?)\b", opis)]
                p = [x for x in p if not re.match(r"^(SID|STAR|RNAV|RWY)\d", x)]
                if p:
                    k["p"] = sorted(set(p))
            karty.append(k)
        nazwa = ""
        mt = soup.find(string=re.compile(rf"AD\s*2\s+{icao}\s*-\s*"))
        if mt:
            nazwa = re.sub(rf".*AD\s*2\s+{icao}\s*-\s*", "", str(mt)).strip().title()
        return icao, {"icao": icao, "nazwa": nazwa, "miasto": "", "kraj": cfg["kraj"], "karty": karty}

    with ThreadPoolExecutor(6) as ex:
        for icao, w in ex.map(jedno, rozdz):
            if w and w["karty"]:
                w["karty"].sort(key=lambda k: (KOLEJNOSC.index(k["c"]), _klucz_kodu("x " + k["k"].replace(".", " ")), k["n"]))
                lotniska[icao] = w
    log(f"    lotnisk: {len(lotniska)} z {len(rozdz)}, kart: {sum(len(l['karty']) for l in lotniska.values())}")
    if not lotniska:
        raise RuntimeError("IFIS EC: 0 kart")
    d0 = airac(dt.date.today())[0]
    return {"cykl": airac(d0)[1], "od": d0.isoformat(), "lotniska": lotniska}


def zrodlo_lista_pdf(cfg, limit=None):
    """Strona AIP, która podaje wprost linki do PDF kart, z ICAO i rodzajem karty w nazwie pliku."""
    r = get(cfg["start"])
    log("  start", cfg["start"], "->", r.status_code, len(r.text), "B")
    wzor = re.compile(cfg["wzor"])
    _, linki = _linki(r.url, r.text)
    adresy = sorted({u for u, _t in linki} | {urljoin(r.url, m.group(0)) for m in re.finditer(r"""[^"'<>\s]+\.pdf""", r.text)})
    lotniska = {}
    for u in adresy:
        m = wzor.search(u)
        if not m:
            continue
        icao, kod, nr = m.group("icao"), m.group("kod").upper(), m.group("nr")
        kat, nazwa = KODY_KART.get(kod, ("REF", kod))
        l = lotniska.setdefault(icao, {"icao": icao, "nazwa": "", "miasto": "", "kraj": cfg["kraj"], "karty": []})
        l["karty"].append({"n": f"{nazwa} {nr}" if kat in ("APP", "SID", "STAR") or nr != "1" else nazwa,
                           "c": kat, "r": [], "k": f"{kod} {nr}", "u": u})
    if limit:
        wazne = "LEMD LEBL LEPA GCLP".split()
        lotniska = dict(sorted(lotniska.items(), key=lambda p: (p[0] not in wazne, p[0]))[:limit])
    log(f"    znaleziono {sum(len(l['karty']) for l in lotniska.values())} kart dla {len(lotniska)} lotnisk")
    if not lotniska:
        raise RuntimeError("Brak kart pasujących do wzorca")
    return {"cykl": airac(dt.date.today())[1], "od": airac(dt.date.today())[0].isoformat(), "lotniska": lotniska}


# ---------------------------------------------------------------- procedury SID/STAR z PDF
CACHE = os.path.join(ROOT, "cache", "procedury.json")
MINUT_PDF = 55          # czas na czytanie PDF w jednym przebiegu (po zebraniu list kart ze wszystkich krajów)
START_SKRYPTU = time.time()
MAKS_MINUT_RAZEM = 95   # limit zadania w GitHub Actions to 120 min – zostaw zapas na zapis i publikację
KONIEC_PDF = time.time() + MINUT_PDF * 60


WERSJA_ANALIZY = 15   # zwiększ po zmianie reguł w tytuly.py/procedury.py – karty zostaną przeczytane ponownie
ZAPASOWE = {"GND": "Aerodrome Chart", "APP": "Instrument Approach Chart", "SID": "SID", "STAR": "STAR", "REF": "Reference Chart"}


def smieciowa(n: str) -> bool:
    """Nazwa, której nie da się pokazać użytkownikowi: sam numer, kod pliku, ogólnik."""
    n = (n or "").strip()
    return (len(n) < 4 or bool(re.fullmatch(r"[\d\s\-–.()/]+", n)) or "_" in n or n.lower().endswith(".pdf")
            or bool(re.fullmatch(r"(AD\s*2[\s.\-]*)?[A-Z]{4}[\s\-]*[\d\-. ]*", n.upper()))
            or n.upper() in {"CHART", "ICAO", "MAP", "PDF", "LINK", "CHARTS", "MAPA", "KARTA"})


def dodaj_procedury(lotniska, cache, tylko_procedury=False):
    """Czyta nagłówek każdej karty PDF: tytuł jak w Navigraph (np. 'ILS Z RWY 33'), kategoria, procedury MCDU.
    tylko_procedury=True (FAA): czyta tylko SID/STAR i bierze z nich wyłącznie oznaczenia MCDU."""
    global KONIEC_PDF
    KONIEC_PDF = min(time.time() + MINUT_PDF * 60, START_SKRYPTU + MAKS_MINUT_RAZEM * 60)
    log(f"    czas na PDF: {int((KONIEC_PDF - time.time()) / 60)} min (od startu minęło {int((time.time() - START_SKRYPTU) / 60)} min)")
    faa = lambda k: tylko_procedury or k.get("_faa")  # noqa: E731
    zadania = [k for l in lotniska.values() for k in l["karty"] if (not faa(k) or k["c"] in ("SID", "STAR")) and not k.get("html") and not k.get("staly")]
    faa_url = {k["u"] for k in zadania if faa(k)}

    def aktualne(u):
        w = cache.get(u)
        if u in faa_url and isinstance(w, dict) and "p" in w:
            return True                      # FAA: liczą się tylko oznaczenia MCDU – nie czytaj ponownie
        if not (isinstance(w, dict) and w):
            return False
        if w.get("v") == WERSJA_ANALIZY:
            return True
        # starsze wersje (bez fontTools / dekodowania '/MT'): zostaw udane odczyty, ponów te bez wyniku
        return w.get("v") in (2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14) and bool(w.get("p") if kat_url[u] in ("SID", "STAR") else w.get("t"))
    # kolejność: SID/STAR najpierw, potem nigdy nieczytane, potem odświeżanie; kraje wymieszane losowo
    import random
    los = random.Random(time.time())
    kat_url = {k["u"]: k["c"] for k in zadania}
    smieci_url = {k["u"] for k in zadania if smieciowa(k["n"]) or k["n"] in ZAPASOWE.values()}
    nowe = sorted({k["u"] for k in zadania if not aktualne(k["u"])},
                  key=lambda u: (kat_url[u] not in ("SID", "STAR") and u not in smieci_url,   # nieznane karty mogą być SID/STAR
                                 isinstance(cache.get(u), dict), los.random()))
    log(f"    karty PDF: {len(zadania)}, do przeczytania {len(nowe)}")
    bledy, puste, probka = [], [], []

    def czytaj(u):
        if time.time() > KONIEC_PDF:
            return u, None          # zabrakło czasu – dokończy następny przebieg
        try:
            r = get(u, timeout=90)
            if r.ok and r.content[:3] in (b"\xff\xd8\xff", b"\x89PN"):
                # karta jako obraz (Ekwador: JPG) – OCR i analiza
                tekst = ocr_obrazu(r.content)
                w = analiza(tekst, kat_url[u])
                w["v"] = WERSJA_ANALIZY
                if ((w["c"] or kat_url[u]) in ("SID", "STAR") and not w["p"]) or not w["t"]:
                    w["x"] = re.sub(r"\s+", " ", tekst)[:400]
                return u, w
            if not r.ok or not r.content.startswith(b"%PDF"):
                bledy.append(f"{r.status_code} {r.headers.get('content-type')} {u}")
                return u, None
            tekst = tekst_pdf(r.content, ocr=kat_url[u] in ("SID", "STAR") or u in smieci_url)
            if kat_url[u] in ("SID", "STAR") and not probka:
                probka.append(re.sub(r"\s+", " ", tekst)[:700])
            if len(tekst.strip()) < 20:
                puste.append(u)
            w = analiza(tekst, kat_url[u])
            if (kat_url[u] in ("SID", "STAR") or w["c"] in ("SID", "STAR")) and not w["p"]:
                dalej = tekst_pdf(r.content, stron=8)      # np. Arlanda: strony opisowe, oznaczenia dalej
                if len(dalej) > len(tekst) + 50:
                    w2 = analiza(dalej, kat_url[u])
                    if w2["p"]:
                        w, tekst = w2, dalej
            if (kat_url[u] in ("SID", "STAR") or w["c"] in ("SID", "STAR")) and not w["p"] and len(re.findall(r"[A-Z]{5}", tekst.upper())) >= 3:
                # tekst był, ale bez nazw procedur (np. Norwegia: nazwy tylko w grafice) -> OCR mimo wszystko
                tekst += "\n" + _ocr(r.content)
                w = analiza(tekst, kat_url[u])
            if not w["t"] and (w["c"] or kat_url[u]) not in ("SID", "STAR"):
                # pierwsze strony to często lista zmian (Hiszpania, Portugalia) – karta jest dalej
                dalej = tekst_pdf(r.content, stron=6)
                if len(dalej) > len(tekst) + 50:
                    w2 = analiza(dalej, kat_url[u])
                    if w2["t"]:
                        w, tekst = w2, dalej
            if not w["t"] and u in smieci_url and (w["c"] or kat_url[u]) not in ("SID", "STAR"):
                # nadal bez tytułu: OCR stron 2–3 (karta jako obraz za stroną zmian – Hiszpania, Portugalia)
                for nr in (2, 3):
                    o = _ocr(r.content, nr)
                    if not o.strip():
                        break
                    w2 = analiza(tekst + "\n" + o, kat_url[u])
                    if w2["t"]:
                        w, tekst = w2, tekst + "\n" + o
                        break
            if not w["t"] and "INTENTIONALLY LEFT BLANK" in tekst.upper() and len(re.sub(r"\s+", " ", tekst)) < 400:
                try:
                    from pypdf import PdfReader
                    strony = PdfReader(io.BytesIO(r.content)).pages
                    # Portugalia: 2 strony, obie "INTENTIONALLY LEFT BLANK" (strona przekładkowa)
                    if len(strony) <= 4 and all("BLANK" in (pg.extract_text() or "").upper() for pg in strony):
                        w["pusta"] = True          # strona celowo pusta – nie pokazuj jako karty
                except Exception:  # noqa: BLE001
                    pass
            w["v"] = WERSJA_ANALIZY
            if ((w["c"] or kat_url[u]) in ("SID", "STAR") and not w["p"]) or not w["t"]:
                w["x"] = re.sub(r"\s+", " ", tekst)[:400]     # do diagnozy w logu
            return u, w
        except Exception as e:  # noqa: BLE001
            bledy.append(f"{type(e).__name__}: {str(e)[:80]} {u}")
            return u, None

    t0, przeczytane = time.time(), Counter()
    ostatni_zapis = time.time()
    with ThreadPoolExecutor(16) as ex:
        for u, wynik in ex.map(czytaj, nowe):
            if wynik is not None:
                cache[u] = wynik
                przeczytane[urlparse(u).netloc] += 1
                if time.time() - ostatni_zapis > 600:      # co 10 min zapis postępu – przerwany przebieg nic nie traci
                    ostatni_zapis = time.time()
                    try:
                        os.makedirs(os.path.dirname(CACHE), exist_ok=True)
                        with open(CACHE + ".tmp", "w", encoding="utf-8") as f:
                            json.dump(cache, f, separators=(",", ":"))
                        os.replace(CACHE + ".tmp", CACHE)
                    except Exception as e:  # noqa: BLE001
                        log("    ! zapis postępu:", e)
    from tytuly import STAT
    log(f"    przeczytano {sum(przeczytane.values())}/{len(nowe)} PDF w {(time.time() - t0) / 60:.0f} min "
        f"(OCR: {STAT['ocr']}), wg serwera: {dict(przeczytane.most_common())}")
    if bledy:
        po_hoscie = Counter(urlparse(b.rsplit(" ", 1)[-1]).netloc for b in bledy)
        log(f"    ! nieudane PDF: {len(bledy)} {dict(po_hoscie)}, np. {bledy[:3]}")
    if probka:
        log(f"    próbka tekstu SID/STAR: {probka[0]!r}")
    if puste:
        log(f"    ! PDF bez tekstu: {len(puste)}, np. {puste[:1]}")
    zmienione = 0
    for l in lotniska.values():
        for k in l["karty"]:
            w = cache.get(k["u"])
            if not isinstance(w, dict):
                continue
            if faa(k):
                if w.get("p"):
                    k["p"] = sorted(set(k.get("p", [])) | set(w["p"]))
                continue
            if k["n"].endswith("– Significant Points"):
                continue                     # nazwa ze spisu AIP jest tu pewniejsza niż odczyt karty
            if w.get("c"):
                k["c"] = w["c"]
            if w.get("t"):
                k.setdefault("o", k["n"])
                t = w["t"]
                if k["c"] in ("SID", "STAR") and k.get("r"):   # pas ze spisu AIP jest pewniejszy niż wszystkie pasy z karty
                    t = re.sub(r"RWY [0-9LRC/]+", "RWY " + "/".join(k["r"]), t)
                k["n"] = t
                if k["c"] in ("SID", "STAR") and "RNAV" not in k["n"] and re.search(r"RNAV|RNP|GNSS", k["o"], re.I):
                    k["n"] += " (RNAV)"
                zmienione += 1
            if w.get("p"):
                k["p"] = w["p"]
            if w.get("r") and not k.get("r"):
                k["r"] = w["r"]
        l["karty"] = [k for k in l["karty"] if not (isinstance(cache.get(k["u"]), dict) and cache[k["u"]].get("pusta"))]
        l["karty"].sort(key=lambda k: (KOLEJNOSC.index(k["c"]), _klucz_kodu(k.get("k", "")), k["n"]))
        # ostatnia deska ratunku: nigdy nie pokazuj śmieci jako nazwy
        for k in l["karty"]:
            # SID/STAR bez pasa w tytule (np. UK 'STAR (7-1)') -> nazwa z procedur, jak w Navigraph
            if k["c"] in ("SID", "STAR") and k.get("p") and re.fullmatch(rf"{k['c']}(\s*\(RNAV\))?|\S*_\S*|[\d\s\-–.()/]*", k["n"].strip()):
                k.setdefault("o", k["n"])
                k["n"] = f"{', '.join(k['p'][:6])}{'…' if len(k['p']) > 6 else ''}" + (" (RNAV)" if "RNAV" in k["n"] else "")
            if smieciowa(k["n"]):
                k.setdefault("o", k["n"])
                k["n"] = ZAPASOWE[k["c"]]
        # identyczne nazwy na jednym lotnisku -> dopisz numer karty
        ile = Counter(k["n"] for k in l["karty"])
        for k in l["karty"]:
            if ile[k["n"]] > 1 and k.get("k"):
                nr = re.search(r"\d+(?:[-.]\d+)+[A-Za-z]?$", k["k"].strip())
                k["n"] = f'{k["n"]} ({nr.group(0) if nr else k["k"]})'
    log(f"    tytuły z PDF: {zmienione} kart; przykłady: " +
        " | ".join(k["n"] for l in list(lotniska.values())[:2] for k in l["karty"][:6]))


# ---------------------------------------------------------------- lista lotnisk (OurAirports, public domain)
def _data_w_sciezce(u):
    """Najpóźniejsza data zapisana w ścieżce adresu (2026-11-26, 2026_11_26, 261127) albo None."""
    sc = unquote(urlparse(u).path)
    daty = []
    for m in re.finditer(r"(20\d\d)[-_.](\d\d)[-_.](\d\d)", sc):
        try:
            daty.append(dt.date(int(m.group(1)), int(m.group(2)), int(m.group(3))))
        except ValueError:
            pass
    if not daty:
        for m in re.finditer(r"(?<![\d])(\d\d)(\d\d)(\d\d)(?![\d])", sc):
            try:
                daty.append(dt.date(2000 + int(m.group(1)), int(m.group(2)), int(m.group(3))))
            except ValueError:
                pass
    return max(daty) if daty else None


def usun_duplikaty_wydan(wynik):
    """Ten sam plik karty (nazwa .pdf) z kilku wydań AIP w jednym lotnisku: zostaje wersja z najnowszą
    obowiązującą datą w ścieżce (przyszłe wydania i stare kopie wypadają). Zwraca liczbę usuniętych."""
    dzis, usun = dt.date.today(), 0
    for l in wynik["lotniska"].values():
        grupy = {}
        for k in l["karty"]:
            plik = urlparse(k["u"]).path.rsplit("/", 1)[-1].lower()
            if plik.endswith(".pdf"):
                grupy.setdefault(plik, []).append(k)
        wyrzuc = set()
        for lst in grupy.values():
            if len(lst) < 2:
                continue
            ocena = []
            for k in lst:
                d = _data_w_sciezce(k["u"])
                przyszle = bool(re.search(r"(?i)[_/-](next|future|pending)[_/-]", k["u"]))   # Belgia: eAIP_Next = przyszłe wydanie
                ocena.append(((d is not None and d <= dzis), not przyszle, d or dt.date.min, k["u"]))
            naj = max(ocena)[3]
            wyrzuc |= {k["u"] for k in lst if k["u"] != naj}
        if wyrzuc:
            usun += len(wyrzuc)
            l["karty"] = [k for k in l["karty"] if k["u"] not in wyrzuc]
    return usun


def lista_lotnisk():
    try:
        r = get("https://davidmegginson.github.io/ourairports-data/airports.csv", timeout=120)
        out = {}
        for w in csv.DictReader(io.StringIO(r.text)):
            icao = (w.get("icao_code") or w.get("gps_code") or w.get("ident") or "").strip().upper()
            if not re.fullmatch(r"[A-Z]{4}", icao):
                continue
            if w.get("type") not in ("large_airport", "medium_airport", "small_airport"):
                continue
            out[icao] = {
                "nazwa": w.get("name", ""), "miasto": w.get("municipality", ""),
                "kraj": w.get("iso_country", ""), "iata": (w.get("iata_code") or "").strip(),
                "typ": w.get("type"),
                "lat": float(w.get("latitude_deg") or 0), "lon": float(w.get("longitude_deg") or 0),
            }
        log(f"  OurAirports: {len(out)} lotnisk")
        return out
    except Exception as e:  # noqa: BLE001
        log("  OurAirports niedostępne:", e)
        return {}


# ---------------------------------------------------------------- georeferencja kart (samolot z symulatora na karcie)
CACHE_GEO = os.path.join(ROOT, "cache", "georef.json")
MINUT_GEO = 22


def georef_wiarygodna(g, k, arp):
    """lotnisko (ARP) musi wypaść tam, gdzie powinno: na SID/STAR/APP i planie lotniska – na karcie,
    na karcie płyty postojowej – w pobliżu (do 2 szerokości strony)"""
    if not arp or not arp.get("lat"):
        return True
    s, tx, ty, kk = g
    x, y = s * arp["lon"] * kk + tx, -s * arp["lat"] + ty
    W, H = 842, 842          # rozmiar strony nieznany tutaj – przyjmij większy z A4/A4 poziomo
    if k["c"] in ("SID", "STAR", "APP") or re.search(r"Aerodrome Chart|Ground Movement|Airport Diagram", k["n"]) and "Apron" not in k["n"]:
        return -20 <= x <= W + 20 and -20 <= y <= H + 20
    return -2 * W <= x <= 3 * W and -2 * H <= y <= 3 * H


def dodaj_georef(wszystkie, czesciowy=False, baza=None):
    """Dla kart lotniskowych, SID, STAR i podejść: k["g"] = [s, tx, ty, k] (strona 1, punkty PDF) – patrz scripts/georef.py.
    Pamięć podręczna po adresie; w jednym przebiegu najwyżej MINUT_GEO minut, reszta w kolejnych."""
    from georef import georef
    try:
        cache = json.load(open(CACHE_GEO, encoding="utf-8"))
    except Exception:  # noqa: BLE001
        cache = {}
    karty = [k for l in wszystkie.values() for k in l["karty"]
             if k["c"] in ("GND", "SID", "STAR", "APP") and not k.get("_faa") and not k.get("html") and k["u"].startswith("http")]
    do_zrobienia = list(dict.fromkeys(k["u"] for k in karty if k["u"] not in cache))
    koniec = min(time.time() + MINUT_GEO * 60, START_SKRYPTU + (MAKS_MINUT_RAZEM + MINUT_GEO) * 60)
    log(f"    georeferencja: {len(karty)} kart, w pamięci {len(karty) - len(do_zrobienia)}, do zrobienia {len(do_zrobienia)}")
    import random
    random.shuffle(do_zrobienia)

    def jedna(u):
        if time.time() > koniec:
            return u, None
        try:
            r = get(u, timeout=90)
            if not (r.ok and r.content.startswith(b"%PDF")):
                return u, 0
            return u, georef(r.content) or 0
        except Exception:  # noqa: BLE001
            return u, None
    zrobione = 0
    with ThreadPoolExecutor(4) as ex:
        for u, g in ex.map(jedna, do_zrobienia):
            if g is not None:
                cache[u] = g; zrobione += 1
    aktualne = {k["u"] for l in wszystkie.values() for k in l["karty"]}
    os.makedirs(os.path.dirname(CACHE_GEO), exist_ok=True)
    with open(CACHE_GEO, "w", encoding="utf-8") as f:
        json.dump({u: v for u, v in cache.items() if czesciowy or u in aktualne}, f, separators=(",", ":"))
    ok = odrzucone = 0
    for icao, l in wszystkie.items():
        arp = (baza or {}).get(icao)
        for k in l["karty"]:
            g = cache.get(k["u"])
            if not g or k["c"] not in ("GND", "SID", "STAR", "APP"):
                continue
            if georef_wiarygodna(g, k, arp):
                k["g"] = g; ok += 1
            else:
                odrzucone += 1
    log(f"    georeferencja: odrzucone jako niewiarygodne (lotnisko poza kartą): {odrzucone}")
    log(f"    georeferencja: w tym przebiegu {zrobione}, z pozycją na karcie {ok}/{len(karty)}")


# ---------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--tylko", help="lista id źródeł, np. FAA,PL")
    ap.add_argument("--limit", type=int, help="maks. lotnisk na źródło (test)")
    ap.add_argument("--odswiez-pdf", action="store_true", help="czytaj PDF od nowa (ignoruj pamięć podręczną)")
    ap.add_argument("--bez-pdf", action="store_true", help="nie czytaj PDF (bez nazw procedur)")
    ap.add_argument("--zrodla", default=os.path.join(ROOT, "scripts", "zrodla.json"), help="plik z listą eAIP")
    a = ap.parse_args()

    with open(a.zrodla, encoding="utf-8") as f:
        zrodla = json.load(f)
    tylko = set(a.tylko.split(",")) if a.tylko else None

    os.makedirs(os.path.join(OUT, "apt"), exist_ok=True)
    baza = lista_lotnisk()
    try:
        with open(CACHE, encoding="utf-8") as f:
            cache = json.load(f)
    except Exception:  # noqa: BLE001
        cache = {}
    if a.odswiez_pdf:
        cache = {}
    status, wszystkie = [], {}

    lista = [{"id": "FAA", "nazwa": "FAA d-TPP (USA)", "typ": "faa"}] + zrodla
    lista = [z for z in lista if not tylko or z["id"] in tylko]

    def przetworz(z):
        _watek.bufor = [f"== {z['id']}: {z['nazwa']}"]
        t0 = time.time()
        try:
            if z.get("typ") == "faa":
                wynik = zrodlo_faa(a.limit)
            elif z.get("typ") == "vac_fr":
                wynik = zrodlo_vac_fr(z, a.limit)
            elif z.get("typ") == "ec":
                wynik = zrodlo_ec(z, a.limit)
            elif z.get("typ") == "br":
                wynik = zrodlo_br(z, a.limit)
            elif z.get("typ") == "dk":
                wynik = zrodlo_dk(z, a.limit)
            elif z.get("typ") == "uz":
                wynik = zrodlo_uz(z, a.limit)
            elif z.get("typ") == "ar":
                wynik = zrodlo_ar(z, a.limit)
            elif z.get("typ") == "nz":
                wynik = zrodlo_nz(z, a.limit)
            elif z.get("typ") == "statyczne":
                wynik = zrodlo_statyczne(z, a.limit)
            elif z.get("typ") == "dfs":
                wynik = zrodlo_dfs(z, a.limit)
            elif z.get("typ") == "vfrmanual_cz":
                wynik = zrodlo_vfrmanual_cz(z, a.limit)
            elif z.get("typ") == "lista_pdf":
                wynik = zrodlo_lista_pdf(z, a.limit)
            else:
                wynik = zrodlo_eaip(z, a.limit)
            if z.get("typ") == "faa":
                for l in wynik["lotniska"].values():
                    for k in l["karty"]:
                        k["_faa"] = True
            else:
                nd = usun_duplikaty_wydan(wynik)
                if nd:
                    log(f"    usunięto {nd} kopii kart z innych wydań AIP")
            n_kart = sum(len(l["karty"]) for l in wynik["lotniska"].values())
            log(f"   OK: {len(wynik['lotniska'])} lotnisk, {n_kart} kart, cykl {wynik['cykl']} ({time.time()-t0:.0f}s)")
            st = {"id": z["id"], "nazwa": z["nazwa"], "ok": True, "cykl": wynik["cykl"], "od": wynik["od"],
                  "lotnisk": len(wynik["lotniska"]), "kart": n_kart}
        except Exception as e:  # noqa: BLE001
            log(traceback.format_exc())
            wynik, st = None, {"id": z["id"], "nazwa": z["nazwa"], "ok": False, "blad": str(e)[:300]}
        bufor, _watek.bufor = _watek.bufor, None
        print("\n".join(bufor), flush=True)
        return z, wynik, st

    with ThreadPoolExecutor(10) as ex:      # każde źródło to inny serwer
        for z, wynik, st in ex.map(przetworz, lista):
            status.append(st)
            if wynik:
                for icao, l in wynik["lotniska"].items():
                    l["zrodlo"] = z["nazwa"]
                    l["cykl"] = wynik["cykl"]
                    l["od"] = wynik["od"]
                    if z.get("dolacz") and icao in wszystkie:
                        # np. AIP VFR: karty VFR dołączone do lotniska znanego z AIP IFR
                        znane = {k["u"] for k in wszystkie[icao]["karty"]}
                        wszystkie[icao]["karty"] += [k for k in l["karty"] if k["u"] not in znane]
                        continue
                    wszystkie.setdefault(icao, l)

    if not a.bez_pdf:
        log("== Czytanie PDF (wspólna kolejka, SID/STAR najpierw)")
        dodaj_procedury(wszystkie, cache)
    # SID/STAR bez MCDU, ale z nazwą procedury w tytule ze spisu (Bahrajn: '... - KOBOK 1 ARRIVAL')
    for l in wszystkie.values():
        for k in l["karty"]:
            if k["c"] in ("SID", "STAR") and not k.get("p") and not k.get("_faa"):
                zs = re.findall(r"\b([A-Z]{3,5})\s?(\d[A-Z]?)\s+(?:RNAV\s+)?(?:ARRIVAL|DEPARTURE|TRANSITION)\b", (k.get("o") or "").upper())
                if zs:
                    k["p"] = sorted({(a_[:5 if len(b_) == 1 else 4] if len(a_ + b_) > 6 else a_) + b_ for a_, b_ in zs})
    for z in lista:
        lot = [l for l in wszystkie.values() if l.get("zrodlo") == z["nazwa"]]
        wsz = [(l["icao"], k) for l in lot for k in l["karty"]]
        if not wsz:
            continue
        zapas = [(i, k) for i, k in wsz if re.match(r"^(Reference Chart|Instrument Approach Chart|Aerodrome Chart \(|SID \(|STAR \()", k["n"])]
        ss = [(i, k) for i, k in wsz if k["c"] in ("SID", "STAR")]
        bez = sorted({i for i, k in ss if not k.get("p")})
        z_mcdu = sum(1 for _, k in ss if k.get("p"))
        log(f"== {z['id']}: {len(lot)} lotnisk, {len(wsz)} kart | nazwy ogólne: {len(zapas)} | "
            f"SID/STAR z MCDU: {z_mcdu}/{len(ss)} ({100 * z_mcdu // max(1, len(ss))}%)"
            + (f" | bez MCDU np. {bez[:10]}" if bez else "")
            + (f" | ogólne przeczytane: {sum(1 for _, k in zapas if isinstance(cache.get(k['u']), dict))}/{len(zapas)}, tekst: "
               f"{next((cache[k['u']]['x'] for _, k in zapas if isinstance(cache.get(k['u']), dict) and cache[k['u']].get('x')), '')[:300]!r}" if zapas else "")
            + (f" | tekst karty bez MCDU: {next((cache[k['u']]['x'] for _, k in ss if isinstance(cache.get(k['u']), dict) and cache[k['u']].get('x')), '')[:300]!r}" if bez else "")
            + (f" | przykłady nazw ogólnych: {[(i, k['n'], k.get('o', '')[:35]) for i, k in zapas[:4]]}" if zapas else ""))
        # duplikaty: ten sam plik karty (nazwa pliku) kilka razy w jednym lotnisku = kilka wydań AIP naraz
        _pl = lambda u: (urlparse(u).path.rsplit("/", 1)[-1] if urlparse(u).path.lower().endswith(".pdf") else u)
        pliki = Counter((i, _pl(k["u"])) for i, k in wsz)
        dup = len(wsz) - len(pliki)
        if dup > max(3, len(wsz) // 20):
            przyk = [k["u"] for i, k in wsz if pliki[(i, _pl(k["u"]))] > 1][:2]
            log(f"   ! {z['id']}: {dup} powtórzonych plików kart (kilka wydań AIP?) np. {przyk}")

    # pamięć podręczna procedur: tylko adresy z bieżącej bazy (stare cykle wypadają)
    aktualne = {k["u"] for l in wszystkie.values() for k in l["karty"]}
    os.makedirs(os.path.dirname(CACHE), exist_ok=True)
    czesciowy = bool(a.tylko or a.limit)      # test na części źródeł nie może skasować pamięci reszty
    with open(CACHE, "w", encoding="utf-8") as f:
        json.dump({u: v for u, v in cache.items() if czesciowy or u in aktualne}, f, separators=(",", ":"))

    dodaj_georef(wszystkie, czesciowy, baza)
    for l in wszystkie.values():
        for k in l["karty"]:
            k.pop("_faa", None)

    # zapis kart
    kraje_app = {}
    for icao, l in wszystkie.items():
        b = baza.get(icao, {})
        l["nazwa"] = b.get("nazwa") or l.get("nazwa") or icao
        l["miasto"] = b.get("miasto") or l.get("miasto", "")
        l["kraj"] = b.get("kraj") or l.get("kraj", "")
        l["iata"] = b.get("iata", "")
        tresc = json.dumps(l, ensure_ascii=False, separators=(",", ":"))
        with open(os.path.join(OUT, "apt", f"{icao}.json"), "w", encoding="utf-8") as f:
            f.write(tresc)
        kraje_app.setdefault(l["kraj"] or "XX", {})[icao] = (hashlib.sha1(tresc.encode()).hexdigest()[:12], len(l["karty"]), l.get("cykl", ""))

    # paczki krajów dla aplikacji (offline): kraje.json – podsumowanie i wersja, kraje/XX.json – {ICAO: skrót zawartości}
    os.makedirs(os.path.join(OUT, "kraje"), exist_ok=True)
    podsum = {}
    for kod, lot in sorted(kraje_app.items()):
        skroty = {i: v[0] for i, v in sorted(lot.items())}
        with open(os.path.join(OUT, "kraje", f"{kod}.json"), "w", encoding="utf-8") as f:
            json.dump(skroty, f, separators=(",", ":"))
        cykle = Counter(v[2] for v in lot.values() if v[2])
        podsum[kod] = {"wersja": hashlib.sha1(json.dumps(skroty).encode()).hexdigest()[:12], "lotnisk": len(lot),
                       "kart": sum(v[1] for v in lot.values()), "cykl": cykle.most_common(1)[0][0] if cykle else ""}
    with open(os.path.join(OUT, "kraje.json"), "w", encoding="utf-8") as f:
        json.dump({"zbudowano": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
                   "airac": airac(dt.date.today())[1], "kraje": podsum}, f, ensure_ascii=False, separators=(",", ":"))

    # lista do wyszukiwarki: [icao, iata, nazwa, miasto, kraj, liczba_kart]
    wiersze = []
    for icao in sorted(set(baza) | set(wszystkie)):
        b = baza.get(icao, {})
        l = wszystkie.get(icao)
        if not l and b.get("typ") == "small_airport":
            continue
        wiersze.append([icao, b.get("iata", ""), (l or b).get("nazwa", ""), (l or b).get("miasto", ""),
                        (l or b).get("kraj", ""), len(l["karty"]) if l else 0])
    with open(os.path.join(OUT, "airports.json"), "w", encoding="utf-8") as f:
        json.dump(wiersze, f, ensure_ascii=False, separators=(",", ":"))
    with open(os.path.join(OUT, "status.json"), "w", encoding="utf-8") as f:
        json.dump({"zbudowano": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
                   "airac": airac(dt.date.today())[1], "zrodla": status}, f, ensure_ascii=False, indent=1)
    log(f"Zapisano {len(wszystkie)} lotnisk z kartami, {len(wiersze)} w wyszukiwarce.")
    if not wszystkie:
        sys.exit(1)


if __name__ == "__main__":
    main()
