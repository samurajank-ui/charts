"use strict";
// Aplikacja: własny podgląd kart (pdf.js) z rysowaniem i notatkami na karcie.
// Notatki są zapisane względem strony (0..1), więc zostają na miejscu przy przybliżaniu i przewijaniu.
// Na stronie internetowej nieaktywne – tam zostaje zwykły podgląd PDF w ramce.
(() => {
  if ((!window.__TAURI__ && !window.KARTY_LAN) || !window.pdfjsLib) return;
  pdfjsLib.GlobalWorkerOptions.workerSrc = "vendor/pdfjs/pdf.worker.min.js";
  const $ = (s) => document.querySelector(s);
  const MAX_STRON = 12;
  const KOLORY = ["#e5243b", "#1f6fe5", "#d4119a", "#1d9e48", "#111111", "#ff9f1a"];
  const LS = { get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }, set: (k, v) => localStorage.setItem(k, JSON.stringify(v)) };

  // ---------------------------------------------------------------- notatki: { url: { "1": [element…] } }
  const notatki = () => LS.get("notatki", {});
  function zapiszStrone(url, nr, lista) {
    const n = notatki();
    n[url] = n[url] || {};
    if (lista.length) n[url][nr] = lista; else delete n[url][nr];
    if (!Object.keys(n[url]).length) delete n[url];
    try { LS.set("notatki", n); } catch { alert("Za dużo notatek – nie da się zapisać. Usuń notatki z innych kart."); }
  }

  // ---------------------------------------------------------------- widok
  const kont = document.createElement("div");
  kont.id = "pdfw"; kont.hidden = true;
  kont.innerHTML = `
    <div id="pdfw-strony"></div>
    <div id="pdfw-narz">
      <button class="btn btn-ikona" data-z="-1" title="Pomniejsz (−)">−</button>
      <button class="btn btn-ikona" data-z="0" title="Dopasuj do szerokości">⤢</button>
      <button class="btn btn-ikona" data-z="1" title="Powiększ (+)">+</button>
      <span class="pdfw-sep"></span>
      <button class="btn" id="pdfw-rysuj" title="Pisanie i rysowanie po karcie (D)"><svg class="ik" viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/></svg><span>Rysuj</span></button>
    </div>
    <div id="pdfw-rys" hidden>
      <button class="btn btn-ikona akt" data-n="pioro" title="Pióro"><svg class="ik" viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16z"/></svg></button>
      <button class="btn btn-ikona" data-n="zakreslacz" title="Zakreślacz"><svg class="ik" viewBox="0 0 24 24"><path d="m9 11-5 5v4h4l5-5"/><path d="m9 11 6-6 4 4-6 6z"/></svg></button>
      <button class="btn btn-ikona" data-n="tekst" title="Tekst – kliknij na karcie i wpisz"><b style="font:800 15px serif">T</b></button>
      <button class="btn btn-ikona" data-n="gumka" title="Gumka – kliknij lub przeciągnij po notatce"><svg class="ik" viewBox="0 0 24 24"><path d="m7 21-4-4L14 6l7 7-8 8z"/><path d="M7 21h13"/></svg></button>
      <span class="pdfw-sep"></span>
      ${KOLORY.map((k, i) => `<button class="pdfw-kolor ${i ? "" : "akt"}" data-k="${k}" style="--k:${k}" title="Kolor"></button>`).join("")}
      <span class="pdfw-sep"></span>
      <button class="btn btn-ikona" data-g="1" title="Cienko">·</button>
      <button class="btn btn-ikona akt" data-g="2" title="Średnio">•</button>
      <button class="btn btn-ikona" data-g="4" title="Grubo">●</button>
      <span class="pdfw-sep"></span>
      <button class="btn btn-ikona" id="pdfw-cofnij" title="Cofnij (Ctrl+Z)"><svg class="ik" viewBox="0 0 24 24"><path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/></svg></button>
      <button class="btn" id="pdfw-wyczysc" title="Usuń wszystkie notatki z tej karty"><span>Wyczyść</span></button>
    </div>`;
  $("#pdf").after(kont);
  const strony = $("#pdfw-strony");

  let doc = null, url = null, klucz = null, zoom = 1, lista = [], zadanie = 0;
  let rysowanie = false, narzedzie = "pioro", kolor = KOLORY[0], grubosc = 2, historia = [];

  async function pokaz(adres, k) {
    kont.hidden = false;
    if (adres === url) return;
    url = adres; klucz = (k && k.u) || adres;
    const nr = ++zadanie;
    strony.innerHTML = '<div class="pdfw-laduje">Wczytywanie karty…</div>';
    lista = []; historia = [];
    try {
      if (doc) { doc.destroy(); doc = null; }
      const d = await pdfjsLib.getDocument({ url: adres, isEvalSupported: false }).promise;
      if (nr !== zadanie) { d.destroy(); return; }
      doc = d;
    } catch {
      if (nr !== zadanie) return;
      // obraz (np. JPG) albo błąd – pokaż jako obrazek z warstwą rysowania
      strony.innerHTML = "";
      const img = new Image();
      img.onload = () => { if (nr === zadanie) dodajStrone({ obraz: img, w: img.naturalWidth, h: img.naturalHeight }, 1); renderuj(); };
      img.onerror = () => { if (nr === zadanie) strony.innerHTML = '<div class="pdfw-laduje">Nie udało się otworzyć karty.</div>'; };
      img.src = adres;
      return;
    }
    strony.innerHTML = "";
    for (let i = 1; i <= Math.min(doc.numPages, MAX_STRON); i++) {
      const page = await doc.getPage(i);
      if (nr !== zadanie) return;
      const vp = page.getViewport({ scale: 1 });
      dodajStrone({ page, w: vp.width, h: vp.height }, i);
    }
    renderuj();
  }
  function dodajStrone(zr, nrStrony) {
    const w = document.createElement("div"); w.className = "pdfw-strona";
    const c = document.createElement("canvas"); c.className = "pdfw-tlo";
    const r = document.createElement("canvas"); r.className = "pdfw-notatki";
    w.append(c, r); strony.appendChild(w);
    const st = Object.assign(zr, { nr: String(nrStrony), w0: zr.w, h0: zr.h, kont: w, c, r, skala: 0, el: (notatki()[klucz] || {})[nrStrony] || [] });
    lista.push(st);
    podepnijRysowanie(st);
  }

  const skalaBazowa = (st) => Math.max(0.2, (strony.clientWidth - 28) / st.w0);
  let renderNr = 0;
  async function renderuj() {
    const nr = ++renderNr, dpr = window.devicePixelRatio || 1;
    for (const st of lista) {
      const skala = skalaBazowa(st) * zoom;
      if (Math.abs(skala - st.skala) < 1e-3) continue;
      const W = Math.round(st.w0 * skala), H = Math.round(st.h0 * skala);
      for (const cv of [st.c, st.r]) { cv.width = W * dpr; cv.height = H * dpr; cv.style.width = W + "px"; cv.style.height = H + "px"; }
      st.kont.style.width = W + "px"; st.kont.style.height = H + "px";
      st.skala = skala; st.W = W; st.H = H;
      if (st.page) {
        try { await st.page.render({ canvasContext: st.c.getContext("2d"), viewport: st.page.getViewport({ scale: skala * dpr }) }).promise; } catch { /* przerwane */ }
      } else if (st.obraz) {
        const g = st.c.getContext("2d"); g.drawImage(st.obraz, 0, 0, W * dpr, H * dpr);
      }
      rysujNotatki(st);
      if (nr !== renderNr) return;
    }
  }

  // ---------------------------------------------------------------- notatki: rysowanie
  function rysujElement(g, st, e) {
    const W = st.W, H = st.H;
    g.save();
    if (e.t === "tekst") {
      g.fillStyle = e.k; g.font = `700 ${Math.max(9, e.r * W)}px Inter, system-ui, sans-serif`; g.textBaseline = "top";
      // białe obramowanie liter – czytelne na każdym tle karty
      g.lineWidth = Math.max(2, e.r * W * 0.18); g.strokeStyle = "rgba(255,255,255,.9)"; g.lineJoin = "round";
      e.s.split("\n").forEach((l, i) => { g.strokeText(l, e.x * W, e.y * H + i * e.r * W * 1.2); g.fillText(l, e.x * W, e.y * H + i * e.r * W * 1.2); });
    } else {
      g.strokeStyle = e.k; g.lineCap = "round"; g.lineJoin = "round";
      g.lineWidth = Math.max(1, e.g * W);
      if (e.t === "zakreslacz") { g.globalAlpha = 0.32; g.globalCompositeOperation = "multiply"; }
      g.beginPath();
      e.p.forEach(([x, y], i) => (i ? g.lineTo(x * W, y * H) : g.moveTo(x * W, y * H)));
      if (e.p.length === 1) g.lineTo(e.p[0][0] * W + 0.1, e.p[0][1] * H);
      g.stroke();
    }
    g.restore();
  }
  function rysujNotatki(st) {
    const dpr = window.devicePixelRatio || 1, g = st.r.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, st.W, st.H);
    for (const e of st.el) rysujElement(g, st, e);
  }
  const zapisz = (st) => zapiszStrone(klucz, st.nr, st.el);

  function trafienie(st, px, py) {
    const prog = 10;
    for (let i = st.el.length - 1; i >= 0; i--) {
      const e = st.el[i];
      if (e.t === "tekst") {
        const h = e.r * st.W * 1.2 * e.s.split("\n").length, w = e.r * st.W * 0.6 * Math.max(...e.s.split("\n").map((l) => l.length));
        if (px >= e.x * st.W - prog && px <= e.x * st.W + w + prog && py >= e.y * st.H - prog && py <= e.y * st.H + h + prog) return i;
      } else if (e.p.some(([x, y]) => Math.hypot(x * st.W - px, y * st.H - py) < prog + e.g * st.W)) return i;
    }
    return -1;
  }

  function podepnijRysowanie(st) {
    let biezacy = null;
    const poz = (ev) => { const b = st.r.getBoundingClientRect(); return [ev.clientX - b.left, ev.clientY - b.top]; };
    st.r.addEventListener("pointerdown", (ev) => {
      if (!rysowanie) return;
      ev.preventDefault(); st.r.setPointerCapture(ev.pointerId);
      const [x, y] = poz(ev);
      if (narzedzie === "tekst") {
        const s = prompt("Tekst na karcie (np. QNH 1013, SQ 4721, RWY 29):");
        if (s && s.trim()) {
          const e = { t: "tekst", s: s.trim(), x: x / st.W, y: y / st.H, k: kolor, r: 0.012 + grubosc * 0.004 };
          st.el.push(e); historia.push({ st, dod: e }); zapisz(st); rysujNotatki(st);
        }
        return;
      }
      if (narzedzie === "gumka") { gum(st, x, y); biezacy = { gumka: true }; return; }
      const e = { t: narzedzie, k: narzedzie === "zakreslacz" && kolor === KOLORY[0] ? "#ffd400" : kolor,
        g: (narzedzie === "zakreslacz" ? 7 : 1) * grubosc * 0.0016, p: [[x / st.W, y / st.H]] };
      biezacy = e; st.el.push(e); rysujNotatki(st);
    });
    st.r.addEventListener("pointermove", (ev) => {
      if (!rysowanie || !biezacy) return;
      const [x, y] = poz(ev);
      if (biezacy.gumka) { gum(st, x, y); return; }
      const ost = biezacy.p[biezacy.p.length - 1];
      if (Math.hypot(ost[0] * st.W - x, ost[1] * st.H - y) < 1.5) return;
      biezacy.p.push([+(x / st.W).toFixed(5), +(y / st.H).toFixed(5)]);
      const dpr = window.devicePixelRatio || 1, g = st.r.getContext("2d");
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (biezacy.t === "zakreslacz") rysujNotatki(st); else rysujElement(g, st, { ...biezacy, p: biezacy.p.slice(-2) });
    });
    const koniec = () => {
      if (biezacy && !biezacy.gumka) { historia.push({ st, dod: biezacy }); zapisz(st); rysujNotatki(st); }
      biezacy = null;
    };
    st.r.addEventListener("pointerup", koniec);
    st.r.addEventListener("pointercancel", koniec);
  }
  function gum(st, x, y) {
    const i = trafienie(st, x, y);
    if (i < 0) return;
    const [e] = st.el.splice(i, 1);
    historia.push({ st, usun: e, i }); zapisz(st); rysujNotatki(st);
  }
  function cofnij() {
    const o = historia.pop(); if (!o) return;
    if (o.dod) { const i = o.st.el.lastIndexOf(o.dod); if (i >= 0) o.st.el.splice(i, 1); }
    else if (o.usun) o.st.el.splice(Math.min(o.i, o.st.el.length), 0, o.usun);
    zapisz(o.st); rysujNotatki(o.st);
  }

  function ustawRysowanie(v) {
    rysowanie = v;
    kont.classList.toggle("rysowanie", v);
    $("#pdfw-rys").hidden = !v;
    $("#pdfw-rysuj").classList.toggle("wl", v);
  }

  // ---------------------------------------------------------------- przyciski i klawisze
  kont.addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    if (b.dataset.z != null) { const d = +b.dataset.z; zoom = d === 0 ? 1 : Math.max(0.5, Math.min(6, zoom * (d > 0 ? 1.25 : 0.8))); renderuj(); }
    else if (b.id === "pdfw-rysuj") ustawRysowanie(!rysowanie);
    else if (b.dataset.n) { narzedzie = b.dataset.n; kont.querySelectorAll("[data-n]").forEach((x) => x.classList.toggle("akt", x === b)); kont.dataset.narzedzie = narzedzie; }
    else if (b.dataset.k) { kolor = b.dataset.k; kont.querySelectorAll("[data-k]").forEach((x) => x.classList.toggle("akt", x === b)); }
    else if (b.dataset.g) { grubosc = +b.dataset.g; kont.querySelectorAll("[data-g]").forEach((x) => x.classList.toggle("akt", x === b)); }
    else if (b.id === "pdfw-cofnij") cofnij();
    else if (b.id === "pdfw-wyczysc") {
      if (!lista.some((st) => st.el.length) || !confirm("Usunąć wszystkie notatki z tej karty?")) return;
      for (const st of lista) { st.el = []; zapisz(st); rysujNotatki(st); }
      historia = [];
    }
  });
  strony.addEventListener("wheel", (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    zoom = Math.max(0.5, Math.min(6, zoom * (e.deltaY < 0 ? 1.12 : 0.89)));
    clearTimeout(strony._t); strony._t = setTimeout(renderuj, 120);
  }, { passive: false });
  document.addEventListener("keydown", (e) => {
    if (kont.hidden || e.target.matches("input, select, textarea")) return;
    if (e.ctrlKey && e.key.toLowerCase() === "z") { e.preventDefault(); cofnij(); }
    else if (e.key.toLowerCase() === "d" && !e.ctrlKey) ustawRysowanie(!rysowanie);
    else if (e.key === "+" || e.key === "=") { zoom = Math.min(6, zoom * 1.25); renderuj(); }
    else if (e.key === "-") { zoom = Math.max(0.5, zoom * 0.8); renderuj(); }
  });
  new ResizeObserver(() => { if (!kont.hidden) { for (const s of lista) s.skala = 0; clearTimeout(strony._r); strony._r = setTimeout(renderuj, 150); } }).observe(strony);

  window.PDFWIDOK = {
    pokaz,
    ukryj() { kont.hidden = true; url = null; zadanie++; if (doc) { doc.destroy(); doc = null; } strony.innerHTML = ""; lista = []; },
    maNotatki: (u) => !!notatki()[u],
  };
})();
