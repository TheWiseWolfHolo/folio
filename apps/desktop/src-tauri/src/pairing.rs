use reqwest::{Client, StatusCode};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{self, Write},
    path::Path,
    ptr,
    time::Duration,
};
use url::Url;
use windows_sys::{
    core::w,
    Win32::{
        Foundation::{GetLastError, ERROR_NOT_FOUND},
        Security::Credentials::*,
    },
};

pub const DEFAULT: &str = match option_env!("FOLIO_DEFAULT_SERVER") {
    Some(value) => value,
    None => "",
};
const TARGET: *const u16 = w!("folio-desktop:pat");
pub type Result<T> = std::result::Result<T, &'static str>;

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub server_origin: String,
    pub shortcut: String,
    #[serde(default)]
    pub float_visible: bool,
    #[serde(default)]
    pub float_collapsed: bool,
    #[serde(default)]
    pub float_x: Option<i32>,
    #[serde(default)]
    pub float_y: Option<i32>,
}

impl Config {
    pub fn load(root: &Path) -> io::Result<Self> {
        match fs::read(root.join("config.json")) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Self {
                server_origin: DEFAULT.into(),
                shortcut: "Alt+Space".into(),
                float_visible: false,
                float_collapsed: false,
                float_x: None,
                float_y: None,
            }),
            Err(e) => Err(e),
        }
    }

    pub fn save(&self, root: &Path) -> io::Result<()> {
        let mut file = tempfile::NamedTempFile::new_in(root)?;
        file.write_all(&serde_json::to_vec_pretty(self)?)?;
        file.as_file().sync_all()?;
        file.persist(root.join("config.json"))?;
        Ok(())
    }
}

pub fn client() -> reqwest::Result<Client> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .build()
}

fn origin(input: &str, debug: bool) -> Result<String> {
    let url = Url::parse(input.trim()).map_err(|_| "服务器地址无效")?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if !(url.scheme() == "https" || (debug && local && url.scheme() == "http"))
        || url.host().is_none()
        || url.username() != ""
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("请填写 HTTPS 服务器根地址");
    }
    Ok(url.origin().ascii_serialization())
}

fn checksum(body: &str) -> [u8; 6] {
    let mut n = crc32fast::hash(body.as_bytes());
    let mut result = [0; 6];
    for c in result.iter_mut().rev() {
        *c = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"[(n % 62) as usize];
        n /= 62;
    }
    result
}

// Bind the origin to the credential so a config edit cannot redirect a stored PAT.
#[derive(Clone, Serialize, Deserialize)]
pub struct Session {
    pub origin: String,
    pub pat: String,
}

impl Session {
    pub fn parse(server: &str, input: &str) -> Result<Self> {
        let input = input.trim();
        if input.starts_with("folio:") {
            let err = "配对链接格式无效";
            let url = Url::parse(input).map_err(|_| err)?;
            if url.host_str() != Some("pair")
                || !url.username().is_empty()
                || url.password().is_some()
                || url.port().is_some()
                || !matches!(url.path(), "" | "/")
                || url.fragment().is_some()
            {
                return Err(err);
            }
            let (mut server, mut pat) = (None, None);
            for (k, v) in url.query_pairs() {
                match k.as_ref() {
                    "server" if server.is_none() => server = Some(v.into_owned()),
                    "token" if pat.is_none() => pat = Some(v.into_owned()),
                    _ => return Err(err),
                }
            }
            return Self::new(&server.ok_or(err)?, &pat.ok_or(err)?);
        }
        Self::new(server, input)
    }

    fn new(server: &str, pat: &str) -> Result<Self> {
        let origin = origin(server, cfg!(debug_assertions))?;
        if !regex::Regex::new(r"^td_pat_live_[a-z0-9]{8}_[0-9A-Za-z]{49}$")
            .unwrap()
            .is_match(pat)
            || checksum(&pat[..pat.len() - 6]) != pat.as_bytes()[pat.len() - 6..]
        {
            return Err("设备令牌前缀或校验码无效");
        }
        Ok(Self {
            origin,
            pat: pat.into(),
        })
    }

    pub fn request(
        &self,
        client: &Client,
        method: reqwest::Method,
        path: &str,
    ) -> reqwest::RequestBuilder {
        client
            .request(method, format!("{}{path}", self.origin))
            .bearer_auth(&self.pat)
            .timeout(Duration::from_secs(20))
    }

    pub async fn valid(&self, client: &Client) -> Result<bool> {
        let r = self
            .request(client, reqwest::Method::GET, "/api/v1/auth/status")
            .send()
            .await
            .map_err(|_| "无法连接服务器")?;
        if r.status() == StatusCode::UNAUTHORIZED {
            return Ok(false);
        }
        if !r.status().is_success() {
            return Err("服务器未通过验证，请检查地址和网络");
        }
        let status = r
            .json::<serde_json::Value>()
            .await
            .map_err(|_| "无法读取服务器身份信息")?;
        Ok(owner(&status))
    }

    pub fn read() -> io::Result<Option<Self>> {
        unsafe {
            let mut cred = ptr::null_mut();
            if CredReadW(TARGET, CRED_TYPE_GENERIC, 0, &mut cred) == 0 {
                return if GetLastError() == ERROR_NOT_FOUND {
                    Ok(None)
                } else {
                    Err(io::Error::last_os_error())
                };
            }
            let bytes = if (*cred).CredentialBlob.is_null() {
                &[][..]
            } else {
                std::slice::from_raw_parts(
                    (*cred).CredentialBlob,
                    (*cred).CredentialBlobSize as usize,
                )
            };
            let parsed = serde_json::from_slice::<Self>(bytes);
            CredFree(cred.cast());
            let s = parsed?;
            Self::new(&s.origin, &s.pat)
                .map(Some)
                .map_err(io::Error::other)
        }
    }

    pub fn write(&self) -> io::Result<()> {
        let mut data = serde_json::to_vec(self)?;
        let cred = CREDENTIALW {
            Type: CRED_TYPE_GENERIC,
            TargetName: TARGET.cast_mut(),
            CredentialBlobSize: data.len() as u32,
            CredentialBlob: data.as_mut_ptr(),
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            ..Default::default()
        };
        if unsafe { CredWriteW(&cred, 0) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    pub fn delete() -> io::Result<()> {
        if unsafe { CredDeleteW(TARGET, CRED_TYPE_GENERIC, 0) } == 0
            && unsafe { GetLastError() } != ERROR_NOT_FOUND
        {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}

pub fn owner(s: &serde_json::Value) -> bool {
    s["authenticated"] == true && s["ownerAccess"] == true
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn link_and_crc() {
        let body = format!("td_pat_live_abcd1234_{}", "X".repeat(43));
        let token = format!(
            "{body}{}",
            String::from_utf8(checksum(&body).into()).unwrap()
        );
        let link = format!("folio://pair?server=https%3A%2F%2Fexample.org%2F&token={token}");
        assert_eq!(
            Session::parse("", &link).unwrap().origin,
            "https://example.org"
        );
        for s in [
            link.replace("X", "Z"),
            link.replace("pat", "cap"),
            link.replace("live", "test"),
            link.replace("pair", "capture"),
            format!("{link}&token={token}"),
        ] {
            assert!(Session::parse("", &s).is_err());
        }
        assert_eq!(crc32fast::hash(b"123456789"), 0xcbf43926);
    }
    #[test]
    fn https_root_only() {
        for bad in [
            "http://a.test",
            "https://x@y.test",
            "https://a.test/sub",
            "https://a.test?q",
            "file:///foo",
            "http://localhost.evil.test",
        ] {
            assert!(origin(bad, true).is_err())
        }
        assert!(origin("http://127.0.0.1:8080", false).is_err());
        assert!(origin("http://127.0.0.1:8080", true).is_ok());
    }
    #[tokio::test]
    async fn rejects_redirects_even_to_valid_owner_status() {
        use axum::{response::Redirect, routing::get, Json, Router};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let s = Session {
            origin: format!("http://{}", listener.local_addr().unwrap()),
            pat: "test-only".into(),
        };
        let api = Router::new()
            .route(
                "/api/v1/auth/status",
                get(|| async { Redirect::temporary("/elsewhere") }),
            )
            .route(
                "/elsewhere",
                get(|| async {
                    Json(serde_json::json!({"authenticated":true,"ownerAccess":true}))
                }),
            );
        tokio::spawn(async move { axum::serve(listener, api).await.unwrap() });
        assert!(s.valid(&client().unwrap()).await.is_err());
    }

    #[test]
    fn both_flags_required() {
        for (a, b) in [(true, false), (false, true), (true, true), (false, false)] {
            assert_eq!(
                owner(&serde_json::json!({"authenticated":a,"ownerAccess":b})),
                a && b
            )
        }
    }
}
