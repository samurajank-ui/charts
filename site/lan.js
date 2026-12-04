"use strict";
// Tryb tabletu / telefonu: strona otwarta z aplikacji w sieci domowej (http://<komputer>:8411).
// Dane, karty, mapa i pozycja samolotu idą przez aplikację na komputerze.
(() => {
  if (!window.KARTY_LAN) return;
  const enc = encodeURIComponent;
  window.KARTY_ZRODLO = {
    dane: (u) => u,
    siec: (u) => "siec?u=" + enc(u),
    kafel: (u) => "kafel?u=" + enc(u),
    pdf: (k, apt) => "pdf?u=" + enc(k.u) + "&od=" + enc((apt && apt.od) || ""),
  };
  document.documentElement.classList.add("tablet");
  let ost = "";
  setInterval(async () => {
    try {
      const p = await (await fetch("pozycja", { cache: "no-store" })).json();
      const s = JSON.stringify(p);
      if (s !== ost) { ost = s; window.POZYCJA = p; window.dispatchEvent(new CustomEvent("pozycja", { detail: p })); }
    } catch { /* aplikacja niedostępna */ }
  }, 1000);
})();
