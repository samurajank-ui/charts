"use strict";
// Aplikacja: własny podgląd kart (pdf.js) z samolotem z symulatora narysowanym na karcie.
// Georeferencja z napisów na karcie (georef.js). Na stronie internetowej nieaktywne – tam zostaje zwykły podgląd PDF.
(() => {
  if (!window.__TAURI__ || !window.pdfjsLib || !window.Georef) return;
  pdfjsLib.GlobalWorkerOptions.workerSrc = "vendor/pdfjs/pdf.worker.min.js";
  const $ = (s) => document.querySelector(s);
  const MAX_STRON = 8;

  const kont = document.createElement("div");
  kont.id = "pdfw"; kont.hidden = true;
  kont.innerHTML = `<div id="pdfw-strony"></div>
    <div id="pdfw-narz">
      <span id="pdfw-geo" class="pdfw-znacznik" hidden></span>
      <button class="ikona" id="pdfw-do" title="Pokaż samolot na karcie" hidden>◎</button>
      <button class="ikona" data-z="-1" title="Pomniejsz (−)">−</button>
      <button class="ikona" data-z="0" title="Dopasuj do szerokości">⤢</button>
      <button class="ikona" data-z="1" title="Powiększ (+)">+</button>
    </div>`;
  $("#pdf").after(kont);
  const strony = $("#pdfw-strony");

  let doc = null, url = null, zoom = 1, lista = [], zadanie = 0, poz = window.POZYCJA || null;

  let karta = null;
  async function pokaz(u, k) {
    karta = k || null;
    kont.hidden = false;
    if (u === url) return;
    url = u; const nr = ++zadanie;
    strony.innerHTML = '<div class="pdfw-laduje">Wczytywanie karty…</div>';
    lista = []; zoom = 1; $("#pdfw-geo").hidden = true;
    try {
      if (doc) { doc.destroy(); doc = null; }
      const d = await pdfjsLib.getDocument({ url: u, isEvalSupported: false }).promise;
      if (nr !== zadanie) { d.destroy(); return; }
      doc = d;
    } catch (e) {
      if (nr !== zadanie) return;
      // nie-PDF (np. JPG z Ekwadoru) albo błąd – pokaż zwykłym sposobem
      strony.innerHTML = `<img class="pdfw-obraz" src="${u}" alt="" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'pdfw-laduje',textContent:'Nie udało się otworzyć karty.'}))">`;
      return;
    }
    strony.innerHTML = "";
    for (let i = 1; i <= Math.min(doc.numPages, MAX_STRON); i++) {
      const page = await doc.getPage(i);
      if (nr !== zadanie) return;
      const vp1 = page.getViewport({ scale: 1 });
      const w = document.createElement("div"); w.className = "pdfw-strona";
      const c = document.createElement("canvas"); w.appendChild(c);
      const s = document.createElement("div"); s.className = "pdfw-samolot"; s.hidden = true; w.appendChild(s);
      strony.appendChild(w);
      const st = { page, vp1, w, c, s, geo: null, skala: 0 };
      lista.push(st);
      if (i === 1 && karta && Array.isArray(karta.g)) {
        // georeferencja policzona przy aktualizacji strony (także dla kart bez warstwy tekstowej – OCR)
        st.geo = { s: karta.g[0], tx: karta.g[1], ty: karta.g[2], k: karta.g[3] };
        znacznikGeo();
      } else page.getTextContent().then((tc) => {
        if (nr !== zadanie) return;
        try { st.geo = Georef.z_tekstu(tc.items, vp1); } catch (e) { st.geo = null; }
        znacznikGeo(); rysujSamolot();
      });
    }
    renderuj();
  }

  function skalaBazowa(st) { return Math.max(0.2, (strony.clientWidth - 24) / st.vp1.width); }
  let renderNr = 0;
  async function renderuj() {
    const nr = ++renderNr, dpr = window.devicePixelRatio || 1;
    for (const st of lista) {
      const skala = skalaBazowa(st) * zoom;
      if (Math.abs(skala - st.skala) < 1e-3) continue;
      const vp = st.page.getViewport({ scale: skala * dpr });
      st.c.width = vp.width; st.c.height = vp.height;
      st.c.style.width = vp.width / dpr + "px"; st.c.style.height = vp.height / dpr + "px";
      st.w.style.width = vp.width / dpr + "px";
      try { await st.page.render({ canvasContext: st.c.getContext("2d"), viewport: vp }).promise; } catch { /* przerwane */ }
      if (nr !== renderNr) return;
      st.skala = skala;
      rysujSamolot();
    }
  }

  function znacznikGeo() {
    const z = $("#pdfw-geo"), ok = lista.some((s) => s.geo);
    if (!lista.length) { z.hidden = true; return; }
    z.hidden = false;
    z.className = "pdfw-znacznik " + (ok ? "ok" : "");
    z.textContent = ok ? "✈ pozycja na karcie" : "karta bez współrzędnych – bez pozycji";
    z.title = ok ? "Położenie samolotu wyliczone z współrzędnych na karcie (dokładność kilka mm)" :
      "Na tej karcie nie znaleziono współrzędnych albo nie jest w skali (np. SID „not to scale”).";
  }

  function rysujSamolot() {
    setTimeout(() => { $("#pdfw-do").hidden = !strony.querySelector(".pdfw-samolot:not([hidden])"); }, 0);
    for (const st of lista) {
      if (!st.geo || !poz || !st.skala) { st.s.hidden = true; continue; }
      const p = Georef.naKarte(st.geo, poz.lat, poz.lon);
      const x = p.x * st.skala, y = p.y * st.skala;
      const W = st.vp1.width * st.skala, H = st.vp1.height * st.skala;
      if (x < -20 || y < -20 || x > W + 20 || y > H + 20) { st.s.hidden = true; continue; }
      st.s.hidden = false;
      st.s.style.left = x + "px"; st.s.style.top = y + "px";
      st.s.innerHTML = `<svg width="30" height="30" viewBox="0 0 40 40" style="transform:rotate(${poz.hdg}deg)">
        <path d="M20 2 L23 15 L37 22 L37 25 L23 21 L22.5 31 L27 34 L27 36.5 L20 34.5 L13 36.5 L13 34 L17.5 31 L17 21 L3 25 L3 22 L17 15 Z"
          fill="#ff2fb3" stroke="#fff" stroke-width="1.8" stroke-linejoin="round"/></svg>`;
    }
  }

  $("#pdfw-do").onclick = () => { const s = strony.querySelector(".pdfw-samolot:not([hidden])"); if (s) s.scrollIntoView({ block: "center", inline: "center", behavior: "smooth" }); };
  window.addEventListener("pozycja", (e) => { poz = e.detail; rysujSamolot(); });
  kont.addEventListener("click", (e) => {
    const b = e.target.closest("[data-z]"); if (!b) return;
    const d = +b.dataset.z;
    zoom = d === 0 ? 1 : Math.max(0.5, Math.min(6, zoom * (d > 0 ? 1.25 : 0.8)));
    renderuj();
  });
  strony.addEventListener("wheel", (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    zoom = Math.max(0.5, Math.min(6, zoom * (e.deltaY < 0 ? 1.12 : 0.89)));
    clearTimeout(strony._t); strony._t = setTimeout(renderuj, 120);
  }, { passive: false });
  document.addEventListener("keydown", (e) => {
    if (kont.hidden || e.target.matches("input")) return;
    if (e.key === "+" || e.key === "=") { zoom = Math.min(6, zoom * 1.25); renderuj(); }
    else if (e.key === "-") { zoom = Math.max(0.5, zoom * 0.8); renderuj(); }
  });
  new ResizeObserver(() => { if (!kont.hidden) { for (const s of lista) s.skala = 0; clearTimeout(strony._r); strony._r = setTimeout(renderuj, 150); } }).observe(strony);

  window.PDFWIDOK = {
    pokaz,
    ukryj() { kont.hidden = true; url = null; zadanie++; if (doc) { doc.destroy(); doc = null; } strony.innerHTML = ""; lista = []; },
  };
})();
