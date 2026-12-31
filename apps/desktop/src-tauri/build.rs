use std::{env, fs, path::PathBuf};

fn main() {
    let web = PathBuf::from("../../web/dist");
    println!("cargo:rerun-if-changed={}", web.display());
    println!("cargo:rerun-if-env-changed=FOLIO_WINDOWS_BUILD");
    let build: u64 = env::var("FOLIO_WINDOWS_BUILD")
        .unwrap_or_else(|_| "6".into())
        .parse()
        .expect("invalid build number");
    println!("cargo:rustc-env=FOLIO_WINDOWS_BUILD={build}");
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
