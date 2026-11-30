"use strict";
// Plan lotu z SimBrief: pobieranie najnowszego OFP po nazwie użytkownika / Pilot ID (bez hasła),
// lista zapisanych planów i trasa z punktami na mapie.
(() => {
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const LS = { get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }, set: (k, v) => localStorage.setItem(k, JSON.stringify(v)) };
  const siec = (window.KARTY_ZRODLO && window.KARTY_ZRODLO.siec) || ((u) => u);
  const MAKS = 12;

  let plany = LS.get("plany", []), aktywny = LS.get("plan-akt", null), pokazTrase = LS.get("plan-pokaz", true);
  let warstwa = null;

  // ---------------------------------------------------------------- pobieranie z SimBrief
  const lista = (x) => (Array.isArray(x) ? x : x ? [x] : []);
  const liczba = (x) => (x === "" || x == null ? null : Number(x));
  function zOfp(o) {
    const g = o.general || {}, p = o.params || {};
    const lot = (a) => (a && a.icao_code ? { icao: a.icao_code, nazwa: a.name || "", lat: +a.pos_lat, lon: +a.pos_long, rwy: a.plan_rwy || "" } : null);
    const pkt = lista(o.navlog && o.navlog.fix).map((f) => [f.ident, +f.pos_lat, +f.pos_long, liczba(f.altitude_feet), f.type || "", f.via_airway || "",
      f.is_sid_star === "1" || f.is_sid_star === 1 ? 1 : 0, f.name || "", f.frequency || ""]).filter((f) => isFinite(f[1]) && isFinite(f[2]));
    const z = lot(o.origin), cel = lot(o.destination), zap = lot(o.alternate);
    return {
      id: String(p.request_id || p.time_generated || Date.now()),
      cs: (o.atc && o.atc.callsign) || `${g.icao_airline || ""}${g.flight_number || ""}`,
      z, cel, zap, trasa: g.route || "", fl: liczba(g.initial_altitude), dyst: liczba(g.air_distance) || liczba(g.route_distance),
      airac: p.airac || "", czas: liczba(p.time_generated) || Math.floor(Date.now() / 1000), typ: (o.aircraft && o.aircraft.icaocode) || "",
      pkt,
    };
  }
  async function pobierz() {
    const ident = $("#plan-user").value.trim();
    const info = $("#plan-info");
    if (!ident) { info.textContent = "Wpisz nazwę użytkownika SimBrief albo Pilot ID."; info.className = "plan-info zle"; return; }
    LS.set("simbrief-user", ident);
    const par = /^\d+$/.test(ident) ? "userid=" + ident : "username=" + encodeURIComponent(ident);
    info.textContent = "Pobieranie z SimBrief…"; info.className = "plan-info";
    $("#plan-pobierz").disabled = true;
    try {
      const r = await fetch(siec(`https://www.simbrief.com/api/xml.fetcher.php?${par}&json=1`), { cache: "no-store" });
      const o = await r.json().catch(() => null);
      if (!o) throw new Error(`HTTP ${r.status}`);
      if (o.fetch && o.fetch.status && !/success/i.test(o.fetch.status)) throw new Error(o.fetch.status);
      const pl = zOfp(o);
      if (!pl.z || !pl.cel) throw new Error("plan bez lotnisk");
      plany = [pl, ...plany.filter((x) => x.id !== pl.id)].slice(0, MAKS);
      aktywny = pl.id; LS.set("plany", plany); LS.set("plan-akt", aktywny);
      info.textContent = `Pobrano: ${pl.cs || ""} ${pl.z.icao} → ${pl.cel.icao}`; info.className = "plan-info ok";
      pokazTrase = true; LS.set("plan-pokaz", true);
      rysuj(); rysujTrase(true);
    } catch (e) {
      info.textContent = /not found|no flight|user/i.test(e.message) ? "SimBrief nie znalazł planu dla tego użytkownika – wygeneruj OFP na simbrief.com." :
        `Nie udało się pobrać planu (${e.message}).${window.__TAURI__ ? "" : " Na stronie internetowej SimBrief może blokować pobieranie – użyj aplikacji."}`;
      info.className = "plan-info zle";
    } finally { $("#plan-pobierz").disabled = false; }
  }

  // ---------------------------------------------------------------- panel
  const czasTemu = (t) => {
    const m = Math.round((Date.now() / 1000 - t) / 60);
    return m < 60 ? `${m} min temu` : m < 1440 ? `${Math.round(m / 60)} h temu` : new Date(t * 1000).toLocaleDateString("pl-PL");
  };
  function rysuj() {
    const akt = plany.find((p) => p.id === aktywny);
    $("#plan-lista").innerHTML = plany.length ? plany.map((p) => `
      <li class="${p.id === aktywny ? "akt" : ""}" data-id="${esc(p.id)}">
        <div class="pl-t"><b>${esc(p.z.icao)} <span>→</span> ${esc(p.cel.icao)}</b><span>${esc(p.cs)}${p.typ ? " · " + esc(p.typ) : ""}${p.fl ? " · FL" + Math.round(p.fl / 100) : ""} · ${czasTemu(p.czas)}</span></div>
        <button class="btn btn-ikona" data-usun="${esc(p.id)}" title="Usuń plan"><svg class="ik"><use href="#i-x"/></svg></button>
      </li>`).join("") : '<li class="pl-pusto">Brak zapisanych planów – pobierz najnowszy z SimBrief.</li>';
    const s = $("#plan-szczegoly");
    if (!akt) { s.hidden = true; return; }
    s.hidden = false;
    const lot = (a, et) => a ? `<a class="pl-lot" href="#${esc(a.icao)}"><small>${et}</small><b>${esc(a.icao)}</b>${a.rwy ? `<span>RWY ${esc(a.rwy)}</span>` : ""}</a>` : "";
    s.innerHTML = `
      <div class="pl-loty">${lot(akt.z, "Odlot")}${lot(akt.cel, "Przylot")}${lot(akt.zap, "Zapasowe")}</div>
      <div class="pl-dane"><span class="pill">${akt.dyst ? akt.dyst + " NM" : ""}</span>${akt.fl ? `<span class="pill">FL${Math.round(akt.fl / 100)}</span>` : ""}
        <span class="pill">${akt.pkt.length} punktów</span>${akt.airac ? `<span class="pill airac">AIRAC ${esc(akt.airac)}</span>` : ""}</div>
      <pre class="mapa-tekst pl-trasa">${esc(akt.trasa)}</pre>
      <div class="pl-akcje">
        <label><input type="checkbox" id="plan-pokaz" ${pokazTrase ? "checked" : ""}> Trasa na mapie</label>
        <button id="plan-dopasuj" class="btn"><svg class="ik"><use href="#i-mapa"/></svg><span>Pokaż całą trasę</span></button>
      </div>`;
  }

  function zbudujPanel() {
    const box = document.createElement("span");
    box.className = "plan-lotu";
    box.innerHTML = `<button id="plan-btn" class="btn" type="button" title="Plan lotu z SimBrief"><svg class="ik"><use href="#i-samolot"/></svg><span>Plan lotu</span></button>
      <div id="plan-panel" hidden>
        <div class="wp-tytul">Plan lotu z SimBrief</div>
        <div class="pl-pobierz">
          <input id="plan-user" type="text" placeholder="Nazwa użytkownika lub Pilot ID" autocomplete="off" spellcheck="false">
          <button id="plan-pobierz" class="btn btn-glowny" type="button"><svg class="ik"><use href="#i-pobierz"/></svg><span>Pobierz</span></button>
        </div>
        <div id="plan-info" class="plan-info">Pobiera najnowszy plan (OFP) wygenerowany na simbrief.com. Hasło nie jest potrzebne.</div>
        <ul id="plan-lista" class="pl-lista"></ul>
        <div id="plan-szczegoly" hidden></div>
      </div>`;
    const miejsce = document.querySelector(".mapa-warstwy");
    miejsce.after(box);
    $("#plan-user").value = LS.get("simbrief-user", "");
    $("#plan-btn").onclick = (e) => { e.stopPropagation(); $("#plan-panel").hidden = !$("#plan-panel").hidden; if (!$("#plan-panel").hidden) rysuj(); };
    document.addEventListener("click", (e) => { if (!e.target.closest("#plan-panel, #plan-btn")) $("#plan-panel").hidden = true; });
    $("#plan-pobierz").onclick = pobierz;
    $("#plan-user").addEventListener("keydown", (e) => { if (e.key === "Enter") pobierz(); });
    $("#plan-panel").addEventListener("click", (e) => {
      const u = e.target.closest("[data-usun]");
      if (u) {
        e.stopPropagation();
        plany = plany.filter((p) => p.id !== u.dataset.usun); LS.set("plany", plany);
        if (aktywny === u.dataset.usun) { aktywny = plany[0] ? plany[0].id : null; LS.set("plan-akt", aktywny); }
        rysuj(); rysujTrase(); return;
      }
      const li = e.target.closest("li[data-id]");
      if (li) { aktywny = li.dataset.id; LS.set("plan-akt", aktywny); rysuj(); rysujTrase(true); return; }
      if (e.target.closest("#plan-dopasuj")) rysujTrase(true);
    });
    $("#plan-panel").addEventListener("change", (e) => {
      if (e.target.id === "plan-pokaz") { pokazTrase = e.target.checked; LS.set("plan-pokaz", pokazTrase); rysujTrase(); }
    });
    rysuj();
  }

  // ---------------------------------------------------------------- trasa na mapie
  function rysujTrase(dopasuj) {
    const mapa = window.__mapaLeaflet;
    if (!mapa) return;
    if (warstwa) { mapa.removeLayer(warstwa); warstwa = null; }
    const akt = plany.find((p) => p.id === aktywny);
    if (!akt || !pokazTrase) return;
    warstwa = L.layerGroup().addTo(mapa);
    const pts = [[akt.z.lat, akt.z.lon], ...akt.pkt.map((f) => [f[1], f[2]]), [akt.cel.lat, akt.cel.lon]];
    // dzielenie trasy na antypołudniku (lot nad Pacyfikiem)
    const ciag = [pts[0]];
    for (let i = 1; i < pts.length; i++) { let [la, lo] = pts[i]; const p = ciag[ciag.length - 1][1]; while (lo - p > 180) lo -= 360; while (lo - p < -180) lo += 360; ciag.push([la, lo]); }
    L.polyline(ciag, { color: "#ffffff", weight: 7, opacity: 0.9, interactive: false }).addTo(warstwa);
    L.polyline(ciag, { color: "#d4119a", weight: 3.5, opacity: 1, interactive: false }).addTo(warstwa);
    akt.pkt.forEach((f, i) => {
      const [id, la, lo, alt, typ, via, sidstar, nazwa, czest] = f;
      if (typ === "apt") return;
      const toc = /^(TOC|TOD|T\/C|T\/D)$/.test(id);
      const ll = ciag[i + 1];
      const m = L.marker(ll, { pane: "etykiety", icon: L.divIcon({ className: "pl-pkt" + (toc ? " toc" : sidstar ? " ss" : ""),
        html: `<i></i><span>${esc(id)}</span>`, iconSize: null, iconAnchor: [5, 5] }) });
      m.bindPopup(`<b>${esc(id)}</b>${nazwa && nazwa !== id ? ` – ${esc(nazwa)}` : ""}<br>${via && via !== "DCT" ? "Droga: " + esc(via) + "<br>" : via === "DCT" ? "Bezpośrednio (DCT)<br>" : ""}${alt != null ? "Wysokość planowana: " + (alt >= 18000 ? "FL" + Math.round(alt / 100) : alt + " ft") : ""}${czest ? "<br>Częstotliwość: " + esc(czest) : ""}`);
      m.addTo(warstwa);
    });
    for (const [a, et] of [[akt.z, "odlot"], [akt.cel, "przylot"]])
      L.marker([a.lat, a.lon], { pane: "etykiety", icon: L.divIcon({ className: "pl-apt", html: `<span>${esc(a.icao)}</span>`, iconSize: null, iconAnchor: [0, 0] }) })
        .bindPopup(`<b>${esc(a.icao)}</b> ${esc(a.nazwa)}<br>${et}${a.rwy ? " · RWY " + esc(a.rwy) : ""}<br><a href="#${esc(a.icao)}">Karty lotniska</a>`).addTo(warstwa);
    if (dopasuj) mapa.fitBounds(L.latLngBounds(ciag), { padding: [40, 40] });
  }

  document.addEventListener("DOMContentLoaded", zbudujPanel);
  if (document.readyState !== "loading") zbudujPanel();
  // mapa powstaje przy pierwszym otwarciu – wtedy dorysuj trasę
  const czekaj = setInterval(() => {
    const m = window.__mapaLeaflet; if (!m) return;
    clearInterval(czekaj); rysujTrase();
    const klasa = () => m.getContainer().classList.toggle("pl-bez-nazw", m.getZoom() < 7);
    m.on("zoomend", klasa); klasa();
  }, 500);
})();
