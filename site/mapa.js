"use strict";
// Mapa VFR: podkład terenu, lotniska, aktywne sektory VATSIM/IVAO, METAR i ATIS po kliknięciu lotniska.
(() => {
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const LS = {
    get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
    set: (k, v) => localStorage.setItem(k, JSON.stringify(v)),
  };
  const Z = window.KARTY_ZRODLO || {};
  const dane = Z.dane || ((u) => u);
  const siec = Z.siec || ((u) => u);
  const wApce = !!window.__TAURI__ || !!window.KARTY_LAN;

  const PODKLADY = {
    icao: { n: "ICAO VFR", gl: "styl-icao.json", o: { maxZoom: 15,
      attribution: '© <a href="https://openfreemap.org">OpenFreeMap</a> © <a href="https://www.openmaptiles.org/">OpenMapTiles</a> dane © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>, teren: Mapzen Terrain Tiles' } },
    teren: { n: "Teren (VFR)", u: "https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png", o: { maxZoom: 17, subdomains: "abc",
      attribution: 'Mapa: © <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA), dane © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' } },
    osm: { n: "Mapa drogowa", u: "https://tile.openstreetmap.org/{z}/{x}/{y}.png", o: { maxZoom: 19,
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' } },
    noc: { n: "Tryb ciemny", gl: "styl-ciemny.json", o: { maxZoom: 15,
      attribution: '© <a href="https://openfreemap.org">OpenFreeMap</a> © <a href="https://www.openmaptiles.org/">OpenMapTiles</a> dane © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' } },
    ciemna: { n: "Ciemna", u: "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png", o: { maxZoom: 19, subdomains: "abcd",
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> © <a href="https://carto.com/attributions">CARTO</a>' } },
  };
  const KOLOR = { CTR: "#1767e6", FSS: "#6a4cf0", APP: "#f07c0c", DEP: "#f07c0c", TWR: "#ff5c5c", GND: "#8fd16a", DEL: "#3dd6d0", ATIS: "#ffd166" };
  const LITERA = { DEL: "D", GND: "G", TWR: "T", ATIS: "i" };
  const KOLEJ_ST = ["ATIS", "DEL", "GND", "TWR", "APP", "DEP", "CTR", "FSS"];

  let wPlyta = null, trybCiemny = false;
  let mapa = null, podklad = null, wLotniska, wSektory, wStacje, wVfr;
  let VFR_IDX = null; const VFR_KAFLE = new Map();
  const GRUPY_P = { ctr: [4, 36, 13, 14, 23, 24, 20], tma: [7, 26], rpd: [1, 2, 3, 17, 18], tra: [8, 9], tmz: [5, 6] };
  const grupaP = (t) => Object.keys(GRUPY_P).find((g) => GRUPY_P[g].includes(t)) || "inne";
  const warstwyVfr = Object.assign({ a: true, p: true, n: true, l: true, s: true, t: true, ctr: true, tma: true, rpd: true, tra: true, tmz: true, inne: true },
    LS.get("mapa-warstwy", {}));
  let LOT = null, IDX = null, SEK = null;
  let widoczna = false, czekaIcao = null;
  let piloci = [];
  const ruchSieci = Object.assign({ VATSIM: true, IVAO: false }, LS.get("ruch-sieci", {}));
  let stacje = [], siecWybor = LS.get("mapa-siec", "VATSIM"), czas = null, licznik = null, wybrane = null;

  async function json(u) { const r = await fetch(u, { cache: "no-cache" }); if (!r.ok) throw new Error(r.status); return r.json(); }
  async function tekst(u) { const r = await fetch(u, { cache: "no-cache" }); if (!r.ok) throw new Error(r.status); return r.text(); }

  // ------------------------------------------------------------ budowa widoku
  function zbuduj() {
    if (mapa) return false;
    // bez animacji zoomu: animacja skaluje obraz mapy (z napisami) i przy szybkim kręceniu kółkiem napisy zostawały pomniejszone/powiększone
    mapa = L.map("mapa", { zoomControl: true, worldCopyJump: true, preferCanvas: true, zoomAnimation: false, markerZoomAnimation: false, fadeAnimation: false,
      wheelPxPerZoomLevel: 90 }).setView(LS.get("mapa-widok", [52, 19, 6]).slice(0, 2), LS.get("mapa-widok", [52, 19, 6])[2]);
    window.__mapaLeaflet = mapa;
    ustawPodklad(LS.get("mapa-podklad", "icao"));
    wPlyta = L.layerGroup().addTo(mapa);
    wVfr = L.layerGroup().addTo(mapa);
    wSektory = L.layerGroup().addTo(mapa);
    wLotniska = L.layerGroup().addTo(mapa);
    wStacje = L.layerGroup().addTo(mapa);
    mapa.createPane("etykiety").style.zIndex = 660;
    let tPrzes = null;
    mapa.on("moveend", () => {
      clearTimeout(tPrzes);
      tPrzes = setTimeout(() => {
        const c = mapa.getCenter(); LS.set("mapa-widok", [+c.lat.toFixed(3), +c.lng.toFixed(3), mapa.getZoom()]);
        rysujLotniska(); rysujVfr(); rysujPlyty();
      }, 80);
    });
    const odswiezPola = () => document.querySelectorAll("#mapa-warstwy-panel input[data-w]").forEach((el) => {
      el.checked = !!warstwyVfr[el.dataset.w]; if (GRUPY_P[el.dataset.w] || el.dataset.w === "inne") el.disabled = !warstwyVfr.a;
    });
    odswiezPola();
    $("#mapa-warstwy-panel").addEventListener("change", (e) => {
      const w = e.target.dataset.w; if (!w) return;
      warstwyVfr[w] = e.target.checked; LS.set("mapa-warstwy", warstwyVfr); odswiezPola();
      if (w === "l") rysujLotniska(); else if (w === "s") rysujSiec(); else if (w === "t") rysujRuch(); else rysujVfr();
    });
    $("#mapa-warstwy-btn").onclick = (e) => { e.stopPropagation(); $("#mapa-warstwy-panel").hidden = !$("#mapa-warstwy-panel").hidden; };
    document.addEventListener("click", (e) => { if (!e.target.closest("#mapa-warstwy-panel, #mapa-warstwy-btn")) $("#mapa-warstwy-panel").hidden = true; });
    json(dane("data/mapa/vfr/indeks.json")).then((d) => { VFR_IDX = new Set(d.kafle); rysujVfr(); })
      .catch(() => { VFR_IDX = new Set(); $("#mapa-vfr-info").textContent = "warstwa VFR jeszcze niedostępna"; });
    setTimeout(rysujPlyty, 0);
    const ruchBox = document.createElement("div");
    ruchBox.className = "ruch-przyciski";
    ruchBox.innerHTML = `<button class="btn ruch-btn" data-siec="VATSIM" title="Samoloty z VATSIM na mapie">✈ VATSIM</button>
      <button class="btn ruch-btn" data-siec="IVAO" title="Samoloty z IVAO na mapie">✈ IVAO</button>`;
    document.querySelector(".mapa-warstwy").before(ruchBox);
    const odswiezPrzyciski = () => ruchBox.querySelectorAll("[data-siec]").forEach((b) => b.classList.toggle("wl", !!ruchSieci[b.dataset.siec]));
    odswiezPrzyciski();
    ruchBox.onclick = (e) => {
      const b = e.target.closest("[data-siec]"); if (!b) return;
      ruchSieci[b.dataset.siec] = !ruchSieci[b.dataset.siec]; LS.set("ruch-sieci", ruchSieci); odswiezPrzyciski(); odswiezSiec();
    };
    $("#mapa-siec").value = siecWybor;
    $("#mapa-podklad").value = LS.get("mapa-podklad", "icao");
    $("#mapa-siec").onchange = (e) => { siecWybor = e.target.value; LS.set("mapa-siec", siecWybor); odswiezSiec(); };
    $("#mapa-podklad").onchange = (e) => { ustawPodklad(e.target.value); LS.set("mapa-podklad", e.target.value); rysujPlyty(); };
    $("#mapa-zamknij").onclick = () => { $("#mapa-panel").hidden = true; wybrane = null; };
    $("#mapa-szukaj").addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      const q = e.target.value.trim().toUpperCase(); const a = IDX && IDX.get(q);
      if (a) { mapa.setView([a[1], a[2]], Math.max(mapa.getZoom(), 10)); pokazLotnisko(q); e.target.value = ""; }
      else e.target.classList.add("zle");
    });
    $("#mapa-szukaj").addEventListener("input", (e) => e.target.classList.remove("zle"));
    Promise.all([
      json(dane("data/mapa/lotniska.json")).then((d) => { LOT = d; IDX = new Map(d.map((a) => [a[0], a])); rysujLotniska(); rysujPlyty();
        if (czekaIcao && IDX.get(czekaIcao)) { const a = IDX.get(czekaIcao); mapa.setView([a[1], a[2]], 12); pokazLotnisko(czekaIcao); } czekaIcao = null; }),
      json(dane("data/mapa/sektory.json")).then((d) => { SEK = d; }),
    ]).catch((e) => status("Nie udało się wczytać danych mapy (" + e.message + ")", true)).finally(() => odswiezSiec());
  }
  function ustawPodklad(k) {
    const p = PODKLADY[k] || PODKLADY.icao;
    if (podklad) mapa.removeLayer(podklad);
    if (p.gl && window.maplibregl && L.maplibreGL) {
      // w aplikacji kafelki idą przez pamięć na dysku (mapa offline)
      const przez = Z.kafel ? { transformRequest: (u) => (/tiles\.openfreemap\.org|elevation-tiles-prod/.test(u) ? { url: Z.kafel(u) } : { url: u }) } : {};
      podklad = L.maplibreGL({ style: p.gl, attribution: p.o.attribution, interactive: false, ...przez }).addTo(mapa);
    } else podklad = L.tileLayer(p.gl ? PODKLADY.teren.u : p.u, p.gl ? PODKLADY.teren.o : p.o).addTo(mapa);
    document.getElementById("mapa").classList.toggle("ciemna", k === "ciemna");
    // tryb ciemny: tylko obrysy państw, lotniska i trasa – warstwy VFR chowamy (ustawienia warstw zostają)
    trybCiemny = k === "noc";
    document.getElementById("mapa").classList.toggle("tryb-ciemny", trybCiemny);
    if (wVfr) rysujVfr();
    window.dispatchEvent(new Event("mapa-podklad"));
  }
  function status(t, blad) { const s = $("#mapa-status"); s.textContent = t; s.classList.toggle("zle", !!blad); }

  // ------------------------------------------------------------ wydajność: na mapie zostają warstwy, które już są – dodajemy/usuwamy tylko różnice
  function synchronizuj(grupa, obecne, chciane) {
    for (const [k, l] of obecne) if (!chciane.has(k)) { grupa.removeLayer(l); obecne.delete(k); }
    for (const [k, f] of chciane) if (!obecne.has(k)) { const l = f(); obecne.set(k, l); grupa.addLayer(l); }
  }
  const NA_MAPIE_LOT = new Map(), NA_MAPIE_VFR = new Map();

  // ------------------------------------------------------------ lotniska
  function rysujLotniska() {
    if (!LOT || !mapa) return;
    if (!warstwyVfr.l) { synchronizuj(wLotniska, NA_MAPIE_LOT, new Map()); return; }
    const z = mapa.getZoom(), b = mapa.getBounds().pad(0.1);
    const maxTyp = z >= 10 ? 3 : z >= 8 ? 2 : z >= 6 ? 1 : 0;
    const widoczne = [];
    for (const a of LOT) {
      if (a[3] > maxTyp) continue;
      if (!b.contains([a[1], a[2]])) continue;
      widoczne.push(a);
      if (widoczne.length > 2500) break;
    }
    const etykiety = widoczne.length <= 180;
    const chciane = new Map();
    for (const a of widoczne) chciane.set(a[0] + (etykiety ? "|e" : ""), () => {
      const m = L.circleMarker([a[1], a[2]], {
        radius: [7, 5.5, 4, 3][a[3]], weight: 2, bubblingMouseEvents: false, color: a[4] ? "#1f6fd1" : "#6b7785", fillColor: a[4] ? "#3d9bff" : "#c8d0d8", fillOpacity: 0.9,
      });
      m.on("click", () => (window.Trasa && window.Trasa.aktywny() ? window.Trasa.dodaj(a[1], a[2]) : pokazLotnisko(a[0])));
      // na mapie tylko kod ICAO; pełna nazwa w dymku po najechaniu, gdy etykiet nie ma
      if (etykiety) m.bindTooltip(esc(a[0]), { permanent: true, direction: "right", className: "mapa-etykieta", offset: [6, 0] });
      else m.bindTooltip(`<b>${esc(a[0])}</b> ${esc(a[5])}${a[4] ? ` · ${a[4]} kart` : ""}`, { direction: "top" });
      return m;
    });
    synchronizuj(wLotniska, NA_MAPIE_LOT, chciane);
  }


  // ------------------------------------------------------------ warstwa VFR (OpenAIP): przestrzenie, punkty VFR, pomoce
  const TYP_P = { 1: "R", 2: "D", 3: "P", 4: "CTR", 5: "TMZ", 6: "RMZ", 7: "TMA", 8: "TRA", 9: "TSA", 13: "ATZ", 14: "MATZ", 17: "Alert", 18: "Warning",
    20: "HTZ", 21: "Szybowce", 23: "TIZ", 24: "TIA", 26: "CTA", 28: "Sport/rekreacja", 29: "Ograniczenie niskich lotów", 31: "TFR", 33: "FIS", 36: "MCTR" };
  const KLASA = { 0: "A", 1: "B", 2: "C", 3: "D", 4: "E", 5: "F", 6: "G" };
  const POMOC = { 0: "DME", 1: "TACAN", 2: "NDB", 3: "VOR", 4: "VOR-DME", 5: "VORTAC", 6: "DVOR", 7: "DVOR-DME", 8: "DVORTAC" };
  function stylP(t) {
    if (t === 4 || t === 36) return { color: "#d9363e", weight: 2, dashArray: "8 5", fillOpacity: 0.07 };
    if (t === 7 || t === 26) return { color: "#2a6fd6", weight: 1.6, fillOpacity: 0.025 };
    if ([13, 14, 23, 24, 20].includes(t)) return { color: "#b03ab0", weight: 1.6, dashArray: "5 4", fillOpacity: 0.05 };
    if (t === 3) return { color: "#c00000", weight: 2.4, fillOpacity: 0.14 };
    if (t === 1) return { color: "#e03030", weight: 1.8, fillOpacity: 0.1 };
    if (t === 2 || t === 17 || t === 18) return { color: "#e07b00", weight: 1.6, fillOpacity: 0.08 };
    if (t === 8 || t === 9) return { color: "#7a4bd1", weight: 1.6, dashArray: "6 4", fillOpacity: 0.06 };
    if (t === 5 || t === 6) return { color: "#555", weight: 1.4, dashArray: "3 4", fillOpacity: 0.03 };
    if (t === 21 || t === 28) return { color: "#2e9e4f", weight: 1.2, dashArray: "4 4", fillOpacity: 0.04 };
    return { color: "#888", weight: 1, fillOpacity: 0.02 };
  }
  const POMIN_P = new Set([0, 10, 11, 12, 15, 16, 22, 25, 27, 30, 32, 34, 35]);
  async function kafel(k) {
    if (!VFR_KAFLE.has(k)) VFR_KAFLE.set(k, json(dane(`data/mapa/vfr/${k}.json`)).catch(() => ({ a: [], p: [], n: [] })));
    return VFR_KAFLE.get(k);
  }
  let vfrNr = 0;
  // upraszczanie wielokąta: pomija punkty bliżej niż tol (stopnie) od poprzedniego zachowanego
  function uprosc(poly, tol) {
    const t2 = tol * tol;
    return poly.map((czesc) => czesc.map((ring) => {
      if (ring.length < 8) return ring;
      const out = [ring[0]];
      for (let i = 1; i < ring.length - 1; i++) {
        const o = out[out.length - 1], q = ring[i];
        if ((q[0] - o[0]) ** 2 + (q[1] - o[1]) ** 2 >= t2) out.push(q);
      }
      out.push(ring[ring.length - 1]);
      return out.length >= 4 ? out : ring;
    }));
  }
  async function rysujVfr() {
    if (!mapa || !VFR_IDX) return;
    const nr = ++vfrNr, z = mapa.getZoom(), b = mapa.getBounds();
    const info = $("#mapa-vfr-info");
    if (z < 6 || trybCiemny || !(warstwyVfr.a || warstwyVfr.p || warstwyVfr.n)) {
      synchronizuj(wVfr, NA_MAPIE_VFR, new Map()); info.textContent = z < 6 && !trybCiemny && VFR_IDX.size ? "przybliż, by zobaczyć warstwę VFR" : ""; return;
    }
    const klucze = [];
    for (let la = Math.floor((b.getSouth() + 90) / 10) * 10 - 90; la <= b.getNorth(); la += 10)
      for (let lo = Math.floor((b.getWest() + 180) / 10) * 10 - 180; lo <= b.getEast(); lo += 10)
        if (VFR_IDX.has(`${la}_${lo}`)) klucze.push(`${la}_${lo}`);
    const dane_ = await Promise.all(klucze.map(kafel));
    if (nr !== vfrNr) return;
    info.textContent = "";
    const bp = b.pad(0.2), chciane = new Map();
    const etykiety = z >= 9;
    for (const d of dane_) {
      if (warstwyVfr.a) for (const a of d.a) {
        if (chciane.has("a" + a.i) || POMIN_P.has(a.t) || !warstwyVfr[grupaP(a.t)]) continue;
        if (!a.bb) a.bb = L.latLngBounds(a.x.flat(2));          // granice liczone raz na strefę
        if (!bp.intersects(a.bb)) continue;
        // przy oddaleniu uproszczony kształt (mniej punktów = płynniejsze przesuwanie i zoom)
        const tol = z <= 6 ? 0.02 : z <= 7 ? 0.01 : z <= 8 ? 0.004 : 0;
        const geo = tol ? (a["u" + tol] || (a["u" + tol] = uprosc(a.x, tol))) : a.x;
        chciane.set("a" + a.i + "|" + tol, () => L.polygon(geo, { ...stylP(a.t), interactive: true, smoothFactor: 1.5 })
          .bindPopup(`<b>${esc(a.n)}</b><br>${esc(TYP_P[a.t] || "")}${KLASA[a.k] ? " · klasa " + KLASA[a.k] : ""}<br>${esc(a.d || "?")} – ${esc(a.g || "?")}`));
      }
      if (warstwyVfr.p && z >= 8) for (const p of d.p) {
        if (!bp.contains([p[1], p[2]])) continue;
        chciane.set(`p${p[0]}${p[1]}${p[2]}${etykiety ? "e" : ""}`, () => {
          const ik = `<svg width="14" height="12" viewBox="0 0 14 12"><polygon points="7,1 13,11 1,11" fill="${p[3] ? "#1c5fb8" : "#fff"}" stroke="#1c5fb8" stroke-width="1.8"/></svg>`;
          return L.marker([p[1], p[2]], { icon: L.divIcon({ className: "mapa-vrp", html: ik + (etykiety ? `<span>${esc(p[0])}</span>` : ""), iconSize: null, iconAnchor: [7, 6] }) })
            .bindPopup(`<b>${esc(p[0])}</b><br>Punkt VFR ${p[3] ? "obowiązkowy" : "na żądanie"}`);
        });
      }
      if (warstwyVfr.n && z >= 7) for (const n of d.n) {
        if (!bp.contains([n[4], n[5]])) continue;
        chciane.set(`n${n[0]}${n[4]}${n[5]}${etykiety ? "e" : ""}`, () => {
          const html = `<span class="mapa-navaid ${n[2] === 2 ? "ndb" : ""}">${esc(n[0])}${etykiety && n[3] ? ` <small>${esc(n[3])}</small>` : ""}</span>`;
          return L.marker([n[4], n[5]], { icon: L.divIcon({ className: "", html, iconSize: null, iconAnchor: [12, 8] }) })
            .bindPopup(`<b>${esc(n[0])}</b> ${esc(n[1])}<br>${esc(POMOC[n[2]] || "")} ${esc(n[3])}`);
        });
      }
    }
    synchronizuj(wVfr, NA_MAPIE_VFR, chciane);
  }


  // ------------------------------------------------------------ szczegóły lotniska z OpenStreetMap (od przybliżenia 14):
  // płyty, budynki terminali, pasy z oznaczeniami, drogi kołowania z nazwami, stanowiska postojowe, bramki, linie oczekiwania
  // Overpass pozwala na ~2 zapytania naraz z jednego adresu – pobieramy po jednym lotnisku, po kolei, z ponowieniem i serwerem zapasowym
  const PLYTY = new Map();   // ICAO -> Promise<elements>
  const SERWERY = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"];
  function zapytanie(s, w, n, e) {
    const b = `(${s},${w},${n},${e})`;
    return "[out:json][timeout:40];(" +
      `way["aeroway"~"^(runway|taxiway|taxilane|apron|terminal|parking_position|stand)$"]${b};` +
      `node["aeroway"~"^(parking_position|gate|holding_position|stand)$"]${b};` +
      `way["aeroway"="holding_position"]${b};` +
      ");out geom;";
  }
  let kolejka = Promise.resolve();
  const czekaj = (ms) => new Promise((r) => setTimeout(r, ms));
  function lotniskoOsm(a) {
    if (!PLYTY.has(a[0])) {
      const dLa = a[3] === 0 ? 0.045 : 0.03, dLo = dLa / Math.max(0.3, Math.cos(a[1] * Math.PI / 180));
      const q = encodeURIComponent(zapytanie((a[1] - dLa).toFixed(4), (a[2] - dLo).toFixed(4), (a[1] + dLa).toFixed(4), (a[2] + dLo).toFixed(4)));
      const zad = kolejka.then(async () => {
        for (let proba = 0; proba < 4; proba++) {
          try {
            const r = await fetch(siec(`${SERWERY[proba % 2]}?data=${q}`), { cache: "no-store" });
            if (r.ok) {
              const d = await r.json();
              if (!(d.remark && /error|timed out|timeout/i.test(d.remark))) return d.elements || [];
            }
          } catch { /* ponów */ }
          await czekaj(1500 * (proba + 1));
        }
        throw new Error("Overpass niedostępny");
      });
      kolejka = zad.catch(() => {});
      PLYTY.set(a[0], zad.catch(() => { PLYTY.delete(a[0]); return null; }));
    }
    return PLYTY.get(a[0]);
  }
  const etyk = (ll, tekst, klasa) => L.marker(ll, { interactive: false, pane: "etykiety",
    icon: L.divIcon({ className: "plyta-et " + klasa, html: `<span>${esc(tekst)}</span>`, iconSize: null }) });
  let plytaNr = 0, plytaKlucz = "";
  // stanowiska przygotowane na serwerze (kafle 1°) – bez pytania Overpass na żywo, działają też offline
  let ST_IDX = null; const ST_KAFLE = new Map();
  const stIdx = () => ST_IDX || (ST_IDX = json(dane("data/mapa/stanowiska/indeks.json")).catch(() => null));
  const stKafel = (k) => ST_KAFLE.get(k) || ST_KAFLE.set(k, json(dane(`data/mapa/stanowiska/${k}.json`)).catch(() => ({ s: [], h: [], r: [] }))).get(k);
  async function rysujZKafli(nr, z, b) {
    const idx = await stIdx();
    if (!idx) return false;
    const c = mapa.getCenter();
    if (!idx.obszary.some(([s0, s1, w0, w1]) => c.lat >= s0 && c.lat < s1 && c.lng >= w0 && c.lng < w1)) return false;
    const zb = new Set(idx.kafle), klucze = [];
    for (let la = Math.floor(b.getSouth()); la <= Math.floor(b.getNorth()); la++)
      for (let lo = Math.floor(b.getWest()); lo <= Math.floor(b.getEast()); lo++) if (zb.has(`${la}_${lo}`)) klucze.push(`${la}_${lo}`);
    const klucz = klucze.join(",") + "|" + z;
    const dane_ = await Promise.all(klucze.map(stKafel));
    if (nr !== plytaNr) return true;
    if (klucz === plytaKlucz) return true;
    plytaKlucz = klucz;
    wPlyta.clearLayers();
    const bp = b.pad(0.3), zajete = [];
    const wolne = (ll) => { const p = mapa.latLngToContainerPoint(ll); if (zajete.some((q) => Math.abs(q.x - p.x) < 24 && Math.abs(q.y - p.y) < 14)) return false; zajete.push(p); return true; };
    const etykiety = [];
    for (const d of dane_) {
      for (const [ref, la, lo] of d.r) if (bp.contains([la, lo])) etykiety.push(etyk([la, lo], ref, "pas"));
      for (const [ref, la, lo] of d.h) {
        if (!bp.contains([la, lo])) continue;
        L.circleMarker([la, lo], { radius: 3, color: "#e02020", weight: 2, fillOpacity: 1, interactive: false }).addTo(wPlyta);
        if (ref && z >= 16) etykiety.push(etyk([la, lo], ref, "hp"));
      }
      for (const [ref, la, lo] of d.s) {
        if (!bp.contains([la, lo])) continue;
        if (z >= 15 && ref && wolne([la, lo])) etykiety.push(etyk([la, lo], ref, "st"));
        else L.circleMarker([la, lo], { radius: z >= 15 ? 2.5 : 2, color: "#b0007f", weight: 1.2, fillColor: "#ff4fc4", fillOpacity: 0.95, interactive: false }).addTo(wPlyta);
      }
    }
    for (const m of etykiety.slice(0, 800)) m.addTo(wPlyta);
    $("#mapa-st-info").textContent = "";
    return true;
  }

  async function rysujPlyty() {
    if (!mapa) return;
    const nr = ++plytaNr, z = mapa.getZoom();
    if (z < 13 || warstwyVfr.l === false) { wPlyta.clearLayers(); plytaKlucz = ""; return; }
    const b = mapa.getBounds();
    if (z >= 13 && warstwyVfr.l !== false && await rysujZKafli(nr, z, b)) return;
    if (nr !== plytaNr) return;
    if (!LOT) return;
    // lotniska w widoku (najbliższe środkowi, najwyżej 3)
    const c = mapa.getCenter();
    // lotniska w promieniu ~6 km od środka widoku albo w widoku (przy dużym przybliżeniu ARP bywa poza ekranem)
    const kos = Math.cos(c.lat * Math.PI / 180);
    const odl = (a) => ((a[1] - c.lat) * 111) ** 2 + ((a[2] - c.lng) * 111 * kos) ** 2;
    const wid = LOT.filter((a) => a[3] <= 2 && (odl(a) < 36 || b.contains([a[1], a[2]])))
      .sort((x, y) => odl(x) - odl(y)).slice(0, 3);
    if (!wid.length) { wPlyta.clearLayers(); plytaKlucz = ""; return; }
    const info = $("#mapa-st-info");
    const brakuje = wid.filter((a) => !PLYTY.has(a[0]));
    if (brakuje.length) info.textContent = `Wczytywanie stanowisk ${brakuje.map((a) => a[0]).join(", ")}…`;
    const listy = await Promise.all(wid.map(lotniskoOsm));
    if (nr !== plytaNr) return;
    info.textContent = listy.some((x) => x === null) ? "Nie udało się pobrać stanowisk (serwer OpenStreetMap zajęty) – spróbuj za chwilę" : "";
    // te same lotniska, to samo przybliżenie i podkład – nic do przerysowania (płynne przesuwanie)
    const klucz = wid.map((a) => a[0] + (PLYTY.get(a[0]) ? "+" : "")).join(",") + "|" + z + "|" + LS.get("mapa-podklad", "icao") + "|" + listy.map((x) => (x ? x.length : -1)).join(",");
    if (klucz === plytaKlucz) return;
    plytaKlucz = klucz;
    wPlyta.clearLayers();
    const byly = new Set(), bp = b.pad(0.3);
    const el = listy.filter(Boolean).flat().filter((e) => !byly.has(e.type + e.id) && byly.add(e.type + e.id));
    const linia = (e) => (e.geometry || []).map((p) => [p.lat, p.lon]);
    const kolejnosc = { apron: 0, terminal: 1, runway: 2, taxiway: 3, taxilane: 3, parking_position: 4, stand: 4, holding_position: 5, gate: 6 };
    el.sort((a, c) => (kolejnosc[a.tags.aeroway] ?? 9) - (kolejnosc[c.tags.aeroway] ?? 9));
    const etykiety = [], stanowiska = new Map(), bramki = [], terminale = [];
    // punkty osi dróg kołowania (do ustalenia, który koniec linii stanowiska to miejsce postoju)
    const tw = el.filter((e) => e.type === "way" && /^(taxiway|taxilane)$/.test((e.tags || {}).aeroway)).flatMap((e) => (e.geometry || []).map((q) => [q.lat, q.lon]));
    const icao = (LS.get("mapa-podklad", "icao") || "icao") === "icao";   // podkład ICAO ma już pasy, drogi kołowania i płyty
    for (const e of el) {
      const t = e.tags || {}, a = t.aeroway, ref = t.ref || t.name || "";
      if (e.type === "way") {
        const g = linia(e); if (g.length < 2) continue;
        const zamk = g.length > 3 && g[0][0] === g[g.length - 1][0] && g[0][1] === g[g.length - 1][1];
        if (a === "apron" && zamk) { if (!icao) L.polygon(g, { color: "#9a9a9a", weight: 1, fillColor: "#d4d4d4", fillOpacity: 0.85, interactive: false }).addTo(wPlyta); }
        else if (a === "terminal" && zamk) (terminale.push(...g.filter((_, i) => i % 3 === 0)), L.polygon(g, { color: "#8a6f60", weight: 1, fillColor: "#c9b3a6", fillOpacity: 0.9, interactive: false }).addTo(wPlyta));
        else if (a === "runway") {
          if (!icao) {
            L.polyline(g, { color: "#3b3b3b", weight: z >= 16 ? 28 : z >= 15 ? 14 : 8, opacity: 0.95, interactive: false }).addTo(wPlyta);
            L.polyline(g, { color: "#fff", weight: 1.5, dashArray: "10 10", interactive: false }).addTo(wPlyta);
          }
          const czesci = String(t.ref || "").split("/");
          if (czesci.length === 2) { etykiety.push(etyk(g[0], czesci[0], "pas")); etykiety.push(etyk(g[g.length - 1], czesci[1], "pas")); }
        } else if (a === "taxiway" || a === "taxilane") {
          if (!icao) {
            L.polyline(g, { color: "#7d7d7d", weight: z >= 16 ? 12 : 6, opacity: 0.9, interactive: false }).addTo(wPlyta);
            if (ref && z >= 15) etykiety.push(etyk(g[Math.floor(g.length / 2)], ref, "tw"));
          }
          L.polyline(g, { color: "#f2c200", weight: 1.4, interactive: false }).addTo(wPlyta);
        } else if (a === "parking_position" || a === "stand") {
          {
            const st = stanowiska.get(ref || "#" + e.id) || stanowiska.set(ref || "#" + e.id, { konce: [], srodki: [] }).get(ref || "#" + e.id);
            if (zamk) st.srodki.push([g.reduce((x, q) => x + q[0], 0) / g.length, g.reduce((x, q) => x + q[1], 0) / g.length]);
            else st.konce.push(g[0], g[g.length - 1]);
          }
        } else if (a === "holding_position") {
          L.polyline(g, { color: "#e02020", weight: 3, interactive: false }).addTo(wPlyta);
          if (ref && z >= 16) etykiety.push(etyk(g[0], ref, "hp"));
        }
      } else if (e.type === "node" && bp.contains([e.lat, e.lon])) {
        if (a === "parking_position" || a === "stand") {
          (stanowiska.get(ref || "#" + e.id) || stanowiska.set(ref || "#" + e.id, { konce: [], srodki: [] }).get(ref || "#" + e.id)).wezel = [e.lat, e.lon];
        } else if (a === "holding_position") {
          L.circleMarker([e.lat, e.lon], { radius: 3, color: "#e02020", weight: 2, fillOpacity: 1, interactive: false }).addTo(wPlyta);
          if (ref && z >= 16) etykiety.push(etyk([e.lat, e.lon], ref, "hp"));
        } else if (a === "gate" && ref && z >= 18) etykiety.push(etyk([e.lat, e.lon], ref, "gt"));
        if (a === "gate") bramki.push([e.lat, e.lon]);
      }
    }
    // jeden numer na stanowisko, w miejscu postoju: punkt stanowiska z OSM, środek obrysu albo koniec linii dojazdu dalej od drogi kołowania
    // przybliżenie 14: punkty stanowisk; od 15: numery (gdy numer nie mieści się albo go brak – punkt)
    {
      const zajete = [];
      const wolne = (ll) => {
        const p = mapa.latLngToContainerPoint(ll);
        if (zajete.some((q) => Math.abs(q.x - p.x) < 24 && Math.abs(q.y - p.y) < 14)) return false;
        zajete.push(p); return true;
      };
      const odlTw = (q) => tw.length ? Math.min(...tw.map((c) => (c[0] - q[0]) ** 2 + ((c[1] - q[1]) * 0.64) ** 2)) : 0;
      for (const [ref, st] of stanowiska) {
        let cel = st.wezel || st.srodki[0];
        if (!cel && st.konce.length) cel = st.konce.reduce((best, q) => (odlTw(q) > odlTw(best) ? q : best), st.konce[0]);
        if (!cel) continue;
        if (z >= 15 && !ref.startsWith("#") && wolne(cel)) etykiety.push(etyk(cel, ref, "st"));
        else L.circleMarker(cel, { radius: z >= 15 ? 2.5 : 2, color: "#b0007f", weight: 1.2, fillColor: "#ff4fc4", fillOpacity: 0.95, interactive: false }).addTo(wPlyta);
      }
    }
    for (const m of etykiety.slice(0, 800)) m.addTo(wPlyta);
  }

  // ------------------------------------------------------------ sieci VATSIM / IVAO
  function rodzaj(cs) { const s = cs.split("_").pop(); return KOLOR[s] ? s : (s === "RMP" ? "GND" : s === "CTL" ? "CTR" : s); }
  function lotniskoZnaku(cs) {
    const p = cs.split("_")[0];
    if (IDX && IDX.has(p)) return p;
    if (p.length === 3 && IDX && IDX.has("K" + p)) return "K" + p;
    return null;
  }
  const PAM_SIECI = {};
  async function pobierzSiecDane(nazwa) {
    const p = PAM_SIECI[nazwa];
    if (p && Date.now() - p.t < 25000) return p.d;
    const d = await (nazwa === "IVAO" ? pobierzIvao() : pobierzVatsim());
    PAM_SIECI[nazwa] = { t: Date.now(), d };
    return d;
  }
  async function pobierzVatsim() {
    const d = await json(siec("https://data.vatsim.net/v3/vatsim-data.json"));
    const st = [];
    for (const c of d.controllers || []) {
      if (!c.facility || c.frequency === "199.998") continue;
      st.push({ cs: c.callsign, f: c.frequency, n: c.name, t: c.text_atis || [], r: rodzaj(c.callsign) });
    }
    for (const a of d.atis || []) st.push({ cs: a.callsign, f: a.frequency, n: a.name, t: a.text_atis || [], r: "ATIS", kod: a.atis_code });
    const pil = (d.pilots || []).map((x) => {
      const fp = x.flight_plan || {};
      return { cs: x.callsign, lat: x.latitude, lon: x.longitude, alt: x.altitude, gs: x.groundspeed, hdg: x.heading, n: x.name,
        typ: fp.aircraft_short || "", z: fp.departure || "", do: fp.arrival || "", trasa: fp.route || "", fl: fp.altitude || "", sq: x.transponder,
        ziemia: x.groundspeed < 40, siec: "VATSIM" };
    }).filter((x) => isFinite(x.lat) && isFinite(x.lon));
    return { st, pil };
  }
  async function pobierzIvao() {
    const d = await json(siec("https://api.ivao.aero/v2/tracker/whazzup"));
    const pil = ((d.clients || {}).pilots || []).map((x) => {
      const t = x.lastTrack || {}, fp = x.flightPlan || {};
      return { cs: x.callsign, lat: t.latitude, lon: t.longitude, alt: t.altitude, gs: t.groundSpeed, hdg: t.heading, n: "",
        typ: (fp.aircraft && fp.aircraft.icaoCode) || fp.aircraftId || "", z: fp.departureId || "", do: fp.arrivalId || "", trasa: fp.route || "",
        fl: fp.level || "", sq: t.transponder, ziemia: !!t.onGround || t.groundSpeed < 40, siec: "IVAO" };
    }).filter((x) => isFinite(x.lat) && isFinite(x.lon));
    const st = ((d.clients || {}).atcs || []).map((c) => {
      const sesja = c.atcSession || {}, atis = c.atis || {};
      const lt = c.lastTrack || {};
      return { cs: c.callsign, f: sesja.frequency ? Number(sesja.frequency).toFixed(3) : "", n: "", t: atis.lines || [],
        r: rodzaj(c.callsign), kod: atis.revision || "", lat: lt.latitude, lon: lt.longitude };
    }).filter((s) => !/_OBS$/.test(s.cs));
    return { st, pil };
  }
  async function odswiezSiec() {
    clearTimeout(licznik); licznik = null;
    if (!mapa || !widoczna) return;
    const sieci = new Set([...(siecWybor !== "BRAK" ? [siecWybor] : []), ...(ruchSieci.VATSIM ? ["VATSIM"] : []), ...(ruchSieci.IVAO ? ["IVAO"] : [])]);
    if (!sieci.size) { stacje = []; piloci = []; rysujSiec(); rysujRuch(); status("Sieć wyłączona"); return; }
    status(`Wczytywanie ${[...sieci].join(" + ")}…`);
    const wyniki = {}, bledy = [];
    await Promise.all([...sieci].map(async (n) => { try { wyniki[n] = await pobierzSiecDane(n); } catch (e) { bledy.push(`${n}: ${e.message}${!wApce && n === "IVAO" ? " – IVAO działa w aplikacji" : ""}`); } }));
    stacje = siecWybor !== "BRAK" && wyniki[siecWybor] ? wyniki[siecWybor].st : [];
    piloci = ["VATSIM", "IVAO"].filter((n) => ruchSieci[n] && wyniki[n]).flatMap((n) => wyniki[n].pil);
    czas = new Date();
    const cz = [];
    if (siecWybor !== "BRAK" && wyniki[siecWybor]) cz.push(`${siecWybor}: ${stacje.filter((x) => x.r !== "ATIS").length} ATC`);
    for (const n of ["VATSIM", "IVAO"]) if (ruchSieci[n] && wyniki[n]) cz.push(`${wyniki[n].pil.length} samolotów ${n}`);
    status(cz.join(" · ") + ` · ${czas.toLocaleTimeString("pl-PL", { hour: "2-digit", minute: "2-digit" })}${bledy.length ? " · brak danych: " + bledy.join("; ") : ""}`, bledy.length && !cz.length);
    rysujSiec(); rysujRuch();
    if (wybrane) pokazLotnisko(wybrane, true);
    clearTimeout(licznik);
    licznik = widoczna ? setTimeout(odswiezSiec, 30000) : null;
  }

  function granicaFir(cs) {
    if (!SEK) return [];
    const czesci = cs.split("_").slice(0, -1);
    for (let i = czesci.length; i > 0; i--) {
      const k = czesci.slice(0, i).join("_");
      if (SEK.prefiksy[k]) return SEK.prefiksy[k].map((x) => x[0]).filter((g) => SEK.fir[g]);
    }
    return [];
  }
  function granicaTracon(cs) {
    if (!SEK) return null;
    const czesci = cs.split("_").slice(0, -1);
    for (let i = czesci.length; i > 0; i--) {
      const k = czesci.slice(0, i).join("_");
      const t = SEK.tracon.find((x) => x.p.includes(k));
      if (t) return t;
    }
    return null;
  }
  const opisStacji = (lista) => lista.map((s) => `<div class="mapa-st"><b style="color:${KOLOR[s.r] || "#ccc"}">${esc(s.cs)}</b> ${esc(s.f)}${s.n ? ` <span class="szary">· ${esc(s.n)}</span>` : ""}</div>`).join("");

  function rysujSiec() {
    wSektory.clearLayers(); wStacje.clearLayers();
    if (!warstwyVfr.s) return;
    const fir = new Map(), app = new Map(), lot = new Map();
    for (const s of stacje) {
      if (s.r === "CTR" || s.r === "FSS") {
        const g = granicaFir(s.cs);
        if (!g.length && s.lat != null) { (fir.get("@" + s.cs) || fir.set("@" + s.cs, { p: [s.lat, s.lon], st: [] }).get("@" + s.cs)).st.push(s); continue; }
        for (const id of g) (fir.get(id) || fir.set(id, { st: [] }).get(id)).st.push(s);
      } else if (s.r === "APP" || s.r === "DEP") {
        const t = granicaTracon(s.cs), k = t ? "T" + SEK.tracon.indexOf(t) : "C" + s.cs.split("_")[0];
        (app.get(k) || app.set(k, { t, st: [] }).get(k)).st.push(s);
      }
      const a = lotniskoZnaku(s.cs);
      if (a && ["DEL", "GND", "TWR", "ATIS", "APP", "DEP"].includes(s.r)) (lot.get(a) || lot.set(a, []).get(a)).push(s);
    }
    for (const [id, v] of fir) {
      const kol = v.st.some((s) => s.r === "CTR") ? KOLOR.CTR : KOLOR.FSS;
      let warstwa;
      const ks = { radius: 250000, color: "#fff", weight: 6, opacity: 0.85, fill: false, interactive: false };
      if (id.startsWith("@")) { L.circle(v.p, ks).addTo(wSektory); warstwa = L.circle(v.p, { radius: 250000, color: kol, weight: 2.8, fillColor: kol, fillOpacity: 0.13, dashArray: "8 5" }); }
      else { L.polygon(SEK.fir[id].g, ks).addTo(wSektory); warstwa = L.polygon(SEK.fir[id].g, { color: kol, weight: 2.8, fillColor: kol, fillOpacity: 0.13 }); }
      warstwa.bindPopup(`<div class="mapa-popup">${v.st.map((st) => `<div class="mapa-popup-st">${opisStacji([st])}${tekstStacji(st)}</div>`).join("")}</div>`, { minWidth: 340, maxWidth: 460, className: "popup-atc" }).addTo(wSektory);
      const l = id.startsWith("@") ? v.p : SEK.fir[id].l;
      if (l) L.marker(l, { pane: "etykiety", interactive: false, icon: L.divIcon({ className: "mapa-sektor-et", html: `<span style="border-color:${kol}">${esc([...new Set(v.st.map((s) => s.cs))].join(" · "))}</span>`, iconSize: null }) }).addTo(wSektory);
    }
    for (const [k, v] of app) {
      const a = IDX && IDX.get(lotniskoZnaku(v.st[0].cs));
      let w;
      const ks = { color: "#fff", weight: 6, opacity: 0.85, fill: false, interactive: false };
      if (v.t) { L.polygon(v.t.g, ks).addTo(wSektory); w = L.polygon(v.t.g, { color: KOLOR.APP, weight: 2.8, fillColor: KOLOR.APP, fillOpacity: 0.18 }); }
      else if (a) { L.circle([a[1], a[2]], { ...ks, radius: 55000 }).addTo(wSektory); w = L.circle([a[1], a[2]], { radius: 55000, color: KOLOR.APP, weight: 2.8, fillColor: KOLOR.APP, fillOpacity: 0.18 }); }
      else continue;
      w.bindPopup(`<div class="mapa-popup">${v.st.map((st) => `<div class="mapa-popup-st">${opisStacji([st])}${tekstStacji(st)}</div>`).join("")}</div>`, { minWidth: 340, maxWidth: 460, className: "popup-atc" }).addTo(wSektory);
    }
    for (const [icao, lista] of lot) {
      const a = IDX.get(icao); if (!a) continue;
      const litery = ["DEL", "GND", "TWR", "ATIS"].filter((r) => lista.some((s) => s.r === r));
      const maApp = lista.some((s) => s.r === "APP" || s.r === "DEP");
      const html = `<div class="mapa-atc"><b>${esc(icao)}</b>${litery.map((r) => `<i style="background:${KOLOR[r]}">${LITERA[r]}</i>`).join("")}${maApp ? `<i style="background:${KOLOR.APP}">A</i>` : ""}</div>`;
      L.marker([a[1], a[2]], { pane: "etykiety", icon: L.divIcon({ className: "", html, iconSize: null, iconAnchor: [0, 30] }) })
        .on("click", () => pokazLotnisko(icao)).addTo(wStacje);
    }
  }
  function tekstStacji(s) {
    const t = (s.t || []).filter((x) => x && x.trim());
    return t.length ? `<pre class="mapa-tekst">${esc(t.join("\n"))}</pre>` : "";
  }

  // ------------------------------------------------------------ panel lotniska
  function wWielokacie(pt, poly) {   // poly: [[ring]], ring: [[lat, lon]]
    let w = false;
    for (const ring of poly) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [yi, xi] = ring[i], [yj, xj] = ring[j];
        if (((yi > pt[0]) !== (yj > pt[0])) && (pt[1] < (xj - xi) * (pt[0] - yi) / (yj - yi) + xi)) w = !w;
      }
    }
    return w;
  }
  function metarZAtis(lista, icao) {
    const re = new RegExp(`\\b${icao}\\s+\\d{6}Z\\b[^\\n]*`);
    for (const s of lista) for (const l of s.t || []) { const m = String(l).match(re); if (m) return m[0].trim(); }
    return null;
  }
  async function metarRzeczywisty(icao) {
    if (wApce) {
      try { const t = (await tekst(siec(`https://aviationweather.gov/api/data/metar?ids=${icao}&format=raw`))).trim(); if (t) return t; } catch { /* zapas niżej */ }
    }
    return (await tekst(siec(`https://metar.vatsim.net/${icao}`))).trim();
  }

  // ---------------------------------------------------------------- informacje o lotnisku: ciśnienie, temperatura, wysokość (z METAR i bazy lotnisk)
  function czytajMetar(m) {
    const t = " " + m.replace(/\s+/g, " ") + " ";
    const w = {};
    let x = t.match(/ Q(\d{4}) /); if (x) { w.hpa = +x[1]; w.inhg = +(w.hpa * 0.02953).toFixed(2); }
    x = t.match(/ A(\d{4}) /); if (x) { w.inhg = +x[1] / 100; if (!w.hpa) w.hpa = Math.round(w.inhg / 0.02953); }
    x = t.match(/ (M?\d{2})\/(M?\d{2})? /);
    if (x) { const st = (v) => (v ? (v[0] === "M" ? -1 : 1) * +v.replace("M", "") : null); w.temp = st(x[1]); w.rosa = st(x[2]); }
    x = t.match(/ (VRB|\d{3})(\d{2,3})(?:G(\d{2,3}))?(KT|MPS) /);
    if (x) { const k = x[4] === "MPS" ? 1.944 : 1; w.wiatr = { kier: x[1], v: Math.round(+x[2] * k), por: x[3] ? Math.round(+x[3] * k) : null }; }
    if (/ CAVOK /.test(t)) w.widz = "CAVOK";
    else if ((x = t.match(/ (\d{4}) /))) w.widz = +x[1] >= 9999 ? "10 km+" : (+x[1] >= 1000 ? (+x[1] / 1000).toFixed(1).replace(".0", "") + " km" : x[1] + " m");
    else if ((x = t.match(/ (\d+(?:\/\d)?)SM /))) w.widz = x[1] + " SM";
    x = t.match(/ (\d{2})(\d{2})(\d{2})Z /); if (x) w.czas = `${x[2]}:${x[3]} UTC`;
    return w;
  }
  function kafle(a, w) {
    const el = a && a[6] != null ? a[6] : null;
    const kafel = (et, wart, pod, kl = "") => `<div class="mp-kafel ${kl}"><small>${et}</small><b>${wart}</b>${pod ? `<span>${pod}</span>` : ""}</div>`;
    const laduje = w === null ? '<span class="laduje">…</span>' : "–";
    const temp = w && w.temp != null ? `${w.temp} °C` : laduje;
    const wiatr = w && w.wiatr ? (w.wiatr.kier === "VRB" ? "VRB" : w.wiatr.kier + "°") + ` / ${w.wiatr.v} kt` : laduje;
    return kafel("Ciśnienie QNH", w && w.hpa ? `${w.hpa} hPa` : laduje, w && w.inhg ? `${w.inhg.toFixed(2)} inHg` : "", "qnh") +
      kafel("Temperatura", temp, w && w.rosa != null ? `punkt rosy ${w.rosa} °C` : "") +
      kafel("Wysokość lotniska", el != null ? `${el.toLocaleString("pl-PL")} ft` : "–", el != null ? `${Math.round(el * 0.3048).toLocaleString("pl-PL")} m n.p.m.` : "") +
      kafel("Wiatr", wiatr, w && w.wiatr && w.wiatr.por ? `porywy ${w.wiatr.por} kt` : (w && w.widz ? `widzialność ${w.widz}` : "")) +
      (w && w.czas ? `<div class="mp-kafle-czas">Pogoda z METAR · ${w.czas}</div>` : "");
  }

  // ---------------------------------------------------------------- METAR / TAF po polsku
  const ZJAW = { DZ: "mżawka", RA: "deszcz", SN: "śnieg", SG: "śnieg ziarnisty", IC: "igły lodowe", PL: "deszcz lodowy", GR: "grad", GS: "krupa",
    UP: "opad", BR: "zamglenie", FG: "mgła", FU: "dym", VA: "pył wulkaniczny", DU: "pył", SA: "piasek", HZ: "zmętnienie", PO: "wiry pyłowe",
    SQ: "szkwał", FC: "trąba", SS: "burza piaskowa", DS: "burza pyłowa" };
  const DESK = { MI: "płytka", PR: "częściowa", BC: "płaty", DR: "zamieć niska", BL: "zamieć wysoka", SH: "przelotny", TS: "burza z", FZ: "marznący" };
  const CHM = { FEW: "nieliczne", SCT: "rozproszone", BKN: "duże zachmurzenie", OVC: "całkowite zachmurzenie", VV: "widzialność pionowa" };
  function opisPogody(m, bezNaglowka) {
    const t = m.replace(/\s+/g, " ").trim().split(" ");
    const o = [];
    for (const g of t) {
      let x;
      if ((x = g.match(/^(VRB|\d{3})(\d{2,3})(?:G(\d{2,3}))?(KT|MPS)$/))) {
        const k = x[4] === "MPS" ? " m/s" : " kt";
        o.push(+x[2] === 0 ? "Wiatr: cisza" : `Wiatr: ${x[1] === "VRB" ? "zmienny" : "z " + x[1] + "°"}, ${+x[2]}${k}${x[3] ? ", porywy " + +x[3] + k : ""}`);
      } else if ((x = g.match(/^(\d{3})V(\d{3})$/))) o.push(`Kierunek wiatru zmienny ${x[1]}°–${x[2]}°`);
      else if (g === "CAVOK") o.push("CAVOK – widzialność ponad 10 km, brak istotnych chmur i zjawisk");
      else if (/^\d{4}$/.test(g) && !/^\d{4}\/\d{4}$/.test(g) && o.length < 6) o.push(`Widzialność: ${+g >= 9999 ? "10 km i więcej" : +g >= 1000 ? (+g / 1000).toString().replace(".", ",") + " km" : +g + " m"}`);
      else if ((x = g.match(/^(P)?(\d+(?:\/\d)?)SM$/))) o.push(`Widzialność: ${x[1] ? "ponad " : ""}${x[2]} mil`);
      else if ((x = g.match(/^R(\d{2}[LRC]?)\/([PM])?(\d{4})/))) o.push(`RVR pas ${x[1]}: ${x[2] === "P" ? "ponad " : x[2] === "M" ? "poniżej " : ""}${+x[3]} m`);
      else if ((x = g.match(/^(\+|-|VC)?(MI|PR|BC|DR|BL|SH|TS|FZ)?((?:DZ|RA|SN|SG|IC|PL|GR|GS|UP|BR|FG|FU|VA|DU|SA|HZ|PO|SQ|FC|SS|DS)+)$/))) {
        const zj = x[3].match(/../g).map((z) => ZJAW[z]).join(" i ");
        o.push(`Zjawisko: ${x[1] === "+" ? "silny " : x[1] === "-" ? "słaby " : x[1] === "VC" ? "w pobliżu: " : ""}${x[2] ? DESK[x[2]] + " " : ""}${zj}`);
      } else if ((x = g.match(/^(FEW|SCT|BKN|OVC|VV)(\d{3}|\/\/\/)(CB|TCU)?$/)))
        o.push(`Chmury: ${CHM[x[1]]}${x[2] !== "///" ? " na " + (+x[2] * 100).toLocaleString("pl-PL") + " ft" : ""}${x[3] === "CB" ? " – cumulonimbus (burzowe)" : x[3] === "TCU" ? " – wypiętrzone cumulusy" : ""}`);
      else if (/^(NSC|NCD|SKC|CLR)$/.test(g)) o.push("Brak istotnych chmur");
      else if ((x = g.match(/^(M?\d{2})\/(M?\d{2})?$/))) o.push(`Temperatura ${x[1].replace("M", "-")} °C${x[2] ? ", punkt rosy " + x[2].replace("M", "-") + " °C" : ""}`);
      else if ((x = g.match(/^Q(\d{4})$/))) o.push(`Ciśnienie QNH ${+x[1]} hPa`);
      else if ((x = g.match(/^A(\d{4})$/))) o.push(`Ciśnienie QNH ${(+x[1] / 100).toFixed(2)} inHg (${Math.round(+x[1] / 100 / 0.02953)} hPa)`);
      else if (g === "NOSIG") o.push("Bez istotnych zmian w ciągu 2 h");
      else if (g === "BECMG" || g === "TEMPO") { o.push(g === "BECMG" ? "Prognoza: stopniowa zmiana na:" : "Prognoza: okresowo:"); }
    }
    return o;
  }
  async function pokazTaf(icao) {
    const el = $("#mapa-taf"); if (!el) return;
    let t = "";
    try { t = (await tekst(siec(`https://aviationweather.gov/api/data/taf?ids=${icao}&format=raw`))).trim(); } catch { /* brak */ }
    if (wybrane !== icao) return;
    if (!t) { el.className = "pusty-blok"; el.textContent = "Brak TAF dla tego lotniska."; return; }
    const linie = t.replace(/\s+/g, " ").replace(/ (FM\d{6}|BECMG|TEMPO|PROB\d{2}(?: TEMPO)?) /g, "\n$1 ").split("\n");
    el.className = "taf";
    el.innerHTML = linie.map((l, i) => {
      const x = l.match(/^(FM(\d{2})(\d{2})(\d{2})|BECMG|TEMPO|PROB\d{2}(?: TEMPO)?)/);
      const czas = (l.match(/\b(\d{2})(\d{2})\/(\d{2})(\d{2})\b/) || []);
      const nag = i === 0 ? "Prognoza bazowa" : x ? (x[2] ? `Od ${x[3]}:${x[4]} UTC (dzień ${x[2]})` : x[1].replace("BECMG", "Stopniowa zmiana").replace(/PROB(\d{2}) TEMPO/, "Prawdopodobieństwo $1%, okresowo").replace("TEMPO", "Okresowo").replace(/PROB(\d{2})/, "Prawdopodobieństwo $1%")) : "";
      const zakres = czas.length ? ` · ${czas[2]}:00 (${czas[1]}.) – ${czas[4]}:00 (${czas[3]}.) UTC` : "";
      const opis = opisPogody(l).filter((z) => !z.startsWith("Prognoza"));
      return `<div class="taf-linia"><div class="taf-nag">${esc(nag + zakres)}</div><code>${esc(l)}</code>${opis.length ? `<ul class="pogoda-opis">${opis.map((z) => `<li>${esc(z)}</li>`).join("")}</ul>` : ""}</div>`;
    }).join("");
  }

  // ---------------------------------------------------------------- pasy, wiatr na pasach, częstotliwości, ILS
  const INFO = new Map();
  const info = (icao) => INFO.get(icao.slice(0, 2)) || INFO.set(icao.slice(0, 2), json(dane(`data/mapa/info/${icao.slice(0, 2)}.json`)).catch(() => ({}))).get(icao.slice(0, 2));
  const NAWIERZ = { ASP: "asfalt", ASPH: "asfalt", CON: "beton", CONC: "beton", GRS: "trawa", GRASS: "trawa", GRE: "żwir", GRV: "żwir", TURF: "trawa", PEM: "asfalt", DIRT: "ziemia" };
  async function pokazPasy(icao, w) {
    const el = $("#mapa-pasy"); if (!el) return;
    const d = ((await info(icao)) || {})[icao];
    let ils = [];
    if (window.Procedury) ils = await window.Procedury.ils(icao).catch(() => []);
    if (wybrane !== icao) return;
    if (!d || (!d.p.length && !d.c.length)) { el.innerHTML = ""; return; }
    const wiatr = w && w.wiatr && w.wiatr.kier !== "VRB" && w.wiatr.v > 0 ? w.wiatr : null;
    const konce = [];
    const pasy = d.p.map((p) => {
      const [i1, i2, dl, sz, naw, h1, h2, sw] = p;
      const opis = [];
      for (const [id, h] of [[i1, h1], [i2, h2]]) {
        if (!id) continue;
        const kurs = h != null ? h : (parseInt(id) || 0) * 10;
        const ilsTu = ils.filter((x) => x.pas === id).map((x) => `ILS ${x.id} ${x.mhz.toFixed(2)}`).join(", ");
        let skl = "";
        if (wiatr) {
          const r = ((+wiatr.kier - kurs) * Math.PI) / 180, cz = Math.round(wiatr.v * Math.cos(r)), bo = Math.round(wiatr.v * Math.sin(r));
          skl = `${cz >= 0 ? "czołowy " + cz : "tylny " + -cz} kt · boczny ${Math.abs(bo)} kt${bo ? (bo > 0 ? " z prawej" : " z lewej") : ""}`;
          konce.push({ id, cz });
        }
        opis.push({ id, skl, ilsTu });
      }
      const m = dl ? Math.round(dl * 0.3048) : null;
      return { naz: [i1, i2].filter(Boolean).join("/"), wym: dl ? `${m.toLocaleString("pl-PL")} × ${sz ? Math.round(sz * 0.3048) : "?"} m` : "",
        naw: NAWIERZ[(naw || "").toUpperCase()] || (naw || "").toLowerCase(), sw, opis };
    });
    const najl = konce.length ? konce.reduce((a, b) => (b.cz > a.cz ? b : a)) : null;
    const KOL = { TWR: "Wieża", GND: "Ziemia", ATIS: "ATIS", APP: "Zbliżanie", DEP: "Odloty", CTAF: "CTAF", UNIC: "Unicom", AFIS: "AFIS", INFO: "Informacja", RDO: "Radio", CLD: "Delivery", DEL: "Delivery", "A/D": "Zbliżanie/odloty" };
    el.innerHTML = `<h3><svg class="ik"><use href="#i-mapa"/></svg>Pasy startowe${wiatr ? ` <span class="pill">wiatr ${wiatr.kier}° / ${wiatr.v} kt</span>` : ""}</h3>
      ${pasy.map((p) => `<div class="mapa-blok pas-blok"><div class="pas-nag"><b>${esc(p.naz)}</b><span>${esc([p.wym, p.naw, p.sw ? "oświetlony" : ""].filter(Boolean).join(" · "))}</span></div>
        ${p.opis.map((o) => `<div class="pas-koniec ${najl && najl.id === o.id && najl.cz > 0 ? "uzycie" : ""}"><b>${esc(o.id)}</b>${o.skl ? `<span>${esc(o.skl)}</span>` : ""}${o.ilsTu ? `<span class="pas-ils">${esc(o.ilsTu)}</span>` : ""}${najl && najl.id === o.id && najl.cz > 0 ? '<em>w użyciu (wg wiatru)</em>' : ""}</div>`).join("")}</div>`).join("")}
      ${d.c.length ? `<h3><svg class="ik"><use href="#i-radio"/></svg>Częstotliwości</h3><div class="czest">${d.c.sort((a, b) => a[0].localeCompare(b[0])).map(([t, op, mhz]) =>
        `<div><b>${mhz ? mhz.toFixed(3) : ""}</b><span>${esc(KOL[t] || t)}${op && op.toUpperCase() !== t ? " – " + esc(op) : ""}</span></div>`).join("")}</div>` : ""}`;
  }

  async function pokazLotnisko(icao, cicho) {
    wybrane = icao;
    const a = IDX && IDX.get(icao);
    const P = $("#mapa-panel"); P.hidden = false;
    const tu = stacje.filter((s) => lotniskoZnaku(s.cs) === icao);
    const pt = a ? [a[1], a[2]] : null;
    const nad = pt && SEK ? stacje.filter((s) => (s.r === "CTR" || s.r === "FSS") && granicaFir(s.cs).some((g) => SEK.fir[g].g.some((poly) => wWielokacie(pt, poly)))) : [];
    tu.sort((x, y) => KOLEJ_ST.indexOf(x.r) - KOLEJ_ST.indexOf(y.r));
    const aktywne = siecWybor !== "BRAK" && tu.length > 0;
    $("#mapa-tresc").innerHTML = `
      <div class="mp-naglowek"><div class="apt-kod">${esc(icao)}</div><div class="apt-nazwa">${esc(a ? a[5] : "")}</div>
      <div class="mapa-akcje">${a && a[4] ? `<a class="btn btn-glowny" href="#${esc(icao)}"><svg class="ik"><use href="#i-otworz"/></svg><span>Karty lotniska · ${a[4]}</span></a>` : '<span class="pill">Brak kart w bazie</span>'}</div></div>
      <div id="mapa-pogoda" class="mp-kafle">${kafle(a, null)}</div>
      <div id="mapa-karty-vfr"></div>
      <h3><svg class="ik"><use href="#i-chmura"/></svg>METAR <span id="mapa-metar-zr" class="pill"></span></h3><pre id="mapa-metar" class="mapa-tekst metar">…</pre>
      <ul id="mapa-metar-opis" class="pogoda-opis"></ul>
      ${wApce ? '<h3><svg class="ik"><use href="#i-chmura"/></svg>TAF – prognoza</h3><div id="mapa-taf" class="pusty-blok">Wczytywanie…</div>' : ""}
      <div id="mapa-pasy"></div>
      <div id="mapa-procedury"></div>
      <h3><svg class="ik"><use href="#i-radio"/></svg>${siecWybor === "BRAK" ? "Sieć wyłączona" : `ATC ${esc(siecWybor)}`}</h3>
      ${siecWybor === "BRAK" ? "" : tu.length ? tu.map((s) => `<div class="mapa-blok">${opisStacji([s])}${tekstStacji(s)}</div>`).join("")
        : '<div class="pusty-blok">Brak aktywnych stanowisk na tym lotnisku.</div>'}
      ${nad.length ? `<h3><svg class="ik"><use href="#i-warstwy"/></svg>Nad lotniskiem</h3>${nad.map((s) => `<div class="mapa-blok">${opisStacji([s])}${tekstStacji(s)}</div>`).join("")}` : ""}`;
    if (a && a[4]) json(dane(`data/apt/${encodeURIComponent(icao)}.json`)).then((apt) => {
      if (wybrane !== icao) return;
      const v = apt.karty.map((k, i) => [k, i]).filter(([k]) => /visual|vfr|\bvac\b|circuit|kr[ąa]g|pattern|vrp|reporting/i.test(k.n + " " + (k.o || "")));
      $("#mapa-karty-vfr").innerHTML = v.length ? `<h3><svg class="ik"><use href="#i-mapa"/></svg>Karty VFR (kręgi, punkty)</h3>` +
        v.map(([k, i]) => `<a class="mapa-karta" href="#${esc(icao)}/${i}">${esc(k.n)}</a>`).join("") : "";
    }).catch(() => {});
    if (!cicho || $("#mapa-metar").dataset.icao !== icao) {
      pokazPasy(icao, null);
      if (wApce) pokazTaf(icao);
      if (window.Procedury) window.Procedury.panel(icao, $("#mapa-procedury"));
    }
    if (cicho && $("#mapa-metar").dataset.icao === icao) return;
    let zr, m = null;
    try {
      if (aktywne && siecWybor === "VATSIM") { zr = "z sieci VATSIM"; m = (await tekst(siec(`https://metar.vatsim.net/${icao}`))).trim(); }
      else if (aktywne && siecWybor === "IVAO") {
        m = metarZAtis(tu, icao);
        zr = m ? "z ATIS IVAO" : "rzeczywisty (brak METAR w ATIS IVAO)";
        if (!m) m = await metarRzeczywisty(icao);
      } else { zr = "rzeczywisty"; m = await metarRzeczywisty(icao); }
    } catch (e) { m = null; zr = "niedostępny"; }
    if (wybrane !== icao) return;
    $("#mapa-metar").textContent = m || "Brak METAR dla tego lotniska.";
    const mw = m ? czytajMetar(m) : null;
    $("#mapa-pogoda").innerHTML = kafle(a, mw);
    $("#mapa-metar-opis").innerHTML = m ? opisPogody(m).map((x) => `<li>${esc(x)}</li>`).join("") : "";
    pokazPasy(icao, mw);
    $("#mapa-metar").dataset.icao = icao;
    $("#mapa-metar-zr").textContent = zr;
  }

  // ------------------------------------------------------------ ruch na żywo (piloci VATSIM / IVAO) – jedno płótno, szybkie przy tysiącach samolotów
  const SYL = new Path2D("M0 -9 L1.6 -2.5 L8.5 1.5 L8.5 3.2 L1.6 1.2 L1.3 6 L3.8 7.8 L3.8 9 L0 8 L-3.8 9 L-3.8 7.8 L-1.3 6 L-1.6 1.2 L-8.5 3.2 L-8.5 1.5 L-1.6 -2.5 Z");
  let ruchCanvas = null, wybranyPilot = null, ruchTrasa = null;
  function ruchPrzygotuj() {
    if (ruchCanvas || !mapa) return;
    ruchCanvas = L.DomUtil.create("canvas", "ruch-plotno");
    mapa.createPane("ruch").style.zIndex = 645;
    mapa.getPane("ruch").appendChild(ruchCanvas);
    mapa.on("move zoom resize viewreset", rysujRuch);
    mapa.on("click", (e) => {
      if (!piloci.length || (window.Trasa && window.Trasa.aktywny())) return;
      const p = mapa.latLngToContainerPoint(e.latlng);
      let best = null, bd = 18 * 18;
      for (const x of piloci) {
        const q = mapa.latLngToContainerPoint([x.lat, x.lon]);
        const d = (q.x - p.x) ** 2 + (q.y - p.y) ** 2;
        if (d < bd) { bd = d; best = x; }
      }
      if (best) pokazPilota(best);
    });
  }
  function rysujRuch() {
    if (!mapa) return;
    ruchPrzygotuj();
    const c = ruchCanvas, roz = mapa.getSize(), dpr = window.devicePixelRatio || 1;
    if (c.width !== roz.x * dpr || c.height !== roz.y * dpr) { c.width = roz.x * dpr; c.height = roz.y * dpr; c.style.width = roz.x + "px"; c.style.height = roz.y + "px"; }
    L.DomUtil.setPosition(c, mapa.containerPointToLayerPoint([0, 0]));
    const g = c.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, roz.x, roz.y);
    if (!piloci.length) return;
    const z = mapa.getZoom(), skala = z <= 4 ? 0.95 : z <= 6 ? 1.2 : 1.45, napisy = z >= 7;
    const ciemno = trybCiemny;
    g.font = "700 12px 'JetBrains Mono', monospace"; g.textBaseline = "middle";
    for (const x of piloci) {
      const q = mapa.latLngToContainerPoint([x.lat, x.lon]);
      if (q.x < -20 || q.y < -20 || q.x > roz.x + 20 || q.y > roz.y + 20) continue;
      const wyb = wybranyPilot && wybranyPilot.cs === x.cs;
      g.save(); g.translate(q.x, q.y); g.rotate((x.hdg || 0) * Math.PI / 180); g.scale(skala * (wyb ? 1.35 : 1), skala * (wyb ? 1.35 : 1));
      g.lineWidth = 1.5; g.strokeStyle = ciemno ? "#05080c" : "#1b2430";
      g.fillStyle = wyb ? "#ff2fb3" : x.ziemia ? "#9aa7b4" : (x.siec === "IVAO" ? "#3fa0ff" : "#ffc93c");
      g.stroke(SYL); g.fill(SYL); g.restore();
      if (napisy || wyb) {
        const t = x.cs, w = g.measureText(t).width;
        g.fillStyle = ciemno ? "rgba(13,20,28,.88)" : "rgba(255,255,255,.9)"; g.fillRect(q.x + 15, q.y - 8, w + 8, 16);
        g.fillStyle = ciemno ? "#e6eef7" : "#13202e"; g.fillText(t, q.x + 19, q.y);
      }
    }
  }
  function pokazPilota(x) {
    wybranyPilot = x;
    if (ruchTrasa) { mapa.removeLayer(ruchTrasa); ruchTrasa = null; }
    const pkt = [];
    const z = IDX && IDX.get(x.z), d = IDX && IDX.get(x.do);
    if (z) pkt.push([z[1], z[2]]);
    pkt.push([x.lat, x.lon]);
    if (d) pkt.push([d[1], d[2]]);
    if (pkt.length > 1) ruchTrasa = L.polyline(pkt, { color: "#ff2fb3", weight: 2, dashArray: "6 6", opacity: 0.9, interactive: false }).addTo(mapa);
    const fl = x.alt >= 18000 ? "FL" + Math.round(x.alt / 100) : Math.round(x.alt || 0) + " ft";
    L.popup({ className: "popup-atc", minWidth: 300, maxWidth: 420 }).setLatLng([x.lat, x.lon]).setContent(`<div class="mapa-popup">
      <div class="pilot-nag"><b>${esc(x.cs)}</b>${x.typ ? `<span>${esc(x.typ)}</span>` : ""}<span class="siec-${x.siec}">${esc(x.siec)}</span></div>
      <div class="pilot-trasa">${x.z ? `<a href="#mapa/${esc(x.z)}">${esc(x.z)}</a>` : "?"} → ${x.do ? `<a href="#mapa/${esc(x.do)}">${esc(x.do)}</a>` : "?"}</div>
      <div class="pilot-dane"><span>${fl}</span><span>${Math.round(x.gs || 0)} kt</span><span>HDG ${String(Math.round(x.hdg || 0)).padStart(3, "0")}</span>${x.sq ? `<span>SQ ${esc(x.sq)}</span>` : ""}</div>
      ${x.n ? `<div class="szary maly">${esc(x.n)}</div>` : ""}
      ${x.trasa ? `<pre class="mapa-tekst">${esc(x.trasa)}</pre>` : ""}</div>`)
      .on("remove", () => { wybranyPilot = null; if (ruchTrasa) { mapa.removeLayer(ruchTrasa); ruchTrasa = null; } rysujRuch(); })
      .openOn(mapa);
    rysujRuch();
  }

  window.Mapa = {
    pokaz(icao) {
      document.body.classList.add("widok-mapy"); $("#mapa-widok").hidden = false;
      widoczna = true;
      const nowa = zbuduj() !== false; setTimeout(() => mapa.invalidateSize(), 0);
      document.title = "Mapa – Charty";
      if (icao && IDX && IDX.get(icao)) { const a = IDX.get(icao); mapa.setView([a[1], a[2]], 12); pokazLotnisko(icao); }
      else if (icao) czekaIcao = icao;
      if (!nowa && !licznik) odswiezSiec();
    },
    ukryj() {
      widoczna = false; clearTimeout(licznik); licznik = null; document.body.classList.remove("widok-mapy"); $("#mapa-widok").hidden = true; },
  };
})();

// ------------------------------------------------------------ pozycja samolotu z symulatora (aplikacja i tablet w sieci domowej)
(() => {
  if (!window.__TAURI__ && !window.KARTY_LAN) return;
  const $ = (s) => document.querySelector(s);
  const SAMOLOT = (hdg, r = 34) => `<svg width="${r}" height="${r}" viewBox="0 0 40 40" style="transform:rotate(${hdg}deg)">
    <path d="M20 2 L23 15 L37 22 L37 25 L23 21 L22.5 31 L27 34 L27 36.5 L20 34.5 L13 36.5 L13 34 L17.5 31 L17 21 L3 25 L3 22 L17 15 Z"
      fill="#ff2fb3" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>`;
  const ikona = (hdg, r) => L.divIcon({ className: "samolot", html: SAMOLOT(hdg, r), iconSize: [r, r], iconAnchor: [r / 2, r / 2] });
  const LS = { get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }, set: (k, v) => localStorage.setItem(k, JSON.stringify(v)) };
  let sledz = LS.get("mapa-sledz", true), znacznik = null;

  // pasek mapy: stan połączenia + śledzenie
  const pasek = document.querySelector(".mapa-pasek");
  const box = document.createElement("span");
  box.className = "mapa-xp";
  box.innerHTML = `<button id="xp-stan" class="btn" type="button" title="Ustaw adres komputera z X-Plane">X-Plane: czekam…</button>
    <label title="Mapa podąża za samolotem"><input type="checkbox" id="xp-sledz"> śledź</label>`;
  document.getElementById("mapa-xp-miejsce").appendChild(box);
  $("#xp-sledz").checked = sledz;
  $("#xp-sledz").onchange = (e) => {
    sledz = e.target.checked; LS.set("mapa-sledz", sledz);
    const m = mapaGlowna(), p = window.POZYCJA;
    if (sledz && m && p) m.panTo([p.lat, p.lon], { animate: false });
  };
  $("#xp-stan").onclick = async () => {
    if (!window.KARTY_XPLANE) return;
    const teraz = await window.KARTY_XPLANE();
    const n = prompt("Adres IP komputera z X-Plane 12 (puste = ten komputer).\nW X-Plane włącz: Settings → Network → Accept incoming connections.", teraz || "");
    if (n !== null) await window.KARTY_XPLANE(n);
  };

  function mapaGlowna() { const el = document.getElementById("mapa"); return el && el._leaflet_id ? window.__mapaLeaflet : null; }

  // Oszczędnie: mapa przerysowuje się tylko wtedy, gdy trzeba – nie zabieramy karty graficznej symulatorowi.
  let tekst = "", ostHdg = null, ostCzas = 0;
  function pokaz(p) {
    const st = $("#xp-stan");
    if (!p) {
      if (tekst !== "-") { tekst = "-"; st.textContent = "X-Plane: brak połączenia"; st.classList.remove("ok"); }
      const m = mapaGlowna(); if (m && znacznik) { m.removeLayer(znacznik); znacznik = null; ostHdg = null; }
      return;
    }
    const t = `GS ${p.gs} kt · ${p.alt} ft · HDG ${String(Math.round(p.hdg)).padStart(3, "0")}`;
    if (t !== tekst) { tekst = t; st.textContent = t; st.classList.add("ok"); }
    const m = mapaGlowna();
    if (!m || document.getElementById("mapa-widok").hidden) return;
    if (!znacznik) { znacznik = L.marker([p.lat, p.lon], { icon: ikona(p.hdg, 34), zIndexOffset: 2000, interactive: false }).addTo(m); ostHdg = p.hdg; }
    else {
      znacznik.setLatLng([p.lat, p.lon]);
      const dh = Math.abs(((p.hdg - ostHdg + 540) % 360) - 180);
      if (dh >= 3) { const el = znacznik.getElement(); const svg = el && el.querySelector("svg"); if (svg) svg.style.transform = `rotate(${p.hdg}deg)`; ostHdg = p.hdg; }
    }
    if (sledz) {
      // przesuwaj mapę dopiero, gdy samolot zbliża się do krawędzi (a nie przy każdym pakiecie)
      const r = m.getSize(), pt = m.latLngToContainerPoint([p.lat, p.lon]);
      if (pt.x < r.x * 0.25 || pt.x > r.x * 0.75 || pt.y < r.y * 0.25 || pt.y > r.y * 0.75) {
        // środek mapy przed samolotem (w kierunku lotu) – samolot ma przed sobą więcej miejsca, więc mapa przesuwa się rzadziej
        const a = p.hdg * Math.PI / 180, k = p.gs > 40 ? Math.min(r.x, r.y) * 0.22 : 0;
        m.panTo(m.containerPointToLatLng([pt.x + Math.sin(a) * k, pt.y - Math.cos(a) * k]), { animate: false });
      }
    }
  }
  window.addEventListener("pozycja", (e) => {
    if (document.hidden) return;                       // okno zminimalizowane – nic nie rysujemy
    const teraz = Date.now();
    if (e.detail && teraz - ostCzas < 450) return;     // najwyżej ~2 odświeżenia na sekundę
    ostCzas = teraz;
    pokaz(e.detail);
  });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) pokaz(window.POZYCJA); });
})();
