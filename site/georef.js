"use strict";
// Georeferencja karty PDF z jej własnych napisów: współrzędne przy punktach, siatka geograficzna,
// nazwy punktów z tabeli współrzędnych. Model: karta „północ do góry”, w skali:
//   x = s·(lon·cos φ0) + tx,   y = −s·lat + ty   (układ widoku pdf.js, y w dół)
// Gdy karta nie jest w skali albo brak danych – zwraca null (samolot nie jest wtedy rysowany).
(function (glob) {
  const LAT = String.raw`(?:([NS])\s*(\d{2})\s*[°º˚]?\s*(\d{2})(?:\s*['′’]?\s*(\d{2}(?:[.,]\d+)?)\s*["″”]?|[.,](\d+)\s*['′’]?)?\s*['′’]?|(\d{2})\s*[°º˚]\s*(\d{2})\s*['′’]\s*(?:(\d{2}(?:[.,]\d+)?)\s*["″”])?\s*([NS])|(\d{2})(\d{2})(\d{2}(?:[.,]\d+)?)\s*([NS])|(\d{2})\s(\d{2})\s(\d{2}(?:[.,]\d+)?)\s*([NS]))`;
  const LON = String.raw`(?:([EW])\s*(\d{3})\s*[°º˚]?\s*(\d{2})(?:\s*['′’]?\s*(\d{2}(?:[.,]\d+)?)\s*["″”]?|[.,](\d+)\s*['′’]?)?\s*['′’]?|(\d{3})\s*[°º˚]\s*(\d{2})\s*['′’]\s*(?:(\d{2}(?:[.,]\d+)?)\s*["″”])?\s*([EW])|(\d{3})(\d{2})(\d{2}(?:[.,]\d+)?)\s*([EW])|(\d{3})\s(\d{2})\s(\d{2}(?:[.,]\d+)?)\s*([EW]))`;
  const reLat = new RegExp(LAT, "g"), reLon = new RegExp(LON, "g");
  const num = (x) => (x == null || x === "" ? 0 : parseFloat(String(x).replace(",", ".")));

  function wartosc(m, stopnieDl) {
    // m: wynik dopasowania LAT/LON; zwraca stopnie dziesiętne albo null
    const g = m.slice(1);
    let znak, d, mi, s = 0, ul = null;
    if (g[0]) { znak = g[0]; d = g[1]; mi = g[2]; s = g[3]; ul = g[4]; }
    else if (g[5]) { d = g[5]; mi = g[6]; s = g[7]; znak = g[8]; }
    else if (g[9]) { d = g[9]; mi = g[10]; s = g[11]; znak = g[12]; }
    else if (g[13]) { d = g[13]; mi = g[14]; s = g[15]; znak = g[16]; }
    else return null;
    if (mi == null) return null;
    let v = num(d) + num(mi) / 60 + num(s) / 3600;
    if (ul) v = num(d) + num(mi + "." + ul) / 60;
    if (num(mi) >= 60 || num(s) >= 60 || v > (stopnieDl ? 180 : 90)) return null;
    return /[SW]/.test(znak) ? -v : v;
  }

  // teksty strony -> linie (sklejone po kolei od lewej) z pozycją każdego znaku w układzie widoku
  function linie(items, vp) {
    const el = [];
    for (const it of items) {
      if (!it.str || !it.str.trim()) continue;
      const t = it.transform, h = Math.hypot(t[2], t[3]) || 8, dl = Math.hypot(t[0], t[1]) || 1;
      const ux = t[0] / dl, uy = t[1] / dl;
      const p0 = vp.convertToViewportPoint(t[4], t[5]);
      const p1 = vp.convertToViewportPoint(t[4] + ux * it.width, t[5] + uy * it.width);
      const pc = vp.convertToViewportPoint(t[4] + ux * it.width / 2 - uy * h / 2, t[5] + uy * it.width / 2 + ux * h / 2);
      el.push({ s: it.str, x0: p0[0], y0: p0[1], x1: p1[0], y1: p1[1], cx: pc[0], cy: pc[1], h: h * vp.scale });
    }
    // grupowanie w linie: podobny środek w pionie (dla tekstu poziomego) – reszta jako osobne linie
    el.sort((a, b) => a.cy - b.cy || a.cx - b.cx);
    const L = [];
    for (const e of el) {
      const poziomy = Math.abs(e.y1 - e.y0) < 1;
      const l = poziomy && L.find((q) => q.poziomy && Math.abs(q.cy - e.cy) < Math.max(2, e.h * 0.35) && e.x0 - q.x1 < 40 && e.x0 > q.x0);
      if (l) { l.el.push(e); l.x1 = Math.max(l.x1, e.x1); }
      else L.push({ poziomy, cy: e.cy, x0: e.x0, x1: e.x1, el: [e] });
    }
    return L.map((l) => {
      l.el.sort((a, b) => a.x0 - b.x0);
      let tekst = "", poz = [];
      for (const e of l.el) {
        if (tekst) { tekst += " "; poz.push(null); }
        for (let i = 0; i < e.s.length; i++) {
          tekst += e.s[i];
          const f = e.s.length > 1 ? i / (e.s.length - 1) : 0.5;
          poz.push({ x: e.x0 + (e.x1 - e.x0) * f, y: e.y0 + (e.y1 - e.y0) * f, cy: e.cy, cx: e.cx });
        }
      }
      return { tekst, poz };
    });
  }
  function srodek(poz, a, b) {
    const p = poz.slice(a, b).filter(Boolean);
    if (!p.length) return null;
    return { x: (p[0].x + p[p.length - 1].x) / 2, y: p.reduce((s, q) => s + q.cy, 0) / p.length };
  }

  function obserwacje(items, vp) {
    const obs = [];   // {x?, y?, lon?, lat?, waga}
    const nazwy = new Map();
    const L = linie(items, vp);
    for (const l of L) {
      const t = l.tekst;
      const laty = [...t.matchAll(reLat)].map((m) => ({ v: wartosc(m, false), i: m.index, j: m.index + m[0].length })).filter((q) => q.v != null);
      const lony = [...t.matchAll(reLon)].map((m) => ({ v: wartosc(m, true), i: m.index, j: m.index + m[0].length })).filter((q) => q.v != null);
      const uzyteLon = new Set();
      for (const a of laty) {
        const b = lony.find((q) => !uzyteLon.has(q) && q.i >= a.j && q.i - a.j <= 6);
        if (b) {
          uzyteLon.add(b);
          const c = srodek(l.poz, a.i, b.j); if (!c) continue;
          obs.push({ x: c.x, y: c.y, lat: a.v, lon: b.v, typ: "pkt" });
          // nazwa punktu w tej samej linii (tabela: NAZWA  50°..N 019°..E)
          const przed = t.slice(Math.max(0, a.i - 30), a.i).match(/\b([A-Z]{2,5}\d{0,3})\b[^A-Z]*$/);
          if (przed && !/^(LAT|LONG?|N|E|RWY|THR|ARP|DME|VOR|NDB|FAF|MAPT?|IAF|IF)$/.test(przed[1])) nazwy.set(przed[1], { lat: a.v, lon: b.v, y: c.y });
        } else {
          const c = srodek(l.poz, a.i, a.j); if (c) obs.push({ y: c.y, lat: a.v, typ: "lat" });
        }
      }
      for (const b of lony) if (!uzyteLon.has(b)) { const c = srodek(l.poz, b.i, b.j); if (c) obs.push({ x: c.x, lon: b.v, typ: "lon" }); }
    }
    // nazwy punktów narysowane na karcie (poza tabelą) -> obserwacje punktowe
    if (nazwy.size) for (const l of L) {
      for (const m of l.tekst.matchAll(/\b([A-Z]{2,5}\d{0,3})\b/g)) {
        const w = nazwy.get(m[1]); if (!w) continue;
        const c = srodek(l.poz, m.index, m.index + m[0].length); if (!c || Math.abs(c.y - w.y) < 4) continue;
        obs.push({ x: c.x, y: c.y, lat: w.lat, lon: w.lon, typ: "nazwa" });
      }
    }
    return obs;
  }

  function dopasuj(obs, szer, wys) {
    const lat0s = obs.filter((o) => o.lat != null).map((o) => o.lat);
    if (lat0s.length < 2) return null;
    const lat0 = lat0s.sort((a, b) => a - b)[lat0s.length >> 1];
    const k = Math.cos(lat0 * Math.PI / 180);
    const X = obs.filter((o) => o.x != null && o.lon != null).map((o) => ({ x: o.x, X: o.lon * k }));
    const Y = obs.filter((o) => o.y != null && o.lat != null).map((o) => ({ y: o.y, Y: o.lat }));
    if (X.length < 2 || Y.length < 2) return null;
    // kandydaci skali z par w każdej osi
    const kand = [];
    for (let i = 0; i < X.length; i++) for (let j = i + 1; j < X.length; j++) {
      const dX = X[j].X - X[i].X; if (Math.abs(dX) < 1e-4) continue;
      const s = (X[j].x - X[i].x) / dX; if (s > 50 && s < 2e5) kand.push(s);
    }
    for (let i = 0; i < Y.length; i++) for (let j = i + 1; j < Y.length; j++) {
      const dY = Y[j].Y - Y[i].Y; if (Math.abs(dY) < 1e-4) continue;
      const s = -(Y[j].y - Y[i].y) / dY; if (s > 50 && s < 2e5) kand.push(s);
    }
    if (!kand.length) return null;
    const tol = Math.max(6, Math.hypot(szer, wys) * 0.012);
    let najl = null;
    for (const s of kand.length > 400 ? kand.filter((_, i) => i % Math.ceil(kand.length / 400) === 0) : kand) {
      // przesunięcia: mediana z konsensusu
      const txs = X.map((o) => o.x - s * o.X).sort((a, b) => a - b);
      const tys = Y.map((o) => o.y + s * o.Y).sort((a, b) => a - b);
      const najlepszeT = (arr) => { let b = null; for (const t of arr) { const n = arr.filter((u) => Math.abs(u - t) < tol).length; if (!b || n > b[1]) b = [t, n]; } return b; };
      const [tx, nx] = najlepszeT(txs), [ty, ny] = najlepszeT(tys);
      if (nx < 2 || ny < 2) continue;
      const wynik = nx + ny;
      if (!najl || wynik > najl.wynik) najl = { s, tx, ty, nx, ny, wynik };
    }
    if (!najl) return null;
    // dopracowanie metodą najmniejszych kwadratów na punktach zgodnych
    const inX = X.filter((o) => Math.abs(o.x - najl.s * o.X - najl.tx) < tol);
    const inY = Y.filter((o) => Math.abs(o.y + najl.s * o.Y - najl.ty) < tol);
    // wspólne s: minimalizacja po obu osiach
    const mX = inX.reduce((a, o) => a + o.X, 0) / inX.length, mx = inX.reduce((a, o) => a + o.x, 0) / inX.length;
    const mY = inY.reduce((a, o) => a + o.Y, 0) / inY.length, my = inY.reduce((a, o) => a + o.y, 0) / inY.length;
    const licz = inX.reduce((a, o) => a + (o.X - mX) * (o.x - mx), 0) - inY.reduce((a, o) => a + (o.Y - mY) * (o.y - my), 0);
    const mian = inX.reduce((a, o) => a + (o.X - mX) ** 2, 0) + inY.reduce((a, o) => a + (o.Y - mY) ** 2, 0);
    const s = mian > 0 ? licz / mian : najl.s;
    const tx = mx - s * mX, ty = my + s * mY;
    // rozpiętość punktów zgodnych – inaczej dopasowanie niepewne
    const rozX = Math.max(...inX.map((o) => o.x)) - Math.min(...inX.map((o) => o.x));
    const rozY = Math.max(...inY.map((o) => o.y)) - Math.min(...inY.map((o) => o.y));
    if (rozX < szer * 0.15 || rozY < wys * 0.12) return null;
    const blad = Math.max(...inX.map((o) => Math.abs(o.x - s * o.X - tx)), ...inY.map((o) => Math.abs(o.y + s * o.Y - ty)));
    return { s, tx, ty, k, lat0, punktyX: inX.length, punktyY: inY.length, blad };
  }

  glob.Georef = {
    obserwacje,
    dopasuj,
    // items: textContent.items z pdf.js, vp: viewport w skali 1
    z_tekstu(items, vp) {
      const obs = obserwacje(items, vp);
      const g = dopasuj(obs, vp.width, vp.height);
      return g ? Object.assign(g, { obs: obs.length }) : null;
    },
    naKarte(g, lat, lon) { return { x: g.s * lon * g.k + g.tx, y: -g.s * lat + g.ty }; },
  };
})(typeof window !== "undefined" ? window : globalThis);
