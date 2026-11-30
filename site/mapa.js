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
  const wApce = !!window.__TAURI__;

  const PODKLADY = {
    icao: { n: "ICAO VFR", gl: "styl-icao.json", o: { maxZoom: 15,
      attribution: '© <a href="https://openfreemap.org">OpenFreeMap</a> © <a href="https://www.openmaptiles.org/">OpenMapTiles</a> dane © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>, teren: Mapzen Terrain Tiles' } },
    teren: { n: "Teren (VFR)", u: "https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png", o: { maxZoom: 17, subdomains: "abc",
      attribution: 'Mapa: © <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA), dane © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' } },
    osm: { n: "Mapa drogowa", u: "https://tile.openstreetmap.org/{z}/{x}/{y}.png", o: { maxZoom: 19,
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' } },
    ciemna: { n: "Ciemna", u: "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png", o: { maxZoom: 19, subdomains: "abcd",
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> © <a href="https://carto.com/attributions">CARTO</a>' } },
  };
  const KOLOR = { CTR: "#3d9bff", FSS: "#7c6cff", APP: "#ff9f43", DEP: "#ff9f43", TWR: "#ff5c5c", GND: "#8fd16a", DEL: "#3dd6d0", ATIS: "#ffd166" };
  const LITERA = { DEL: "D", GND: "G", TWR: "T", ATIS: "i" };
  const KOLEJ_ST = ["ATIS", "DEL", "GND", "TWR", "APP", "DEP", "CTR", "FSS"];

  let mapa = null, podklad = null, wLotniska, wSektory, wStacje, wVfr;
  let VFR_IDX = null; const VFR_KAFLE = new Map();
  const GRUPY_P = { ctr: [4, 36, 13, 14, 23, 24, 20], tma: [7, 26], rpd: [1, 2, 3, 17, 18], tra: [8, 9], tmz: [5, 6] };
  const grupaP = (t) => Object.keys(GRUPY_P).find((g) => GRUPY_P[g].includes(t)) || "inne";
  const warstwyVfr = Object.assign({ a: true, p: true, n: true, l: true, s: true, ctr: true, tma: true, rpd: true, tra: true, tmz: true, inne: true },
    LS.get("mapa-warstwy", {}));
  let LOT = null, IDX = null, SEK = null;
  let widoczna = false;
  let stacje = [], siecWybor = LS.get("mapa-siec", "VATSIM"), czas = null, licznik = null, wybrane = null;

  async function json(u) { const r = await fetch(u, { cache: "no-cache" }); if (!r.ok) throw new Error(r.status); return r.json(); }
  async function tekst(u) { const r = await fetch(u, { cache: "no-cache" }); if (!r.ok) throw new Error(r.status); return r.text(); }

  // ------------------------------------------------------------ budowa widoku
  function zbuduj() {
    if (mapa) return false;
    mapa = L.map("mapa", { zoomControl: true, worldCopyJump: true, preferCanvas: true }).setView(LS.get("mapa-widok", [52, 19, 6]).slice(0, 2), LS.get("mapa-widok", [52, 19, 6])[2]);
    window.__mapaLeaflet = mapa;
    ustawPodklad(LS.get("mapa-podklad", "icao"));
    wVfr = L.layerGroup().addTo(mapa);
    wSektory = L.layerGroup().addTo(mapa);
    wLotniska = L.layerGroup().addTo(mapa);
    wStacje = L.layerGroup().addTo(mapa);
    mapa.createPane("etykiety").style.zIndex = 660;
    mapa.on("moveend", () => { const c = mapa.getCenter(); LS.set("mapa-widok", [+c.lat.toFixed(3), +c.lng.toFixed(3), mapa.getZoom()]); rysujLotniska(); rysujVfr(); });
    const odswiezPola = () => document.querySelectorAll("#mapa-warstwy-panel input[data-w]").forEach((el) => {
      el.checked = !!warstwyVfr[el.dataset.w]; if (GRUPY_P[el.dataset.w] || el.dataset.w === "inne") el.disabled = !warstwyVfr.a;
    });
    odswiezPola();
    $("#mapa-warstwy-panel").addEventListener("change", (e) => {
      const w = e.target.dataset.w; if (!w) return;
      warstwyVfr[w] = e.target.checked; LS.set("mapa-warstwy", warstwyVfr); odswiezPola();
      if (w === "l") rysujLotniska(); else if (w === "s") rysujSiec(); else rysujVfr();
    });
    $("#mapa-warstwy-btn").onclick = (e) => { e.stopPropagation(); $("#mapa-warstwy-panel").hidden = !$("#mapa-warstwy-panel").hidden; };
    document.addEventListener("click", (e) => { if (!e.target.closest("#mapa-warstwy-panel, #mapa-warstwy-btn")) $("#mapa-warstwy-panel").hidden = true; });
    json(dane("data/mapa/vfr/indeks.json")).then((d) => { VFR_IDX = new Set(d.kafle); rysujVfr(); })
      .catch(() => { VFR_IDX = new Set(); $("#mapa-vfr-info").textContent = "warstwa VFR jeszcze niedostępna"; });
    $("#mapa-siec").value = siecWybor;
    $("#mapa-podklad").value = LS.get("mapa-podklad", "icao");
    $("#mapa-siec").onchange = (e) => { siecWybor = e.target.value; LS.set("mapa-siec", siecWybor); odswiezSiec(); };
    $("#mapa-podklad").onchange = (e) => { ustawPodklad(e.target.value); LS.set("mapa-podklad", e.target.value); };
    $("#mapa-zamknij").onclick = () => { $("#mapa-panel").hidden = true; wybrane = null; };
    $("#mapa-szukaj").addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      const q = e.target.value.trim().toUpperCase(); const a = IDX && IDX.get(q);
      if (a) { mapa.setView([a[1], a[2]], Math.max(mapa.getZoom(), 10)); pokazLotnisko(q); e.target.value = ""; }
      else e.target.classList.add("zle");
    });
    $("#mapa-szukaj").addEventListener("input", (e) => e.target.classList.remove("zle"));
    Promise.all([
      json(dane("data/mapa/lotniska.json")).then((d) => { LOT = d; IDX = new Map(d.map((a) => [a[0], a])); rysujLotniska(); }),
      json(dane("data/mapa/sektory.json")).then((d) => { SEK = d; }),
    ]).catch((e) => status("Nie udało się wczytać danych mapy (" + e.message + ")", true)).finally(() => odswiezSiec());
  }
  function ustawPodklad(k) {
    const p = PODKLADY[k] || PODKLADY.icao;
    if (podklad) mapa.removeLayer(podklad);
    if (p.gl && window.maplibregl && L.maplibreGL) {
      podklad = L.maplibreGL({ style: p.gl, attribution: p.o.attribution, interactive: false }).addTo(mapa);
    } else podklad = L.tileLayer(p.gl ? PODKLADY.teren.u : p.u, p.gl ? PODKLADY.teren.o : p.o).addTo(mapa);
    document.getElementById("mapa").classList.toggle("ciemna", k === "ciemna");
  }
  function status(t, blad) { const s = $("#mapa-status"); s.textContent = t; s.classList.toggle("zle", !!blad); }

  // ------------------------------------------------------------ lotniska
  function rysujLotniska() {
    if (!LOT || !mapa) return;
    wLotniska.clearLayers();
    if (!warstwyVfr.l) return;
    const z = mapa.getZoom(), b = mapa.getBounds().pad(0.1);
    const maxTyp = z >= 10 ? 3 : z >= 8 ? 2 : z >= 6 ? 1 : 0;
    const widoczne = [];
    for (const a of LOT) {
      if (a[3] > maxTyp) continue;
      if (!b.contains([a[1], a[2]])) continue;
      widoczne.push(a);
      if (widoczne.length > 2500) break;
    }
    const etykiety = widoczne.length <= 350;
    for (const a of widoczne) {
      const r = [7, 5.5, 4, 3][a[3]];
      const m = L.circleMarker([a[1], a[2]], {
        radius: r, weight: 2, color: a[4] ? "#1f6fd1" : "#6b7785", fillColor: a[4] ? "#3d9bff" : "#c8d0d8", fillOpacity: 0.9,
      }).addTo(wLotniska);
      m.on("click", () => pokazLotnisko(a[0]));
      // na mapie tylko kod ICAO; pełna nazwa w dymku po najechaniu, gdy etykiet nie ma
      if (etykiety) m.bindTooltip(esc(a[0]), { permanent: true, direction: "right", className: "mapa-etykieta", offset: [6, 0] });
      else m.bindTooltip(`<b>${esc(a[0])}</b> ${esc(a[5])}${a[4] ? ` · ${a[4]} kart` : ""}`, { direction: "top" });
    }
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
  async function rysujVfr() {
    if (!mapa || !VFR_IDX) return;
    const nr = ++vfrNr, z = mapa.getZoom(), b = mapa.getBounds();
    const info = $("#mapa-vfr-info");
    if (z < 6 || !(warstwyVfr.a || warstwyVfr.p || warstwyVfr.n)) {
      wVfr.clearLayers(); info.textContent = z < 6 && VFR_IDX.size ? "przybliż, by zobaczyć warstwę VFR" : ""; return;
    }
    const klucze = [];
    for (let la = Math.floor((b.getSouth() + 90) / 10) * 10 - 90; la <= b.getNorth(); la += 10)
      for (let lo = Math.floor((b.getWest() + 180) / 10) * 10 - 180; lo <= b.getEast(); lo += 10)
        if (VFR_IDX.has(`${la}_${lo}`)) klucze.push(`${la}_${lo}`);
    const dane_ = await Promise.all(klucze.map(kafel));
    if (nr !== vfrNr) return;
    wVfr.clearLayers(); info.textContent = "";
    const bp = b.pad(0.2), byly = new Set();
    const etykiety = z >= 9;
    for (const d of dane_) {
      if (warstwyVfr.a) for (const a of d.a) {
        if (byly.has(a.i) || POMIN_P.has(a.t) || !warstwyVfr[grupaP(a.t)]) continue;
        byly.add(a.i);
        const pol = L.polygon(a.x, { ...stylP(a.t), interactive: true });
        if (!bp.intersects(pol.getBounds())) continue;
        pol.bindPopup(`<b>${esc(a.n)}</b><br>${esc(TYP_P[a.t] || "")}${KLASA[a.k] ? " · klasa " + KLASA[a.k] : ""}<br>${esc(a.d || "?")} – ${esc(a.g || "?")}`);
        pol.addTo(wVfr);
      }
      if (warstwyVfr.p && z >= 8) for (const p of d.p) {
        if (!bp.contains([p[1], p[2]])) continue;
        const ik = `<svg width="14" height="12" viewBox="0 0 14 12"><polygon points="7,1 13,11 1,11" fill="${p[3] ? "#1c5fb8" : "#fff"}" stroke="#1c5fb8" stroke-width="1.8"/></svg>`;
        const m = L.marker([p[1], p[2]], { icon: L.divIcon({ className: "mapa-vrp", html: ik + (etykiety ? `<span>${esc(p[0])}</span>` : ""), iconSize: null, iconAnchor: [7, 6] }) });
        m.bindPopup(`<b>${esc(p[0])}</b><br>Punkt VFR ${p[3] ? "obowiązkowy" : "na żądanie"}`).addTo(wVfr);
      }
      if (warstwyVfr.n && z >= 7) for (const n of d.n) {
        if (!bp.contains([n[4], n[5]])) continue;
        const html = `<span class="mapa-navaid ${n[2] === 2 ? "ndb" : ""}">${esc(n[0])}${etykiety && n[3] ? ` <small>${esc(n[3])}</small>` : ""}</span>`;
        L.marker([n[4], n[5]], { icon: L.divIcon({ className: "", html, iconSize: null, iconAnchor: [12, 8] }) })
          .bindPopup(`<b>${esc(n[0])}</b> ${esc(n[1])}<br>${esc(POMOC[n[2]] || "")} ${esc(n[3])}`).addTo(wVfr);
      }
    }
  }

  // ------------------------------------------------------------ sieci VATSIM / IVAO
  function rodzaj(cs) { const s = cs.split("_").pop(); return KOLOR[s] ? s : (s === "RMP" ? "GND" : s === "CTL" ? "CTR" : s); }
  function lotniskoZnaku(cs) {
    const p = cs.split("_")[0];
    if (IDX && IDX.has(p)) return p;
    if (p.length === 3 && IDX && IDX.has("K" + p)) return "K" + p;
    return null;
  }
  async function pobierzVatsim() {
    const d = await json(siec("https://data.vatsim.net/v3/vatsim-data.json"));
    const st = [];
    for (const c of d.controllers || []) {
      if (!c.facility || c.frequency === "199.998") continue;
      st.push({ cs: c.callsign, f: c.frequency, n: c.name, t: c.text_atis || [], r: rodzaj(c.callsign) });
    }
    for (const a of d.atis || []) st.push({ cs: a.callsign, f: a.frequency, n: a.name, t: a.text_atis || [], r: "ATIS", kod: a.atis_code });
    return st;
  }
  async function pobierzIvao() {
    const d = await json(siec("https://api.ivao.aero/v2/tracker/whazzup"));
    return ((d.clients || {}).atcs || []).map((c) => {
      const sesja = c.atcSession || {}, atis = c.atis || {};
      const lt = c.lastTrack || {};
      return { cs: c.callsign, f: sesja.frequency ? Number(sesja.frequency).toFixed(3) : "", n: "", t: atis.lines || [],
        r: rodzaj(c.callsign), kod: atis.revision || "", lat: lt.latitude, lon: lt.longitude };
    }).filter((s) => !/_OBS$/.test(s.cs));
  }
  async function odswiezSiec() {
    clearTimeout(licznik); licznik = null;
    if (!mapa || !widoczna) return;
    if (siecWybor === "BRAK") { stacje = []; rysujSiec(); status("Sieć wyłączona"); return; }
    status(`Wczytywanie ${siecWybor}…`);
    try {
      stacje = siecWybor === "IVAO" ? await pobierzIvao() : await pobierzVatsim();
      czas = new Date();
      status(`${siecWybor}: ${stacje.filter((s) => s.r !== "ATIS").length} stanowisk ATC · ${czas.toLocaleTimeString("pl-PL", { hour: "2-digit", minute: "2-digit" })}`);
    } catch (e) {
      stacje = [];
      status(`${siecWybor}: brak danych (${e.message})${!wApce && siecWybor === "IVAO" ? " – IVAO działa w aplikacji" : ""}`, true);
    }
    rysujSiec();
    if (wybrane) pokazLotnisko(wybrane, true);
    clearTimeout(licznik);
    licznik = widoczna ? setTimeout(odswiezSiec, 60000) : null;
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
      if (id.startsWith("@")) warstwa = L.circle(v.p, { radius: 250000, color: kol, weight: 1.5, fillOpacity: 0.06, dashArray: "6 4" });
      else warstwa = L.polygon(SEK.fir[id].g, { color: kol, weight: 1.5, fillOpacity: 0.07 });
      warstwa.bindPopup(`<div class="mapa-popup">${opisStacji(v.st)}${v.st.map(tekstStacji).join("")}</div>`, { maxWidth: 380 }).addTo(wSektory);
      const l = id.startsWith("@") ? v.p : SEK.fir[id].l;
      if (l) L.marker(l, { pane: "etykiety", interactive: false, icon: L.divIcon({ className: "mapa-sektor-et", html: `<span style="border-color:${kol}">${esc([...new Set(v.st.map((s) => s.cs))].join(" · "))}</span>`, iconSize: null }) }).addTo(wSektory);
    }
    for (const [k, v] of app) {
      const a = IDX && IDX.get(lotniskoZnaku(v.st[0].cs));
      let w;
      if (v.t) w = L.polygon(v.t.g, { color: KOLOR.APP, weight: 1.5, fillOpacity: 0.1 });
      else if (a) w = L.circle([a[1], a[2]], { radius: 55000, color: KOLOR.APP, weight: 1.5, fillOpacity: 0.1 });
      else continue;
      w.bindPopup(`<div class="mapa-popup">${opisStacji(v.st)}${v.st.map(tekstStacji).join("")}</div>`, { maxWidth: 380 }).addTo(wSektory);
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
      <div class="apt-kod">${esc(icao)}</div><div class="apt-nazwa">${esc(a ? a[5] : "")}</div>
      <div class="mapa-akcje">${a && a[4] ? `<a class="przycisk" href="#${esc(icao)}">Karty (${a[4]})</a>` : '<span class="szary maly">Brak kart w bazie</span>'}</div>
      <div id="mapa-karty-vfr"></div>
      <h3>METAR <span id="mapa-metar-zr" class="szary maly"></span></h3><pre id="mapa-metar" class="mapa-tekst">…</pre>
      <h3>${siecWybor === "BRAK" ? "Sieć wyłączona" : `ATC ${esc(siecWybor)}`}</h3>
      ${siecWybor === "BRAK" ? "" : tu.length ? tu.map((s) => `<div class="mapa-blok">${opisStacji([s])}${tekstStacji(s)}</div>`).join("")
        : '<div class="szary maly">Brak aktywnych stanowisk na tym lotnisku.</div>'}
      ${nad.length ? `<h3>Nad lotniskiem</h3>${nad.map((s) => `<div class="mapa-blok">${opisStacji([s])}${tekstStacji(s)}</div>`).join("")}` : ""}`;
    if (a && a[4]) json(dane(`data/apt/${encodeURIComponent(icao)}.json`)).then((apt) => {
      if (wybrane !== icao) return;
      const v = apt.karty.map((k, i) => [k, i]).filter(([k]) => /visual|vfr|\bvac\b|circuit|kr[ąa]g|pattern|vrp|reporting/i.test(k.n + " " + (k.o || "")));
      $("#mapa-karty-vfr").innerHTML = v.length ? `<h3>Karty VFR (kręgi, punkty)</h3>` +
        v.map(([k, i]) => `<a class="mapa-karta" href="#${esc(icao)}/${i}">${esc(k.n)}</a>`).join("") : "";
    }).catch(() => {});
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
    $("#mapa-metar").dataset.icao = icao;
    $("#mapa-metar-zr").textContent = zr;
  }

  window.Mapa = {
    pokaz(icao) {
      document.body.classList.add("widok-mapy"); $("#mapa-widok").hidden = false;
      widoczna = true;
      const nowa = zbuduj() !== false; setTimeout(() => mapa.invalidateSize(), 0);
      document.title = "Mapa – Charty";
      if (icao && IDX && IDX.get(icao)) { const a = IDX.get(icao); mapa.setView([a[1], a[2]], 10); pokazLotnisko(icao); }
      if (!nowa && !licznik) odswiezSiec();
    },
    ukryj() {
      widoczna = false; clearTimeout(licznik); licznik = null; document.body.classList.remove("widok-mapy"); $("#mapa-widok").hidden = true; },
  };
})();

// ------------------------------------------------------------ pozycja samolotu z symulatora (tylko w aplikacji)
(() => {
  if (!window.__TAURI__) return;
  const $ = (s) => document.querySelector(s);
  const SAMOLOT = (hdg, r = 34) => `<svg width="${r}" height="${r}" viewBox="0 0 40 40" style="transform:rotate(${hdg}deg)">
    <path d="M20 2 L23 15 L37 22 L37 25 L23 21 L22.5 31 L27 34 L27 36.5 L20 34.5 L13 36.5 L13 34 L17.5 31 L17 21 L3 25 L3 22 L17 15 Z"
      fill="#ff2fb3" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>`;
  const ikona = (hdg, r) => L.divIcon({ className: "samolot", html: SAMOLOT(hdg, r), iconSize: [r, r], iconAnchor: [r / 2, r / 2] });
  const LS = { get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }, set: (k, v) => localStorage.setItem(k, JSON.stringify(v)) };
  let sledz = LS.get("mapa-sledz", true), znacznik = null, mini = null, miniZnacznik = null, miniUkryta = LS.get("mini-ukryta", false);

  // pasek mapy: stan połączenia + śledzenie
  const pasek = document.querySelector(".mapa-pasek");
  const box = document.createElement("span");
  box.className = "mapa-xp";
  box.innerHTML = `<button id="xp-stan" class="przycisk-mapa" type="button" title="Ustaw adres komputera z X-Plane">✈ X-Plane: czekam…</button>
    <label title="Mapa podąża za samolotem"><input type="checkbox" id="xp-sledz"> śledź</label>`;
  pasek.insertBefore(box, document.getElementById("mapa-szukaj"));
  $("#xp-sledz").checked = sledz;
  $("#xp-sledz").onchange = (e) => { sledz = e.target.checked; LS.set("mapa-sledz", sledz); };
  $("#xp-stan").onclick = async () => {
    const teraz = await window.KARTY_XPLANE();
    const n = prompt("Adres IP komputera z X-Plane 12 (puste = ten komputer).\nW X-Plane włącz: Settings → Network → Accept incoming connections.", teraz || "");
    if (n !== null) await window.KARTY_XPLANE(n);
  };

  function mapaGlowna() { const el = document.getElementById("mapa"); return el && el._leaflet_id ? window.__mapaLeaflet : null; }

  // mini-mapa przy kartach
  function zbudujMini() {
    if (mini) return;
    const w = document.createElement("div");
    w.id = "mini"; w.innerHTML = `<div class="mini-pasek"><span id="mini-info"></span><button id="mini-x" class="ikona" title="Ukryj/pokaż mapę">▾</button></div><div id="mini-mapa"></div>`;
    document.getElementById("podglad").appendChild(w);
    mini = L.map("mini-mapa", { zoomControl: false, attributionControl: false }).setView([52, 20], 14);
    if (window.maplibregl && L.maplibreGL) L.maplibreGL({ style: "styl-icao.json", interactive: false }).addTo(mini);
    else L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png").addTo(mini);
    $("#mini-x").onclick = () => { miniUkryta = !miniUkryta; LS.set("mini-ukryta", miniUkryta); w.classList.toggle("zwinieta", miniUkryta); setTimeout(() => mini.invalidateSize(), 50); };
    w.classList.toggle("zwinieta", miniUkryta);
  }

  window.addEventListener("pozycja", (e) => {
    const p = e.detail;
    const st = $("#xp-stan");
    if (!p) {
      st.textContent = "✈ X-Plane: brak połączenia"; st.classList.remove("ok");
      const m = mapaGlowna(); if (m && znacznik) { m.removeLayer(znacznik); znacznik = null; }
      const w = document.getElementById("mini"); if (w) w.hidden = true;
      return;
    }
    st.textContent = `✈ GS ${p.gs} kt · ${p.alt} ft · HDG ${String(Math.round(p.hdg)).padStart(3, "0")}`; st.classList.add("ok");
    const m = mapaGlowna();
    if (m) {
      if (!znacznik) znacznik = L.marker([p.lat, p.lon], { icon: ikona(p.hdg, 34), zIndexOffset: 2000, interactive: false }).addTo(m);
      else { znacznik.setLatLng([p.lat, p.lon]); znacznik.setIcon(ikona(p.hdg, 34)); }
      if (sledz && !document.getElementById("mapa-widok").hidden) m.panTo([p.lat, p.lon], { animate: false });
    }
    // przy otwartej karcie: mini-mapa z pozycją
    if (document.body.classList.contains("karta") || !document.getElementById("pdf").hidden) {
      zbudujMini();
      const w = document.getElementById("mini"); w.hidden = false;
      if (!miniZnacznik) miniZnacznik = L.marker([p.lat, p.lon], { icon: ikona(p.hdg, 28), interactive: false }).addTo(mini);
      else { miniZnacznik.setLatLng([p.lat, p.lon]); miniZnacznik.setIcon(ikona(p.hdg, 28)); }
      const z = p.gs > 250 ? 9 : p.gs > 120 ? 11 : p.gs > 40 ? 13 : 15;
      mini.setView([p.lat, p.lon], z, { animate: false });
      $("#mini-info").textContent = `GS ${p.gs} kt · ${p.alt} ft · HDG ${String(Math.round(p.hdg)).padStart(3, "0")}`;
    }
  });
})();
