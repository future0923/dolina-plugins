//! One session per host-owned connection revision. The host serializes access
//! and lends us the transport (including the secret) for one operation only.
use crate::Client;
use cookie::{Cookie, time::OffsetDateTime};
use md5::{Digest, Md5};
use dolina_plugin_sdk::tasks::{Error, Request, Response, Transport};
use regex::Regex;
use serde_json::Value;
use std::{
    sync::LazyLock,
    time::{Duration, Instant},
};
use zeroize::Zeroizing;

const CACHE: Duration = Duration::from_secs(300);
const READ: Duration = Duration::from_secs(4);
const JSON_LIMIT: usize = 4 * 1024 * 1024;
const IMAGE_LIMIT: usize = 2 * 1024 * 1024;
type Result<T> = std::result::Result<T, Error>;

#[derive(Default)]
pub(crate) struct Session {
    current: Option<Login>,
}

// No Debug, Clone or serialization for session state.
struct Login {
    base: String,
    account: String,
    name: String,
    cookie: Zeroizing<String>,
    expires: Instant,
}

struct Access<'a> {
    http: &'a mut dyn Transport,
    login: &'a mut Login,
    expired: bool,
    submitted: bool,
}

impl Session {
    pub fn remaining(&self) -> Option<Duration> {
        self.current
            .as_ref()
            .map(|s| s.expires.saturating_duration_since(Instant::now()))
    }

    pub fn dispatch(
        &mut self,
        http: &mut dyn Transport,
        method: &str,
        task: &Value,
    ) -> Result<Value> {
        let base = site_path(http.base_path());
        let can_retry = match method {
            "tasks.list" | "tasks.get" | "tasks.lookup" | "tasks.image" => true,
            "tasks.write" => {
                // Reject a stale or mismatched target before even the login POST.
                let id = task["id"]
                    .as_str()
                    .filter(|s| crate::domain::valid_id(s))
                    .ok_or(Error::Invalid)?;
                if !http.allow_write() || task["kind"] != "bug" || http.write_id() != id {
                    return Err(Error::Denied);
                }
                false
            }
            _ => return Err(Error::Invalid),
        };
        for attempt in 0..=1 {
            if self.current.as_ref().is_none_or(|s| {
                s.expires <= Instant::now()
                    || s.account != http.account()
                    || (s.base != base && !(base == "/" && s.base == "/zentao/"))
            }) {
                self.current = None;
                self.current = Some(login(http, &base).map_err(|e| match e {
                    Error::Expired => Error::Login,
                    other => other,
                })?);
            }
            let mut client = Access {
                http,
                login: self.current.as_mut().ok_or(Error::Login)?,
                expired: false,
                submitted: false,
            };
            let result = crate::domain::dispatch(&mut client, method, task);
            let submitted = client.submitted;
            if client.expired || matches!(result, Err(Error::Expired | Error::Revoked)) {
                self.current = None;
            }
            match result {
                Err(Error::Expired) if submitted => return Err(Error::Unknown),
                Err(Error::Expired) if can_retry && attempt == 0 => continue,
                Err(Error::Expired) => return Err(Error::Login),
                other => return other,
            }
        }
        Err(Error::Login)
    }
}

// Users often paste a login page. Only strip the final segment, never a
// deployment directory that contains the word "login".
pub(crate) fn site_path(path: &str) -> String {
    static LOGIN: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)/user-login(?:-[^/]+)?\.(html|json)$").unwrap());
    format!("{}/", LOGIN.replace(path.trim_end_matches('/'), ""))
}

fn valid_id(s: &str) -> bool {
    (10..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b',' | b'-'))
}

impl Login {
    fn rotate(&mut self, headers: &[String]) -> Result<()> {
        for header in headers {
            let Ok(cookie) = Cookie::parse(header.as_str()) else {
                continue;
            };
            if cookie.name() != self.name {
                continue;
            }
            if !valid_id(cookie.value())
                || cookie.path().is_some_and(|path| {
                    path.starts_with('/')
                        && !self
                            .base
                            .starts_with(&format!("{}/", path.trim_end_matches('/')))
                })
            {
                return Err(Error::Expired);
            }
            // A rotation can shorten the initial lifetime but can never extend it.
            if let Some(ttl) = cookie.max_age().or_else(|| {
                cookie
                    .expires_datetime()
                    .map(|end| end - OffsetDateTime::now_utc())
            }) {
                let ttl = Duration::try_from(ttl).unwrap_or_default().min(CACHE);
                self.expires = self.expires.min(Instant::now() + ttl);
                if ttl.is_zero() {
                    return Err(Error::Expired);
                }
            }
            self.cookie = Zeroizing::new(format!("{}={}", self.name, cookie.value()));
        }
        Ok(())
    }

    fn open(http: &mut dyn Transport, base: &str) -> Result<Self> {
        let started = Instant::now();
        let response = http.send(Request {
            path: &format!("{base}api-getsessionid.json"),
            cookie: None,
            form: None,
            referer: None,
            timeout: Duration::from_millis(2500),
            limit: JSON_LIMIT,
            image: false,
        })?;
        let body = json(&response, true)?;
        let name = body["sessionName"].as_str().ok_or(Error::Service)?;
        let id = body["sessionID"].as_str().ok_or(Error::Service)?;
        if !matches!(name.as_bytes().first(), Some(b'a'..=b'z' | b'A'..=b'Z'))
            || name.len() > 64
            || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
            || !valid_id(id)
        {
            return Err(Error::Service);
        }
        let mut state = Self {
            base: base.into(),
            account: http.account().into(),
            name: name.into(),
            cookie: Zeroizing::new(format!("{name}={id}")),
            expires: started + CACHE,
        };
        state.rotate(&response.cookies)?;
        Ok(state)
    }

    fn authenticate(&mut self, http: &mut dyn Transport) -> Result<()> {
        let deadline = Instant::now() + READ;
        let response = http.send(Request {
            path: &format!("{}user-refreshRandom.html", self.base),
            cookie: Some(&self.cookie),
            form: None,
            referer: None,
            timeout: READ,
            limit: 24,
            image: false,
        })?;
        check(&response, 24)?;
        self.rotate(&response.cookies)?;
        let challenge = std::str::from_utf8(&response.body)
            .map_err(|_| Error::Service)?
            .trim();
        if !(1..=20).contains(&challenge.len()) || !challenge.bytes().all(|b| b.is_ascii_digit()) {
            return Err(Error::Service);
        }
        // This digest is the legacy site's challenge protocol. Preserve all
        // password bytes, including leading and trailing whitespace.
        let first = Zeroizing::new(format!("{:x}", Md5::digest(http.secret().as_bytes())));
        let proof = Md5::new()
            .chain_update(first.as_bytes())
            .chain_update(challenge)
            .finalize();
        let form = Zeroizing::new(vec![
            ("account".to_owned(), self.account.clone()),
            ("password".into(), format!("{proof:x}")),
            ("verifyRand".into(), challenge.into()),
            ("referer".into(), self.base.clone()),
            ("keepLogin".into(), "0".into()),
            ("captcha".into(), String::new()),
        ]);
        let path = format!("{}user-login.html", self.base);
        let response = http.send(Request {
            path: &path,
            cookie: Some(&self.cookie),
            form: Some(&form),
            referer: Some(&path),
            timeout: deadline
                .checked_duration_since(Instant::now())
                .ok_or(Error::Network)?,
            limit: JSON_LIMIT,
            image: false,
        })?;
        if json(&response, false)?["result"] != "success" {
            return Err(Error::Login);
        }
        self.rotate(&response.cookies)?;
        if self.expires <= Instant::now() {
            return Err(Error::Login);
        }
        Ok(())
    }
}

fn login(http: &mut dyn Transport, base: &str) -> Result<Login> {
    // Discovery may try the conventional subdirectory. Never repeat the
    // challenge POST or try other paths after a permissions failure.
    let mut state = match Login::open(http, base) {
        Err(Error::Missing | Error::Service | Error::Network) if base == "/" => {
            Login::open(http, "/zentao/")?
        }
        other => other?,
    };
    state.authenticate(http)?;
    Ok(state)
}

fn login_location(path: &str) -> bool {
    static REDIRECT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)user-login[.?-]").unwrap());
    REDIRECT.is_match(path)
}

fn check(response: &Response, limit: usize) -> Result<()> {
    match response.status {
        401 => Err(Error::Expired),
        403 => Err(Error::Denied),
        404 | 410 => Err(Error::Missing),
        500..=599 => Err(Error::Network),
        300..=399 if login_location(&response.location) => Err(Error::Expired),
        200..=299 if (1..=limit).contains(&response.body.len()) => Ok(()),
        _ => Err(Error::Service),
    }
}

fn json(response: &Response, unwrap: bool) -> Result<Value> {
    check(response, JSON_LIMIT)?;
    let mut value: Value = serde_json::from_slice(&response.body).map_err(|_| {
        static LOGIN: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"(?i)<form\b[^>]*user-login").unwrap());
        let prefix = &response.body[..response.body.len().min(8192)];
        if LOGIN.is_match(&String::from_utf8_lossy(prefix)) {
            Error::Expired
        } else {
            Error::Service
        }
    })?;
    let redirected = |v: &Value| v["locate"].as_str().is_some_and(login_location);
    if redirected(&value) {
        return Err(Error::Expired);
    }
    if !value.is_object()
        || !value["error"].is_null() && value["error"] != false
        || matches!(value["status"].as_str(), Some("fail" | "failed"))
    {
        return Err(Error::Service);
    }
    if !unwrap {
        return Ok(value);
    }
    let data = match value.get("data") {
        Some(Value::String(s)) => serde_json::from_str(s).map_err(|_| Error::Service)?,
        Some(Value::Null) | None => value,
        Some(_) => value["data"].take(),
    };
    if redirected(&data) {
        return Err(Error::Expired);
    }
    if !data.is_object() || data["locate"].as_str().is_some_and(|s| !s.is_empty()) {
        return Err(Error::Service);
    }
    Ok(data)
}

impl Access<'_> {
    fn send(
        &mut self,
        path: &str,
        form: Option<&[(String, String)]>,
        image: bool,
    ) -> Result<Response> {
        if self.expired || self.login.expires <= Instant::now() {
            return Err(Error::Expired);
        }
        let (timeout, limit) = match (form, image) {
            (Some(_), _) => (Duration::from_secs(8), JSON_LIMIT),
            (_, true) => (Duration::from_secs(3), IMAGE_LIMIT),
            _ => (READ, JSON_LIMIT),
        };
        let base = &self.login.base;
        let referer = format!("{base}user-login.html");
        let response = self.http.send(Request {
            path: &format!("{base}{path}"),
            cookie: Some(&self.login.cookie),
            form,
            referer: form.map(|_| referer.as_str()),
            timeout,
            limit,
            image,
        })?;
        check(&response, limit)?;
        self.login.rotate(&response.cookies)?;
        Ok(response)
    }

    fn track<T>(&mut self, result: Result<T>) -> Result<T> {
        self.expired |= matches!(result, Err(Error::Expired | Error::Revoked));
        result
    }
}

impl Client for Access<'_> {
    fn account(&self) -> &str {
        &self.login.account
    }
    fn base_path(&self) -> &str {
        &self.login.base
    }
    fn allow_write(&self) -> bool {
        self.http.allow_write()
    }
    fn write_id(&self) -> &str {
        self.http.write_id()
    }
    fn get(&mut self, path: &str) -> Result<Value> {
        let result = self.send(path, None, false).and_then(|r| json(&r, true));
        self.track(result)
    }

    fn submit(&mut self, path: &str, form: &[(String, String)]) -> Result<Value> {
        if !self.allow_write() || self.submitted {
            return Err(Error::Denied);
        }
        self.submitted = true;
        let result = self
            .send(path, Some(form), false)
            .and_then(|r| json(&r, false));
        self.track(result)
    }

    fn image(&mut self, path: &str) -> Result<(String, Vec<u8>)> {
        let result = self.send(path, None, true).and_then(|r| {
            let mime = r
                .content_type
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            if !matches!(
                mime.as_str(),
                "image/png" | "image/jpeg" | "image/webp" | "application/octet-stream"
            ) {
                return Err(Error::Service);
            }
            Ok((mime, r.body))
        });
        self.track(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::VecDeque;

    fn reply(status: u16, body: &str) -> Response {
        Response {
            status,
            body: body.into(),
            ..Default::default()
        }
    }

    #[derive(Default)]
    struct Site {
        account: &'static str,
        prefix: &'static str,
        challenge: Option<&'static str>,
        expires: Option<&'static str>,
        reads: VecDeque<Result<Response>>,
        logins: usize,
        writes: usize,
    }

    impl Site {
        fn get(&mut self, s: &mut Session) -> Result<Value> {
            s.dispatch(self, "tasks.get", &json!({"kind":"task","id":"42"}))
        }
    }

    impl Transport for Site {
        fn base_path(&self) -> &str {
            if self.prefix.is_empty() {
                "/"
            } else {
                self.prefix
            }
        }
        fn account(&self) -> &str {
            if self.account.is_empty() {
                "qa"
            } else {
                self.account
            }
        }
        fn secret(&self) -> &str {
            " secret "
        }
        fn allow_write(&self) -> bool {
            true
        }
        fn write_id(&self) -> &str {
            "42"
        }
        fn local(&self) -> bool {
            false
        }
        fn send(&mut self, r: Request<'_>) -> Result<Response> {
            let sid = Some("zentaosid=initial-cookie");
            match r.path {
                "/api-getsessionid.json" => Ok(reply(404, "")),
                "/zentao/api-getsessionid.json" => {
                    assert_eq!(r.timeout, Duration::from_millis(2500));
                    assert!(r.cookie.is_none() && r.form.is_none());
                    Ok(reply(
                        200,
                        r#"{"status":"success","data":{"sessionName":"zentaosid","sessionID":"initial-cookie"}}"#,
                    ))
                }
                "/zentao/user-refreshRandom.html" => {
                    assert_eq!((r.cookie, r.limit, r.timeout), (sid, 24, READ));
                    Ok(reply(200, self.challenge.unwrap_or("12345")))
                }
                "/zentao/user-login.html" => {
                    self.logins += 1;
                    assert_eq!(r.cookie, sid);
                    assert_eq!(r.referer, Some(r.path));
                    assert!(r.timeout <= READ);
                    let form = r
                        .form
                        .unwrap()
                        .iter()
                        .map(|(k, v)| (k.as_str(), v.as_str()))
                        .collect::<std::collections::HashMap<_, _>>();
                    assert_eq!(form["password"], "5f8545373f55b09cdf9e26d75c98cb79");
                    assert_eq!(form["account"], self.account());
                    assert_eq!(form["referer"], "/zentao/");
                    assert_eq!(form["keepLogin"], "0");
                    let mut res = reply(200, r#"{"result":"success"}"#);
                    res.cookies = vec![
                        "other=ignored".into(),
                        format!(
                            "zentaosid=rotated-cookie-{}; Path=/zentao; HttpOnly; {}",
                            self.logins,
                            self.expires.unwrap_or("")
                        ),
                    ];
                    Ok(res)
                }
                path => {
                    assert_eq!(
                        r.cookie.unwrap(),
                        format!("zentaosid=rotated-cookie-{}", self.logins)
                    );
                    if r.form.is_some() {
                        assert_eq!(path, "/zentao/action-comment-bug-42.json");
                        assert_eq!(r.timeout, Duration::from_secs(8));
                        self.writes += 1;
                        return Ok(reply(401, ""));
                    }
                    assert_eq!((r.limit, r.timeout), (JSON_LIMIT, READ));
                    match path {
                        "/zentao/task-view-42.json" => {
                            self.reads.pop_front().unwrap_or_else(|| {
                                Ok(reply(
                                    200,
                                    r#"{"data":"{\"task\":{\"id\":42,\"name\":\"hello\"}}"}"#,
                                ))
                            })
                        }
                        "/zentao/bug-view-42.json" => Ok(reply(
                            200,
                            r#"{"bug":{"id":42,"title":"hello","status":"active","lastEditedDate":"today"}}"#,
                        )),
                        _ => panic!("unexpected path"),
                    }
                }
            }
        }
    }

    #[test]
    fn rotated_cookie_stays_in_one_connection_and_follows_the_shorter_deadline() {
        let mut site = Site {
            expires: Some("Max-Age=90"),
            ..Default::default()
        };
        let mut session = Session::default();
        assert_eq!(
            site.get(&mut session).unwrap()["path"],
            "/zentao/task-view-42.html"
        );
        assert!(session.remaining().unwrap() <= Duration::from_secs(90));
        site.get(&mut session).unwrap();
        assert_eq!(site.logins, 1);
        session.current.as_mut().unwrap().expires = Instant::now();
        site.expires = Some("Max-Age=99999");
        site.get(&mut session).unwrap();
        assert!(session.remaining().unwrap() <= CACHE);
        assert_eq!(site.logins, 2);
        site.account = "second";
        site.get(&mut session).unwrap();
        assert_eq!(site.logins, 3);
        site.get(&mut Session::default()).unwrap();
        assert_eq!(site.logins, 4);
        for expiry in ["Max-Age=0", "Expires=Wed, 21 Oct 2015 07:28:00 GMT"] {
            site.expires = Some(expiry);
            assert_eq!(site.get(&mut Session::default()), Err(Error::Login));
        }
    }

    #[test]
    fn read_reauthenticates_once_for_expiry_but_never_for_permission_errors() {
        let mut site = Site {
            prefix: "/zentao/user-login-return.html/",
            ..Default::default()
        };
        let mut session = Session::default();
        for expired in [
            reply(401, ""),
            Response {
                status: 302,
                location: "/zentao/user-login.html".into(),
                ..Default::default()
            },
            reply(200, r#"<form action="user-login.html">"#),
            reply(200, r#"{"data":{"locate":"user-login.html"}}"#),
        ] {
            site.reads.push_back(Ok(expired));
            site.get(&mut session).unwrap();
        }
        assert_eq!(site.logins, 5);
        for (status, err) in [
            (403, Error::Denied),
            (404, Error::Missing),
            (503, Error::Network),
        ] {
            site.reads.push_back(Ok(reply(status, "")));
            assert_eq!(site.get(&mut session), Err(err));
        }
        assert_eq!(site.logins, 5);
        site.reads.extend([Ok(reply(401, "")), Ok(reply(401, ""))]);
        assert_eq!(site.get(&mut session), Err(Error::Login));
        assert_eq!(site.logins, 6);
        assert_eq!(session.remaining(), None);
    }

    #[test]
    fn invalid_method_and_wrong_write_target_are_rejected_before_login() {
        let mut site = Site::default();
        let mut session = Session::default();
        for task in [
            json!({"id":"43","kind":"bug"}),
            json!({"id":"42","kind":"story"}),
        ] {
            assert_eq!(
                session.dispatch(&mut site, "tasks.write", &task),
                Err(Error::Denied)
            );
        }
        assert_eq!(
            session.dispatch(&mut site, "tasks.invalid", &Value::Null),
            Err(Error::Invalid)
        );
        assert_eq!((site.logins, site.writes), (0, 0));
    }

    #[test]
    fn expired_write_is_never_replayed_and_revocation_drops_the_next_cookie() {
        let mut site = Site::default();
        let mut session = Session::default();
        let task = json!({"id":"42","kind":"bug","operation":"comment","status":"激活","updated":"today","note":"checked"});
        assert_eq!(
            session.dispatch(&mut site, "tasks.write", &task),
            Err(Error::Unknown)
        );
        assert_eq!((site.logins, site.writes), (1, 1));
        assert_eq!(session.remaining(), None);
        site.reads.push_back(Err(Error::Revoked));
        assert_eq!(site.get(&mut session), Err(Error::Revoked));
        assert_eq!((site.logins, site.writes), (2, 1));
        assert_eq!(session.remaining(), None);
    }

    #[test]
    fn malformed_challenge_cannot_submit_login_and_data_is_bounded() {
        let mut site = Site::default();
        for challenge in [
            "",
            "12345x",
            "123456789012345678901",
            "             12345             ",
        ] {
            site.challenge = Some(challenge);
            assert_eq!(site.get(&mut Session::default()), Err(Error::Service));
        }
        assert_eq!(site.logins, 0);
        assert_eq!(
            json(&reply(200, &" ".repeat(JSON_LIMIT + 1)), true),
            Err(Error::Service)
        );
        assert_eq!(site_path("/tenant/user-login.html/"), "/tenant/");
        assert_eq!(site_path("/tenant/user-login/"), "/tenant/user-login/");
        assert_eq!(site_path("/tenant/user-login.json/"), "/tenant/");
    }
}
