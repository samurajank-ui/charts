"use strict";
// Aplikacja: procedury SID / STAR / podejścia z danych X-Plane (CIFP) narysowane na mapie, plus ILS lotniska.
(() => {
  if (!window.__TAURI__) return;
  const T = window.__TAURI__;
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const KOL = { SID: "#ff7a00", STAR: "#8a4dff", APP: "#00a3a3" };
  const NAZWA = { SID: "Odloty (SID)", STAR: "Dolotowe (STAR)", APP: "Podejścia" };
  const pamiec = new Map();
  const pobierz = (icao) => {
    if (!pamiec.has(icao)) pamiec.set(icao, T.core.invoke("xp_procedury", { icao }).catch((e) => { pamiec.delete(icao); throw e; }));
    return pamiec.get(icao);
  };
  let warstwa = null, aktywna = null;

  function ukryj() {
    const m = window.__mapaLeaflet;
    if (warstwa && m) m.removeLayer(warstwa);
    warstwa = null; aktywna = null;
    document.querySelectorAll(".proc-chip.akt").forEach((x) => x.classList.remove("akt"));
  }
  function rysuj(p, rodzaj) {
    const m = window.__mapaLeaflet; if (!m) return;
    ukryj();
    aktywna = rodzaj + p.n;
    warstwa = L.layerGroup().addTo(m);
    const kol = KOL[rodzaj], wszystkie = [], byly = new Set();
    for (const [przejscie, pkt] of Object.entries(p.przejscia)) {
      const ll = pkt.map((x) => [x.lat, x.lon]);
      if (ll.length > 1) {
        L.polyline(ll, { color: "#fff", weight: 10, opacity: 0.9, interactive: false }).addTo(warstwa);
        L.polyline(ll, { color: kol, weight: 5.5, opacity: 1, dashArray: przejscie && !/^RW/.test(przejscie) && rodzaj !== "APP" ? "8 5" : null, interactive: false }).addTo(warstwa);
      }
      for (const x of pkt) {
        wszystkie.push([x.lat, x.lon]);
        const k = x.id + x.lat;
        if (byly.has(k)) continue;
        byly.add(k);
        const og = [x.alt, x.spd ? x.spd + " kt" : ""].filter(Boolean).join(" · ");
        L.marker([x.lat, x.lon], { pane: "etykiety", interactive: false, icon: L.divIcon({ className: "proc-pkt", iconSize: null, iconAnchor: [8, 8],
          html: `<i style="border-color:${kol}"></i><span><b>${esc(x.id)}</b>${og ? `<small>${esc(og)}</small>` : ""}</span>` }) }).addTo(warstwa);
      }
    }
    if (wszystkie.length) m.fitBounds(L.latLngBounds(wszystkie), { padding: [60, 60], maxZoom: 11 });
  }

  window.Procedury = {
    ils: async (icao) => (await pobierz(icao)).ils || [],
    async panel(icao, el) {
      if (!el) return;
      const naglowek = '<h3><svg class="ik"><use href="#i-mapa"/></svg>Procedury na mapie <span class="pill">X-Plane</span></h3>';
      el.innerHTML = naglowek + '<div class="pusty-blok">Wczytywanie procedur z X-Plane…</div>';
      let d;
      try { d = await pobierz(icao); } catch (e) {
        el.innerHTML = naglowek + `<div class="pusty-blok">${esc(e)}<br><button class="btn" id="xp-folder" style="margin-top:8px">Wskaż folder X-Plane 12</button></div>`;
        el.querySelector("#xp-folder").onclick = async () => {
          const teraz = (await T.core.invoke("xp_info")).katalog || "";
          const n = prompt("Folder X-Plane 12 (ten, w którym jest X-Plane.exe), np. C:\\X-Plane 12", teraz);
          if (n === null) return;
          await T.core.invoke("xp_katalog", { sciezka: n }); pamiec.clear();
          window.Procedury.panel(icao, el);
        };
        return;
      }
      const grupy = ["SID", "STAR", "APP"].filter((r) => (d[r] || []).length);
      if (!grupy.length) { el.innerHTML = naglowek + '<div class="pusty-blok">X-Plane nie ma procedur dla tego lotniska.</div>'; return; }
      el.innerHTML = naglowek + grupy.map((r) => `<div class="proc-grupa"><div class="proc-tyt" style="--k:${KOL[r]}">${NAZWA[r]}</div>
        <div class="proc-lista">${d[r].map((p, i) => `<button class="proc-chip ${aktywna === r + p.n ? "akt" : ""}" data-r="${r}" data-i="${i}" style="--k:${KOL[r]}">${esc(p.n)}</button>`).join("")}</div></div>`).join("") +
        `<div class="proc-stopka"><button class="btn" id="proc-ukryj">Ukryj procedurę</button><span class="szary maly">${esc(d.zrodlo || "")}</span></div>`;
      el.onclick = (e) => {
        const b = e.target.closest(".proc-chip");
        if (b) {
          const p = d[b.dataset.r][+b.dataset.i];
          if (aktywna === b.dataset.r + p.n) { ukryj(); return; }
          rysuj(p, b.dataset.r);
          el.querySelectorAll(".proc-chip").forEach((x) => x.classList.toggle("akt", x === b));
        } else if (e.target.closest("#proc-ukryj")) ukryj();
      };
    },
    ukryj,
  };
})();
