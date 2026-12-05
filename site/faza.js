"use strict";
// Aplikacja: automatyczne otwieranie kart według fazy lotu (pozycja z X-Plane + plan z SimBrief).
//  na ziemi            → karta lotniska (płyta / plan lotniska) najbliższego lotniska
//  start i wznoszenie  → SID lotniska odlotu (z planu albo na pas)
//  zniżanie do celu    → STAR lotniska docelowego
//  podejście           → podejście na planowany pas
(() => {
  if (!window.__TAURI__ && !window.KARTY_LAN) return;
  const $ = (s) => document.querySelector(s);
  const LS = { get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }, set: (k, v) => localStorage.setItem(k, JSON.stringify(v)) };
  const dane = (window.KARTY_ZRODLO && window.KARTY_ZRODLO.dane) || ((u) => u);
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const NAZWY = { ziemia: "Na ziemi", odlot: "Odlot", przelot: "Przelot", dolot: "Dolot", podejscie: "Podejście" };

  let wlaczone = LS.get("auto-karty", false);
  let LOT = null, faza = null, kandydat = null, odKiedy = 0, ostatnie = null, poprzAlt = null, vs = 0, startowe = null, ostObl = 0;

  // przycisk na pasku karty
  const btn = document.createElement("button");
  btn.id = "auto-karty"; btn.className = "btn"; btn.type = "button";
  btn.title = "Automatycznie otwieraj karty według fazy lotu (X-Plane + plan SimBrief)";
  $("#pasek .grupa-btn").before(btn);
  const rysujBtn = () => {
    btn.innerHTML = `<svg class="ik"><use href="#i-samolot"/></svg><span>Auto${wlaczone ? (faza ? ": " + NAZWY[faza] : "") : ""}</span>`;
    btn.classList.toggle("wl", wlaczone);
  };
  btn.onclick = () => { wlaczone = !wlaczone; LS.set("auto-karty", wlaczone); faza = null; rysujBtn(); };
  rysujBtn();

  const odl = (la1, lo1, la2, lo2) => {      // mile morskie
    const r = Math.PI / 180, d = Math.sin((la2 - la1) * r / 2) ** 2 + Math.cos(la1 * r) * Math.cos(la2 * r) * Math.sin((lo2 - lo1) * r / 2) ** 2;
    return 3440.1 * 2 * Math.asin(Math.sqrt(d));
  };
  async function lotniska() {
    if (!LOT) LOT = await (await fetch(dane("data/mapa/lotniska.json"))).json().catch(() => []);
    return LOT;
  }
  async function najblizsze(p, maks) {
    let best = null, bd = maks;
    for (const a of await lotniska()) {
      if (a[3] > 2) continue;
      if (Math.abs(a[1] - p.lat) > 0.5) continue;
      const d = odl(p.lat, p.lon, a[1], a[2]);
      if (d < bd) { bd = d; best = a; }
    }
    return best;
  }
  const plan = () => { const id = LS.get("plan-akt", null); return (LS.get("plany", []) || []).find((x) => x.id === id) || null; };

  function wybierz(karty, rodzaj, pl, icao) {
    const pin = (LS.get("pin", {})[icao] || []);
    const k = karty.map((x, i) => Object.assign({ i }, x));
    const przypiete = (lista) => lista.filter((x) => pin.includes(x.u));
    const proc = (x, n) => n && (x.p || []).some((p) => p === n || p.slice(0, 4) + p.slice(-2) === n.slice(0, 4) + n.slice(-2));
    const pas = (x, rwy) => rwy && (x.r || []).some((r) => r === rwy || r.replace(/[LRC]$/, "") === rwy.replace(/[LRC]$/, ""));
    if (rodzaj === "ziemia") {
      const g = k.filter((x) => x.c === "GND");
      return przypiete(g)[0] || g.find((x) => /Aerodrome Chart|Airport Diagram|Ground Movement/i.test(x.n)) || g[0];
    }
    if (rodzaj === "odlot") {
      const s = k.filter((x) => x.c === "SID"), rwy = pl && pl.z && pl.z.icao === icao ? pl.z.rwy : "";
      return s.find((x) => proc(x, pl && pl.sid)) || przypiete(s).find((x) => pas(x, rwy)) || s.find((x) => pas(x, rwy)) || przypiete(s)[0] || s[0];
    }
    if (rodzaj === "dolot") {
      const s = k.filter((x) => x.c === "STAR"), rwy = pl && pl.cel ? pl.cel.rwy : "";
      return s.find((x) => proc(x, pl && pl.star)) || przypiete(s).find((x) => pas(x, rwy)) || s.find((x) => pas(x, rwy)) || przypiete(s)[0] || s[0];
    }
    if (rodzaj === "podejscie") {
      const s = k.filter((x) => x.c === "APP"), rwy = pl && pl.cel ? pl.cel.rwy : "";
      const naPas = s.filter((x) => pas(x, rwy));
      return przypiete(naPas).find((x) => /ILS/.test(x.n)) || naPas.find((x) => /ILS/.test(x.n)) || przypiete(naPas)[0] || naPas[0] || przypiete(s)[0];
    }
    return null;
  }

  function komunikat(t) {
    let d = $("#auto-komunikat");
    if (!d) { d = document.createElement("div"); d.id = "auto-komunikat"; document.body.appendChild(d); }
    d.innerHTML = t; d.classList.add("widac");
    clearTimeout(d._t); d._t = setTimeout(() => d.classList.remove("widac"), 5000);
  }

  async function otworz(rodzaj, icao) {
    if (!icao) return;
    let apt;
    try { apt = await (await fetch(dane(`data/apt/${encodeURIComponent(icao)}.json`))).json(); } catch { return; }
    const k = wybierz(apt.karty || [], rodzaj, plan(), icao);
    if (!k) return;
    const cel = `${icao}/${k.i}`;
    if (ostatnie === cel) return;
    ostatnie = cel;
    // nie przerywaj, gdy ktoś właśnie ogląda mapę albo loty – wtedy tylko komunikat
    const naKartach = !document.body.classList.contains("widok-mapy") && !document.body.classList.contains("widok-lotow");
    if (naKartach) location.hash = cel;
    komunikat(`<b>${NAZWY[rodzaj]} · ${esc(icao)}</b> ${esc((k.p && k.p.length ? k.p.join(" ") + " – " : "") + k.n)}${naKartach ? "" : ` <a href="#${cel}">otwórz</a>`}`);
  }

  window.addEventListener("pozycja", async (e) => {
    const p = e.detail;
    if (!p) return;
    const teraz = Date.now();
    if (teraz - ostObl < 2000) return;                 // faza lotu nie zmienia się szybciej – liczymy co 2 s
    ostObl = teraz;
    if (poprzAlt) { const dt = (teraz - poprzAlt.t) / 60000; if (dt > 0.02) { vs = vs * 0.7 + ((p.alt - poprzAlt.alt) / dt) * 0.3; poprzAlt = { alt: p.alt, t: teraz }; } }
    else poprzAlt = { alt: p.alt, t: teraz };
    if (!wlaczone) return;
    const pl = plan();
    const naZiemi = p.agl < 40 && p.gs < 60;
    let f, icao = null;
    if (naZiemi) {
      const a = await najblizsze(p, 5);
      f = "ziemia"; icao = a ? a[0] : null;
      startowe = icao;
    } else {
      const doCelu = pl && pl.cel ? odl(p.lat, p.lon, pl.cel.lat, pl.cel.lon) : null;
      const odStartu = pl && pl.z ? odl(p.lat, p.lon, pl.z.lat, pl.z.lon) : null;
      if (doCelu != null && doCelu < 30 && p.agl < 6000) { f = "podejscie"; icao = pl.cel.icao; }
      else if (doCelu != null && doCelu < 150 && vs < -400) { f = "dolot"; icao = pl.cel.icao; }
      else if (((odStartu != null && odStartu < 50) || (odStartu == null && startowe)) && vs > -200 && p.agl < 18000) { f = "odlot"; icao = pl && pl.z ? pl.z.icao : startowe; }
      else f = "przelot";
    }
    // faza musi utrzymać się 8 s (żeby nie przeskakiwać przy chwilowych zmianach)
    if (f !== kandydat) { kandydat = f; odKiedy = teraz; return; }
    if (f === faza || teraz - odKiedy < 8000) return;
    faza = f; rysujBtn();
    if (f !== "przelot") otworz(f, icao);
  });
})();
