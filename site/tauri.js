"use strict";
// Warstwa aplikacji na Windows (Tauri). Na stronie internetowej ten plik nic nie robi.
(() => {
  const T = window.__TAURI__;
  if (!T) return;
  const adres = (sciezka) => T.core.convertFileSrc(sciezka, "karty");
  window.KARTY_ZRODLO = {
    dane: (u) => adres(u),
    siec: (u) => adres("siec") + "?u=" + encodeURIComponent(u),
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
  async function sprawdzAktualizacje() {
    let w; try { w = await T.core.invoke("aktualizacja_sprawdz"); } catch { return; }
    if (!w || !w.jest || document.getElementById("aktualizacja")) return;
    const d = document.createElement("div");
    d.id = "aktualizacja";
    d.innerHTML = `<div><b>Dostępna nowa wersja ${w.nowa}</b><span>Masz ${w.obecna}. Instalacja zajmie chwilę, aplikacja uruchomi się ponownie.</span></div>
      <button class="btn btn-glowny" id="akt-tak">Zainstaluj teraz</button><button class="btn" id="akt-nie">Później</button>`;
    document.body.appendChild(d);
    d.querySelector("#akt-nie").onclick = () => d.remove();
    d.querySelector("#akt-tak").onclick = async (e) => {
      e.target.disabled = true; e.target.textContent = "Pobieranie…";
      try { await T.core.invoke("aktualizacja_instaluj", { url: w.url, sha256: w.sha256 || "" }); }
      catch (err) { e.target.disabled = false; e.target.textContent = "Spróbuj ponownie"; d.querySelector("span").textContent = "Błąd: " + err; }
    };
  }
  setTimeout(sprawdzAktualizacje, 8000);
  setInterval(sprawdzAktualizacje, 6 * 3600 * 1000);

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
        <div class="maly">${stan}</div></div><button class="btn btn-ikona" data-usun="${esc(kod)}" title="Usuń z dysku">✕</button></li>`;
    }).join("");
    const reszta = Object.keys(S.dostepne).filter((k) => !S.zainstalowane[k] && k !== "XX")
      .sort((a, b) => nazwa(a).localeCompare(nazwa(b), "pl"));
    box.innerHTML = `<ul class="offline-lista">${wiersze || '<li class="szary maly">Brak – dodaj kraj, a jego karty będą dostępne bez internetu i same się zaktualizują przy nowym AIRAC.</li>'}</ul>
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
    });
    T.event.listen("offline", (ev) => { S = ev.payload; rysuj(); });
    odswiez();
  });
})();
