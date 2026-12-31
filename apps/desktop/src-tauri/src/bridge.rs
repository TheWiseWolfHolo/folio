use crate::pairing::{owner, Session};
use axum::{
    body::{to_bytes, Body},
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Request, State,
    },
    http::{header::*, StatusCode},
    response::{IntoResponse, Redirect, Response},
    routing::get,
    Router,
};
use futures_util::{SinkExt, StreamExt};
use reqwest::Client;
use std::{sync::Arc, time::Duration};
use tokio::{net::TcpListener, sync::watch};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message as Remote},
};
use uuid::Uuid;

const MAX_REQUEST_BYTES: usize = 17 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FloatCommand {
    Drag,
    Collapse(bool),
    OpenMain,
    Hide,
}

pub struct Bridge {
    pub url: url::Url,
    pub mini_url: url::Url,
    pub mini_collapsed_url: url::Url,
    _lifetime: watch::Sender<()>,
}
struct Context {
    session: Session,
    client: Client,
    host: String,
    cookie: String,
    bootstrap: String,
    mini_bootstrap: String,
    mini_collapsed_bootstrap: String,
    closed: watch::Receiver<()>,
    invalid: Box<dyn Fn() + Send + Sync>,
    float_action: Box<dyn Fn(FloatCommand) + Send + Sync>,
}

pub async fn start(
    session: Session,
    client: Client,
    invalid: impl Fn() + Send + Sync + 'static,
    float_action: impl Fn(FloatCommand) + Send + Sync + 'static,
) -> std::io::Result<Bridge> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let host = listener.local_addr()?.to_string();
    let bootstrap = format!("/start/{}", Uuid::new_v4());
    let mini_bootstrap = format!("/start-mini/{}", Uuid::new_v4());
    let mini_collapsed_bootstrap = format!("/start-mini-collapsed/{}", Uuid::new_v4());
    let url = url::Url::parse(&format!("http://{host}{bootstrap}")).unwrap();
    let mini_url = url::Url::parse(&format!("http://{host}{mini_bootstrap}")).unwrap();
    let mini_collapsed_url =
        url::Url::parse(&format!("http://{host}{mini_collapsed_bootstrap}")).unwrap();
    let cookie = format!("folio_{}={}", listener.local_addr()?.port(), Uuid::new_v4());
    let (tx, mut rx) = watch::channel(());
    let ctx = Arc::new(Context {
        session,
        client,
        host,
        cookie,
        bootstrap,
        mini_bootstrap,
        mini_collapsed_bootstrap,
        closed: rx.clone(),
        invalid: Box::new(invalid),
        float_action: Box::new(float_action),
    });
    let router = Router::new()
        .route("/api/v1/ws", get(socket))
        .fallback(route)
        .with_state(ctx);
    tokio::spawn(async move {
        let _ = axum::serve(listener, router)
            .with_graceful_shutdown(async move {
                let _ = rx.changed().await;
            })
            .await;
    });
    Ok(Bridge {
        url,
        mini_url,
        mini_collapsed_url,
        _lifetime: tx,
    })
}

fn local(headers: &HeaderMap, host: &str) -> bool {
    headers.get_all(HOST).iter().count() == 1
        && headers[HOST] == host
        && headers
            .get_all(ORIGIN)
            .iter()
            .all(|v| v == format!("http://{host}").as_str())
        && headers
            .get("sec-fetch-site")
            .is_none_or(|v| v == "same-origin" || v == "none")
}
impl Context {
    fn authorized(&self, h: &HeaderMap) -> bool {
        self.closed.has_changed().is_ok()
            && local(h, &self.host)
            && h.get_all(COOKIE)
                .iter()
                .filter_map(|v| v.to_str().ok())
                .flat_map(|s| s.split(';'))
                .any(|s| s.trim() == self.cookie)
    }
}

fn asset(path: &str) -> Option<&'static [u8]> {
    include!(concat!(env!("OUT_DIR"), "/assets.rs"))
}

#[derive(serde::Deserialize)]
struct CollapsePayload {
    collapsed: bool,
}

async fn route(State(ctx): State<Arc<Context>>, req: Request) -> Response {
    let path = req.uri().path();
    if req.method() == "GET" && local(req.headers(), &ctx.host) {
        let redirect_target = if path == ctx.bootstrap {
            Some("/")
        } else if path == ctx.mini_bootstrap {
            Some("/?mini=1")
        } else if path == ctx.mini_collapsed_bootstrap {
            Some("/?mini=1&collapsed=1")
        } else {
            None
        };
        if let Some(target) = redirect_target {
            let mut r = Redirect::to(target).into_response();
            r.headers_mut().insert(
                SET_COOKIE,
                format!("{}; Path=/; HttpOnly; SameSite=Strict", ctx.cookie)
                    .parse()
                    .unwrap(),
            );
            r.headers_mut()
                .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
            return r;
        }
    }
    if !ctx.authorized(req.headers()) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if path.starts_with("/_desktop/float/") {
        if req.method() != "POST" {
            return StatusCode::METHOD_NOT_ALLOWED.into_response();
        }
        let cmd = match path {
            "/_desktop/float/drag" => Some(FloatCommand::Drag),
            "/_desktop/float/open-main" => Some(FloatCommand::OpenMain),
            "/_desktop/float/hide" => Some(FloatCommand::Hide),
            "/_desktop/float/collapse" => {
                let Ok(bytes) = to_bytes(req.into_body(), 4096).await else {
                    return StatusCode::BAD_REQUEST.into_response();
                };
                let Ok(payload) = serde_json::from_slice::<CollapsePayload>(&bytes) else {
                    return StatusCode::BAD_REQUEST.into_response();
                };
                Some(FloatCommand::Collapse(payload.collapsed))
            }
            _ => None,
        };
        let Some(cmd) = cmd else {
            return StatusCode::NOT_FOUND.into_response();
        };
        (ctx.float_action)(cmd);
        return StatusCode::NO_CONTENT.into_response();
    }
    if path.starts_with("/api/v1/") {
        return proxy(ctx, req)
            .await
            .unwrap_or_else(IntoResponse::into_response);
    }
    if req.method() != "GET" {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    let name = if path == "/" {
        "index.html"
    } else {
        path.trim_start_matches('/')
    };
    let Some(bytes) = asset(name) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mut r = bytes.into_response();
    let h = r.headers_mut();
    h.insert(
        CONTENT_TYPE,
        mime_guess::from_path(name)
            .first_or_octet_stream()
            .as_ref()
            .parse()
            .unwrap(),
    );
    h.insert(REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    let policy = format!(
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; \
         img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' ws://{}; \
         worker-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
        ctx.host
    );
    h.insert(CONTENT_SECURITY_POLICY, policy.parse().unwrap());
    r
}

fn upstream(
    session: &Session,
    client: &Client,
    req: &axum::http::request::Parts,
) -> reqwest::RequestBuilder {
    let path = req.uri.path_and_query().unwrap().as_str();
    let mut builder = client
        .request(req.method.clone(), format!("{}{path}", session.origin))
        .bearer_auth(&session.pat);
    for key in [
        CONTENT_TYPE,
        ACCEPT,
        IF_MATCH,
        IF_NONE_MATCH,
        HeaderName::from_static("idempotency-key"),
        HeaderName::from_static("last-event-id"),
    ] {
        if let Some(value) = req.headers.get(&key) {
            builder = builder.header(key, value)
        }
    }
    match req.uri.path() {
        "/api/v1/events" => builder,
        _ => builder.timeout(Duration::from_secs(60)),
    }
}

async fn proxy(ctx: Arc<Context>, req: Request) -> Result<Response, StatusCode> {
    let (parts, body) = req.into_parts();
    let bytes = to_bytes(body, MAX_REQUEST_BYTES)
        .await
        .map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)?;
    let remote = upstream(&ctx.session, &ctx.client, &parts)
        .body(bytes)
        .send()
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    let status = remote.status();
    if status.is_redirection() && status != 304 {
        return Err(StatusCode::BAD_GATEWAY);
    }
    let mut response = Response::builder()
        .status(status)
        .header(CACHE_CONTROL, "no-store")
        .header(
            CONTENT_SECURITY_POLICY,
            "default-src 'none'; frame-ancestors 'none'; sandbox",
        )
        .header(X_CONTENT_TYPE_OPTIONS, "nosniff");
    for key in [
        CONTENT_TYPE,
        CONTENT_LENGTH,
        ETAG,
        CONTENT_DISPOSITION,
        RETRY_AFTER,
    ] {
        if let Some(v) = remote.headers().get(&key) {
            response = response.header(key, v)
        }
    }
    let body = if parts.uri.path() == "/api/v1/auth/status" {
        let data = remote.bytes().await.map_err(|_| StatusCode::BAD_GATEWAY)?;
        if status == 401
            || (status.is_success() && !serde_json::from_slice(&data).is_ok_and(|s| owner(&s)))
        {
            (ctx.invalid)();
            return Err(StatusCode::UNAUTHORIZED);
        }
        Body::from(data)
    } else {
        let mut stop = ctx.closed.clone();
        Body::from_stream(remote.bytes_stream().take_until(async move {
            let _ = stop.changed().await;
        }))
    };
    response.body(body).map_err(|_| StatusCode::BAD_GATEWAY)
}

async fn socket(
    State(ctx): State<Arc<Context>>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if !ctx.authorized(&headers) || !headers.contains_key(ORIGIN) {
        return StatusCode::FORBIDDEN.into_response();
    }
    ws.on_upgrade(move |browser| relay(browser, ctx))
}

async fn relay(mut browser: WebSocket, ctx: Arc<Context>) {
    let endpoint = format!("{}/api/v1/ws", ctx.session.origin.replacen("http", "ws", 1));
    let Ok(mut req) = endpoint.into_client_request() else {
        return;
    };
    let Ok(mut auth) = HeaderValue::from_str(&format!("Bearer {}", ctx.session.pat)) else {
        return;
    };
    auth.set_sensitive(true);
    req.headers_mut().insert(AUTHORIZATION, auth);
    let Ok(Ok((mut server, _))) =
        tokio::time::timeout(Duration::from_secs(15), connect_async(req)).await
    else {
        return;
    };
    let mut stop = ctx.closed.clone();
    loop {
        tokio::select! {
            _=stop.changed()=>break,
            m=browser.recv()=>{
                let out=match m {
                    Some(Ok(Message::Text(t)))=>Remote::text(t.to_string()),
                    Some(Ok(Message::Binary(b)))=>Remote::Binary(b),
                    Some(Ok(Message::Ping(_)|Message::Pong(_)))=>continue,
                    _=>break
                };
                if server.send(out).await.is_err(){break}
            },
            m=server.next()=>{
                let out=match m {
                    Some(Ok(Remote::Text(t)))=>Message::Text(t.to_string().into()),
                    Some(Ok(Remote::Binary(b)))=>Message::Binary(b),
                    Some(Ok(Remote::Ping(_)|Remote::Pong(_)))=>continue,
                    _=>break
                };
                if browser.send(out).await.is_err(){break}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::post;

    async fn test_bridge(remote: Router) -> (Bridge, Client, String) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, remote).await.unwrap() });
        let c = crate::pairing::client().unwrap();
        let bridge = start(
            Session {
                origin,
                pat: "test-only".into(),
            },
            c.clone(),
            || {},
            |_| {},
        )
        .await
        .unwrap();
        let r = c.get(bridge.url.clone()).send().await.unwrap();
        let cookie = r.headers()[SET_COOKIE]
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap();
        (bridge, c, cookie.to_owned())
    }

    #[tokio::test]
    async fn v2_routes_preserve_method_query_and_response_protection() {
        let remote = Router::new().fallback(|req: Request| async move {
            assert_eq!(req.headers()[AUTHORIZATION], "Bearer test-only");
            assert!(!req.headers().contains_key(COOKIE));
            format!("{} {}", req.method(), req.uri())
        });
        let (bridge, client, cookie) = test_bridge(remote).await;
        for (method, path) in [
            ("GET", "/api/v1/agenda?days=14"),
            ("GET", "/api/v1/billing/summary?days=30"),
            ("POST", "/api/v1/items/item_1/renew"),
            ("GET", "/api/v1/list-groups"),
            ("POST", "/api/v1/list-groups"),
            ("PATCH", "/api/v1/list-groups/group_1"),
            ("DELETE", "/api/v1/list-groups/group_1?dissolve=true"),
            ("POST", "/api/v1/lists/reorder"),
        ] {
            let response = client
                .request(method.parse().unwrap(), bridge.url.join(path).unwrap())
                .header(COOKIE, &cookie)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), 200);
            assert_eq!(response.headers()[X_CONTENT_TYPE_OPTIONS], "nosniff");
            assert_eq!(
                response.headers()[CONTENT_SECURITY_POLICY],
                "default-src 'none'; frame-ancestors 'none'; sandbox"
            );
            assert_eq!(response.text().await.unwrap(), format!("{method} {path}"));
        }
    }

    #[tokio::test]
    async fn event_stream_forwards_cursor_and_delivers_before_eof() {
        let remote = Router::new().route(
            "/api/v1/events",
            get(|h: HeaderMap| async move {
                assert_eq!(h["last-event-id"], "42");
                let stream = futures_util::stream::once(async {
                    Ok::<_, std::io::Error>("data: ready\n\n")
                })
                .chain(futures_util::stream::pending());
                (
                    [(CONTENT_TYPE, "text/event-stream")],
                    Body::from_stream(stream),
                )
            }),
        );
        let (bridge, client, cookie) = test_bridge(remote).await;
        let first = async {
            let mut response = client
                .get(bridge.url.join("/api/v1/events").unwrap())
                .header(COOKIE, cookie)
                .header("last-event-id", "42")
                .send()
                .await
                .unwrap();
            assert_eq!(response.headers()[CONTENT_TYPE], "text/event-stream");
            response.chunk().await.unwrap().unwrap()
        };
        let chunk = tokio::time::timeout(Duration::from_secs(4), first)
            .await
            .unwrap();
        assert_eq!(chunk, "data: ready\n\n");
    }

    #[tokio::test]
    async fn attachment_limit_accepts_17_mib_and_rejects_one_more_byte() {
        const LIMIT: usize = 17 * 1024 * 1024;
        let remote = Router::new().route(
            "/api/v1/attachments",
            post(|body: Body| async move {
                assert_eq!(to_bytes(body, LIMIT).await.unwrap().len(), LIMIT);
                StatusCode::CREATED
            }),
        );
        let (bridge, client, cookie) = test_bridge(remote).await;
        for (size, status) in [(LIMIT, 201), (LIMIT + 1, 413)] {
            let response = client
                .post(bridge.url.join("/api/v1/attachments").unwrap())
                .header(COOKIE, &cookie)
                .body(vec![0; size])
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), status);
        }
    }

    #[test]
    fn upstream_timeout_depends_on_path() {
        let session = Session {
            origin: "https://example.invalid".into(),
            pat: "test-only".into(),
        };
        let client = crate::pairing::client().unwrap();
        for (uri, seconds) in [
            ("/api/v1/events?since=1", None),
            ("/api/v1/items", Some(60)),
        ] {
            let req = Request::builder().uri(uri).body(()).unwrap();
            let built = upstream(&session, &client, &req.into_parts().0)
                .build()
                .unwrap();
            assert_eq!(built.timeout().copied(), seconds.map(Duration::from_secs));
        }
    }

    #[tokio::test]
    async fn websocket_requires_origin_and_injects_auth() {
        let remote = Router::new().route(
            "/api/v1/ws",
            get(|h: HeaderMap, ws: WebSocketUpgrade| async move {
                assert_eq!(h[AUTHORIZATION], "Bearer test-only");
                assert!(!h.contains_key(COOKIE));
                ws.on_upgrade(|mut socket| async move {
                    let message = socket.recv().await.unwrap().unwrap();
                    socket.send(message).await.unwrap();
                })
            }),
        );
        let (bridge, _client, cookie) = test_bridge(remote).await;
        let addr = bridge.url.origin().ascii_serialization();
        let mut req = format!("{}/api/v1/ws", addr.replacen("http", "ws", 1))
            .into_client_request()
            .unwrap();
        req.headers_mut().insert(COOKIE, cookie.parse().unwrap());
        assert!(connect_async(req.clone()).await.is_err());
        req.headers_mut().insert(ORIGIN, addr.parse().unwrap());
        let (mut ws, _) = connect_async(req).await.unwrap();
        ws.send(Remote::text("folio")).await.unwrap();
        let msg = tokio::time::timeout(Duration::from_secs(4), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(msg, Remote::text("folio"));
    }

    #[test]
    fn exact_host_and_origin() {
        let host = "127.0.0.1:4545";
        let mut h = HeaderMap::new();
        for bad in [
            "localhost:4545",
            "127.0.0.1:1234",
            "127.0.0.1:4545.evil",
            "example.org",
        ] {
            h.insert(HOST, bad.parse().unwrap());
            assert!(!local(&h, host));
        }
        h.insert(HOST, host.parse().unwrap());
        assert!(local(&h, host));
        h.insert(ORIGIN, "http://127.0.0.1:4444".parse().unwrap());
        assert!(!local(&h, host));
        h.insert(ORIGIN, "http://127.0.0.1:4545".parse().unwrap());
        assert!(local(&h, host));
        h.append(HOST, host.parse().unwrap());
        assert!(!local(&h, host));
    }
    #[test]
    fn only_rust_supplies_credentials() {
        let s = Session {
            origin: "https://example.org".into(),
            pat: "test-only".into(),
        };
        let req = Request::builder()
            .uri("/api/v1/items?q=1")
            .header(AUTHORIZATION, "spoof")
            .header(COOKIE, "secret")
            .header(IF_MATCH, "v1")
            .body(())
            .unwrap();
        let r = upstream(&s, &Client::new(), &req.into_parts().0)
            .build()
            .unwrap();
        assert_eq!(r.headers()[AUTHORIZATION], "Bearer test-only");
        assert!(!r.headers().contains_key(COOKIE));
        assert_eq!(r.headers()[IF_MATCH], "v1");
        assert_eq!(r.url().query(), Some("q=1"));
    }
    #[tokio::test]
    async fn bootstrap_protects_assets_and_api() {
        let c = crate::pairing::client().unwrap();
        let b = start(
            Session {
                origin: "https://example.invalid".into(),
                pat: "test-only".into(),
            },
            c.clone(),
            || {},
            |_| {},
        )
        .await
        .unwrap();
        let root = b.url.join("/").unwrap();
        for u in [root.clone(), b.url.join("/api/v1/items").unwrap()] {
            assert_eq!(c.get(u).send().await.unwrap().status(), 403);
        }
        let r = c.get(b.url.clone()).send().await.unwrap();
        assert_eq!(r.status(), 303);
        let cookie = r.headers()[SET_COOKIE]
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap();
        let html = c.get(root).header(COOKIE, cookie).send().await.unwrap();
        assert_eq!(html.status(), 200);
        assert!(html.headers()[CONTENT_SECURITY_POLICY]
            .to_str()
            .unwrap()
            .split(';')
            .any(|directive| directive.trim() == "media-src 'self' blob:"));
        assert!(html.text().await.unwrap().contains("<title>Folio</title>"));
    }

    #[tokio::test]
    async fn mini_float_bootstrap_and_authenticated_actions() {
        let events = Arc::new(std::sync::Mutex::new(Vec::<FloatCommand>::new()));
        let sink = events.clone();
        let c = crate::pairing::client().unwrap();
        let b = start(
            Session {
                origin: "https://example.invalid".into(),
                pat: "test-only".into(),
            },
            c.clone(),
            || {},
            move |cmd| sink.lock().unwrap().push(cmd),
        )
        .await
        .unwrap();
        let r = c.get(b.mini_url.clone()).send().await.unwrap();
        assert_eq!(r.status(), 303);
        assert_eq!(r.headers()[LOCATION], "/?mini=1");
        let r_col = c.get(b.mini_collapsed_url.clone()).send().await.unwrap();
        assert_eq!(r_col.status(), 303);
        assert_eq!(r_col.headers()[LOCATION], "/?mini=1&collapsed=1");
        let cookie = r.headers()[SET_COOKIE]
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_owned();
        let origin = b.url.origin().ascii_serialization();
        // Unauthenticated float action is rejected
        assert_eq!(
            c.post(b.url.join("/_desktop/float/hide").unwrap())
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        // Cross-origin Origin and cross-site Sec-Fetch-Site are rejected even with valid cookie
        assert_eq!(
            c.post(b.url.join("/_desktop/float/hide").unwrap())
                .header(COOKIE, &cookie)
                .header(ORIGIN, "http://evil.example")
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        assert_eq!(
            c.post(b.url.join("/_desktop/float/hide").unwrap())
                .header(COOKIE, &cookie)
                .header(ORIGIN, &origin)
                .header("sec-fetch-site", "cross-site")
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        // Non-POST method on float endpoint is rejected
        assert_eq!(
            c.get(b.url.join("/_desktop/float/hide").unwrap())
                .header(COOKIE, &cookie)
                .send()
                .await
                .unwrap()
                .status(),
            405
        );
        // Invalid JSON / missing bool on collapse returns 400 and dispatches no command
        for bad in ["{not-json", "{}", r#"{"collapsed":"yes"}"#] {
            assert_eq!(
                c.post(b.url.join("/_desktop/float/collapse").unwrap())
                    .header(COOKIE, &cookie)
                    .header(ORIGIN, &origin)
                    .header(CONTENT_TYPE, "application/json")
                    .body(bad)
                    .send()
                    .await
                    .unwrap()
                    .status(),
                400
            );
        }
        // Authenticated same-origin collapse, drag & open-main succeed
        assert_eq!(
            c.post(b.url.join("/_desktop/float/collapse").unwrap())
                .header(COOKIE, &cookie)
                .header(ORIGIN, &origin)
                .header(CONTENT_TYPE, "application/json")
                .body(r#"{"collapsed":true}"#)
                .send()
                .await
                .unwrap()
                .status(),
            204
        );
        assert_eq!(
            c.post(b.url.join("/_desktop/float/drag").unwrap())
                .header(COOKIE, &cookie)
                .header(ORIGIN, &origin)
                .send()
                .await
                .unwrap()
                .status(),
            204
        );
        assert_eq!(
            c.post(b.url.join("/_desktop/float/open-main").unwrap())
                .header(COOKIE, &cookie)
                .header(ORIGIN, &origin)
                .send()
                .await
                .unwrap()
                .status(),
            204
        );
        assert_eq!(
            *events.lock().unwrap(),
            vec![
                FloatCommand::Collapse(true),
                FloatCommand::Drag,
                FloatCommand::OpenMain,
            ]
        );
    }
}
