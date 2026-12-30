use crate::pairing::Session;
use reqwest::{Client, Method};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};
use uuid::Uuid;

#[derive(Serialize, Deserialize)]
pub struct Entry {
    id: Uuid,
    workspace: String,
    original: String,
    capture_id: Option<String>,
}

struct Content {
    text: String,
    visibility: &'static str,
    horizon: Option<&'static str>,
}

impl Entry {
    pub fn new(workspace: String, original: String) -> Self {
        Self {
            id: Uuid::new_v4(),
            workspace,
            original,
            capture_id: None,
        }
    }

    fn content(&self) -> Content {
        let text = self
            .original
            .replace("@私密", "")
            .replace("!今日", "")
            .replace("!今晚", "");
        let horizon = match (self.original.rfind("!今日"), self.original.rfind("!今晚")) {
            (None, None) => None,
            (today, evening) if today > evening => Some("today"),
            _ => Some("evening"),
        };
        Content {
            text: text.trim().to_owned(),
            visibility: if self.original.contains("@私密") {
                "private"
            } else {
                "standard"
            },
            horizon,
        }
    }

    fn path(&self, dir: &Path) -> PathBuf {
        dir.join(format!("{}.json", self.id))
    }

    pub fn enqueue(&self, dir: &Path) -> io::Result<()> {
        if self.content().text.is_empty() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "请输入正文"));
        }
        fs::create_dir_all(dir)?;
        self.save(dir, false)
    }

    fn save(&self, dir: &Path, replace: bool) -> io::Result<()> {
        let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
        tmp.write_all(&serde_json::to_vec(self)?)?;
        tmp.as_file().sync_all()?;
        if replace {
            tmp.persist(self.path(dir))?;
        } else {
            tmp.persist_noclobber(self.path(dir))?;
        }
        Ok(())
    }

    async fn deliver(&mut self, dir: &Path, s: &Session, client: &Client) -> io::Result<Outcome> {
        let c = self.content();
        if self.capture_id.is_none() {
            let request=s.request(client,Method::POST,"/api/v1/captures")
                .header("Idempotency-Key",self.id.to_string())
                .json(&json!({"sourceChannel":"windows_desktop","rawText":c.text,"visibility":c.visibility}));
            let body = match send(request, false).await {
                Ok(v) => v,
                Err(outcome) => return Ok(outcome),
            };
            let Some(id) = body["capture"]["id"].as_str().filter(|id| {
                !id.is_empty()
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
            }) else {
                return Ok(Outcome::Retry);
            };
            if c.horizon.is_none() || body["capture"]["triageState"] == "triaged" {
                return Ok(Outcome::Sent);
            }
            self.capture_id = Some(id.to_string());
            self.save(dir, true)?;
        }
        if let (Some(id), Some(horizon)) = (&self.capture_id, c.horizon) {
            let key = format!("triage-{}", self.id);
            let title: String = c
                .text
                .lines()
                .next()
                .unwrap_or_default()
                .chars()
                .take(250)
                .collect();
            let request = s
                .request(
                    client,
                    Method::POST,
                    &format!("/api/v1/captures/{id}/triage"),
                )
                .header("Idempotency-Key", &key)
                .json(
                    &json!({"items":[{"title":title,"bodyMd":if title==c.text {""} else {&c.text},
                    "horizon":horizon,"visibility":c.visibility,"idempotencyKey":key}]}),
                );
            if let Err(outcome) = send(request, true).await {
                return Ok(outcome);
            }
        }
        Ok(Outcome::Sent)
    }
}

enum Outcome {
    Sent,
    Retry,
    Refused,
}

async fn send(request: reqwest::RequestBuilder, triage: bool) -> Result<Value, Outcome> {
    let r = request.send().await.map_err(|_| Outcome::Retry)?;
    let status = r.status();
    if matches!(status.as_u16(), 400 | 422) {
        return Err(Outcome::Refused);
    }
    let body = r.json::<Value>().await.map_err(|_| Outcome::Retry)?;
    if triage && status == 409 && body["error"]["type"] == "already_triaged" {
        return Err(Outcome::Sent);
    }
    if !status.is_success() || body["ok"] != true {
        return Err(Outcome::Retry);
    }
    Ok(body)
}

#[derive(Default, Debug, PartialEq)]
pub struct Report {
    pub sent: usize,
    pub refused: usize,
    pub pending: usize,
}

// One consumer per application. A capture receipt is durable before triage starts.
pub async fn sync(dir: &Path, session: &Session, client: &Client) -> io::Result<Report> {
    fs::create_dir_all(dir)?;
    let mut report = Report::default();
    let mut offline = false;
    for file in fs::read_dir(dir)? {
        let path = file?.path();
        if path.extension().is_none_or(|e| e != "json") {
            continue;
        }
        let Ok(mut entry) = serde_json::from_slice::<Entry>(&fs::read(&path)?) else {
            report.pending += 1;
            continue;
        };
        if entry.workspace != session.origin || entry.path(dir) != path || offline {
            report.pending += 1;
            continue;
        }
        match entry.deliver(dir, session, client).await? {
            Outcome::Sent => {
                fs::remove_file(&path)?;
                report.sent += 1;
            }
            Outcome::Retry => {
                report.pending += 1;
                offline = true;
            }
            Outcome::Refused => {
                let rejected = dir.join("refused");
                fs::create_dir_all(&rejected)?;
                let target = entry.path(&rejected);
                if target.exists() {
                    return Err(io::Error::new(
                        io::ErrorKind::AlreadyExists,
                        "同名记录已存在",
                    ));
                }
                fs::rename(&path, target)?;
                report.refused += 1;
            }
        }
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        http::{HeaderMap, StatusCode},
        routing::post,
        Json, Router,
    };
    use std::sync::{Arc, Mutex};

    #[test]
    fn atomic_unique_and_preserves_text() {
        let tmp = tempfile::tempdir().unwrap();
        let entry = Entry::new("a".into(), "@私密 !今日 first\nsecond !今晚".into());
        entry.enqueue(tmp.path()).unwrap();
        assert!(entry.enqueue(tmp.path()).is_err());
        assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 1);
        let stored: Entry =
            serde_json::from_slice(&fs::read(entry.path(tmp.path())).unwrap()).unwrap();
        assert_eq!(stored.original, entry.original);
        let content = stored.content();
        assert_eq!(content.visibility, "private");
        assert_eq!(content.text, "first\nsecond");
        assert_eq!(content.horizon, Some("evening"));
        let dictated = Entry::new("a".into(), "备忘@私密!今日".into()).content();
        assert_eq!(dictated.visibility, "private");
        assert_eq!(dictated.text, "备忘");
        assert_eq!(dictated.horizon, Some("today"));
    }

    async fn local(router: Router) -> Session {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        Session {
            origin,
            pat: "test-only".into(),
        }
    }

    #[tokio::test]
    async fn lost_receipt_reuses_idempotency_key() {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let received = calls.clone();
        let s = local(Router::new().route(
            "/api/v1/captures",
            post(move |h: HeaderMap| async move {
                let mut ids = received.lock().unwrap();
                ids.push(h["Idempotency-Key"].to_str().unwrap().to_owned());
                if ids.len() == 1 {
                    Json(json!({}))
                } else {
                    Json(json!({"ok":true,"deduplicated":true,"capture":{"id":"cap_1"}}))
                }
            }),
        ))
        .await;
        let tmp = tempfile::tempdir().unwrap();
        let e = Entry::new(s.origin.clone(), "keep me".into());
        e.enqueue(tmp.path()).unwrap();
        let c = Client::new();
        assert_eq!(sync(tmp.path(), &s, &c).await.unwrap().pending, 1);
        assert_eq!(sync(tmp.path(), &s, &c).await.unwrap().sent, 1);
        assert_eq!(*calls.lock().unwrap(), vec![e.id.to_string(); 2]);
        assert!(!e.path(tmp.path()).exists());
    }

    #[tokio::test]
    async fn retries_and_quarantine() {
        for status in [400, 422, 401, 403, 408, 409, 423, 429, 500, 503] {
            let s = local(Router::new().route(
                "/api/v1/captures",
                post(move || async move { StatusCode::from_u16(status).unwrap() }),
            ))
            .await;
            let tmp = tempfile::tempdir().unwrap();
            let entry = Entry::new(s.origin.clone(), "原文".into());
            entry.enqueue(tmp.path()).unwrap();
            let report = sync(tmp.path(), &s, &Client::new()).await.unwrap();
            let refused = matches!(status, 400 | 422);
            assert_eq!(report.refused, refused as usize);
            assert_eq!(report.pending, (!refused) as usize);
            let dir = if refused {
                tmp.path().join("refused")
            } else {
                tmp.path().to_owned()
            };
            assert!(fs::read_to_string(entry.path(&dir))
                .unwrap()
                .contains("原文"));
        }
    }

    #[tokio::test]
    async fn partial_triage_resume_and_workspace_isolation() {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let first = calls.clone();
        let second = calls.clone();
        let s = local(
            Router::new()
                .route(
                    "/api/v1/captures",
                    post(move |h: HeaderMap, Json(v): Json<Value>| async move {
                        assert_eq!(v["sourceChannel"], "windows_desktop");
                        first
                            .lock()
                            .unwrap()
                            .push(h["Idempotency-Key"].to_str().unwrap().to_owned());
                        Json(json!({"ok":true,"capture":{"id":"cap_1"}}))
                    }),
                )
                .route(
                    "/api/v1/captures/cap_1/triage",
                    post(move |Json(v): Json<Value>| async move {
                        assert_eq!(v["items"][0]["horizon"], "today");
                        let mut calls = second.lock().unwrap();
                        calls.push(v["items"][0]["idempotencyKey"].as_str().unwrap().into());
                        if calls.len() == 2 {
                            (StatusCode::SERVICE_UNAVAILABLE, Json(json!({})))
                        } else {
                            (
                                StatusCode::CONFLICT,
                                Json(json!({"error":{"type":"already_triaged"}})),
                            )
                        }
                    }),
                ),
        )
        .await;
        let tmp = tempfile::tempdir().unwrap();
        let e = Entry::new(s.origin.clone(), "!今日 work".into());
        let unrelated = Entry::new("https://other.example".into(), "other".into());
        for item in [&e, &unrelated] {
            item.enqueue(tmp.path()).unwrap()
        }
        let client = Client::new();
        assert_eq!(sync(tmp.path(), &s, &client).await.unwrap().pending, 2);
        assert_eq!(sync(tmp.path(), &s, &client).await.unwrap().sent, 1);
        assert!(!e.path(tmp.path()).exists());
        assert!(unrelated.path(tmp.path()).exists());
        let key = format!("triage-{}", e.id);
        assert_eq!(
            *calls.lock().unwrap(),
            vec![e.id.to_string(), key.clone(), key]
        );
    }
}
