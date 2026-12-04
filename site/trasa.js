"use strict";
// Planowanie trasy na mapie: klikasz kolejne punkty (lotniska, punkty VFR, VOR/NDB albo dowolne miejsce),
// aplikacja liczy kursy, odległości i czasy. Eksport: plik .fms dla X-Plane, przekazanie do SimBrief.
(() => {
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const LS = { get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }, set: (k, v) => localStorage.setItem(k, JSON.stringify(v)) };
  const Z = window.KARTY_ZRODLO || {};
  const dane = Z.dane || ((u) => u);
  const T = window.__TAURI__;

  let tryb = false, pkt = LS.get("trasa-punkty", []), gs = LS.get("trasa-gs", 110), fl = LS.get("trasa-wys", 4500);
  let warstwa = null, LOT = null, VFR = new Map();

  // ---------------------------------------------------------------- geometria
  const R = Math.PI / 180;
  const odl = (a, b) => { const d = Math.sin((b[0] - a[0]) * R / 2) ** 2 + Math.cos(a[0] * R) * Math.cos(b[0] * R) * Math.sin((b[1] - a[1]) * R / 2) ** 2; return 3440.065 * 2 * Math.asin(Math.sqrt(d)); };
  const kurs = (a, b) => { const y = Math.sin((b[1] - a[1]) * R) * Math.cos(b[0] * R), x = Math.cos(a[0] * R) * Math.sin(b[0] * R) - Math.sin(a[0] * R) * Math.cos(b[0] * R) * Math.cos((b[1] - a[1]) * R); return (Math.atan2(y, x) / R + 360) % 360; };
  const czas = (h) => { const m = Math.round(h * 60); return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min` : `${m} min`; };

  // ---------------------------------------------------------------- dociąganie do obiektów (lotniska, punkty VFR, VOR/NDB)
  async function dociagnij(ll, mapa) {
    if (!LOT) LOT = await (await fetch(dane("data/mapa/lotniska.json"))).json().catch(() => []);
    const p = mapa.latLngToContainerPoint(ll), z = mapa.getZoom();
    let best = null, bd = 14 * 14;
    const sprawdz = (la, lo, id, typ, nazwa) => {
      const q = mapa.latLngToContainerPoint([la, lo]); const d = (q.x - p.x) ** 2 + (q.y - p.y) ** 2;
      if (d < bd) { bd = d; best = { id, lat: la, lon: lo, typ, nazwa }; }
    };
    for (const a of LOT) if (a[3] <= (z >= 10 ? 3 : z >= 8 ? 2 : 1) && Math.abs(a[1] - ll.lat) < 2) sprawdz(a[1], a[2], a[0], "apt", a[5]);
    const k = `${Math.floor((ll.lat + 90) / 10) * 10 - 90}_${Math.floor((ll.lng + 180) / 10) * 10 - 180}`;
    if (!VFR.has(k)) VFR.set(k, fetch(dane(`data/mapa/vfr/${k}.json`)).then((r) => (r.ok ? r.json() : { p: [], n: [] })).catch(() => ({ p: [], n: [] })));
    const v = await VFR.get(k);
    if (z >= 8) for (const x of v.p || []) sprawdz(x[1], x[2], x[0], "vrp");
    if (z >= 7) for (const x of v.n || []) sprawdz(x[4], x[5], x[0], x[2] === 2 ? "ndb" : "vor", x[1]);
    return best || { id: `WPT${String(pkt.length + 1).padStart(2, "0")}`, lat: +ll.lat.toFixed(5), lon: +ll.lng.toFixed(5), typ: "wsp" };
  }

  // ---------------------------------------------------------------- rysowanie
  function rysuj() {
    const m = window.__mapaLeaflet; if (!m) return;
    if (warstwa) m.removeLayer(warstwa);
    warstwa = L.layerGroup().addTo(m);
    LS.set("trasa-punkty", pkt);
    if (pkt.length > 1) {
      const ll = pkt.map((x) => [x.lat, x.lon]);
      L.polyline(ll, { color: "#fff", weight: 7, opacity: 0.9, interactive: false }).addTo(warstwa);
      L.polyline(ll, { color: "#16a34a", weight: 3.5, interactive: false }).addTo(warstwa);
      for (let i = 1; i < pkt.length; i++) {
        const a = pkt[i - 1], b = pkt[i], k = Math.round(kurs([a.lat, a.lon], [b.lat, b.lon])), d = odl([a.lat, a.lon], [b.lat, b.lon]);
        const mid = [(a.lat + b.lat) / 2, (a.lon + b.lon) / 2];
        L.marker(mid, { pane: "etykiety", interactive: false, icon: L.divIcon({ className: "trasa-odc", iconSize: null,
          html: `<span>${String(k).padStart(3, "0")}° · ${d.toFixed(0)} NM</span>` }) }).addTo(warstwa);
      }
    }
    pkt.forEach((x, i) => {
      const mk = L.marker([x.lat, x.lon], { pane: "etykiety", draggable: true, icon: L.divIcon({ className: "trasa-pkt", iconSize: null, iconAnchor: [7, 7],
        html: `<i></i><span>${esc(x.id)}</span>` }) }).addTo(warstwa);
      mk.on("dragend", (e) => { const q = e.target.getLatLng(); pkt[i] = { ...pkt[i], lat: +q.lat.toFixed(5), lon: +q.lng.toFixed(5), typ: "wsp", id: pkt[i].typ === "wsp" ? pkt[i].id : `WPT${String(i + 1).padStart(2, "0")}` }; rysuj(); });
      mk.on("contextmenu", () => { pkt.splice(i, 1); rysuj(); });
    });
    rysujPanel();
  }
  function rysujPanel() {
    const p = $("#trasa-panel"); if (!p) return;
    p.hidden = !tryb && !pkt.length;
    let suma = 0;
    const odc = [];
    for (let i = 1; i < pkt.length; i++) {
      const a = pkt[i - 1], b = pkt[i], d = odl([a.lat, a.lon], [b.lat, b.lon]); suma += d;
      odc.push(`<tr><td><b>${esc(a.id)}</b> → <b>${esc(b.id)}</b></td><td>${String(Math.round(kurs([a.lat, a.lon], [b.lat, b.lon]))).padStart(3, "0")}°</td><td>${d.toFixed(1)}</td><td>${czas(d / gs)}</td></tr>`);
    }
    p.innerHTML = `<div class="tp-nag"><b>Planowanie trasy</b><span class="szary maly">${tryb ? "klikaj na mapie, by dodać punkt · prawy klik usuwa · punkty można przeciągać" : "tryb planowania wyłączony"}</span></div>
      <div class="tp-ust"><label>Prędkość <input id="tp-gs" type="number" min="40" max="600" value="${gs}"> kt</label>
        <label>Wysokość <input id="tp-wys" type="number" min="500" max="45000" step="500" value="${fl}"> ft</label></div>
      ${odc.length ? `<table class="tp-tab"><thead><tr><th>Odcinek</th><th>Kurs</th><th>NM</th><th>Czas</th></tr></thead><tbody>${odc.join("")}</tbody>
        <tfoot><tr><td>Razem</td><td></td><td>${suma.toFixed(1)}</td><td>${czas(suma / gs)}</td></tr></tfoot></table>
        <div class="szary maly">Kursy geograficzne (rzeczywiste), bez poprawki na wiatr i deklinację.</div>` : '<div class="pusty-blok">Dodaj co najmniej dwa punkty.</div>'}
      <div class="tp-akcje">
        <button class="btn" id="tp-cofnij" ${pkt.length ? "" : "disabled"}>Cofnij</button>
        <button class="btn" id="tp-wyczysc" ${pkt.length ? "" : "disabled"}>Wyczyść</button>
        <button class="btn" id="tp-fms" ${pkt.length > 1 ? "" : "disabled"}>${T ? "Zapisz do X-Plane (.fms)" : "Pobierz .fms"}</button>
        <button class="btn btn-glowny" id="tp-sb" ${pkt.length > 1 && pkt[0].typ === "apt" && pkt[pkt.length - 1].typ === "apt" ? "" : "disabled"} title="Wymaga lotniska na początku i końcu">SimBrief</button>
      </div><div id="tp-info" class="plan-info"></div>`;
  }

  // ---------------------------------------------------------------- eksport
  function fms() {
    const typ = { apt: 1, ndb: 2, vor: 3, vrp: 11, wsp: 28 };
    const linie = pkt.map((x, i) => {
      const t = i === 0 && x.typ === "apt" ? "ADEP" : i === pkt.length - 1 && x.typ === "apt" ? "ADES" : "DRCT";
      const id = x.typ === "wsp" ? `${x.id}` : x.id;
      return `${typ[x.typ] || 28} ${id} ${t} ${i === 0 || i === pkt.length - 1 ? "0.000000" : fl.toFixed(6)} ${x.lat.toFixed(6)} ${x.lon.toFixed(6)}`;
    });
    return ["I", "1100 Version", "CYCLE 2612", pkt[0].typ === "apt" ? `ADEP ${pkt[0].id}` : `DEP ${pkt[0].id}`,
      pkt[pkt.length - 1].typ === "apt" ? `ADES ${pkt[pkt.length - 1].id}` : `DES ${pkt[pkt.length - 1].id}`, `NUMENR ${pkt.length}`, ...linie, ""].join("\n");
  }
  async function eksportFms() {
    const nazwa = `${pkt[0].id}${pkt[pkt.length - 1].id}`.replace(/[^A-Z0-9]/gi, "");
    const info = $("#tp-info");
    if (T) {
      try { const sc = await T.core.invoke("xp_zapisz_fms", { nazwa, tresc: fms() }); info.className = "plan-info ok"; info.textContent = `Zapisano: ${sc} – w X-Plane wczytasz go w FMS (Load).`; return; }
      catch (e) { info.className = "plan-info zle"; info.textContent = String(e) + " – pobieram plik zamiast tego."; }
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([fms()], { type: "text/plain" })); a.download = nazwa + ".fms"; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  function simbrief() {
    const srodek = pkt.slice(1, -1).filter((x) => x.typ !== "wsp").map((x) => x.id).join(" ");
    const u = `https://dispatch.simbrief.com/options/custom?orig=${pkt[0].id}&dest=${pkt[pkt.length - 1].id}&route=${encodeURIComponent(srodek || "DCT")}&fl=${Math.round(fl / 100) * 100}`;
    if (T && T.opener) T.opener.openUrl(u); else window.open(u, "_blank", "noopener");
  }

  // ---------------------------------------------------------------- przycisk i zdarzenia
  function start() {
    const miejsce = document.querySelector(".mapa-warstwy");
    if (!miejsce || $("#trasa-btn")) return;
    const b = document.createElement("button");
    b.id = "trasa-btn"; b.className = "btn"; b.type = "button"; b.title = "Planowanie trasy: klikaj punkty na mapie (T)";
    b.innerHTML = '<svg class="ik" viewBox="0 0 24 24"><circle cx="5" cy="18" r="2"/><circle cx="19" cy="6" r="2"/><path d="M7 17 17 7"/></svg><span>Trasa</span>';
    miejsce.after(b);
    const p = document.createElement("div"); p.id = "trasa-panel"; p.hidden = true;
    document.querySelector(".mapa-cialo").appendChild(p);
    const przelacz = () => { tryb = !tryb; b.classList.toggle("wl", tryb); document.getElementById("mapa").classList.toggle("tryb-trasy", tryb); rysujPanel(); };
    b.onclick = przelacz;
    document.addEventListener("keydown", (e) => { if (!e.target.matches("input, select, textarea") && e.key.toLowerCase() === "t" && !document.getElementById("mapa-widok").hidden) przelacz(); });
    p.addEventListener("click", (e) => {
      const t = e.target.closest("button"); if (!t) return;
      if (t.id === "tp-cofnij") { pkt.pop(); rysuj(); }
      else if (t.id === "tp-wyczysc") { if (confirm("Usunąć całą trasę?")) { pkt = []; rysuj(); } }
      else if (t.id === "tp-fms") eksportFms();
      else if (t.id === "tp-sb") simbrief();
    });
    p.addEventListener("change", (e) => {
      if (e.target.id === "tp-gs") { gs = Math.max(40, +e.target.value || 110); LS.set("trasa-gs", gs); rysujPanel(); }
      if (e.target.id === "tp-wys") { fl = Math.max(500, +e.target.value || 4500); LS.set("trasa-wys", fl); }
    });
    const czekaj = setInterval(() => {
      const m = window.__mapaLeaflet; if (!m) return;
      clearInterval(czekaj);
      // „preclick” przychodzi też przy kliknięciu w strefę albo sektor – w trybie trasy zawsze dodajemy punkt, bez okienek stref
      let ostatni = 0;
      m.on("preclick", async (e) => {
        if (!tryb || Date.now() - ostatni < 250) return;
        ostatni = Date.now();
        setTimeout(() => m.closePopup(), 0);
        pkt.push(await dociagnij(e.latlng, m)); rysuj();
      });
      rysuj();
    }, 400);
  }
  window.Trasa = {
    aktywny: () => tryb,
    async dodaj(lat, lon) { /* kliknięcie lotniska: punkt dodaje już „preclick” mapy */ },
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();
