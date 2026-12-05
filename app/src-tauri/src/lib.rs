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

mod xp;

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
    /// pakiet danych (wydanie „dane”): wersja = SHA-256 zipa, info = {airac, rozmiar, czas}
    #[serde(default)]
    pakiet: String,
    /// katalog X-Plane ustawiony ręcznie (pusty = wykryty automatycznie)
    #[serde(default)]
    xp_sciezka: String,
    #[serde(default)]
    pakiet_info: Value,
}

struct Apka {
    dir: PathBuf,
    mapa_trwa: std::sync::atomic::AtomicBool,
    xp_baza: Mutex<Option<Arc<xp::Baza>>>,
    pozycja: std::sync::Mutex<Value>,
    lan: std::sync::Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    /// pobrany instalator nowej wersji (adres, plik) – instaluje się po cichu przy zamknięciu aplikacji
    aktualizacja: std::sync::Mutex<Option<(String, PathBuf)>>,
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

    /// plik danych: z pakietu na dysku (gdy jest), inaczej ze strony
    async fn dane_plik(&self, rel: &str, limit: Duration) -> Result<Vec<u8>, String> {
        if !self.stan.lock().await.pakiet.is_empty() {
            if let Ok(d) = tokio::fs::read(self.dane(rel)).await {
                return Ok(d);
            }
        }
        self.pobierz(&format!("{STRONA}{rel}"), limit).await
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
            "pakiet": s.pakiet_info,
            "postep": postep,
            "blad": blad,
        })
    }

    async fn oglos(&self, app: &AppHandle) {
        let _ = app.emit("offline", self.migawka().await);
    }
}

// ------------------------------------------------------------------ aktualizacja w tle

/// X-Plane właśnie wysyła pozycję = ktoś leci; wtedy nie obciążamy komputera pobieraniem i rozpakowywaniem
fn w_locie(a: &Apka) -> bool {
    a.pozycja.lock().map(|p| !p.is_null()).unwrap_or(false)
}

async fn petla(app: AppHandle, a: Arc<Apka>) {
    // chwila na połączenie z X-Plane, zanim zaczniemy cokolwiek pobierać
    let mut reczne = tokio::time::timeout(Duration::from_secs(20), a.budzik.notified()).await.is_ok();
    loop {
        if !reczne && w_locie(&a) {
            // w trakcie lotu odkładamy automatyczne aktualizacje (ręczne „Aktualizuj teraz” działa zawsze)
            tokio::select! {
                _ = a.budzik.notified() => { reczne = true; }
                _ = tokio::time::sleep(Duration::from_secs(120)) => {}
            }
            continue;
        }
        reczne = false;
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
            _ = a.budzik.notified() => { reczne = true; }
            _ = tokio::time::sleep(czekaj) => {}
        }
    }
}

async fn runda(app: &AppHandle, a: &Apka) -> Result<(), String> {
    // 1. pakiet danych (cały spis kart, mapy) – niezależnie od strony internetowej
    if let Err(e) = pakiet(app, a).await {
        *a.blad.lock().await = format!("Pakiet danych: {e}");
    }
    let ma_pakiet = !a.stan.lock().await.pakiet.is_empty();
    let surowe = a.dane_plik("data/kraje.json", Duration::from_secs(60)).await?;
    let kraje: Value = serde_json::from_slice(&surowe).map_err(|e| e.to_string())?;
    if !ma_pakiet {
        let _ = zapisz_atomowo(&a.dane("data/kraje.json"), &surowe).await;
        for rel in ["data/airports.json", "data/status.json", "aip-linki.json"] {
            if let Ok(b) = a.pobierz(&format!("{STRONA}{rel}"), Duration::from_secs(120)).await {
                let _ = zapisz_atomowo(&a.dane(rel), &b).await;
            }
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
        &a.dane_plik(&format!("data/kraje/{kod}.json"), Duration::from_secs(60)).await?,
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
    let surowe = a.dane_plik(&format!("data/apt/{icao}.json"), Duration::from_secs(60)).await?;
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

/// Prosi X-Plane o pakiety RPOS (4 na sekundę – wystarczy dla mapy i nie obciąża symulatora) i przekazuje pozycję do interfejsu jako zdarzenie "pozycja".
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
                let _ = sock.send_to(b"RPOS\x004\x00", (host.as_str(), 49000)).await;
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
                    let poz = json!({
                        "lat": lat, "lon": lon, "alt": (wys_m * 3.28084).round(), "agl": (agl_m * 3.28084).round(),
                        "hdg": ((kurs % 360.0) + 360.0) % 360.0, "gs": gs.round(), "zrodlo": "X-Plane"
                    });
                    if let Ok(mut p) = a.pozycja.lock() {
                        *p = poz.clone();
                    }
                    let _ = app.emit("pozycja", poz);
                }
                Ok(Err(_)) => break, // gniazdo zepsute – utwórz nowe
                _ => {
                    if polaczony && cisza {
                        polaczony = false;
                        if let Ok(mut p) = a.pozycja.lock() {
                            *p = Value::Null;
                        }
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

// ------------------------------------------------------------------ pakiet danych (wydanie „dane” na GitHubie)

const PAKIET_INFO: &str = "https://github.com/samurajank-ui/charts/releases/download/dane/dane.json";
const PAKIET_ZIP: &str = "https://github.com/samurajank-ui/charts/releases/download/dane/dane.zip";

/// pobiera nowy pakiet, gdy zmieniła się jego wersja; rozpakowuje do katalogu danych
async fn pakiet(app: &AppHandle, a: &Apka) -> Result<bool, String> {
    use sha2::{Digest, Sha256};
    let info: Value = serde_json::from_slice(&a.pobierz(PAKIET_INFO, Duration::from_secs(30)).await?).map_err(|e| e.to_string())?;
    let wersja = info["wersja"].as_str().unwrap_or("").to_string();
    if wersja.is_empty() || a.stan.lock().await.pakiet == wersja {
        return Ok(false);
    }
    *a.postep.lock().await = Some(json!({"kraj": "PAKIET", "zrobione": 0, "wszystkie": 1, "rozmiar": info["rozmiar"]}));
    a.oglos(app).await;
    let zip = a.pobierz(PAKIET_ZIP, Duration::from_secs(1800)).await;
    *a.postep.lock().await = None;
    let zip = zip?;
    if format!("{:x}", Sha256::digest(&zip)) != wersja {
        return Err("suma kontrolna pakietu się nie zgadza".into());
    }
    let cel = a.dir.join("dane");
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        // zapisujemy tylko pliki, które się zmieniły (spis sum CRC w dane/.crc.json) – mniej zapisu na dysk
        // i mniej pracy dla antywirusa, który skanuje każdy nowy plik
        let spis_plik = cel.join(".crc.json");
        let stary: std::collections::HashMap<String, u32> =
            std::fs::read(&spis_plik).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let mut nowy = std::collections::HashMap::new();
        let mut arch = zip::ZipArchive::new(std::io::Cursor::new(zip)).map_err(|e| e.to_string())?;
        for i in 0..arch.len() {
            let mut plik = arch.by_index(i).map_err(|e| e.to_string())?;
            let Some(sc) = plik.enclosed_name() else { continue };
            let wy = cel.join(&sc);
            if plik.is_dir() {
                let _ = std::fs::create_dir_all(&wy);
                continue;
            }
            let klucz = sc.to_string_lossy().replace('\\', "/");
            let crc = plik.crc32();
            nowy.insert(klucz.clone(), crc);
            if stary.get(&klucz) == Some(&crc) && wy.exists() {
                continue;
            }
            if let Some(d) = wy.parent() {
                std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
            }
            let tmp = wy.with_extension("tmp");
            let mut f = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
            std::io::copy(&mut plik, &mut f).map_err(|e| e.to_string())?;
            drop(f);
            std::fs::rename(&tmp, &wy).map_err(|e| e.to_string())?;
        }
        if let Ok(b) = serde_json::to_vec(&nowy) {
            let _ = std::fs::write(&spis_plik, b);
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())??;
    {
        let mut s = a.stan.lock().await;
        s.pakiet = wersja;
        s.pakiet_info = json!({"airac": info["airac"], "rozmiar": info["rozmiar"], "czas": teraz(), "zbudowano": info["zbudowano"]});
    }
    a.zapisz_stan().await;
    a.oglos(app).await;
    Ok(true)
}

// ------------------------------------------------------------------ mapa offline: pamięć kafelków podkładu (OpenFreeMap, teren)

const OMT_TILEJSON: &str = "https://tiles.openfreemap.org/planet";
const DEM_SZABLON: &str = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png";

fn bezpieczny(s: &str) -> String {
    s.chars().map(|c| if c.is_ascii_alphanumeric() || "/._-".contains(c) { c } else { '_' }).collect::<String>().replace("..", "_")
}

/// klucz w pamięci podręcznej, typ treści, czy najpierw sieć
fn klucz_kafla(u: &str) -> Option<(String, &'static str, bool)> {
    if let Some(r) = u.strip_prefix("https://tiles.openfreemap.org/") {
        let r = r.split('?').next().unwrap_or("");
        if r == "planet" {
            return Some(("omt.json".into(), "application/json", true));
        }
        if let Some(r) = r.strip_prefix("planet/") {
            // planet/<wersja>/z/x/y.pbf – wersja pomijana, żeby kafle działały po zmianie wydania
            let cz: Vec<&str> = r.split('/').collect();
            if cz.len() >= 4 {
                return Some((format!("omt/{}", bezpieczny(&cz[cz.len() - 3..].join("/"))), "application/x-protobuf", false));
            }
        }
        if let Some(r) = r.strip_prefix("fonts/") {
            return Some((format!("fonty/{}", bezpieczny(r)), "application/x-protobuf", false));
        }
        return None;
    }
    if let Some(r) = u.strip_prefix("https://s3.amazonaws.com/elevation-tiles-prod/terrarium/") {
        return Some((format!("dem/{}", bezpieczny(r)), "image/png", false));
    }
    if u.starts_with("https://overpass-api.de/") || u.starts_with("https://overpass.kumi.systems/") {
        return Some((format!("osm/{}.json", sha1_smol::Sha1::from(u.split_once("?data=").map(|x| x.1).unwrap_or(u)).digest()), "application/json", false));
    }
    None
}

async fn kafel(a: &Apka, u: &str) -> Result<(Vec<u8>, &'static str), String> {
    let (klucz, typ, siec_najpierw) = klucz_kafla(u).ok_or("niedozwolony adres")?;
    let plik = a.dir.join("kafle").join(&klucz);
    if !siec_najpierw {
        if let Ok(d) = tokio::fs::read(&plik).await {
            if !d.is_empty() {
                return Ok((d, typ));
            }
        }
    }
    match a.pobierz(u, Duration::from_secs(if siec_najpierw { 8 } else { 90 })).await {
        Ok(d) => {
            // odpowiedzi Overpass z błędem (przeciążenie, limit czasu) nie zapamiętujemy – inaczej stanowiska nie pokazałyby się nigdy
            let blad_osm = klucz.starts_with("osm/") && {
                let t = String::from_utf8_lossy(&d[..d.len().min(4000)]).to_lowercase();
                t.contains("\"remark\"") && (t.contains("error") || t.contains("timed out") || t.contains("timeout"))
            };
            if !blad_osm && !d.is_empty() {
                let _ = zapisz_atomowo(&plik, &d).await;
            }
            Ok((d, typ))
        }
        Err(e) => tokio::fs::read(&plik).await.map(|d| (d, typ)).map_err(|_| e),
    }
}

fn kafle_w_obszarze(s: f64, w: f64, n: f64, e: f64, z: u32) -> Vec<(u32, u32, u32)> {
    let ile = 2f64.powi(z as i32);
    let x = |lon: f64| (((lon + 180.0) / 360.0 * ile).floor().max(0.0) as u32).min(ile as u32 - 1);
    let y = |lat: f64| {
        let r = lat.clamp(-85.0, 85.0).to_radians();
        ((((1.0 - (r.tan() + 1.0 / r.cos()).ln() / std::f64::consts::PI) / 2.0) * ile).floor().max(0.0) as u32).min(ile as u32 - 1)
    };
    let mut v = Vec::new();
    for tx in x(w)..=x(e) {
        for ty in y(n)..=y(s) {
            v.push((z, tx, ty));
        }
    }
    v
}

/// pobiera podkład mapy dla obszaru (do przybliżenia zmax) – działa w tle, postęp w zdarzeniu "mapa-postep"
#[tauri::command]
async fn mapa_pobierz(app: AppHandle, a: State<'_, Arc<Apka>>, bbox: Vec<f64>, zmax: u32) -> Result<u64, String> {
    use std::sync::atomic::Ordering;
    if bbox.len() != 4 {
        return Err("zły obszar".into());
    }
    if a.mapa_trwa.swap(true, Ordering::SeqCst) {
        return Err("pobieranie mapy już trwa".into());
    }
    let a = a.inner().clone();
    let tj: Value = match kafel(&a, OMT_TILEJSON).await.and_then(|(d, _)| serde_json::from_slice(&d).map_err(|e| e.to_string())) {
        Ok(v) => v,
        Err(e) => {
            a.mapa_trwa.store(false, Ordering::SeqCst);
            return Err(e);
        }
    };
    let szablon = tj["tiles"][0].as_str().unwrap_or("").to_string();
    let (s, w, n, e) = (bbox[0], bbox[1], bbox[2], bbox[3]);
    let mut adresy: Vec<String> = Vec::new();
    for z in 0..=zmax.min(14) {
        for (z, x, y) in kafle_w_obszarze(s, w, n, e, z) {
            adresy.push(szablon.replace("{z}", &z.to_string()).replace("{x}", &x.to_string()).replace("{y}", &y.to_string()));
        }
    }
    for z in 0..=zmax.min(10) {
        for (z, x, y) in kafle_w_obszarze(s, w, n, e, z) {
            adresy.push(DEM_SZABLON.replace("{z}", &z.to_string()).replace("{x}", &x.to_string()).replace("{y}", &y.to_string()));
        }
    }
    for f in ["Noto%20Sans%20Regular", "Noto%20Sans%20Bold", "Noto%20Sans%20Italic"] {
        for r in ["0-255", "256-511", "8192-8447", "9472-9727"] {
            adresy.push(format!("https://tiles.openfreemap.org/fonts/{f}/{r}.pbf"));
        }
    }
    let wszystkie = adresy.len() as u64;
    tauri::async_runtime::spawn(async move {
        let zrobione = std::sync::atomic::AtomicU64::new(0);
        let bajty = std::sync::atomic::AtomicU64::new(0);
        futures::stream::iter(adresy)
            .for_each_concurrent(8, |u| {
                let (a, app, zrobione, bajty) = (&a, &app, &zrobione, &bajty);
                async move {
                    if let Ok((d, _)) = kafel(a, &u).await {
                        bajty.fetch_add(d.len() as u64, Ordering::Relaxed);
                    }
                    let z = zrobione.fetch_add(1, Ordering::Relaxed) + 1;
                    if z % 40 == 0 || z == wszystkie {
                        let _ = app.emit("mapa-postep", json!({"zrobione": z, "wszystkie": wszystkie, "bajty": bajty.load(Ordering::Relaxed)}));
                    }
                }
            })
            .await;
        a.mapa_trwa.store(false, Ordering::SeqCst);
        let _ = app.emit("mapa-postep", json!({"zrobione": wszystkie, "wszystkie": wszystkie, "koniec": true}));
    });
    Ok(wszystkie)
}

fn rozmiar_katalogu(p: &Path) -> u64 {
    let mut s = 0;
    if let Ok(rd) = std::fs::read_dir(p) {
        for w in rd.flatten() {
            let m = match w.metadata() { Ok(m) => m, Err(_) => continue };
            s += if m.is_dir() { rozmiar_katalogu(&w.path()) } else { m.len() };
        }
    }
    s
}

#[tauri::command]
async fn mapa_rozmiar(a: State<'_, Arc<Apka>>) -> Result<Value, String> {
    let dir = a.dir.join("kafle");
    let b = tauri::async_runtime::spawn_blocking(move || rozmiar_katalogu(&dir)).await.unwrap_or(0);
    Ok(json!({"bajty": b, "trwa": a.mapa_trwa.load(std::sync::atomic::Ordering::SeqCst)}))
}

#[tauri::command]
async fn mapa_usun(a: State<'_, Arc<Apka>>) -> Result<(), String> {
    let _ = tokio::fs::remove_dir_all(a.dir.join("kafle")).await;
    Ok(())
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

    // podkład mapy i stanowiska (OSM) – z pamięci na dysku, żeby działały bez internetu
    if sciezka == "kafel" {
        let u = parametry.get("u").cloned().unwrap_or_default();
        return match kafel(a, &u).await {
            Ok((d, typ)) => odpowiedz(200, typ, d),
            Err(e) => odpowiedz(404, "text/plain", e.into_bytes()),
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
        if host.starts_with("overpass") {
            // stanowiska lotnisk: zapamiętane na dysku (rzadko się zmieniają) – działają też offline
            return match kafel(a, &u).await {
                Ok((d, typ)) => odpowiedz(200, typ, d),
                Err(e) => odpowiedz(502, "text/plain", e.into_bytes()),
            };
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
    // lotniska z krajów offline: zawsze wersja z dysku (zgodna z pobranymi kartami); z pakietem – wszystko z dysku
    if sciezka.starts_with("data/apt/") || !a.stan.lock().await.pakiet.is_empty() {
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

// ------------------------------------------------------------------ dane z X-Plane: procedury, ILS, zapis planu .fms

async fn baza_xp(a: &Apka) -> Result<(PathBuf, Arc<xp::Baza>), String> {
    let kat = xp::katalog(&a.stan.lock().await.xp_sciezka).ok_or("Nie znaleziono X-Plane – podaj jego folder w ustawieniach (przycisk X-Plane na mapie)")?;
    if let Some(b) = a.xp_baza.lock().await.clone() {
        return Ok((kat, b));
    }
    let k2 = kat.clone();
    let b = Arc::new(tauri::async_runtime::spawn_blocking(move || xp::wczytaj(&k2)).await.map_err(|e| e.to_string())??);
    *a.xp_baza.lock().await = Some(b.clone());
    Ok((kat, b))
}

#[tauri::command]
async fn xp_info(a: State<'_, Arc<Apka>>) -> Result<Value, String> {
    let s = a.stan.lock().await.xp_sciezka.clone();
    let kat = xp::katalog(&s);
    Ok(json!({"katalog": kat.map(|k| k.to_string_lossy().to_string()), "reczny": s}))
}

#[tauri::command]
async fn xp_katalog(a: State<'_, Arc<Apka>>, sciezka: String) -> Result<Value, String> {
    a.stan.lock().await.xp_sciezka = sciezka.trim().to_string();
    *a.xp_baza.lock().await = None;
    a.zapisz_stan().await;
    xp_info(a).await
}

#[tauri::command]
async fn xp_procedury(a: State<'_, Arc<Apka>>, icao: String) -> Result<Value, String> {
    let icao = icao.to_uppercase();
    if icao.len() != 4 || !icao.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err("zły kod lotniska".into());
    }
    let (kat, b) = baza_xp(&a).await?;
    let b2 = b.clone();
    let i2 = icao.clone();
    let mut v = tauri::async_runtime::spawn_blocking(move || xp::procedury(&kat, &b2, &i2)).await.map_err(|e| e.to_string())??;
    v["ils"] = json!(b.ils.get(&icao).cloned().unwrap_or_default().into_iter()
        .map(|(pas, id, mhz, kurs)| json!({"pas": pas, "id": id, "mhz": mhz, "kurs": kurs})).collect::<Vec<_>>());
    Ok(v)
}

/// zapis planu do X-Plane: <X-Plane>/Output/FMS plans/<nazwa>.fms
#[tauri::command]
async fn xp_zapisz_fms(a: State<'_, Arc<Apka>>, nazwa: String, tresc: String) -> Result<String, String> {
    let kat = xp::katalog(&a.stan.lock().await.xp_sciezka).ok_or("Nie znaleziono X-Plane")?;
    let n: String = nazwa.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').take(40).collect();
    let dir = kat.join("Output").join("FMS plans");
    tokio::fs::create_dir_all(&dir).await.map_err(|e| e.to_string())?;
    let plik = dir.join(format!("{}.fms", if n.is_empty() { "CHARTY" } else { &n }));
    tokio::fs::write(&plik, tresc.replace('\n', "\r\n")).await.map_err(|e| e.to_string())?;
    Ok(plik.to_string_lossy().to_string())
}

// ------------------------------------------------------------------ tablet / telefon: serwer w sieci domowej (karty i mapa w przeglądarce)

const PORT_LAN: u16 = 8411;

fn adres_lokalny() -> Option<String> {
    let s = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    s.connect("8.8.8.8:80").ok()?;
    Some(s.local_addr().ok()?.ip().to_string())
}

async fn obsluz_lan(app: AppHandle, a: Arc<Apka>, mut s: tokio::net::TcpStream) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut buf = vec![0u8; 16384];
    let mut n = 0;
    while n < buf.len() {
        match tokio::time::timeout(Duration::from_secs(10), s.read(&mut buf[n..])).await {
            Ok(Ok(0)) | Err(_) | Ok(Err(_)) => break,
            Ok(Ok(k)) => {
                n += k;
                if buf[..n].windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
        }
    }
    let nag = String::from_utf8_lossy(&buf[..n]).to_string();
    let mut cz = nag.lines().next().unwrap_or("").split_whitespace();
    let (metoda, cel) = (cz.next().unwrap_or(""), cz.next().unwrap_or("/"));
    let (kod, typ, tresc): (u16, String, Vec<u8>) = if metoda != "GET" {
        (405, "text/plain".into(), b"tylko GET".to_vec())
    } else {
        let (sciezka, zap) = cel.trim_start_matches('/').split_once('?').unwrap_or((cel.trim_start_matches('/'), ""));
        let sciezka = percent_decode_str(sciezka).decode_utf8_lossy().to_string();
        if sciezka == "pozycja" {
            let p = a.pozycja.lock().map(|p| p.clone()).unwrap_or(Value::Null);
            (200, "application/json".into(), serde_json::to_vec(&p).unwrap_or_default())
        } else if sciezka.starts_with("data/") || ["pdf", "siec", "kafel", "aip-linki.json"].contains(&sciezka.as_str()) {
            let uri = format!("http://lan/{}{}{}", sciezka, if zap.is_empty() { "" } else { "?" }, zap);
            match http::Request::builder().uri(uri).body(Vec::new()) {
                Ok(req) => {
                    let r = obsluz(&a, req).await;
                    let t = r.headers().get("Content-Type").and_then(|v| v.to_str().ok()).unwrap_or("application/octet-stream").to_string();
                    (r.status().as_u16(), t, r.into_body())
                }
                Err(_) => (400, "text/plain".into(), Vec::new()),
            }
        } else {
            let plik = if sciezka.is_empty() { "index.html".to_string() } else { sciezka.clone() };
            match app.asset_resolver().get(plik.clone()) {
                Some(asset) => {
                    let mut b = asset.bytes().to_vec();
                    if plik == "index.html" {
                        let t = String::from_utf8_lossy(&b).replace("<script src=\"tauri.js\"></script>", "<script>window.KARTY_LAN=1</script><script src=\"lan.js\"></script><script src=\"tauri.js\"></script>");
                        b = t.into_bytes();
                    }
                    (200, asset.mime_type().to_string(), b)
                }
                None => (404, "text/plain".into(), b"nie ma".to_vec()),
            }
        }
    };
    let odp = format!("HTTP/1.1 {kod} OK\r\nContent-Type: {typ}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n", tresc.len());
    let _ = s.write_all(odp.as_bytes()).await;
    let _ = s.write_all(&tresc).await;
    let _ = s.shutdown().await;
}

#[tauri::command]
async fn lan_ustaw(app: AppHandle, a: State<'_, Arc<Apka>>, wlacz: bool) -> Result<Value, String> {
    let a = a.inner().clone();
    if let Some(h) = a.lan.lock().map_err(|e| e.to_string())?.take() {
        h.abort();
    }
    if wlacz {
        let l = tokio::net::TcpListener::bind(("0.0.0.0", PORT_LAN)).await.map_err(|e| format!("nie da się otworzyć portu {PORT_LAN}: {e}"))?;
        let (app2, a2) = (app.clone(), a.clone());
        let h = tauri::async_runtime::spawn(async move {
            while let Ok((s, _)) = l.accept().await {
                tauri::async_runtime::spawn(obsluz_lan(app2.clone(), a2.clone(), s));
            }
        });
        *a.lan.lock().map_err(|e| e.to_string())? = Some(h);
        return Ok(json!({"wl": true, "adres": adres_lokalny().map(|ip| format!("http://{ip}:{PORT_LAN}"))}));
    }
    Ok(json!({"wl": false}))
}

/// okno zawsze na wierzchu (nad X-Plane i innymi programami)
#[tauri::command]
fn zawsze_na_wierzchu(app: AppHandle, wlacz: bool) -> Result<(), String> {
    let okno = app.get_webview_window("main").ok_or("brak okna")?;
    okno.set_always_on_top(wlacz).map_err(|e| e.to_string())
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

/// pobiera instalator w tle i sprawdza sumę SHA-256; gotowy plik zostaje zapamiętany
/// (zainstaluje się sam przy zamknięciu aplikacji albo od razu po kliknięciu „Zainstaluj teraz”)
#[tauri::command]
async fn aktualizacja_pobierz(a: State<'_, Arc<Apka>>, url: String, sha256: String) -> Result<(), String> {
    pobierz_instalator(&a, &url, &sha256).await.map(|_| ())
}

async fn pobierz_instalator(a: &Apka, url: &str, sha256: &str) -> Result<PathBuf, String> {
    use sha2::{Digest, Sha256};
    if !url.starts_with("https://github.com/samurajank-ui/charts/releases/download/") {
        return Err("niedozwolony adres".into());
    }
    if let Some((u, p)) = a.aktualizacja.lock().map_err(|e| e.to_string())?.clone() {
        if u == url && p.exists() {
            return Ok(p);
        }
    }
    let dane = a.pobierz(url, Duration::from_secs(900)).await?;
    let suma = format!("{:x}", Sha256::digest(&dane));
    if !sha256.is_empty() && suma != sha256.to_lowercase() {
        return Err("suma kontrolna pobranego pliku się nie zgadza – przerwano".into());
    }
    let plik = std::env::temp_dir().join("Charty-aktualizacja.exe");
    tokio::fs::write(&plik, &dane).await.map_err(|e| e.to_string())?;
    *a.aktualizacja.lock().map_err(|e| e.to_string())? = Some((url.to_string(), plik.clone()));
    Ok(plik)
}

/// instaluje od razu (okno z paskiem postępu) i uruchamia aplikację ponownie
#[tauri::command]
async fn aktualizacja_instaluj(app: AppHandle, a: State<'_, Arc<Apka>>, url: String, sha256: String) -> Result<(), String> {
    let plik = pobierz_instalator(&a, &url, &sha256).await?;
    std::process::Command::new(&plik).args(["/P", "/R"]).spawn().map_err(|e| e.to_string())?;
    if let Ok(mut g) = a.aktualizacja.lock() {
        *g = None; // już uruchomiony – nie instaluj drugi raz przy zamykaniu
    }
    app.exit(0);
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // tylko jedno okno aplikacji: ponowne uruchomienie (np. ze skrótu) pokazuje to, które już działa
        .plugin(tauri_plugin_single_instance::init(|app, _argumenty, _katalog| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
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
                mapa_trwa: std::sync::atomic::AtomicBool::new(false),
                xp_baza: Mutex::new(None),
                pozycja: std::sync::Mutex::new(Value::Null),
                lan: std::sync::Mutex::new(None),
                aktualizacja: std::sync::Mutex::new(None),
            });
            app.manage(a.clone());
            tauri::async_runtime::spawn(petla(app.handle().clone(), a.clone()));
            tauri::async_runtime::spawn(xplane(app.handle().clone(), a));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![stan_offline, kraj_dodaj, kraj_usun, aktualizuj_teraz, xplane_adres, aktualizacja_sprawdz, aktualizacja_instaluj, mapa_pobierz, mapa_rozmiar, mapa_usun, zawsze_na_wierzchu,
            xp_info, xp_katalog, xp_procedury, xp_zapisz_fms, lan_ustaw, aktualizacja_pobierz])
        .build(tauri::generate_context!())
        .expect("nie udało się uruchomić aplikacji")
        .run(|app, ev| {
            if let tauri::RunEvent::Exit = ev {
                // nowa wersja pobrana wcześniej → cicha instalacja po zamknięciu (bez okien, bez ponownego uruchamiania)
                let gotowa = app.try_state::<Arc<Apka>>().and_then(|a| a.aktualizacja.lock().ok().and_then(|g| g.clone()));
                if let Some((_, plik)) = gotowa {
                    if plik.exists() {
                        let _ = std::process::Command::new(&plik).arg("/S").spawn();
                    }
                }
            }
        });
}
