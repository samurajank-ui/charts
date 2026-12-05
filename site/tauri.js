"use strict";
// Warstwa aplikacji na Windows (Tauri). Na stronie internetowej ten plik nic nie robi.
(() => {
  const T = window.__TAURI__;
  if (!T) return;
  const adres = (sciezka) => T.core.convertFileSrc(sciezka, "karty");
  window.KARTY_ZRODLO = {
    dane: (u) => adres(u),
    siec: (u) => adres("siec") + "?u=" + encodeURIComponent(u),
    kafel: (u) => adres("kafel") + "?u=" + encodeURIComponent(u),
    pdf: (k, apt) => adres("pdf") + "?u=" + encodeURIComponent(k.u) + "&od=" + encodeURIComponent((apt && apt.od) || ""),
  };
  document.documentElement.classList.add("apka");

  // pozycja samolotu z X-Plane (aplikacja nasłuchuje UDP) → zdarzenie "pozycja" w oknie
  window.POZYCJA = null;
  T.event.listen("pozycja", (ev) => {
    window.POZYCJA = ev.payload;
    window.dispatchEvent(new CustomEvent("pozycja", { detail: ev.payload }));
  });
  // ---------------------------------------------------------------- aktualizacja aplikacji
  // Nowa wersja pobiera się sama w tle i instaluje po cichu przy zamknięciu aplikacji.
  // Nie trzeba niczego odinstalowywać ani pobierać ręcznie.
  window.KARTY_WERSJA = { stan: "sprawdzam" };
  const wersjaZmiana = () => window.dispatchEvent(new Event("karty-wersja"));
  let pobrana = null;
  async function sprawdzAktualizacje(reczne) {
    window.KARTY_WERSJA = Object.assign({}, window.KARTY_WERSJA, { stan: "sprawdzam" }); wersjaZmiana();
    let w; try { w = await T.core.invoke("aktualizacja_sprawdz"); }
    catch (e) { window.KARTY_WERSJA = Object.assign({}, window.KARTY_WERSJA, { stan: "blad", blad: String(e) }); wersjaZmiana(); return; }
    window.KARTY_WERSJA = { obecna: w.obecna, nowa: w.nowa, stan: w.jest ? "pobieram" : "aktualna" }; wersjaZmiana();
    if (!w.jest) return;
    try { if (pobrana !== w.nowa) { await T.core.invoke("aktualizacja_pobierz", { url: w.url, sha256: w.sha256 || "" }); pobrana = w.nowa; } }
    catch (e) { window.KARTY_WERSJA.stan = "blad"; window.KARTY_WERSJA.blad = String(e); wersjaZmiana(); return; }
    window.KARTY_WERSJA.stan = "gotowa"; wersjaZmiana();
    if (document.getElementById("aktualizacja") || (window.POZYCJA && !reczne)) return;   // w trakcie lotu bez okienek
    const d = document.createElement("div");
    d.id = "aktualizacja";
    d.innerHTML = `<div><b>Nowa wersja ${w.nowa} jest gotowa</b><span>Zainstaluje się sama po zamknięciu aplikacji. Możesz też zainstalować ją teraz – aplikacja uruchomi się ponownie.</span></div>
      <button class="btn btn-glowny" id="akt-tak">Zainstaluj teraz</button><button class="btn" id="akt-nie">OK</button>`;
    document.body.appendChild(d);
    d.querySelector("#akt-nie").onclick = () => d.remove();
    d.querySelector("#akt-tak").onclick = async (e) => {
      e.target.disabled = true; e.target.textContent = "Instaluję…";
      try { await T.core.invoke("aktualizacja_instaluj", { url: w.url, sha256: w.sha256 || "" }); }
      catch (err) { e.target.disabled = false; e.target.textContent = "Spróbuj ponownie"; d.querySelector("span").textContent = "Błąd: " + err; }
    };
  }
  window.KARTY_SPRAWDZ_WERSJE = () => sprawdzAktualizacje(true);
  setTimeout(sprawdzAktualizacje, 8000);
  setInterval(sprawdzAktualizacje, 3600 * 1000);

  // ---------------------------------------------------------------- pinezka: okno zawsze na wierzchu
  document.addEventListener("DOMContentLoaded", () => {
    const akcje = document.querySelector(".top-akcje");
    if (!akcje) return;
    const b = document.createElement("button");
    b.id = "pinezka"; b.className = "btn btn-ikona"; b.type = "button";
    b.innerHTML = '<svg class="ik" viewBox="0 0 24 24"><path d="M9 3h6l-1 6 4 3v2H6v-2l4-3z"/><path d="M12 14v7"/></svg>';
    let wl = JSON.parse(localStorage.getItem("na-wierzchu") || "false");
    const ustaw = async (v) => {
      try { await T.core.invoke("zawsze_na_wierzchu", { wlacz: v }); } catch (e) { console.warn(e); return; }
      wl = v; localStorage.setItem("na-wierzchu", JSON.stringify(v));
      b.classList.toggle("wl", v);
      b.title = v ? "Okno zawsze na wierzchu – kliknij, aby wyłączyć (P)" : "Przypnij okno nad X-Plane i innymi programami (P)";
    };
    b.onclick = () => ustaw(!wl);
    document.addEventListener("keydown", (e) => { if (!e.target.matches("input, select") && e.key.toLowerCase() === "p" && !e.ctrlKey) ustaw(!wl); });
    akcje.prepend(b);
    ustaw(wl);
  });

  window.KARTY_XPLANE = (adres) => T.core.invoke("xplane_adres", { adres: adres ?? null });

  // linki zewnętrzne otwieraj w przeglądarce systemowej
  document.addEventListener("click", (e) => {
    const a = e.target.closest("a[target=_blank]");
    if (!a || !/^https?:/.test(a.href)) return;
    e.preventDefault();
    T.opener.openUrl(a.href);
  }, true);

  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  let nazwyKrajow;
  try { nazwyKrajow = new Intl.DisplayNames(["pl"], { type: "region" }); } catch { nazwyKrajow = null; }
  const nazwa = (kod) => { try { return (nazwyKrajow && nazwyKrajow.of(kod)) || kod; } catch { return kod; } };
  const rozmiar = (b) => b >= 1e9 ? (b / 1e9).toFixed(1) + " GB" : b >= 1e6 ? Math.round(b / 1e6) + " MB" : Math.round((b || 0) / 1e3) + " kB";

  let S = { dostepne: {}, zainstalowane: {}, postep: null, airac: "", sprawdzono: 0, blad: "" };
  const MAPA = { trwa: false, zrobione: 0, wszystkie: 0, bajty: 0, rozmiar: 0 };
  async function rozmiarMapy() { try { const r = await T.core.invoke("mapa_rozmiar"); MAPA.rozmiar = r.bajty; MAPA.trwa = MAPA.trwa || r.trwa; } catch { /* brak */ } rysuj(); }
  // obszar kraju z położenia jego lotnisk (+ margines) i liczba kafelków do pobrania
  async function obszarKraju(kod) {
    const lista = Object.keys(await (await fetch(window.KARTY_ZRODLO.dane(`data/kraje/${kod}.json`))).json());
    const lot = await (await fetch(window.KARTY_ZRODLO.dane("data/mapa/lotniska.json"))).json();
    const zb = new Set(lista), pkt = lot.filter((a) => zb.has(a[0]));
    if (!pkt.length) return null;
    const s = Math.min(...pkt.map((a) => a[1])) - 0.4, n = Math.max(...pkt.map((a) => a[1])) + 0.4;
    const w = Math.min(...pkt.map((a) => a[2])) - 0.6, e = Math.max(...pkt.map((a) => a[2])) + 0.6;
    return [s, w, n, e];
  }
  function ileKafli([s, w, n, e], zmax) {
    let ile = 0;
    const tx = (lon, z) => Math.floor((lon + 180) / 360 * 2 ** z);
    const ty = (lat, z) => { const r = lat * Math.PI / 180; return Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * 2 ** z); };
    for (let z = 0; z <= zmax; z++) ile += (tx(e, z) - tx(w, z) + 1) * (ty(s, z) - ty(n, z) + 1) * (z <= 10 ? 2 : 1);
    return ile;
  }

  function rysuj() {
    const box = document.getElementById("offline");
    if (!box) return;
    const zain = Object.keys(S.zainstalowane).sort((a, b) => nazwa(a).localeCompare(nazwa(b), "pl"));
    const P = S.postep;
    const wiersze = zain.map((kod) => {
      const z = S.zainstalowane[kod], d = S.dostepne[kod] || {};
      let stan;
      if (P && P.kraj === kod) stan = `<span class="pobiera">pobieranie ${P.zrobione}/${P.wszystkie} lotnisk</span>
        <span class="belka"><span style="width:${P.wszystkie ? Math.round(100 * P.zrobione / P.wszystkie) : 0}%"></span></span>`;
      else if (!z.wersja) stan = '<span class="szary">czeka na pobranie</span>';
      else if (z.wersja !== d.wersja) stan = '<span class="pobiera">nowa wersja – czeka</span>';
      else if (z.bledy) stan = `<span class="zle">AIRAC ${esc(z.cykl)} · ${z.bledy} kart nie pobrano (ponowi)</span>`;
      else stan = `<span class="ok">✓ AIRAC ${esc(z.cykl)}</span>`;
      return `<li><div><b>${esc(nazwa(kod))}</b> <span class="szary maly">${esc(kod)} · ${d.lotnisk || z.lotnisk || 0} lotnisk · ${z.kart || d.kart || 0} kart · ${rozmiar(z.bajty)}</span>
        <div class="maly">${stan}</div></div>
        <button class="btn btn-ikona" data-mapa="${esc(kod)}" title="Pobierz mapę tego kraju (podkład ICAO i teren) do pracy bez internetu"><svg class="ik"><use href="#i-mapa"/></svg></button>
        <button class="btn btn-ikona" data-usun="${esc(kod)}" title="Usuń z dysku">✕</button></li>`;
    }).join("");
    const reszta = Object.keys(S.dostepne).filter((k) => !S.zainstalowane[k] && k !== "XX")
      .sort((a, b) => nazwa(a).localeCompare(nazwa(b), "pl"));
    const pk = S.pakiet || {};
    const pakietLinia = P && P.kraj === "PAKIET" ? `<span class="pobiera">Pobieranie pakietu danych${P.rozmiar ? " (" + rozmiar(P.rozmiar) + ")" : ""}…</span>`
      : pk.airac ? `<span class="ok">✓ Pakiet danych AIRAC ${esc(pk.airac)}</span> <span class="szary">· ${rozmiar(pk.rozmiar)} · spis kart i mapy działają bez strony</span>`
      : '<span class="szary">Pakiet danych: jeszcze nie pobrany</span>';
    const M = MAPA;
    const mapaLinia = M.trwa ? `<span class="pobiera">Mapa offline: pobieranie ${M.zrobione}/${M.wszystkie} kafelków (${rozmiar(M.bajty)})</span>
        <span class="belka"><span style="width:${M.wszystkie ? Math.round(100 * M.zrobione / M.wszystkie) : 0}%"></span></span>`
      : `<span class="szary">Mapa offline: ${rozmiar(M.rozmiar)}</span>${M.rozmiar > 0 ? ' <a href="#" id="mapa-usun">usuń</a>' : ""}`;
    box.innerHTML = `<div class="offline-pakiet maly">${pakietLinia}<br>${mapaLinia}</div><ul class="offline-lista">${wiersze || '<li class="szary maly">Brak – dodaj kraj, a jego karty będą dostępne bez internetu i same się zaktualizują przy nowym AIRAC.</li>'}</ul>
      <div class="offline-dodaj"><select id="kraj-wybor"><option value="">+ Dodaj kraj…</option>${reszta.map((k) =>
        `<option value="${esc(k)}">${esc(nazwa(k))} (${S.dostepne[k].kart} kart)</option>`).join("")}</select>
      <button id="sprawdz" class="btn btn-glowny" ${P ? "disabled" : ""}>${P ? "Aktualizuję…" : "Sprawdź teraz"}</button></div>
      <div class="szary maly">${S.airac ? "Aktualny AIRAC: " + esc(S.airac) + " · " : ""}${S.sprawdzono ? "sprawdzono " + esc(new Date(S.sprawdzono * 1000).toLocaleString("pl-PL", { dateStyle: "short", timeStyle: "short" })) : "jeszcze nie sprawdzono"}
        ${S.blad ? `<br><span class="zle">${esc(S.blad)}</span>` : ""}</div>`;
  }

  async function odswiez() {
    try { S = await T.core.invoke("stan_offline"); } catch (e) { S.blad = String(e); }
    rysuj();
  }

  document.addEventListener("DOMContentLoaded", () => {
    const start = document.getElementById("start");
    const h = document.createElement("div");
    h.className = "sekcja";
    h.innerHTML = '<h2><svg class="ik"><use href="#i-pobierz"/></svg>Kraje offline</h2><div id="offline" class="offline"></div>';
    start.insertBefore(h, document.getElementById("sekcja-zrodla"));
    // tablet / telefon: serwer w sieci domowej
    const tab = document.createElement("div");
    tab.className = "sekcja";
    tab.innerHTML = '<h2><svg class="ik"><use href="#i-radio"/></svg>Tablet / telefon</h2><div id="lan"></div>';
    start.insertBefore(tab, document.getElementById("sekcja-zrodla"));
    // wersja aplikacji
    const wer = document.createElement("div");
    wer.className = "sekcja";
    wer.innerHTML = '<h2><svg class="ik"><use href="#i-pobierz"/></svg>Aplikacja</h2><div id="wersja" class="maly"></div>';
    start.insertBefore(wer, document.getElementById("sekcja-zrodla"));
    const rysujWersje = () => {
      const W = window.KARTY_WERSJA || {}, el = document.getElementById("wersja");
      const opis = { sprawdzam: "sprawdzam aktualizacje…", aktualna: '<span class="ok">✓ najnowsza wersja</span>',
        pobieram: `pobieram wersję ${esc(W.nowa)}…`, gotowa: `<span class="ok">wersja ${esc(W.nowa)} pobrana</span> – zainstaluje się sama po zamknięciu aplikacji`,
        blad: `<span class="zle">nie udało się sprawdzić aktualizacji</span>` }[W.stan] || "";
      el.innerHTML = `Wersja ${esc(W.obecna || "…")} · ${opis}<br>
        <button class="btn" id="wersja-sprawdz" ${W.stan === "sprawdzam" || W.stan === "pobieram" ? "disabled" : ""}>Sprawdź aktualizacje</button>
        ${W.stan === "gotowa" ? '<button class="btn btn-glowny" id="wersja-teraz">Zainstaluj teraz</button>' : ""}`;
      el.querySelector("#wersja-sprawdz").onclick = () => window.KARTY_SPRAWDZ_WERSJE();
      const t = el.querySelector("#wersja-teraz");
      if (t) t.onclick = () => { const a = document.getElementById("akt-tak"); if (a) a.click(); else window.KARTY_SPRAWDZ_WERSJE().then(() => { const b = document.getElementById("akt-tak"); if (b) b.click(); }); };
    };
    window.addEventListener("karty-wersja", rysujWersje); rysujWersje();
    const lan = document.getElementById("lan");
    const rysujLan = (st, blad) => {
      lan.innerHTML = st && st.wl
        ? `<div class="maly"><span class="ok">● Włączone</span> – na tablecie lub telefonie (w tej samej sieci Wi-Fi) otwórz w przeglądarce:</div>
           <div class="lan-adres">${esc(st.adres || "http://<adres-komputera>:8411")}</div>
           <div class="szary maly">Karty, mapa, ruch, trasa i pozycja z X-Plane – jak w aplikacji. Przy pierwszym włączeniu zezwól aplikacji w zaporze Windows (sieci prywatne).</div>
           <button class="btn" id="lan-wl">Wyłącz</button>`
        : `<div class="szary maly">Pokaż karty i mapę na tablecie lub telefonie w sieci domowej – np. iPad obok joysticka.</div>
           ${blad ? `<div class="zle maly">${esc(blad)}</div>` : ""}<button class="btn btn-glowny" id="lan-wl">Włącz</button>`;
      lan.querySelector("#lan-wl").onclick = () => ustawLan(!(st && st.wl));
    };
    const ustawLan = async (v) => {
      try { const st = await T.core.invoke("lan_ustaw", { wlacz: v }); localStorage.setItem("lan-wl", JSON.stringify(v)); rysujLan(st); }
      catch (e) { rysujLan(null, String(e)); }
    };
    if (JSON.parse(localStorage.getItem("lan-wl") || "false")) ustawLan(true); else rysujLan(null);
    document.getElementById("offline").addEventListener("change", async (e) => {
      if (e.target.id !== "kraj-wybor" || !e.target.value) return;
      const kod = e.target.value, d = S.dostepne[kod] || {};
      if (d.kart > 3000 && !confirm(`${nazwa(kod)} ma ${d.kart} kart – to może zająć kilka GB i długo się pobierać. Dodać?`)) { rysuj(); return; }
      await T.core.invoke("kraj_dodaj", { kod }); odswiez();
    });
    document.getElementById("offline").addEventListener("click", async (e) => {
      const u = e.target.closest("[data-usun]");
      if (u) {
        if (!confirm(`Usunąć karty kraju ${nazwa(u.dataset.usun)} z dysku?`)) return;
        await T.core.invoke("kraj_usun", { kod: u.dataset.usun }); odswiez();
      } else if (e.target.id === "sprawdz") { await T.core.invoke("aktualizuj_teraz"); odswiez(); }
      else if (e.target.closest("[data-mapa]")) {
        const kod = e.target.closest("[data-mapa]").dataset.mapa;
        const bb = await obszarKraju(kod).catch(() => null);
        if (!bb) { alert("Nie udało się ustalić obszaru kraju – spróbuj po pobraniu pakietu danych."); return; }
        const ile = ileKafli(bb, 11);
        if (!confirm(`Pobrać mapę: ${nazwa(kod)}?\n\nPodkład ICAO VFR i tryb ciemny do przybliżenia 11 oraz teren – ok. ${ile.toLocaleString("pl-PL")} kafelków, mniej więcej ${rozmiar(ile * 45000)}.\nBliższe przybliżenia zapisują się same, gdy oglądasz je z internetem.`)) return;
        try { const n = await T.core.invoke("mapa_pobierz", { bbox: bb, zmax: 11 }); Object.assign(MAPA, { trwa: true, zrobione: 0, wszystkie: n, bajty: 0 }); rysuj(); }
        catch (err) { alert(String(err)); }
      } else if (e.target.id === "mapa-usun") {
        e.preventDefault();
        if (!confirm("Usunąć zapisaną mapę offline z dysku?")) return;
        await T.core.invoke("mapa_usun"); rozmiarMapy();
      }
    });
    T.event.listen("offline", (ev) => { S = ev.payload; rysuj(); });
    T.event.listen("mapa-postep", (ev) => {
      const d = ev.payload; Object.assign(MAPA, { zrobione: d.zrobione, wszystkie: d.wszystkie, bajty: d.bajty || MAPA.bajty, trwa: !d.koniec });
      if (d.koniec) rozmiarMapy(); else rysuj();
    });
    odswiez(); rozmiarMapy();
  });
})();
