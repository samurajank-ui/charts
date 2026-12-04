"use strict";
// Plany lotu z SimBrief:
//  * pobieranie najnowszego OFP po nazwie użytkownika / Pilot ID (bez hasła),
//  * historia lotów (zakładka „Loty”, #loty) ze statystykami,
//  * automatyczne przypinanie kart: odlot – karty lotniska i SID, przylot – STAR, podejścia na planowany pas i karty lotniska,
//  * trasa z punktami na mapie.
(() => {
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const LS = { get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }, set: (k, v) => localStorage.setItem(k, JSON.stringify(v)) };
  const Z = window.KARTY_ZRODLO || {};
  const siec = Z.siec || ((u) => u);
  const dane = Z.dane || ((u) => u);
  const MAKS = 300;

  let plany = LS.get("plany", []), aktywny = LS.get("plan-akt", null), pokazTrase = LS.get("plan-pokaz", true);
  let warstwa = null, komunikat = null;
  const akt = () => plany.find((p) => p.id === aktywny);
  function zapisz() { LS.set("plany", plany); LS.set("plan-akt", aktywny); }

  // ---------------------------------------------------------------- SimBrief
  const lista = (x) => (Array.isArray(x) ? x : x ? [x] : []);
  const liczba = (x) => (x === "" || x == null || isNaN(+x) ? null : Number(x));
  function zOfp(o) {
    const g = o.general || {}, p = o.params || {}, t = o.times || {};
    const lot = (a) => (a && a.icao_code ? { icao: a.icao_code, nazwa: a.name || "", lat: +a.pos_lat, lon: +a.pos_long, rwy: a.plan_rwy || "" } : null);
    const pkt = lista(o.navlog && o.navlog.fix).map((f) => [f.ident, +f.pos_lat, +f.pos_long, liczba(f.altitude_feet), f.type || "", f.via_airway || "",
      f.is_sid_star === "1" || f.is_sid_star === 1 ? 1 : 0, f.name || "", f.frequency || ""]).filter((f) => isFinite(f[1]) && isFinite(f[2]));
    // SID = droga pierwszych punktów procedury, STAR = ostatnich
    const ss = pkt.filter((f) => f[6] && f[5] && f[5] !== "DCT");
    const sid = ss.length && pkt.indexOf(ss[0]) < pkt.length / 2 ? ss[0][5] : "";
    const ost = ss.length ? ss[ss.length - 1] : null;
    const star = ost && pkt.indexOf(ost) >= pkt.length / 2 && ost[5] !== sid ? ost[5] : "";
    return {
      id: String(p.request_id || p.time_generated || Date.now()),
      cs: (o.atc && o.atc.callsign) || `${g.icao_airline || ""}${g.flight_number || ""}`,
      z: lot(o.origin), cel: lot(o.destination), zap: lot(o.alternate),
      trasa: g.route || "", fl: liczba(g.initial_altitude), dyst: liczba(g.air_distance) || liczba(g.route_distance),
      airac: p.airac || "", czas: liczba(p.time_generated) || Math.floor(Date.now() / 1000), typ: (o.aircraft && o.aircraft.icaocode) || "",
      rej: (o.aircraft && o.aircraft.reg) || "", czasLotu: liczba(t.est_time_enroute), odlot: liczba(t.sched_out), sid, star,
      paliwo: o.fuel ? liczba(o.fuel.plan_ramp) : null, jedn: (p.units || "kgs"), pkt,
      pdf: o.files && o.files.directory && o.files.pdf && o.files.pdf.link ? o.files.directory + o.files.pdf.link : "",
    };
  }
  async function pobierz(ident, info) {
    ident = (ident || "").trim();
    const pokaz = (t, kl = "") => {
      komunikat = { t, kl };
      for (const el of [info, $("#loty-info"), $("#plan-info")]) if (el) { el.textContent = t; el.className = "plan-info " + kl; }
    };
    if (!ident) { pokaz("Wpisz nazwę użytkownika SimBrief albo Pilot ID.", "zle"); return null; }
    LS.set("simbrief-user", ident);
    const par = /^\d+$/.test(ident) ? "userid=" + ident : "username=" + encodeURIComponent(ident);
    pokaz("Pobieranie z SimBrief…");
    try {
      const r = await fetch(siec(`https://www.simbrief.com/api/xml.fetcher.php?${par}&json=1`), { cache: "no-store" });
      const o = await r.json().catch(() => null);
      if (!o) throw new Error(`HTTP ${r.status}`);
      if (o.fetch && o.fetch.status && !/success/i.test(o.fetch.status)) throw new Error(o.fetch.status);
      const pl = zOfp(o);
      // pełny OFP (HTML z SimBrief) – osobno, ostatnie 10 planów
      if (o.text && o.text.plan_html) {
        try {
          localStorage.setItem("ofp-" + pl.id, o.text.plan_html);
          const lista = [pl.id, ...LS.get("ofp-lista", []).filter((x) => x !== pl.id)];
          for (const st of lista.slice(10)) localStorage.removeItem("ofp-" + st);
          LS.set("ofp-lista", lista.slice(0, 10));
        } catch { /* brak miejsca */ }
      }
      if (!pl.z || !pl.cel) throw new Error("plan bez lotnisk");
      const nowy = !plany.some((x) => x.id === pl.id);
      plany = [pl, ...plany.filter((x) => x.id !== pl.id)].slice(0, MAKS);
      aktywny = pl.id; pokazTrase = true; LS.set("plan-pokaz", true); zapisz();
      const n = await przypnij(pl);
      pokaz(`${nowy ? "Pobrano" : "Odświeżono"}: ${pl.cs || ""} ${pl.z.icao} → ${pl.cel.icao}. Przypięto karty: ${pl.z.icao} ${n[0]}, ${pl.cel.icao} ${n[1]}.`, "ok");
      odswiezWszystko(true);
      pokaz(komunikat.t, komunikat.kl);
      return pl;
    } catch (e) {
      pokaz(/not found|no flight|user/i.test(e.message) ? "SimBrief nie znalazł planu dla tego użytkownika – wygeneruj OFP na simbrief.com." :
        `Nie udało się pobrać planu (${e.message}).${window.__TAURI__ ? "" : " Na stronie internetowej SimBrief może blokować pobieranie – użyj aplikacji."}`, "zle");
      return null;
    }
  }

  // ---------------------------------------------------------------- przypinanie kart
  const pasOk = (k, rwy) => !rwy || !(k.r && k.r.length) || k.r.some((r) => r === rwy || r.replace(/[LRC]$/, "") === rwy.replace(/[LRC]$/, "") && !/[LRC]$/.test(r));
  const zgodnaProc = (k, nazwa) => nazwa && (k.p || []).some((p) => p === nazwa || p.slice(0, 4) + p.slice(-2) === nazwa.slice(0, 4) + nazwa.slice(-2));
  const GND_GLOWNE = /Aerodrome Chart|Ground Movement|Airport Diagram|Parking|Docking|Taxi/i;
  async function przypnij(pl) {
    const wynik = [0, 0];
    for (const [i, lot, rodzaj] of [[0, pl.z, "odlot"], [1, pl.cel, "przylot"]]) {
      try {
        const apt = await (await fetch(dane(`data/apt/${encodeURIComponent(lot.icao)}.json`), { cache: "no-cache" })).json();
        const k = apt.karty || [];
        let wyb = k.filter((x) => x.c === "GND" && GND_GLOWNE.test(x.n)).slice(0, 4);
        if (rodzaj === "odlot") {
          let sid = k.filter((x) => x.c === "SID" && zgodnaProc(x, pl.sid));
          if (!sid.length) sid = k.filter((x) => x.c === "SID" && lot.rwy && (x.r || []).length && pasOk(x, lot.rwy));
          wyb = wyb.concat(sid.slice(0, 4));
        } else {
          let star = k.filter((x) => x.c === "STAR" && zgodnaProc(x, pl.star));
          if (!star.length) star = k.filter((x) => x.c === "STAR" && lot.rwy && (x.r || []).length && pasOk(x, lot.rwy));
          const app = k.filter((x) => x.c === "APP" && lot.rwy && (x.r || []).includes(lot.rwy));
          wyb = wyb.concat(star.slice(0, 4), app.slice(0, 6));
        }
        if (!wyb.length) continue;
        const pin = LS.get("pin", {});
        pin[lot.icao] = [...new Set([...(pin[lot.icao] || []), ...wyb.map((x) => x.u)])];
        LS.set("pin", pin);
        wynik[i] = wyb.length;
      } catch { /* lotnisko bez kart w bazie */ }
    }
    return wynik;
  }

  // ---------------------------------------------------------------- wspólne kawałki
  const czasTemu = (t) => {
    const m = Math.round((Date.now() / 1000 - t) / 60);
    return m < 1 ? "przed chwilą" : m < 60 ? `${m} min temu` : m < 1440 ? `${Math.round(m / 60)} h temu` : new Date(t * 1000).toLocaleDateString("pl-PL", { day: "numeric", month: "short", year: "numeric" });
  };
  const fl = (x) => (x ? "FL" + Math.round(x / 100) : "");
  const hhmm = (s) => (s ? `${Math.floor(s / 3600)} h ${String(Math.round((s % 3600) / 60)).padStart(2, "0")} min` : "");
  const lotKafel = (a, et, rwy) => a ? `<a class="pl-lot" href="#${esc(a.icao)}/PIN" title="Przypięte karty ${esc(a.icao)}"><small>${et}</small><b>${esc(a.icao)}</b><span>${esc(rwy || "")}</span></a>` : "";

  // ---------------------------------------------------------------- panel na mapie
  function rysujPanel() {
    const p = $("#plan-panel"); if (!p) return;
    const a = akt();
    $("#plan-lista").innerHTML = plany.slice(0, 6).map((x) => `
      <li class="${x.id === aktywny ? "akt" : ""}" data-id="${esc(x.id)}">
        <div class="pl-t"><b>${esc(x.z.icao)} <span>→</span> ${esc(x.cel.icao)}</b><span>${esc(x.cs)}${x.typ ? " · " + esc(x.typ) : ""}${x.fl ? " · " + fl(x.fl) : ""} · ${czasTemu(x.czas)}</span></div>
      </li>`).join("") || '<li class="pl-pusto">Brak planów – pobierz najnowszy z SimBrief.</li>';
    const s = $("#plan-szczegoly");
    if (!a) { s.hidden = true; return; }
    s.hidden = false;
    s.innerHTML = `
      <div class="pl-loty">${lotKafel(a.z, "Odlot", a.z.rwy && "RWY " + a.z.rwy)}${lotKafel(a.cel, "Przylot", a.cel.rwy && "RWY " + a.cel.rwy)}${lotKafel(a.zap, "Zapasowe")}</div>
      <div class="pl-dane">${a.sid ? `<span class="pill">SID ${esc(a.sid)}</span>` : ""}${a.star ? `<span class="pill">STAR ${esc(a.star)}</span>` : ""}
        ${a.dyst ? `<span class="pill">${a.dyst} NM</span>` : ""}${a.fl ? `<span class="pill">${fl(a.fl)}</span>` : ""}</div>
      <div class="pl-akcje">
        <label><input type="checkbox" id="plan-pokaz" ${pokazTrase ? "checked" : ""}> Trasa na mapie</label>
        <button id="plan-dopasuj" class="btn"><svg class="ik"><use href="#i-mapa"/></svg><span>Cała trasa</span></button>
      </div>
      <button id="plan-zdejmij" class="btn pl-zdejmij"><svg class="ik"><use href="#i-x"/></svg><span>Usuń lot z mapy (zostaje w historii)</span></button>
      <a class="pl-wiecej" href="#loty">Historia lotów i szczegóły →</a>`;
  }
  function zbudujPanel() {
    const miejsce = document.querySelector(".mapa-warstwy");
    if (!miejsce || $("#plan-btn")) return;
    const box = document.createElement("span");
    box.className = "plan-lotu";
    box.innerHTML = `<button id="plan-btn" class="btn" type="button" title="Plan lotu z SimBrief"><svg class="ik"><use href="#i-samolot"/></svg><span>Plan lotu</span></button>
      <div id="plan-panel" hidden>
        <div class="wp-tytul">Plan lotu z SimBrief</div>
        <div class="pl-pobierz">
          <input id="plan-user" type="text" placeholder="Nazwa użytkownika lub Pilot ID" autocomplete="off" spellcheck="false">
          <button id="plan-pobierz" class="btn btn-glowny" type="button"><svg class="ik"><use href="#i-pobierz"/></svg><span>Pobierz</span></button>
        </div>
        <div id="plan-info" class="plan-info">Pobiera najnowszy plan (OFP) z simbrief.com i przypina karty lotnisk. Hasło nie jest potrzebne.</div>
        <ul id="plan-lista" class="pl-lista"></ul>
        <div id="plan-szczegoly" hidden></div>
      </div>`;
    miejsce.after(box);
    $("#plan-user").value = LS.get("simbrief-user", "");
    $("#plan-btn").onclick = (e) => { e.stopPropagation(); $("#plan-panel").hidden = !$("#plan-panel").hidden; if (!$("#plan-panel").hidden) rysujPanel(); };
    document.addEventListener("click", (e) => { if (!e.target.closest("#plan-panel, #plan-btn")) $("#plan-panel").hidden = true; });
    const go = async () => { $("#plan-pobierz").disabled = true; await pobierz($("#plan-user").value, $("#plan-info")); $("#plan-pobierz").disabled = false; };
    $("#plan-pobierz").onclick = go;
    $("#plan-user").addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
    $("#plan-panel").addEventListener("click", (e) => {
      const li = e.target.closest("li[data-id]");
      if (li) { ustawAktywny(li.dataset.id, true); return; }
      if (e.target.closest("#plan-dopasuj")) rysujTrase(true);
      if (e.target.closest("#plan-zdejmij")) { e.stopPropagation(); zdejmijZMapy(); }
    });
    $("#plan-panel").addEventListener("change", (e) => {
      if (e.target.id === "plan-pokaz") { pokazTrase = e.target.checked; LS.set("plan-pokaz", pokazTrase); rysujTrase(); }
    });
    rysujPanel();
  }

  // ---------------------------------------------------------------- zakładka „Loty”
  function rysujLoty() {
    const w = $("#loty-widok"); if (!w) return;
    const a = akt();
    const dyst = plany.reduce((s, p) => s + (p.dyst || 0), 0);
    const czas = plany.reduce((s, p) => s + (p.czasLotu || 0), 0);
    const licz = {}; for (const p of plany) for (const x of [p.z.icao, p.cel.icao]) licz[x] = (licz[x] || 0) + 1;
    const top = Object.entries(licz).sort((x, y) => y[1] - x[1]).slice(0, 5);
    const typy = {}; for (const p of plany) if (p.typ) typy[p.typ] = (typy[p.typ] || 0) + 1;
    const topTyp = Object.entries(typy).sort((x, y) => y[1] - x[1])[0];
    w.innerHTML = `
      <div class="loty-wnetrze">
        <div class="loty-gora">
          <div><h1>Loty</h1><p class="szary">Plany z SimBrief zapisane w aplikacji. Każdy pobrany plan trafia do historii i przypina karty lotnisk.</p></div>
          <div class="pl-pobierz loty-pobierz">
            <input id="loty-user" type="text" placeholder="Nazwa użytkownika SimBrief lub Pilot ID" autocomplete="off" spellcheck="false" value="${esc(LS.get("simbrief-user", ""))}">
            <button id="loty-pobierz" class="btn btn-glowny"><svg class="ik"><use href="#i-pobierz"/></svg><span>Pobierz najnowszy plan</span></button>
          </div>
        </div>
        <div id="loty-info" class="plan-info ${komunikat ? komunikat.kl : ""}">${komunikat ? esc(komunikat.t) : ""}</div>
        <div class="loty-staty">
          <div class="stat"><b>${plany.length}</b><span>lotów</span></div>
          <div class="stat"><b>${dyst.toLocaleString("pl-PL")}</b><span>NM łącznie</span></div>
          <div class="stat"><b>${czas ? Math.round(czas / 3600).toLocaleString("pl-PL") : "–"}</b><span>godzin w powietrzu (plan)</span></div>
          <div class="stat"><b>${topTyp ? esc(topTyp[0]) : "–"}</b><span>najczęstszy samolot</span></div>
        </div>
        ${!a && plany.length ? '<div class="pusty-blok">Żaden lot nie jest teraz na mapie. Kliknij lot w historii albo ikonę mapy, żeby go pokazać.</div>' : ""}
        ${a ? `
        <section class="loty-akt">
          <div class="la-naglowek"><span class="pill airac">AKTUALNY LOT</span><b>${esc(a.cs)}</b><span class="szary">${esc(a.typ)}${a.rej ? " · " + esc(a.rej) : ""} · ${czasTemu(a.czas)}</span></div>
          <div class="pl-loty duze">${lotKafel(a.z, "Odlot · przypięte karty", (a.z.rwy ? "RWY " + a.z.rwy : "") + (a.sid ? " · " + a.sid : ""))}
            ${lotKafel(a.cel, "Przylot · przypięte karty", (a.cel.rwy ? "RWY " + a.cel.rwy : "") + (a.star ? " · " + a.star : ""))}${lotKafel(a.zap, "Zapasowe")}</div>
          <div class="pl-dane">${a.dyst ? `<span class="pill">${a.dyst} NM</span>` : ""}${a.fl ? `<span class="pill">${fl(a.fl)}</span>` : ""}${a.czasLotu ? `<span class="pill">${hhmm(a.czasLotu)}</span>` : ""}
            ${a.paliwo ? `<span class="pill">paliwo ${a.paliwo.toLocaleString("pl-PL")} ${esc(a.jedn)}</span>` : ""}<span class="pill">${a.pkt.length} punktów</span>${a.airac ? `<span class="pill airac">AIRAC ${esc(a.airac)}</span>` : ""}</div>
          <pre class="mapa-tekst pl-trasa">${esc(a.trasa)}</pre>
          <div class="la-akcje"><a class="btn btn-glowny" href="#mapa" data-mapa="${esc(a.id)}"><svg class="ik"><use href="#i-mapa"/></svg><span>Pokaż trasę na mapie</span></a>
            <button class="btn" data-przypnij="${esc(a.id)}"><svg class="ik"><use href="#i-gwiazda"/></svg><span>Przypnij karty ponownie</span></button>
            ${localStorage.getItem("ofp-" + a.id) ? `<button class="btn" data-ofp="${esc(a.id)}"><svg class="ik"><use href="#i-otworz"/></svg><span>OFP</span></button>` : ""}
            ${a.pdf ? `<a class="btn" href="${esc(a.pdf)}" target="_blank" rel="noopener"><span>OFP w PDF ↗</span></a>` : ""}
            <button class="btn pl-zdejmij" data-zdejmij="1"><svg class="ik"><use href="#i-x"/></svg><span>Usuń z mapy (zostaje w historii)</span></button></div>
        </section>` : ""}
        <div class="loty-kolumny">
          <section class="loty-historia">
            <h2>Historia lotów</h2>
            ${plany.length ? `<table class="loty-tab"><thead><tr><th>Data</th><th>Lot</th><th>Trasa</th><th>Samolot</th><th>Dystans</th><th>Poziom</th><th></th></tr></thead><tbody>
              ${plany.map((p) => `<tr class="${p.id === aktywny ? "akt" : ""}" data-id="${esc(p.id)}">
                <td>${new Date(p.czas * 1000).toLocaleDateString("pl-PL", { day: "2-digit", month: "2-digit", year: "numeric" })}</td>
                <td class="mono">${esc(p.cs)}</td>
                <td class="mono"><b>${esc(p.z.icao)}</b> <span class="szary">→</span> <b>${esc(p.cel.icao)}</b></td>
                <td class="mono">${esc(p.typ)}</td><td>${p.dyst ? p.dyst + " NM" : ""}</td><td class="mono">${fl(p.fl)}</td>
                <td class="akcje"><button class="btn btn-ikona" data-mapa="${esc(p.id)}" title="Pokaż na mapie"><svg class="ik"><use href="#i-mapa"/></svg></button>
                  <button class="btn btn-ikona" data-usun="${esc(p.id)}" title="Usuń z historii"><svg class="ik"><use href="#i-x"/></svg></button></td>
              </tr>`).join("")}</tbody></table>` : '<div class="pusty-blok">Historia jest pusta. Wygeneruj plan na simbrief.com i kliknij „Pobierz najnowszy plan”.</div>'}
          </section>
          <aside class="loty-boczne">
            <h2>Najczęstsze lotniska</h2>
            ${top.length ? `<div class="chipy">${top.map(([i, n]) => `<a class="chip" href="#${esc(i)}">${esc(i)} <span class="szary">${n}</span></a>`).join("")}</div>` : '<p class="szary maly">–</p>'}
            <h2>Jak to działa</h2>
            <ol class="loty-jak">
              <li>Wygeneruj plan lotu na <b>simbrief.com</b>.</li>
              <li>Kliknij <b>Pobierz najnowszy plan</b> – wystarczy nazwa użytkownika albo Pilot ID.</li>
              <li>Karty lotniska odlotu (SID na Twój pas) i przylotu (STAR i podejścia na planowany pas) zostaną przypięte – znajdziesz je w zakładce <b>★ Przypięte</b>.</li>
              <li>Trasa pojawi się na mapie razem z pozycją z X-Plane.</li>
            </ol>
          </aside>
        </div>
      </div>`;
  }
  function zdarzeniaLotow() {
    const w = $("#loty-widok"); if (!w || w.dataset.gotowe) return;
    w.dataset.gotowe = "1";
    w.addEventListener("click", async (e) => {
      const b = e.target.closest("[data-usun],[data-mapa],[data-przypnij],[data-zdejmij],[data-ofp],#loty-pobierz,tr[data-id]");
      if (!b) return;
      if (b.dataset.zdejmij) { zdejmijZMapy(); return; }
      if (b.dataset.ofp) { pokazOfp(b.dataset.ofp); return; }
      if (b.id === "loty-pobierz") { b.disabled = true; await pobierz($("#loty-user").value, $("#loty-info")); b.disabled = false; return; }
      if (b.dataset.usun) {
        e.stopPropagation();
        plany = plany.filter((p) => p.id !== b.dataset.usun);
        if (aktywny === b.dataset.usun) aktywny = plany[0] ? plany[0].id : null;
        zapisz(); odswiezWszystko(); return;
      }
      if (b.dataset.mapa) { e.preventDefault(); ustawAktywny(b.dataset.mapa); pokazTrase = true; LS.set("plan-pokaz", true); location.hash = "mapa"; setTimeout(() => rysujTrase(true), 400); return; }
      if (b.dataset.przypnij) { const p = plany.find((x) => x.id === b.dataset.przypnij); const n = await przypnij(p);
        $("#loty-info").textContent = `Przypięto karty: ${p.z.icao} ${n[0]}, ${p.cel.icao} ${n[1]}.`; $("#loty-info").className = "plan-info ok"; return; }
      if (b.dataset.id) ustawAktywny(b.dataset.id);
    });
    w.addEventListener("keydown", async (e) => { if (e.target.id === "loty-user" && e.key === "Enter") $("#loty-pobierz").click(); });
  }

  // ---------------------------------------------------------------- aktualny lot na ekranie startowym
  function rysujStartLot() {
    const start = $("#start"); if (!start) return;
    let s = $("#sekcja-lot");
    const a = akt();
    if (!a) { if (s) s.remove(); return; }
    if (!s) { s = document.createElement("div"); s.className = "sekcja"; s.id = "sekcja-lot"; start.prepend(s); }
    s.innerHTML = `<h2><svg class="ik"><use href="#i-samolot"/></svg>Aktualny lot <a class="sl-wiecej" href="#loty">${esc(a.cs)} →</a></h2>
      <div class="pl-loty">${lotKafel(a.z, "Odlot", a.z.rwy && "RWY " + a.z.rwy)}${lotKafel(a.cel, "Przylot", a.cel.rwy && "RWY " + a.cel.rwy)}</div>`;
  }

  // ---------------------------------------------------------------- trasa na mapie
  function rysujTrase(dopasuj) {
    const mapa = window.__mapaLeaflet;
    if (!mapa) return;
    if (warstwa) { mapa.removeLayer(warstwa); warstwa = null; }
    const a = akt();
    if (!a || !pokazTrase) return;
    warstwa = L.layerGroup().addTo(mapa);
    const pts = [[a.z.lat, a.z.lon], ...a.pkt.map((f) => [f[1], f[2]]), [a.cel.lat, a.cel.lon]];
    const ciag = [pts[0]];
    for (let i = 1; i < pts.length; i++) { let [la, lo] = pts[i]; const p = ciag[ciag.length - 1][1]; while (lo - p > 180) lo -= 360; while (lo - p < -180) lo += 360; ciag.push([la, lo]); }
    const ciemno = mapa.getContainer().classList.contains("tryb-ciemny");
    L.polyline(ciag, { color: ciemno ? "#05080c" : "#ffffff", weight: 7, opacity: 0.9, interactive: false }).addTo(warstwa);
    L.polyline(ciag, { color: "#d4119a", weight: 3.5, opacity: 1, interactive: false }).addTo(warstwa);
    a.pkt.forEach((f, i) => {
      const [id, , , alt, typ, via, sidstar, nazwa, czest] = f;
      if (typ === "apt") return;
      const toc = /^(TOC|TOD|T\/C|T\/D)$/.test(id);
      const m = L.marker(ciag[i + 1], { pane: "etykiety", icon: L.divIcon({ className: "pl-pkt" + (toc ? " toc" : sidstar ? " ss" : ""),
        html: `<i></i><span>${esc(id)}</span>`, iconSize: null, iconAnchor: [5, 5] }) });
      m.bindPopup(`<b>${esc(id)}</b>${nazwa && nazwa !== id ? ` – ${esc(nazwa)}` : ""}<br>${via && via !== "DCT" ? "Droga: " + esc(via) + "<br>" : via === "DCT" ? "Bezpośrednio (DCT)<br>" : ""}${alt != null ? "Wysokość planowana: " + (alt >= 18000 ? fl(alt) : alt + " ft") : ""}${czest ? "<br>Częstotliwość: " + esc(czest) : ""}`);
      m.addTo(warstwa);
    });
    for (const [x, et] of [[a.z, "odlot"], [a.cel, "przylot"]])
      L.marker([x.lat, x.lon], { pane: "etykiety", icon: L.divIcon({ className: "pl-apt", html: `<span>${esc(x.icao)}</span>`, iconSize: null, iconAnchor: [0, 0] }) })
        .bindPopup(`<b>${esc(x.icao)}</b> ${esc(x.nazwa)}<br>${et}${x.rwy ? " · RWY " + esc(x.rwy) : ""}<br><a href="#${esc(x.icao)}/PIN">Przypięte karty</a>`).addTo(warstwa);
    if (dopasuj) mapa.fitBounds(L.latLngBounds(ciag), { padding: [40, 40] });
  }

  function ustawAktywny(id, dopasuj) { aktywny = id; zapisz(); odswiezWszystko(dopasuj); }
  function odswiezWszystko(dopasuj) { rysujPanel(); rysujStartLot(); if (!$("#loty-widok").hidden) rysujLoty(); rysujTrase(dopasuj); }

  // pełny OFP z SimBrief w okienku (HTML w ramce bez skryptów)
  function pokazOfp(id) {
    const html = localStorage.getItem("ofp-" + id); if (!html) return;
    const d = document.createElement("div");
    d.id = "ofp-okno";
    d.innerHTML = `<div class="ofp-ramka"><div class="ofp-nag"><b>OFP – ${esc((plany.find((x) => x.id === id) || {}).cs || "")}</b><button class="btn btn-ikona" title="Zamknij"><svg class="ik"><use href="#i-x"/></svg></button></div><iframe sandbox="" title="OFP"></iframe></div>`;
    d.querySelector("iframe").srcdoc = `<!DOCTYPE html><meta charset="utf-8"><style>body{background:#fff;color:#111;font:13px/1.35 Consolas,monospace;margin:16px}pre{font:13px/1.35 Consolas,monospace;white-space:pre}</style>${html}`;
    const zamknij = () => d.remove();
    d.querySelector("button").onclick = zamknij;
    d.addEventListener("click", (e) => { if (e.target === d) zamknij(); });
    document.body.appendChild(d);
  }

  // zdjęcie trasy z mapy – lot zostaje w historii (można go przywrócić z „Lotów”)
  function zdejmijZMapy() { aktywny = null; zapisz(); odswiezWszystko(); }
  window.addEventListener("mapa-podklad", () => { const m = window.__mapaLeaflet; if (m && m.getPane("etykiety")) rysujTrase(); });

  window.Loty = {
    pokaz() {
      document.body.classList.add("widok-lotow"); $("#loty-widok").hidden = false;
      document.title = "Loty – Charty"; zdarzeniaLotow(); rysujLoty();
    },
    ukryj() { document.body.classList.remove("widok-lotow"); const w = $("#loty-widok"); if (w) w.hidden = true; },
  };

  function start() { zbudujPanel(); rysujStartLot(); }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
  // ekran startowy jest przerysowywany przy powrocie na stronę główną
  window.addEventListener("hashchange", () => setTimeout(rysujStartLot, 0));
  const czekaj = setInterval(() => {
    const m = window.__mapaLeaflet; if (!m) return;
    clearInterval(czekaj); rysujTrase();
    const klasa = () => m.getContainer().classList.toggle("pl-bez-nazw", m.getZoom() < 7);
    m.on("zoomend", klasa); klasa();
  }, 500);
  // #loty otwarte od razu po starcie (trasa() z app.js mogła ruszyć przed tym plikiem)
  if (location.hash.toUpperCase() === "#LOTY") window.Loty.pokaz();
})();
