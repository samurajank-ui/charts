// Test georeferencji na prawdziwych kartach: node scripts/georef_test.cjs EPKK EPWA EDDF ...
// Dla każdej karty: czy znaleziono współrzędne, ile punktów zgodnych, błąd, i gdzie wypada ARP lotniska.
const pdfjs = require("pdfjs-dist/legacy/build/pdf.js");
require("../site/georef.js");
const STRONA = "https://samurajank-ui.github.io/charts/";
const UA = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131 Safari/537.36" };
(async () => {
  const lot = await (await fetch(STRONA + "data/mapa/lotniska.json")).json();
  const arp = new Map(lot.map((a) => [a[0], [a[1], a[2]]]));
  const suma = {};
  for (const icao of process.argv.slice(2)) {
    let apt;
    try { apt = await (await fetch(STRONA + `data/apt/${icao}.json`)).json(); } catch { console.log(icao, "brak"); continue; }
    const karty = apt.karty.filter((k) => ["GND", "SID", "STAR", "APP"].includes(k.c)).slice(0, 14);
    for (const k of karty) {
      let wynik = "-";
      try {
        const r = await fetch(k.u, { headers: UA });
        const b = new Uint8Array(await r.arrayBuffer());
        if (String.fromCharCode(...b.slice(0, 4)) !== "%PDF") { wynik = "nie PDF"; }
        else {
          const doc = await pdfjs.getDocument({ data: b, verbosity: 0 }).promise;
          const page = await doc.getPage(1); const vp = page.getViewport({ scale: 1 });
          const g = Georef.z_tekstu((await page.getTextContent()).items, vp);
          if (!g) {
            const tc = await page.getTextContent();
            const obs = Georef.obserwacje(tc.items, vp);
            const ile = obs.reduce((a, o) => (a[o.typ] = (a[o.typ] || 0) + 1, a), {});
            wynik = "BRAK " + JSON.stringify(ile);
            if (process.env.DEBUG) {
              const t = tc.items.map((i) => i.str).filter((x) => /\d/.test(x) && /[°NSEW'"]/.test(x)).slice(0, 25);
              wynik += "\n      teksty: " + JSON.stringify(t).slice(0, 900) + "\n      elementów: " + tc.items.length + " stron: " + doc.numPages + " np: " + JSON.stringify(tc.items.slice(0, 40).map((i) => i.str)).slice(0, 600);
            }
          }
          else {
            const a = arp.get(icao); const p = a ? Georef.naKarte(g, a[0], a[1]) : null;
            const wew = p && p.x > 0 && p.y > 0 && p.x < vp.width && p.y < vp.height;
            wynik = `OK pkt ${g.punktyX}/${g.punktyY} błąd ${g.blad.toFixed(1)} skala 1:${Math.round(111320 / (g.s / 72 * 0.0254))} ARP ${wew ? "na karcie" : "POZA"}`;
          }
          doc.destroy();
        }
      } catch (e) { wynik = "błąd " + e.message.slice(0, 60); }
      const kl = wynik.startsWith("OK") ? "ok" : wynik;
      suma[k.c] = suma[k.c] || {}; suma[k.c][kl.split(" ")[0]] = (suma[k.c][kl.split(" ")[0]] || 0) + 1;
      console.log(icao.padEnd(5), k.c.padEnd(5), (k.n || "").slice(0, 40).padEnd(40), wynik);
    }
  }
  console.log("PODSUMOWANIE", JSON.stringify(suma));
})();
