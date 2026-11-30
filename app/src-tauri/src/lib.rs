//! Charty – aplikacja na Windows.
//!
//! * Interfejs to ta sama strona co w internecie (folder `site/`).
//! * Dane i PDF idą przez protokół `karty://`: najpierw magazyn na dysku, potem sieć.
//! * Wybrane kraje są trzymane offline; pętla w tle co kilka godzin porównuje je ze stroną
//!   i sama pobiera nowy cykl AIRAC (nowe/zmienione karty), a stare pliki usuwa.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use futures::StreamExt;
use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{http, AppHandle, Emitter, Manager, State};
use tokio::sync::{Mutex, Notify};

const STRONA: &str = "https://samurajank-ui.github.io/charts/";
const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Charty";
/// jak często sprawdzać stronę (nowy AIRAC pojawia się na niej w ciągu godziny–dwóch)
const CO_ILE: Duration = Duration::from_secs(3 * 3600);
/// ponowienie po błędzie (np. brak internetu)
const PO_BLEDZIE: Duration = Duration::from_secs(10 * 60);
const RAZEM_PDF: usize = 6;

#[derive(Default, Clone, Serialize, Deserialize)]
struct Kraj {
    #[serde(default)]
    wersja: String,
    #[serde(default)]
    cykl: String,
    #[serde(default)]
    lotnisk: u64,
    #[serde(default)]
    kart: u64,
    #[serde(default)]
    bledy: u64,
    #[serde(default)]
    bajty: u64,
}

#[derive(Default, Clone, Serialize, Deserialize)]
struct Lotnisko {
    kraj: String,
    /// skrót zawartości z kraje/XX.json; pusty = do ponowienia
    skrot: String,
    pliki: Vec<String>,
    #[serde(default)]
    bajty: u64,
    #[serde(default)]
    kart: u64,
}

#[derive(Default, Serialize, Deserialize)]
struct Stan {
    #[serde(default)]
    kraje: HashMap<String, Kraj>,
    #[serde(default)]
    lotniska: HashMap<String, Lotnisko>,
    #[serde(default)]
    airac: String,
    /// czas ostatniego udanego sprawdzenia (sekundy od 1970)
    #[serde(default)]
    sprawdzono: u64,
    /// adres komputera z X-Plane (pusty = ten komputer)
    #[serde(default)]
    xplane: String,
}

struct Apka {
    dir: PathBuf,
    stan: Mutex<Stan>,
    postep: Mutex<Option<Value>>,
    blad: Mutex<String>,
    klient: reqwest::Client,
    budzik: Notify,
}

fn teraz() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// nazwa pliku karty: zależy od adresu i daty wejścia w życie – nowy AIRAC = nowy plik
fn nazwa_pdf(u: &str, od: &str) -> String {
    format!("{}.pdf", sha1_smol::Sha1::from(format!("{u}|{od}")).digest())
}

async fn zapisz_atomowo(p: &Path, dane: &[u8]) -> std::io::Result<()> {
    if let Some(d) = p.parent() {
        tokio::fs::create_dir_all(d).await?;
    }
    let tmp = p.with_extension("tmp");
    tokio::fs::write(&tmp, dane).await?;
    tokio::fs::rename(&tmp, p).await
}

fn typ_tresci(d: &[u8]) -> &'static str {
    if d.starts_with(b"%PDF") {
        "application/pdf"
    } else if d.starts_with(b"\xff\xd8\xff") {
        "image/jpeg"
    } else if d.starts_with(b"\x89PNG") {
        "image/png"
    } else {
        "application/octet-stream"
    }
}

fn wyglada_na_html(d: &[u8]) -> bool {
    d.iter().find(|c| !c.is_ascii_whitespace()) == Some(&b'<')
}

impl Apka {
    fn dane(&self, rel: &str) -> PathBuf {
        self.dir.join("dane").join(rel)
    }
    fn pdf(&self, nazwa: &str) -> PathBuf {
        self.dir.join("pdf").join(nazwa)
    }

    async fn pobierz(&self, url: &str, limit: Duration) -> Result<Vec<u8>, String> {
        let r = self.klient.get(url).timeout(limit).send().await.map_err(|e| e.to_string())?;
        if !r.status().is_success() {
            return Err(format!("HTTP {}", r.status().as_u16()));
        }
        Ok(r.bytes().await.map_err(|e| e.to_string())?.to_vec())
    }

    async fn zapisz_stan(&self) {
        let tresc = serde_json::to_vec(&*self.stan.lock().await).unwrap_or_default();
        let _ = zapisz_atomowo(&self.dir.join("stan.json"), &tresc).await;
    }

    async fn migawka(&self) -> Value {
        let postep = self.postep.lock().await.clone();
        let blad = self.blad.lock().await.clone();
        let dostepne = tokio::fs::read(self.dane("data/kraje.json"))
            .await
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .map(|v| v["kraje"].clone())
            .unwrap_or_else(|| json!({}));
        let s = self.stan.lock().await;
        json!({
            "dostepne": dostepne,
            "zainstalowane": s.kraje,
            "airac": s.airac,
            "sprawdzono": s.sprawdzono,
            "postep": postep,
            "blad": blad,
        })
    }

    async fn oglos(&self, app: &AppHandle) {
        let _ = app.emit("offline", self.migawka().await);
    }
}

// ------------------------------------------------------------------ aktualizacja w tle

async fn petla(app: AppHandle, a: Arc<Apka>) {
    loop {
        let czekaj = match runda(&app, &a).await {
            Ok(()) => CO_ILE,
            Err(e) => {
                *a.blad.lock().await = format!("Nie udało się sprawdzić aktualizacji ({e}). Spróbuję ponownie za 10 min.");
                PO_BLEDZIE
            }
        };
        *a.postep.lock().await = None;
        a.oglos(&app).await;
        tokio::select! {
            _ = a.budzik.notified() => {}
            _ = tokio::time::sleep(czekaj) => {}
        }
    }
}

async fn runda(app: &AppHandle, a: &Apka) -> Result<(), String> {
    let surowe = a.pobierz(&format!("{STRONA}data/kraje.json"), Duration::from_secs(60)).await?;
    let kraje: Value = serde_json::from_slice(&surowe).map_err(|e| e.to_string())?;
    let _ = zapisz_atomowo(&a.dane("data/kraje.json"), &surowe).await;
    for rel in ["data/airports.json", "data/status.json", "aip-linki.json"] {
        if let Ok(b) = a.pobierz(&format!("{STRONA}{rel}"), Duration::from_secs(120)).await {
            let _ = zapisz_atomowo(&a.dane(rel), &b).await;
        }
    }
    a.stan.lock().await.airac = kraje["airac"].as_str().unwrap_or("").to_string();
    *a.blad.lock().await = String::new();
    a.oglos(app).await;

    let mut kody: Vec<String> = a.stan.lock().await.kraje.keys().cloned().collect();
    kody.sort();
    let mut bledy = Vec::new();
    for kod in kody {
        let info = &kraje["kraje"][&kod];
        let wersja = info["wersja"].as_str().unwrap_or("").to_string();
        if wersja.is_empty() {
            continue; // kraju chwilowo nie ma na stronie – zostaw karty, które są
        }
        let aktualny = a
            .stan
            .lock()
            .await
            .kraje
            .get(&kod)
            .map(|k| k.wersja == wersja && k.bledy == 0)
            .unwrap_or(true);
        if aktualny {
            continue;
        }
        if let Err(e) = synchronizuj(app, a, &kod, &wersja, info).await {
            bledy.push(format!("{kod}: {e}"));
        }
        a.zapisz_stan().await;
    }
    *a.postep.lock().await = None;
    sprzataj(a).await;
    a.stan.lock().await.sprawdzono = teraz();
    a.zapisz_stan().await;
    if !bledy.is_empty() {
        *a.blad.lock().await = format!("Błąd pobierania: {}", bledy.join("; "));
    }
    Ok(())
}

async fn synchronizuj(app: &AppHandle, a: &Apka, kod: &str, wersja: &str, info: &Value) -> Result<(), String> {
    let lista: HashMap<String, String> = serde_json::from_slice(
        &a.pobierz(&format!("{STRONA}data/kraje/{kod}.json"), Duration::from_secs(60)).await?,
    )
    .map_err(|e| e.to_string())?;

    // lotniska, które zniknęły z kraju
    {
        let mut s = a.stan.lock().await;
        let stare: Vec<String> = s
            .lotniska
            .iter()
            .filter(|(i, l)| l.kraj == kod && !lista.contains_key(*i))
            .map(|(i, _)| i.clone())
            .collect();
        for i in stare {
            s.lotniska.remove(&i);
            let _ = tokio::fs::remove_file(a.dane(&format!("data/apt/{i}.json"))).await;
        }
    }

    let mut icaos: Vec<&String> = lista.keys().collect();
    icaos.sort();
    let n = icaos.len();
    let mut bledy = 0u64;
    for (nr, icao) in icaos.into_iter().enumerate() {
        if !a.stan.lock().await.kraje.contains_key(kod) {
            return Ok(()); // użytkownik usunął kraj w trakcie
        }
        *a.postep.lock().await = Some(json!({"kraj": kod, "zrobione": nr, "wszystkie": n}));
        if nr % 3 == 0 {
            a.oglos(app).await;
        }
        let skrot = &lista[icao];
        let gotowe = a.stan.lock().await.lotniska.get(icao).map(|l| &l.skrot == skrot).unwrap_or(false);
        if gotowe {
            continue;
        }
        match lotnisko(a, icao).await {
            Ok((pliki, bajty, kart, bl)) => {
                bledy += bl;
                let mut s = a.stan.lock().await;
                if s.kraje.contains_key(kod) {
                    s.lotniska.insert(
                        icao.clone(),
                        Lotnisko {
                            kraj: kod.to_string(),
                            skrot: if bl == 0 { skrot.clone() } else { String::new() },
                            pliki,
                            bajty,
                            kart,
                        },
                    );
                }
            }
            Err(_) => bledy += 1,
        }
        if nr % 20 == 19 {
            a.zapisz_stan().await;
        }
    }

    let mut s = a.stan.lock().await;
    let (bajty, kart) = s
        .lotniska
        .values()
        .filter(|l| l.kraj == kod)
        .fold((0, 0), |(b, k), l| (b + l.bajty, k + l.kart));
    if let Some(k) = s.kraje.get_mut(kod) {
        k.wersja = wersja.to_string();
        k.cykl = info["cykl"].as_str().unwrap_or("").to_string();
        k.lotnisk = n as u64;
        k.kart = kart;
        k.bledy = bledy;
        k.bajty = bajty;
    }
    Ok(())
}

/// pobiera opis lotniska i wszystkie jego karty; zwraca (pliki, bajty, liczba kart, błędy)
async fn lotnisko(a: &Apka, icao: &str) -> Result<(Vec<String>, u64, u64, u64), String> {
    let surowe = a.pobierz(&format!("{STRONA}data/apt/{icao}.json"), Duration::from_secs(60)).await?;
    let v: Value = serde_json::from_slice(&surowe).map_err(|e| e.to_string())?;
    let od = v["od"].as_str().unwrap_or("").to_string();
    let mut adresy: Vec<String> = v["karty"]
        .as_array()
        .map(|k| k.iter().filter_map(|x| x["u"].as_str().map(String::from)).collect())
        .unwrap_or_default();
    adresy.sort();
    adresy.dedup();
    let wyniki: Vec<(String, Result<u64, String>)> = futures::stream::iter(adresy.into_iter().map(|u| {
        let nazwa = nazwa_pdf(&u, &od);
        async move {
            let r = karta(a, &u, &nazwa).await;
            (nazwa, r)
        }
    }))
    .buffer_unordered(RAZEM_PDF)
    .collect()
    .await;
    let (mut pliki, mut bajty, mut bledy) = (Vec::new(), 0u64, 0u64);
    for (nazwa, r) in wyniki {
        match r {
            Ok(b) => {
                bajty += b;
                pliki.push(nazwa);
            }
            Err(_) => bledy += 1,
        }
    }
    zapisz_atomowo(&a.dane(&format!("data/apt/{icao}.json")), &surowe).await.map_err(|e| e.to_string())?;
    Ok((pliki.clone(), bajty, pliki.len() as u64, bledy))
}

async fn karta(a: &Apka, u: &str, nazwa: &str) -> Result<u64, String> {
    let p = a.pdf(nazwa);
    if let Ok(m) = tokio::fs::metadata(&p).await {
        return Ok(m.len());
    }
    let mut ostatni = String::new();
    for proba in 0..3u64 {
        if proba > 0 {
            tokio::time::sleep(Duration::from_secs(3 * proba)).await;
        }
        match a.pobierz(u, Duration::from_secs(180)).await {
            Ok(d) if d.len() < 100 || wyglada_na_html(&d) => ostatni = "serwer zwrócił stronę zamiast karty".into(),
            Ok(d) => {
                zapisz_atomowo(&p, &d).await.map_err(|e| e.to_string())?;
                return Ok(d.len() as u64);
            }
            Err(e) => ostatni = e,
        }
    }
    Err(ostatni)
}

/// usuwa z dysku karty, których nie używa już żadne lotnisko (np. z poprzedniego AIRAC)
async fn sprzataj(a: &Apka) {
    let potrzebne: HashSet<String> = a.stan.lock().await.lotniska.values().flat_map(|l| l.pliki.iter().cloned()).collect();
    if let Ok(mut d) = tokio::fs::read_dir(a.dir.join("pdf")).await {
        while let Ok(Some(w)) = d.next_entry().await {
            let n = w.file_name().to_string_lossy().to_string();
            if !potrzebne.contains(&n) {
                let _ = tokio::fs::remove_file(w.path()).await;
            }
        }
    }
}

// ------------------------------------------------------------------ X-Plane 12: pozycja samolotu (UDP, RPOS)

/// Prosi X-Plane o pakiety RPOS (10 na sekundę) i przekazuje pozycję do interfejsu jako zdarzenie "pozycja".
/// X-Plane: Ustawienia → Sieć → "Accept incoming connections" (port 49000).
async fn xplane(app: AppHandle, a: Arc<Apka>) {
    use tokio::net::UdpSocket;
    use tokio::time::Instant;
    loop {
        let sock = match UdpSocket::bind("0.0.0.0:0").await {
            Ok(s) => s,
            Err(_) => {
                tokio::time::sleep(Duration::from_secs(10)).await;
                continue;
            }
        };
        let mut bufor = [0u8; 2048];
        let mut ostatni_pakiet: Option<Instant> = None;
        let mut ostatnia_prosba = Instant::now() - Duration::from_secs(60);
        let mut polaczony = false;
        loop {
            let cisza = ostatni_pakiet.map(|t| t.elapsed() > Duration::from_secs(3)).unwrap_or(true);
            if cisza && ostatnia_prosba.elapsed() > Duration::from_secs(3) {
                let host = {
                    let h = a.stan.lock().await.xplane.trim().to_string();
                    if h.is_empty() { "127.0.0.1".to_string() } else { h }
                };
                let _ = sock.send_to(b"RPOS\x0010\x00", (host.as_str(), 49000)).await;
                ostatnia_prosba = Instant::now();
            }
            match tokio::time::timeout(Duration::from_millis(1000), sock.recv_from(&mut bufor)).await {
                Ok(Ok((n, _))) if n >= 69 && &bufor[..4] == b"RPOS" => {
                    let d = &bufor[5..n];
                    let f64_ = |i: usize| f64::from_le_bytes(d[i..i + 8].try_into().unwrap_or([0; 8]));
                    let f32_ = |i: usize| f32::from_le_bytes(d[i..i + 4].try_into().unwrap_or([0; 4])) as f64;
                    let (lon, lat, wys_m) = (f64_(0), f64_(8), f64_(16));
                    let (agl_m, kurs) = (f32_(24), f32_(32));
                    let (vx, vz) = (f32_(40), f32_(48));
                    let gs = (vx * vx + vz * vz).sqrt() * 1.943_844;
                    ostatni_pakiet = Some(Instant::now());
                    polaczony = true;
                    let _ = app.emit("pozycja", json!({
                        "lat": lat, "lon": lon, "alt": (wys_m * 3.28084).round(), "agl": (agl_m * 3.28084).round(),
                        "hdg": ((kurs % 360.0) + 360.0) % 360.0, "gs": gs.round(), "zrodlo": "X-Plane"
                    }));
                }
                Ok(Err(_)) => break, // gniazdo zepsute – utwórz nowe
                _ => {
                    if polaczony && cisza {
                        polaczony = false;
                        let _ = app.emit("pozycja", Value::Null);
                    }
                }
            }
        }
    }
}

#[tauri::command]
async fn xplane_adres(a: State<'_, Arc<Apka>>, adres: Option<String>) -> Result<String, String> {
    let mut s = a.stan.lock().await;
    if let Some(n) = adres {
        s.xplane = n.trim().to_string();
        drop(s);
        a.zapisz_stan().await;
        return Ok(a.stan.lock().await.xplane.clone());
    }
    Ok(s.xplane.clone())
}

// ------------------------------------------------------------------ protokół karty://

fn odpowiedz(kod: u16, typ: &str, tresc: Vec<u8>) -> http::Response<Vec<u8>> {
    http::Response::builder()
        .status(kod)
        .header("Content-Type", typ)
        .header("Access-Control-Allow-Origin", "*")
        .header("Cache-Control", "no-store")
        .body(tresc)
        .unwrap_or_else(|_| http::Response::new(Vec::new()))
}

fn strona_bledu(tekst: &str) -> Vec<u8> {
    format!(
        "<!DOCTYPE html><meta charset=utf-8><body style=\"font:15px system-ui;background:#0f1419;color:#e6edf3;display:grid;place-items:center;height:90vh;text-align:center\">\
         <div><h2>Karta niedostępna</h2><p>{tekst}</p><p style=\"color:#8b98a5\">Dodaj kraj w „Kraje offline”, żeby mieć jego karty bez internetu.</p></div>"
    )
    .into_bytes()
}

async fn obsluz(a: &Apka, req: http::Request<Vec<u8>>) -> http::Response<Vec<u8>> {
    let uri = req.uri();
    let sciezka = percent_decode_str(uri.path().trim_start_matches('/')).decode_utf8_lossy().to_string();
    let parametry: HashMap<String, String> = uri
        .query()
        .unwrap_or("")
        .split('&')
        .filter_map(|p| {
            let (k, v) = p.split_once('=')?;
            Some((k.to_string(), percent_decode_str(&v.replace('+', " ")).decode_utf8_lossy().to_string()))
        })
        .collect();

    if sciezka == "pdf" {
        let u = parametry.get("u").cloned().unwrap_or_default();
        let od = parametry.get("od").cloned().unwrap_or_default();
        if let Ok(d) = tokio::fs::read(a.pdf(&nazwa_pdf(&u, &od))).await {
            return odpowiedz(200, typ_tresci(&d), d);
        }
        if !u.starts_with("http") {
            return odpowiedz(400, "text/html; charset=utf-8", strona_bledu("Nieprawidłowy adres karty."));
        }
        return match a.pobierz(&u, Duration::from_secs(120)).await {
            Ok(d) => odpowiedz(200, typ_tresci(&d), d),
            Err(e) => odpowiedz(
                502,
                "text/html; charset=utf-8",
                strona_bledu(&format!("Nie ma jej na dysku, a pobranie się nie udało ({e}).")),
            ),
        };
    }

    // dane na żywo (VATSIM, IVAO, METAR) – przez aplikację, bo część serwerów nie pozwala na CORS
    if sciezka == "siec" {
        let u = parametry.get("u").cloned().unwrap_or_default();
        let host = u.strip_prefix("https://").and_then(|r| r.split(['/', '?']).next()).unwrap_or("");
        const DOZWOLONE: [&str; 7] = ["data.vatsim.net", "metar.vatsim.net", "api.ivao.aero", "aviationweather.gov", "overpass-api.de", "overpass.kumi.systems", "www.simbrief.com"];
        if !DOZWOLONE.contains(&host) {
            return odpowiedz(403, "text/plain", b"niedozwolony adres".to_vec());
        }
        return match a.pobierz(&u, Duration::from_secs(70)).await {
            Ok(d) => {
                let typ = if d.first() == Some(&b'{') || d.first() == Some(&b'[') { "application/json" } else { "text/plain; charset=utf-8" };
                odpowiedz(200, typ, d)
            }
            Err(e) => odpowiedz(502, "text/plain", e.into_bytes()),
        };
    }

    if sciezka.is_empty() || sciezka.contains("..") || sciezka.contains('\\') || sciezka.contains(':') {
        return odpowiedz(400, "text/plain", b"zla sciezka".to_vec());
    }
    let typ = if sciezka.ends_with(".json") { "application/json" } else { "application/octet-stream" };
    let lokalny = a.dane(&sciezka);
    // lotniska z krajów offline: zawsze wersja z dysku (zgodna z pobranymi kartami)
    if sciezka.starts_with("data/apt/") {
        if let Ok(d) = tokio::fs::read(&lokalny).await {
            return odpowiedz(200, typ, d);
        }
    }
    match a.pobierz(&format!("{STRONA}{sciezka}"), Duration::from_secs(15)).await {
        Ok(d) => {
            if !sciezka.starts_with("data/apt/") {
                let _ = zapisz_atomowo(&lokalny, &d).await;
            }
            odpowiedz(200, typ, d)
        }
        Err(e) => match tokio::fs::read(&lokalny).await {
            Ok(d) => odpowiedz(200, typ, d),
            Err(_) => odpowiedz(404, "text/plain", e.into_bytes()),
        },
    }
}

// ------------------------------------------------------------------ komendy dla interfejsu

#[tauri::command]
async fn stan_offline(a: State<'_, Arc<Apka>>) -> Result<Value, String> {
    Ok(a.migawka().await)
}

#[tauri::command]
async fn kraj_dodaj(app: AppHandle, a: State<'_, Arc<Apka>>, kod: String) -> Result<(), String> {
    if kod.is_empty() || kod.len() > 3 || !kod.chars().all(|c| c.is_ascii_uppercase()) {
        return Err("zły kod kraju".into());
    }
    a.stan.lock().await.kraje.entry(kod).or_default();
    a.zapisz_stan().await;
    a.budzik.notify_one();
    a.oglos(&app).await;
    Ok(())
}

#[tauri::command]
async fn kraj_usun(app: AppHandle, a: State<'_, Arc<Apka>>, kod: String) -> Result<(), String> {
    {
        let mut s = a.stan.lock().await;
        s.kraje.remove(&kod);
        let lot: Vec<String> = s.lotniska.iter().filter(|(_, l)| l.kraj == kod).map(|(i, _)| i.clone()).collect();
        for i in lot {
            s.lotniska.remove(&i);
            let _ = tokio::fs::remove_file(a.dane(&format!("data/apt/{i}.json"))).await;
        }
    }
    a.zapisz_stan().await;
    // w trakcie pobierania sprzątanie zrobi sama pętla po zakończeniu rundy
    if a.postep.lock().await.is_none() {
        sprzataj(&a).await;
    }
    a.oglos(&app).await;
    Ok(())
}

#[tauri::command]
async fn aktualizuj_teraz(a: State<'_, Arc<Apka>>) -> Result<(), String> {
    a.budzik.notify_one();
    Ok(())
}

// ------------------------------------------------------------------ aktualizacja aplikacji (wydanie „aplikacja” na GitHubie)

const WYDANIE_APLIKACJI: &str = "https://api.github.com/repos/samurajank-ui/charts/releases/tags/aplikacja";

fn wersja_liczby(v: &str) -> Vec<u64> {
    v.split('.').map(|x| x.trim().parse::<u64>().unwrap_or(0)).collect()
}

/// sprawdza, czy na GitHubie jest nowsza wersja: {obecna, nowa, jest, url, sha256}
#[tauri::command]
async fn aktualizacja_sprawdz(app: AppHandle, a: State<'_, Arc<Apka>>) -> Result<Value, String> {
    let obecna = app.package_info().version.to_string();
    let r = a
        .klient
        .get(WYDANIE_APLIKACJI)
        .header("Accept", "application/vnd.github+json")
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !r.status().is_success() {
        return Err(format!("HTTP {}", r.status().as_u16()));
    }
    let v: Value = serde_json::from_slice(&r.bytes().await.map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    for asset in v["assets"].as_array().cloned().unwrap_or_default() {
        let nazwa = asset["name"].as_str().unwrap_or("");
        // Charty_0.1.123_x64-setup.exe
        if let Some(reszta) = nazwa.strip_prefix("Charty_").and_then(|x| x.strip_suffix("_x64-setup.exe")) {
            if reszta == "0.1.0" {
                continue; // kopia pod starym linkiem
            }
            let jest = wersja_liczby(reszta) > wersja_liczby(&obecna);
            return Ok(json!({
                "obecna": obecna, "nowa": reszta, "jest": jest,
                "url": asset["browser_download_url"], "sha256": asset["digest"].as_str().unwrap_or("").trim_start_matches("sha256:"),
            }));
        }
    }
    Ok(json!({"obecna": obecna, "jest": false}))
}

/// pobiera instalator, sprawdza sumę SHA-256 i uruchamia go (tryb z paskiem postępu), po czym zamyka aplikację
#[tauri::command]
async fn aktualizacja_instaluj(app: AppHandle, a: State<'_, Arc<Apka>>, url: String, sha256: String) -> Result<(), String> {
    use sha2::{Digest, Sha256};
    if !url.starts_with("https://github.com/samurajank-ui/charts/releases/download/") {
        return Err("niedozwolony adres".into());
    }
    let dane = a.pobierz(&url, Duration::from_secs(900)).await?;
    let suma = format!("{:x}", Sha256::digest(&dane));
    if !sha256.is_empty() && suma != sha256.to_lowercase() {
        return Err("suma kontrolna pobranego pliku się nie zgadza – przerwano".into());
    }
    let plik = std::env::temp_dir().join("Charty-aktualizacja.exe");
    tokio::fs::write(&plik, &dane).await.map_err(|e| e.to_string())?;
    std::process::Command::new(&plik).args(["/P", "/R"]).spawn().map_err(|e| e.to_string())?;
    app.exit(0);
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .register_asynchronous_uri_scheme_protocol("karty", |ctx, req, odp| {
            let app = ctx.app_handle().clone();
            tauri::async_runtime::spawn(async move {
                let a = app.state::<Arc<Apka>>().inner().clone();
                odp.respond(obsluz(&a, req).await);
            });
        })
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(dir.join("pdf"))?;
            let stan: Stan = std::fs::read(dir.join("stan.json"))
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())
                .unwrap_or_default();
            let klient = reqwest::Client::builder()
                .user_agent(UA)
                .connect_timeout(Duration::from_secs(20))
                .build()?;
            let a = Arc::new(Apka {
                dir,
                stan: Mutex::new(stan),
                postep: Mutex::new(None),
                blad: Mutex::new(String::new()),
                klient,
                budzik: Notify::new(),
            });
            app.manage(a.clone());
            tauri::async_runtime::spawn(petla(app.handle().clone(), a.clone()));
            tauri::async_runtime::spawn(xplane(app.handle().clone(), a));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![stan_offline, kraj_dodaj, kraj_usun, aktualizuj_teraz, xplane_adres, aktualizacja_sprawdz, aktualizacja_instaluj])
        .run(tauri::generate_context!())
        .expect("nie udało się uruchomić aplikacji");
}
