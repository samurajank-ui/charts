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
    teren: { n: "Teren (VFR)", u: "https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png", o: { maxZoom: 17, subdomains: "abc",
      attribution: 'Mapa: © <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA), dane © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' } },
    osm: { n: "Mapa drogowa", u: "https://tile.openstreetmap.org/{z}/{x}/{y}.png", o: { maxZoom: 19,
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' } },
    ciemna: { n: "Ciemna", u: "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png", o: { maxZoom: 19, subdomains: "abcd",
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> © <a href="https://carto.com/attributions">CARTO</a>' } },
  };
  const KOLOR = { CTR: "#3d9bff", FSS: "#7c6cff", APP: "#ff9f43", DEP: "#ff9f43", TWR: "#ff5c5c", GND: "#8fd16a", DEL: "#3dd6d0", ATIS: "#ffd166" };
  const LITERA = { DEL: "D", GND: "G", TWR: "T", ATIS: "A" };
  const KOLEJ_ST = ["ATIS", "DEL", "GND", "TWR", "APP", "DEP", "CTR", "FSS"];

  let mapa = null, podklad = null, wLotniska, wSektory, wStacje;
  let LOT = null, IDX = null, SEK = null;
  let widoczna = false;
  let stacje = [], siecWybor = LS.get("mapa-siec", "VATSIM"), czas = null, licznik = null, wybrane = null;

  async function json(u) { const r = await fetch(u, { cache: "no-cache" }); if (!r.ok) throw new Error(r.status); return r.json(); }
  async function tekst(u) { const r = await fetch(u, { cache: "no-cache" }); if (!r.ok) throw new Error(r.status); return r.text(); }

  // ------------------------------------------------------------ budowa widoku
  function zbuduj() {
    if (mapa) return false;
    mapa = L.map("mapa", { zoomControl: true, worldCopyJump: true, preferCanvas: true }).setView(LS.get("mapa-widok", [52, 19, 6]).slice(0, 2), LS.get("mapa-widok", [52, 19, 6])[2]);
    ustawPodklad(LS.get("mapa-podklad", "teren"));
    wSektory = L.layerGroup().addTo(mapa);
    wLotniska = L.layerGroup().addTo(mapa);
    wStacje = L.layerGroup().addTo(mapa);
    mapa.createPane("etykiety").style.zIndex = 660;
    mapa.on("moveend", () => { const c = mapa.getCenter(); LS.set("mapa-widok", [+c.lat.toFixed(3), +c.lng.toFixed(3), mapa.getZoom()]); rysujLotniska(); });
    $("#mapa-siec").value = siecWybor;
    $("#mapa-podklad").value = LS.get("mapa-podklad", "teren");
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
    const p = PODKLADY[k] || PODKLADY.teren;
    if (podklad) mapa.removeLayer(podklad);
    podklad = L.tileLayer(p.u, p.o).addTo(mapa);
    document.getElementById("mapa").classList.toggle("ciemna", k === "ciemna");
  }
  function status(t, blad) { const s = $("#mapa-status"); s.textContent = t; s.classList.toggle("zle", !!blad); }

  // ------------------------------------------------------------ lotniska
  function rysujLotniska() {
    if (!LOT || !mapa) return;
    wLotniska.clearLayers();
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
      m.bindTooltip(`<b>${esc(a[0])}</b> ${esc(a[5])}${a[4] ? ` · ${a[4]} kart` : ""}`,
        etykiety ? { permanent: true, direction: "right", className: "mapa-etykieta", offset: [6, 0] } : { direction: "top" });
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
      <h3>METAR <span id="mapa-metar-zr" class="szary maly"></span></h3><pre id="mapa-metar" class="mapa-tekst">…</pre>
      <h3>${siecWybor === "BRAK" ? "Sieć wyłączona" : `ATC ${esc(siecWybor)}`}</h3>
      ${siecWybor === "BRAK" ? "" : tu.length ? tu.map((s) => `<div class="mapa-blok">${opisStacji([s])}${tekstStacji(s)}</div>`).join("")
        : '<div class="szary maly">Brak aktywnych stanowisk na tym lotnisku.</div>'}
      ${nad.length ? `<h3>Nad lotniskiem</h3>${nad.map((s) => `<div class="mapa-blok">${opisStacji([s])}${tekstStacji(s)}</div>`).join("")}` : ""}`;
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
