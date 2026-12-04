//! Dane nawigacyjne z X-Plane na komputerze użytkownika: procedury (CIFP), punkty (earth_fix.dat),
//! pomoce (earth_nav.dat, w tym ILS). Najpierw „Custom Data” (np. aktualny AIRAC z Navigraph), potem dane domyślne.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
};

use serde_json::{json, Value};

/// katalog X-Plane 12: ustawiony ręcznie albo z pliku instalatora (%LOCALAPPDATA%\x-plane_install_12.txt)
pub fn katalog(reczny: &str) -> Option<PathBuf> {
    let r = reczny.trim();
    if !r.is_empty() && Path::new(r).join("Resources").is_dir() {
        return Some(PathBuf::from(r));
    }
    let lad = std::env::var("LOCALAPPDATA").ok()?;
    for plik in ["x-plane_install_12.txt", "x-plane_install_11.txt"] {
        if let Ok(t) = std::fs::read_to_string(Path::new(&lad).join(plik)) {
            for l in t.lines() {
                let p = PathBuf::from(l.trim().trim_end_matches(['\\', '/']));
                if p.join("Resources").is_dir() {
                    return Some(p);
                }
            }
        }
    }
    None
}

fn plik_danych(xp: &Path, nazwa: &str) -> Option<PathBuf> {
    for p in [xp.join("Custom Data").join(nazwa), xp.join("Resources").join("default data").join(nazwa)] {
        if p.exists() {
            return Some(p);
        }
    }
    None
}

pub struct Baza {
    /// (ident, region lub lotnisko) -> (lat, lon)
    punkty: HashMap<(String, String), (f64, f64)>,
    /// ident -> wszystkie położenia (gdy region się nie zgadza)
    po_nazwie: HashMap<String, Vec<(f64, f64)>>,
    /// lotnisko -> [(pas, ident ILS, MHz, kurs)]
    pub ils: HashMap<String, Vec<(String, String, f64, f64)>>,
    pub cykl: String,
}

pub fn wczytaj(xp: &Path) -> Result<Baza, String> {
    let mut b = Baza { punkty: HashMap::new(), po_nazwie: HashMap::new(), ils: HashMap::new(), cykl: String::new() };
    let fix = plik_danych(xp, "earth_fix.dat").ok_or("brak earth_fix.dat")?;
    let t = std::fs::read_to_string(&fix).map_err(|e| e.to_string())?;
    for l in t.lines().skip(2) {
        let c: Vec<&str> = l.split_whitespace().collect();
        if c.len() < 5 {
            if l.contains("Cycle") {
                b.cykl = l.to_string();
            }
            continue;
        }
        let (Ok(la), Ok(lo)) = (c[0].parse::<f64>(), c[1].parse::<f64>()) else { continue };
        b.punkty.insert((c[2].to_string(), c[4].to_string()), (la, lo));
        if c[3] != "ENRT" {
            b.punkty.insert((c[2].to_string(), c[3].to_string()), (la, lo));
        }
        b.po_nazwie.entry(c[2].to_string()).or_default().push((la, lo));
    }
    if let Some(nav) = plik_danych(xp, "earth_nav.dat") {
        let t = std::fs::read_to_string(&nav).map_err(|e| e.to_string())?;
        for l in t.lines().skip(2) {
            let c: Vec<&str> = l.split_whitespace().collect();
            if c.len() < 10 {
                continue;
            }
            let (Ok(typ), Ok(la), Ok(lo)) = (c[0].parse::<u32>(), c[1].parse::<f64>(), c[2].parse::<f64>()) else { continue };
            match typ {
                2 | 3 | 12 | 13 => {
                    b.punkty.entry((c[7].to_string(), c[9].to_string())).or_insert((la, lo));
                    b.po_nazwie.entry(c[7].to_string()).or_default().push((la, lo));
                }
                4 | 5 if c.len() >= 11 => {
                    let mhz = c[4].parse::<f64>().unwrap_or(0.0) / 100.0;
                    let kurs = c[6].parse::<f64>().unwrap_or(0.0) % 360.0;
                    b.ils.entry(c[8].to_string()).or_default().push((c[10].to_string(), c[7].to_string(), mhz, kurs));
                }
                _ => {}
            }
        }
    }
    Ok(b)
}

/// "N52094987" / "E020583213" -> stopnie
fn wsp(s: &str) -> Option<f64> {
    let (znak, liczby) = s.split_at(1);
    let st = if znak == "N" || znak == "S" { 2 } else { 3 };
    if liczby.len() < st + 6 {
        return None;
    }
    let d: f64 = liczby[..st].parse().ok()?;
    let m: f64 = liczby[st..st + 2].parse().ok()?;
    let sek: f64 = liczby[st + 2..st + 4].parse().ok()?;
    let set: f64 = liczby[st + 4..].parse::<f64>().ok()? / 10f64.powi((liczby.len() - st - 4) as i32);
    let v = d + m / 60.0 + (sek + set) / 3600.0;
    Some(if znak == "S" || znak == "W" { -v } else { v })
}

fn odl(a: (f64, f64), b: (f64, f64)) -> f64 {
    let dl = (a.1 - b.1) * a.0.to_radians().cos();
    ((a.0 - b.0).powi(2) + dl.powi(2)).sqrt()
}

/// procedury lotniska: {"SID": [...], "STAR": [...], "APP": [...]}, każda {n, przejscia: {nazwa: [punkty]}}
pub fn procedury(xp: &Path, baza: &Baza, icao: &str) -> Result<Value, String> {
    let plik = plik_danych(xp, &format!("CIFP/{icao}.dat")).ok_or(format!("X-Plane nie ma procedur dla {icao}"))?;
    let t = std::fs::read_to_string(&plik).map_err(|e| e.to_string())?;
    // progi pasów i punkt odniesienia
    let mut pasy: HashMap<String, (f64, f64)> = HashMap::new();
    for l in t.lines().filter(|l| l.starts_with("RWY:")) {
        let mut cz = l.trim_end_matches(';').split(';');
        let nag = cz.next().unwrap_or("");
        let pas = nag.trim_start_matches("RWY:").split(',').next().unwrap_or("").to_string();
        if let Some(poz) = cz.next() {
            let w: Vec<&str> = poz.split(',').collect();
            if w.len() >= 2 {
                if let (Some(la), Some(lo)) = (wsp(w[0]), wsp(w[1])) {
                    pasy.insert(pas, (la, lo));
                }
            }
        }
    }
    let srodek = pasy.values().next().cloned().unwrap_or((0.0, 0.0));
    let znajdz = |id: &str, region: &str, sekcja: &str| -> Option<(f64, f64)> {
        if id.is_empty() {
            return None;
        }
        if sekcja.starts_with('P') && id.starts_with("RW") {
            if let Some(p) = pasy.get(id) {
                return Some(*p);
            }
        }
        if let Some(p) = baza.punkty.get(&(id.to_string(), icao.to_string())) {
            return Some(*p);
        }
        if let Some(p) = baza.punkty.get(&(id.to_string(), region.to_string())) {
            return Some(*p);
        }
        baza.po_nazwie.get(id)?.iter().cloned().filter(|p| odl(*p, srodek) < 4.0).min_by(|a, b| odl(*a, srodek).total_cmp(&odl(*b, srodek)))
    };
    let mut wyn: HashMap<&str, HashMap<String, HashMap<String, Vec<Value>>>> = HashMap::new();
    for l in t.lines() {
        let rodzaj = if l.starts_with("SID:") { "SID" } else if l.starts_with("STAR:") { "STAR" } else if l.starts_with("APPCH:") { "APP" } else { continue };
        let c: Vec<&str> = l.trim_end_matches(';').split(',').collect();
        if c.len() < 28 {
            continue;
        }
        let (proc, przejscie, fix, region, sekcja) = (c[2], c[3], c[4].trim(), c[5], format!("{}{}", c[6], c[7]));
        let Some((la, lo)) = znajdz(fix, region, &sekcja) else { continue };
        let ladnie = |x: &str| -> String {
            if !x.is_empty() && x.chars().all(|c| c.is_ascii_digit()) { x.trim_start_matches('0').to_string().max("0".into()) } else { x.to_string() }
        };
        let (a1, a2) = (ladnie(c[23].trim()), ladnie(c[24].trim()));
        let wys = match (c[22].trim(), a1.as_str()) {
            (_, "") => String::new(),
            ("+", a) => format!("{a}+"),
            ("-", a) => format!("{a}-"),
            ("B", a) => format!("{a}/{a2}"),
            (_, a) => a.to_string(),
        };
        let pkt = json!({"id": fix, "lat": la, "lon": lo, "alt": wys, "spd": ladnie(c[27].trim()), "pt": c[11].trim()});
        wyn.entry(rodzaj).or_default().entry(proc.to_string()).or_default().entry(przejscie.to_string()).or_default().push(pkt);
    }
    let mut v = json!({});
    for (rodzaj, procs) in wyn {
        let mut lista: Vec<Value> = procs.into_iter().map(|(n, p)| json!({"n": n, "przejscia": p})).collect();
        lista.sort_by(|a, b| a["n"].as_str().cmp(&b["n"].as_str()));
        v[rodzaj] = Value::Array(lista);
    }
    v["zrodlo"] = json!(if plik.to_string_lossy().contains("Custom Data") { "X-Plane Custom Data" } else { "X-Plane (dane domyślne)" });
    Ok(v)
}
