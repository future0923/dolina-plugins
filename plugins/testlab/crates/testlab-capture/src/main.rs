// A short-lived, explicit proxy for one authorised test device. PAC sends
// everything outside the exact test host list directly to its destination.
use http_body_util::{BodyExt, Full, combinators::BoxBody};
use hyper::body::Body as _;
use hyper::{
    Request, Response,
    body::{Bytes, Incoming},
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use rcgen::{
    BasicConstraints, CertificateParams, DnType, ExtendedKeyUsagePurpose, IsCa, Issuer, KeyPair,
    KeyUsagePurpose,
};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    convert::Infallible,
    net::{Ipv4Addr, SocketAddr},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{
    net::{TcpListener, TcpStream},
    time::timeout,
};
use tokio_rustls::{
    TlsAcceptor, TlsConnector,
    rustls::{
        ClientConfig, RootCertStore, ServerConfig,
        pki_types::{PrivatePkcs8KeyDer, ServerName},
    },
};

type Error = Box<dyn std::error::Error + Send + Sync>;
type Body = BoxBody<Bytes, hyper::Error>;
type Reply = Response<Body>;
const CHECK: &str = "check.testlab.test";
const PORT: u16 = 8879;
#[derive(Deserialize)]
struct Options {
    bind: Ipv4Addr,
    peer: Ipv4Addr,
    hosts: Vec<String>,
}
struct State {
    opt: Options,
    ca: Bytes,
    accept: TlsAcceptor,
    connect: TlsConnector,
    epoch: AtomicU64,
    tunnels: tokio::sync::Semaphore,
    #[cfg(test)]
    origin: Option<SocketAddr>,
    #[cfg(test)]
    captured: std::sync::Mutex<Vec<Value>>,
}
fn valid_host(s: &str) -> bool {
    s.len() <= 253
        && s.contains('.')
        && s != CHECK
        && s.parse::<Ipv4Addr>().is_err()
        && s.split('.').all(|x| {
            !x.is_empty()
                && x.len() <= 63
                && !x.starts_with('-')
                && !x.ends_with('-')
                && x.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}
fn certificates(hosts: Vec<String>) -> Result<(Bytes, TlsAcceptor), Error> {
    // Sign a single short-lived SAN certificate and immediately discard
    // the issuer key. Never persist a private key or mint on client demand.
    let mut root = CertificateParams::new(vec![])?;
    let now = time::OffsetDateTime::now_utc();
    root.not_before = now - time::Duration::minutes(10);
    root.not_after = now + time::Duration::hours(24);
    root.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
    root.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
    root.distinguished_name
        .push(DnType::CommonName, "Test Lab temporary test CA");
    let issuer = KeyPair::generate()?;
    let public = root.self_signed(&issuer)?;
    let mut leaf = CertificateParams::new(hosts)?;
    leaf.not_before = root.not_before;
    leaf.not_after = root.not_after;
    leaf.distinguished_name.push(DnType::CommonName, "Test Lab");
    leaf.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    leaf.key_usages = vec![KeyUsagePurpose::DigitalSignature];
    leaf.use_authority_key_identifier_extension = true;
    let key = KeyPair::generate()?;
    let cert = leaf.signed_by(&key, &Issuer::new(root, issuer))?;
    let mut server = ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(
            vec![cert.der().clone()],
            PrivatePkcs8KeyDer::from(key.serialize_der()).into(),
        )?;
    server.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok((
        Bytes::copy_from_slice(public.der()),
        TlsAcceptor::from(Arc::new(server)),
    ))
}
fn reply(status: u16, kind: &str, body: impl Into<Bytes>) -> Reply {
    Response::builder()
        .status(status)
        .header("content-type", kind)
        .header("cache-control", "no-store")
        .body(Full::new(body.into()).map_err(|e| match e {}).boxed())
        .unwrap()
}
fn failure(status: u16) -> Reply {
    reply(status, "text/plain", "Test Lab proxy")
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn route(path: &str) -> String {
    path.split('/')
        .take(12)
        .map(|x| {
            // Path segments may be names, email addresses, tokens or identifiers.
            // Keep only known structural words, never guess from the character set.
            if matches!(
                x,
                "" | "api"
                    | "v1"
                    | "v2"
                    | "v3"
                    | "v4"
                    | "v5"
                    | "list"
                    | "detail"
                    | "details"
                    | "search"
                    | "get"
                    | "create"
                    | "update"
                    | "delete"
                    | "save"
                    | "remove"
                    | "add"
                    | "edit"
                    | "query"
                    | "items"
                    | "item"
                    | "user"
                    | "users"
                    | "profile"
                    | "login"
                    | "logout"
                    | "session"
                    | "status"
                    | "info"
                    | "health"
                    | "graphql"
                    | "config"
                    | "data"
                    | "public"
                    | "mobile"
                    | "app"
            ) {
                x
            } else {
                ":id"
            }
        })
        .collect::<Vec<_>>()
        .join("/")
}
// Only bounded numeric and boolean fields can leave the relay. Never
// serialize headers, free text, query strings or raw request bodies.
fn fields(data: &[u8]) -> Value {
    let mut safe = json!({});
    if let Ok(Value::Object(map)) = serde_json::from_slice(data) {
        for k in [
            "code", "status", "success", "count", "total", "page", "pageSize", "limit", "offset",
            "ok",
        ] {
            if let Some(v) = map.get(k)
                && (v.is_boolean()
                    || v.as_i64()
                        .is_some_and(|x| (-1_000_000..=1_000_000).contains(&x)))
            {
                safe[k] = v.clone();
            }
        }
    }
    safe
}
fn strip(headers: &mut hyper::HeaderMap) {
    let remove: Vec<_> = headers
        .get_all("connection")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|x| x.split(','))
        .map(|x| x.trim().to_owned())
        .collect();
    for key in remove {
        headers.remove(&key);
    }
    for k in [
        "connection",
        "proxy-connection",
        "proxy-authorization",
        "proxy-authenticate",
        "keep-alive",
        "transfer-encoding",
        "upgrade",
        "te",
        "trailer",
    ] {
        headers.remove(k);
    }
}
async fn upstream(_state: &State, host: &str, port: u16) -> Result<TcpStream, Error> {
    #[cfg(test)]
    if let Some(addr) = _state.origin {
        return Ok(TcpStream::connect(addr).await?);
    }
    let addr = tokio::net::lookup_host((host, port))
        .await?
        .find(|addr| {
            let SocketAddr::V4(addr) = addr else {
                return false;
            };
            let ip = addr.ip();
            !(ip.is_loopback()
                || ip.is_link_local()
                || ip.is_unspecified()
                || ip.is_multicast()
                || ip.is_broadcast())
        })
        .ok_or("no eligible address")?;
    Ok(TcpStream::connect(addr).await?)
}
async fn forward(
    state: Arc<State>,
    host: String,
    secure: bool,
    mut req: Request<Incoming>,
) -> Result<Reply, Error> {
    let start = Instant::now();
    let at = now();
    let epoch = state.epoch.load(Ordering::Acquire);
    let method = req.method().clone();
    if !matches!(
        method.as_str(),
        "GET" | "POST" | "HEAD" | "PATCH" | "DELETE" | "OPTIONS" | "PUT"
    ) {
        return Ok(failure(405));
    }
    let path = route(req.uri().path());
    let port = if secure { 443 } else { 80 };
    let tcp = upstream(&state, &host, port).await?;
    trait Socket: tokio::io::AsyncRead + tokio::io::AsyncWrite + Send + Unpin {}
    impl<T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Send + Unpin> Socket for T {}
    let io: Box<dyn Socket> = if secure {
        Box::new(
            state
                .connect
                .connect(ServerName::try_from(host.clone())?, tcp)
                .await?,
        )
    } else {
        Box::new(tcp)
    };
    let (mut send, conn) =
        hyper::client::conn::http1::handshake::<_, Body>(TokioIo::new(io)).await?;
    tokio::spawn(async move {
        let _ = conn.await;
    });
    *req.uri_mut() = req
        .uri()
        .path_and_query()
        .map(|v| v.as_str())
        .unwrap_or("/")
        .parse()?;
    strip(req.headers_mut());
    req.headers_mut().insert("host", host.parse()?);
    req.headers_mut().insert("connection", "close".parse()?);
    req.headers_mut().remove("accept-encoding");
    let request = Arc::new(std::sync::Mutex::new(Vec::new()));
    let buf = request.clone();
    let req = req.map(|b| {
        b.map_frame(move |frame| {
            if epoch != 0
                && let Some(chunk) = frame.data_ref()
            {
                let mut b = buf.lock().unwrap();
                if b.len() + chunk.len() <= 16384 {
                    b.extend_from_slice(chunk)
                } else {
                    b.resize(16385, 0)
                }
            }
            frame
        })
        .boxed()
    });
    let mut res = send.send_request(req).await?;
    strip(res.headers_mut());
    let trace = res
        .headers()
        .get("x-trace-id")
        .and_then(|v| v.to_str().ok())
        .filter(|v| {
            matches!(v.len(), 16 | 32 | 36)
                && v.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-')
                && v.bytes().any(|b| b.is_ascii_alphabetic())
        });
    let mut event = json!({"event":"http","scheme":if secure {"https"} else {"http"},"epoch":epoch,"at":at,"host":host,"method":method.as_str(),"path":path,"status":res.status().as_u16(),
        "traceId":trace,"request":fields(&request.lock().unwrap())});
    let mut bytes = Vec::new();
    let mut sent = false;
    let empty = res.body().is_end_stream();
    let mut emit = move |bytes: &[u8]| {
        if !sent && epoch != 0 && state.epoch.load(Ordering::Acquire) == epoch {
            event["durationMs"] = json!(start.elapsed().as_millis());
            event["response"] = fields(bytes);
            #[cfg(test)]
            state.captured.lock().unwrap().push(event.clone());
            println!("{event}");
            sent = true;
        }
    };
    if empty {
        emit(&[])
    }
    Ok(res.map(|mut body| {
        let inner = http_body_util::StreamBody::new(futures_util::stream::poll_fn(move |cx| {
            use std::pin::Pin;
            let f = Pin::new(&mut body).poll_frame(cx);
            if let std::task::Poll::Ready(v) = &f {
                if epoch != 0
                    && let Some(Ok(frame)) = v
                    && let Some(chunk) = frame.data_ref()
                {
                    if bytes.len() + chunk.len() <= 16384 {
                        bytes.extend_from_slice(chunk)
                    } else {
                        bytes.resize(16385, 0)
                    }
                }
                if v.is_none() || body.is_end_stream() {
                    emit(&bytes)
                }
            }
            f
        }));
        inner.boxed()
    }))
}
async fn handle(state: Arc<State>, mut req: Request<Incoming>) -> Result<Reply, Infallible> {
    let authority = req.uri().authority().cloned();
    if authority.is_none() {
        if req.method() != "GET" {
            return Ok(failure(405));
        }
        return Ok(match req.uri().path() {
            "/ca.cer" => reply(200, "application/pkix-cert", state.ca.clone()),
            "/proxy.pac" => {
                let mut hosts = state.opt.hosts.clone();
                hosts.push(CHECK.to_owned());
                let list = serde_json::to_string(&hosts).unwrap();
                reply(
                    200,
                    "application/x-ns-proxy-autoconfig",
                    format!(
                        "function FindProxyForURL(url,host){{return {list}.indexOf(host.toLowerCase())>=0?'PROXY {}:{PORT}; DIRECT':'DIRECT';}}",
                        state.opt.bind
                    ),
                )
            }
            _ => failure(404),
        });
    }
    let auth = authority.unwrap();
    let host = auth.host().to_ascii_lowercase();
    if auth.as_str().contains('@') || (host != CHECK && !state.opt.hosts.contains(&host)) {
        return Ok(failure(403));
    }
    if req.method() == "CONNECT" {
        if auth.port_u16() != Some(443) {
            return Ok(failure(403));
        }
        let upgrade = hyper::upgrade::on(&mut req);
        tokio::spawn(async move {
            let Ok(_permit) = state.tunnels.try_acquire() else {
                return;
            };
            let Ok(io) = upgrade.await else { return };
            // Outside a selected run, leave TLS end-to-end. The local check
            // endpoint is always available for initial certificate validation.
            let epoch = state.epoch.load(Ordering::Acquire);
            if host != CHECK && epoch == 0 {
                let _ = timeout(Duration::from_secs(120), async {
                    let mut stream = upstream(&state, &host, 443).await?;
                    tokio::io::copy_bidirectional(&mut TokioIo::new(io), &mut stream).await?;
                    Ok::<_, Error>(())
                })
                .await;
                return;
            }
            let handshake = timeout(
                Duration::from_secs(12),
                state.accept.accept(TokioIo::new(io)),
            )
            .await;
            let tls = match handshake {
                Ok(Ok(stream)) => stream,
                result => {
                    use tokio_rustls::rustls::{AlertDescription as Alert, Error as TlsError};
                    let reason = match result {
                        Err(_) => "timeout",
                        Ok(Err(e)) => {
                            match e.get_ref().and_then(|e| e.downcast_ref::<TlsError>()) {
                                Some(TlsError::AlertReceived(Alert::UnknownCA)) => "unknown_ca",
                                Some(TlsError::AlertReceived(Alert::CertificateExpired)) => {
                                    "expired"
                                }
                                Some(TlsError::AlertReceived(
                                    Alert::CertificateUnknown | Alert::BadCertificate,
                                )) => "certificate_rejected",
                                _ => "handshake",
                            }
                        }
                        Ok(Ok(_)) => unreachable!(),
                    };
                    println!(
                        "{}",
                        json!({"event":"tls_error","epoch":epoch,"reason":reason,"check":host == CHECK})
                    );
                    return;
                }
            };
            let session = state.clone();
            let svc = service_fn(move |r: Request<Incoming>| {
                let s = session.clone();
                let h = host.clone();
                async move {
                    let ok = r
                        .headers()
                        .get("host")
                        .and_then(|v| v.to_str().ok())
                        .is_some_and(|x| {
                            x.eq_ignore_ascii_case(&h)
                                || x.eq_ignore_ascii_case(&format!("{h}:443"))
                        });
                    let result = if !ok || r.uri().authority().is_some() {
                        failure(403)
                    } else if h == CHECK {
                        println!("{}", json!({"event":"connected"}));
                        reply(200, "text/plain; charset=utf-8", "Test Lab · 代理已连接")
                    } else {
                        if epoch != s.epoch.load(Ordering::Acquire) {
                            return Ok(failure(503));
                        }
                        let mut res = relay(s, h, true, r).await;
                        res.headers_mut()
                            .insert("connection", "close".parse().unwrap());
                        res
                    };
                    Ok::<_, Infallible>(result)
                }
            });
            let _ = timeout(
                Duration::from_secs(120),
                hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(tls), svc),
            )
            .await;
        });
        return Ok(Response::new(
            Full::new(Bytes::new()).map_err(|e| match e {}).boxed(),
        ));
    }
    if host == CHECK
        || req.uri().scheme_str() != Some("http")
        || auth.port_u16().unwrap_or(80) != 80
    {
        return Ok(failure(403));
    }
    Ok(relay(state, host, false, req).await)
}
async fn relay(s: Arc<State>, host: String, secure: bool, r: Request<Incoming>) -> Reply {
    let epoch = s.epoch.load(Ordering::Acquire);
    let at = now();
    let path = route(r.uri().path());
    let method = r.method().to_string();
    let result = timeout(
        Duration::from_secs(45),
        forward(s.clone(), host.clone(), secure, r),
    )
    .await;
    if let Ok(Ok(response)) = result {
        return response;
    }
    if epoch != 0 && epoch == s.epoch.load(Ordering::Acquire) {
        println!(
            "{}",
            json!({"event":"http","scheme":if secure {"https"} else {"http"},"epoch":epoch,"at":at,"durationMs":now().saturating_sub(at),"method":method,"path":path,"host":host,"status":0,"failed":true})
        );
    }
    failure(502)
}
#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Error> {
    let mut lines = std::io::stdin().lines();
    let opt: Options = serde_json::from_str(&lines.next().ok_or("missing options")??)?;
    if opt.hosts.is_empty()
        || opt.hosts.len() > 16
        || !opt.hosts.iter().all(|s| valid_host(s))
        || ![opt.bind, opt.peer]
            .iter()
            .all(|ip| ip.is_loopback() || ip.is_private())
    {
        return Err("invalid scope".into());
    }
    let mut domains = opt.hosts.clone();
    domains.push(CHECK.into());
    let (ca, accept) = certificates(domains)?;
    let mut roots = RootCertStore::empty();
    roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
    let connect = Arc::new(
        ClientConfig::builder()
            .with_root_certificates(roots)
            .with_no_client_auth(),
    )
    .into();
    let listener = TcpListener::bind((opt.bind, PORT)).await?;
    let state = Arc::new(State {
        opt,
        ca,
        accept,
        connect,
        epoch: AtomicU64::new(0),
        tunnels: tokio::sync::Semaphore::new(48),
        #[cfg(test)]
        origin: None,
        #[cfg(test)]
        captured: Default::default(),
    });
    let control = state.clone();
    drop(lines);
    std::thread::spawn(move || {
        for line in std::io::stdin().lines().map_while(Result::ok) {
            let Ok(epoch) = line.parse::<u64>() else {
                break;
            };
            control.epoch.store(epoch, Ordering::Release);
        }
        std::process::exit(0)
    });
    println!(
        "{}",
        json!({"event":"ready","fingerprint":format!("{:x}",Sha256::digest(&state.ca))})
    );
    let limit = Arc::new(tokio::sync::Semaphore::new(48));
    loop {
        let (io, addr) = listener.accept().await?;
        if addr.ip() != state.opt.peer {
            continue;
        }
        let Ok(permit) = limit.clone().try_acquire_owned() else {
            continue;
        };
        let s = state.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let service = service_fn(move |req| handle(s.clone(), req));
            let _ = timeout(
                Duration::from_secs(120),
                hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(io), service)
                    .with_upgrades(),
            )
            .await;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn custom_resource_segments_are_redacted() {
        assert_eq!(route("/api/v1/customResource/42/detail"), "/api/v1/:id/:id/detail");
    }

    #[tokio::test]
    async fn real_http_and_tls_origin_preserve_wire_data_but_bound_evidence() {
        for secure in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let host = "api.demo.test";
            let (ca, accept) = certificates(vec![host.into()]).unwrap();
            let mut roots = RootCertStore::empty();
            roots.add(ca.to_vec().into()).unwrap();
            let connect = Arc::new(
                ClientConfig::builder()
                    .with_root_certificates(roots)
                    .with_no_client_auth(),
            )
            .into();
            let state = Arc::new(State {
                opt: Options {
                    bind: Ipv4Addr::LOCALHOST,
                    peer: Ipv4Addr::LOCALHOST,
                    hosts: vec![host.into()],
                },
                ca,
                accept: accept.clone(),
                connect,
                epoch: AtomicU64::new(7),
                origin: Some(listener.local_addr().unwrap()),
                tunnels: tokio::sync::Semaphore::new(2),
                captured: Default::default(),
            });
            let origin = tokio::spawn(async move {
                let (socket, _) = listener.accept().await.unwrap();
                let handle = service_fn(|r: Request<Incoming>| async move {
                    assert_eq!(r.uri(), "/api/items/Alice?secret=abc");
                    assert_eq!(r.headers()["authorization"], "secret");
                    assert!(!r.headers().contains_key("proxy-authorization"));
                    assert_eq!(
                        r.into_body().collect().await.unwrap().to_bytes(),
                        r#"{"page":1,"token":"private"}"#
                    );
                    Ok::<_, Infallible>(reply(
                        200,
                        "application/json",
                        r#"{"success":true,"address":"private","count":4}"#,
                    ))
                });
                let server = hyper::server::conn::http1::Builder::new();
                if secure {
                    server
                        .serve_connection(
                            TokioIo::new(accept.accept(socket).await.unwrap()),
                            handle,
                        )
                        .await
                        .unwrap();
                } else {
                    server
                        .serve_connection(TokioIo::new(socket), handle)
                        .await
                        .unwrap();
                }
            });
            let (mut device, proxy) = tokio::io::duplex(8192);
            let s = state.clone();
            let service = service_fn(move |req| {
                let s = s.clone();
                async move { Ok::<_, Infallible>(relay(s, host.into(), secure, req).await) }
            });
            let relay = tokio::spawn(async move {
                hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(proxy), service)
                    .await
                    .unwrap();
            });
            let body = r#"{"page":1,"token":"private"}"#;
            device.write_all(format!("POST /api/items/Alice?secret=abc HTTP/1.1\r\nHost: {host}\r\nAuthorization: secret\r\nProxy-Authorization: secret\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
            let mut buf = String::new();
            timeout(Duration::from_secs(5), device.read_to_string(&mut buf))
                .await
                .unwrap()
                .unwrap();
            assert!(buf.contains("private"), "{buf}");
            origin.await.unwrap();
            relay.await.unwrap();
            let rows = state.captured.lock().unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0]["scheme"], if secure { "https" } else { "http" });
            assert_eq!(rows[0]["request"], json!({"page":1}));
            assert_eq!(rows[0]["response"], json!({"success":true,"count":4}));
            assert_eq!(rows[0]["path"], "/api/items/:id");
            for value in ["private", "Alice", "secret", "authorization", "token"] {
                assert!(!rows[0].to_string().contains(value));
            }
        }
    }
}
