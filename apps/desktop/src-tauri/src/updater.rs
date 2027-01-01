use crate::pairing::{Result, Session};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{Client, Method};
use ring::{digest, signature};
use serde::Deserialize;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::Duration,
};

const CAP: u64 = 256 * 1024 * 1024;
const NOT_CONFIGURED: &str =
    "此构建未配置自更新签名公钥（构建时设置 FOLIO_UPDATE_PUBKEY 可启用自更新）";
const INVALID: &str = "更新清单格式或签名无效";
const DOWNLOAD: &str = "无法下载更新，请检查网络和配对";
const STORE: &str = "无法保存更新文件";
const HASH: &str = "安装包大小或 SHA-256 不匹配";

fn configured_key() -> Option<&'static str> {
    option_env!("FOLIO_UPDATE_PUBKEY")
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn configured_bundle_id() -> &'static str {
    option_env!("FOLIO_BUNDLE_ID")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(env!("FOLIO_DEFAULT_BUNDLE_ID"))
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    schema_version: u32,
    platform: String,
    bundle_id: String,
    version_name: String,
    build: u64,
    sha256: String,
    size_bytes: u64,
    commit: String,
    package_path: String,
    signature_ed25519: String,
    signature_mldsa65: String,
}

impl Manifest {
    fn payload(&self) -> String {
        format!(
            "folio-update-v1\nwindows\n{}\n{}\n{}\n{}\n{}",
            self.version_name,
            self.build,
            self.sha256.to_ascii_lowercase(),
            self.size_bytes,
            self.commit.to_ascii_lowercase()
        )
    }
    fn verify(&self, key: &str, bundle_id: &str, current: u64) -> Result<bool> {
        let pattern=regex::Regex::new(r"^/api/v1/updates/windows/packages/folio-windows-v([0-9]+(?:\.[0-9]+)*)-b([1-9][0-9]*)\.(exe|msi|zip)$").unwrap();
        let groups = pattern.captures(&self.package_path).ok_or(INVALID)?;
        if self.schema_version != 1
            || self.platform != "windows"
            || self.bundle_id != bundle_id
            || groups[1] != self.version_name
            || groups[2] != self.build.to_string()
            || self.commit.len() != 40
            || self.sha256.len() != 64
            || !self
                .commit
                .bytes()
                .chain(self.sha256.bytes())
                .all(|b| b.is_ascii_hexdigit())
            || !(1..=CAP).contains(&self.size_bytes)
        {
            return Err(INVALID);
        }
        let decode = |s: &str| STANDARD.decode(s).map_err(|_| INVALID);
        let spki = decode(key)?;
        // The publish protocol supplies only the Ed25519 verification key to clients.
        if spki.len() != 44 || decode(&self.signature_mldsa65)?.len() != 3309 {
            return Err(INVALID);
        }
        signature::UnparsedPublicKey::new(&signature::ED25519, &spki[12..])
            .verify(self.payload().as_bytes(), &decode(&self.signature_ed25519)?)
            .map_err(|_| INVALID)?;
        Ok(self.build > current)
    }

    async fn download(&self, client: &Client, s: &Session, dir: &Path) -> Result<PathBuf> {
        let mut response = s
            .request(client, Method::GET, &self.package_path)
            .timeout(Duration::from_secs(1800))
            .send()
            .await
            .map_err(|_| DOWNLOAD)?;
        if response.status() != 200
            || response
                .content_length()
                .is_some_and(|n| n != self.size_bytes)
        {
            return Err(DOWNLOAD);
        }
        fs::create_dir_all(dir).map_err(|_| STORE)?;
        let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(|_| STORE)?;
        let mut stream = Verifier::new(self.size_bytes);
        while let Some(chunk) = response.chunk().await.map_err(|_| DOWNLOAD)? {
            stream.push(&chunk)?;
            tmp.write_all(&chunk).map_err(|_| STORE)?;
        }
        stream.finish(&self.sha256)?;
        tmp.as_file().sync_all().map_err(|_| STORE)?;
        let path = dir.join(self.package_path.rsplit('/').next().ok_or(INVALID)?);
        tmp.persist(&path).map_err(|_| STORE)?;
        Ok(path)
    }
}

struct Verifier {
    remaining: u64,
    hash: digest::Context,
}
impl Verifier {
    fn new(size: u64) -> Self {
        Self {
            remaining: size,
            hash: digest::Context::new(&digest::SHA256),
        }
    }
    fn push(&mut self, bytes: &[u8]) -> Result<()> {
        if self.remaining > CAP {
            return Err(HASH);
        }
        self.remaining = self.remaining.checked_sub(bytes.len() as u64).ok_or(HASH)?;
        self.hash.update(bytes);
        Ok(())
    }
    fn finish(self, expected: &str) -> Result<()> {
        let actual: String = self
            .hash
            .finish()
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        if self.remaining != 0 || !expected.eq_ignore_ascii_case(&actual) {
            return Err(HASH);
        }
        Ok(())
    }
}

pub async fn check(client: &Client, s: &Session, root: &Path) -> Result<Option<PathBuf>> {
    let key = configured_key().ok_or(NOT_CONFIGURED)?;
    let mut response = s
        .request(client, Method::GET, "/api/v1/updates/windows/latest.json")
        .header("Cache-Control", "no-store")
        .send()
        .await
        .map_err(|_| DOWNLOAD)?;
    if response.status() == 404 {
        return Ok(None);
    }
    if response.status() != 200 {
        return Err(DOWNLOAD);
    }
    let mut buf = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| DOWNLOAD)? {
        if buf.len() + chunk.len() > 128 * 1024 {
            return Err(INVALID);
        }
        buf.extend_from_slice(&chunk);
    }
    let manifest: Manifest = serde_json::from_slice(&buf).map_err(|_| INVALID)?;
    if !manifest.verify(
        key,
        configured_bundle_id(),
        env!("FOLIO_WINDOWS_BUILD").parse().unwrap(),
    )? {
        return Ok(None);
    }
    manifest
        .download(client, s, &root.join("updates"))
        .await
        .map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::{Ed25519KeyPair, KeyPair};

    // RFC 8410 Ed25519 SubjectPublicKeyInfo 12-byte DER header
    const ED25519_SPKI_PREFIX: [u8; 12] = [
        0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
    ];

    fn spki_for(pair: &Ed25519KeyPair) -> String {
        let mut spki = Vec::with_capacity(44);
        spki.extend_from_slice(&ED25519_SPKI_PREFIX);
        spki.extend_from_slice(pair.public_key().as_ref());
        STANDARD.encode(spki)
    }

    fn signed(build: u64) -> (Manifest, String, String) {
        let rng = ring::rand::SystemRandom::new();
        let pair = Ed25519KeyPair::from_pkcs8(Ed25519KeyPair::generate_pkcs8(&rng).unwrap().as_ref()).unwrap();
        let other = Ed25519KeyPair::from_pkcs8(Ed25519KeyPair::generate_pkcs8(&rng).unwrap().as_ref()).unwrap();
        let bundle_id = configured_bundle_id().to_string();
        let mut m = Manifest {
            schema_version: 1,
            platform: "windows".into(),
            bundle_id,
            version_name: "1.2".into(),
            build,
            sha256: "a".repeat(64),
            commit: "b".repeat(40),
            size_bytes: 123,
            package_path: format!(
                "/api/v1/updates/windows/packages/folio-windows-v1.2-b{build}.exe"
            ),
            signature_ed25519: String::new(),
            signature_mldsa65: STANDARD.encode(vec![1u8; 3309]),
        };
        m.signature_ed25519 = STANDARD.encode(pair.sign(m.payload().as_bytes()).as_ref());
        (m, spki_for(&pair), spki_for(&other))
    }

    #[test]
    fn signature_tamper_and_downgrade() {
        let (m, k, wrong_k) = signed(3);
        let bundle_id = configured_bundle_id();
        assert!(m.verify(&k, bundle_id, 2).unwrap());
        assert!(!m.verify(&k, bundle_id, 3).unwrap());
        assert!(!m.verify(&k, bundle_id, 4).unwrap());
        assert!(m.verify(&wrong_k, bundle_id, 2).is_err());
        assert!(m.verify("", bundle_id, 2).is_err());
        for bad in [
            Manifest {
                sha256: "d".repeat(64),
                ..m.clone()
            },
            Manifest {
                size_bytes: 124,
                ..m.clone()
            },
            Manifest {
                signature_mldsa65: STANDARD.encode(vec![0; 3308]),
                ..m.clone()
            },
            Manifest {
                bundle_id: "com.example.other".into(),
                ..m.clone()
            },
            Manifest {
                platform: "ios".into(),
                ..m.clone()
            },
            Manifest {
                schema_version: 2,
                ..m.clone()
            },
        ] {
            assert!(bad.verify(&k, bundle_id, 1).is_err())
        }
    }
    #[test]
    fn current_build_accepts_only_newer_updates() {
        let current: u64 = env!("FOLIO_WINDOWS_BUILD").parse().unwrap();
        let bundle_id = configured_bundle_id();
        let (same, key, _) = signed(current);
        assert!(!same.verify(&key, bundle_id, current).unwrap());
        let (next, key, _) = signed(current + 1);
        assert!(next.verify(&key, bundle_id, current).unwrap());
    }

    #[test]
    fn only_signed_path() {
        let (m, k, _) = signed(3);
        let bundle_id = configured_bundle_id();
        for suffix in [
            "../v1.2-b3.exe",
            "v1.2-b3.ipa",
            "v1.2-b4.exe",
            "v1.2-b3.msi?x",
            "v1.4-b3.zip",
            "v1.2-b03.exe",
        ] {
            let mut bad = m.clone();
            bad.package_path = bad.package_path.replace("v1.2-b3.exe", suffix);
            assert!(bad.verify(&k, bundle_id, 1).is_err())
        }
    }
    #[test]
    fn bounded_stream() {
        let expected = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        let mut v = Verifier::new(3);
        v.push(b"a").unwrap();
        v.push(b"bc").unwrap();
        v.finish(expected).unwrap();
        assert!(Verifier::new(2).push(b"abc").is_err());
        assert!(Verifier::new(CAP + 1).push(b"a").is_err());
        let mut v = Verifier::new(3);
        v.push(b"abd").unwrap();
        assert!(v.finish(expected).is_err());
        assert!(Verifier::new(3).finish(expected).is_err());
    }
}
