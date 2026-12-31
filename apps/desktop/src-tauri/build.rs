use std::{env, fs, path::PathBuf};

fn extract_tauri_identifier() -> String {
    let conf = fs::read_to_string("tauri.conf.json").expect("read tauri.conf.json");
    let parsed: serde_json::Value =
        serde_json::from_str(&conf).expect("parse tauri.conf.json as valid JSON");
    parsed
        .get("identifier")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .expect("tauri.conf.json must contain a non-empty root \"identifier\" string")
        .to_string()
}

fn main() {
    let web = PathBuf::from("../../web/dist");
    println!("cargo:rerun-if-changed={}", web.display());
    println!("cargo:rerun-if-changed=tauri.conf.json");
    println!("cargo:rerun-if-env-changed=FOLIO_WINDOWS_BUILD");
    println!("cargo:rerun-if-env-changed=FOLIO_DEFAULT_SERVER");
    println!("cargo:rerun-if-env-changed=FOLIO_UPDATE_PUBKEY");
    println!("cargo:rerun-if-env-changed=FOLIO_BUNDLE_ID");
    let build: u64 = env::var("FOLIO_WINDOWS_BUILD")
        .unwrap_or_else(|_| "2".into())
        .parse()
        .expect("invalid build number");
    println!("cargo:rustc-env=FOLIO_WINDOWS_BUILD={build}");
    let default_bundle_id = extract_tauri_identifier();
    println!("cargo:rustc-env=FOLIO_DEFAULT_BUNDLE_ID={default_bundle_id}");
    assert!(
        web.join("index.html").is_file(),
        "Build apps/web/dist before compiling Folio"
    );
    let mut assets = String::from("match path {\n");
    for folder in [web.clone(), web.join("assets")] {
        for entry in fs::read_dir(folder).unwrap() {
            let file = entry.unwrap().path();
            if !file.is_file() {
                continue;
            }
            let path = file
                .strip_prefix(&web)
                .unwrap()
                .to_str()
                .unwrap()
                .replace('\\', "/");
            if path == "_headers" || path == "sw.js" {
                continue;
            }
            assets += &format!(
                "{path:?} => Some(include_bytes!({:?}) as &'static [u8]),\n",
                file.canonicalize().unwrap()
            );
        }
    }
    assets += "_ => None }";
    fs::write(
        PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("assets.rs"),
        assets,
    )
    .unwrap();
    tauri_build::build()
}
