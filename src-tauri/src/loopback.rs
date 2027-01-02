//! Unified loopback HTTP callback server for OAuth PKCE sign-in flows.
//!
//! Used by Google (`google_oauth`), Claude (`claude`), and ChatGPT (`chatgpt::oauth`).
//! Binds to the local loopback interface (`127.0.0.1`, plus `[::1]` when dual-stack
//! `localhost` redirects are used), validates the `Host` header against DNS rebinding,
//! matches the exact callback path and single `state` parameter, and replies with a
//! hardened no-store HTML page.

use reqwest::Url;
use std::time::Duration;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};

#[cfg(desktop)]
pub(crate) const CALLBACK_PATH: &str = "/oauth2/callback";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LoopbackHostStyle {
    /// Redirect URI uses `http://127.0.0.1:<port><path>`.
    Ipv4Only,
    /// Redirect URI uses `http://localhost:<port><path>` and listens on both `127.0.0.1` and `[::1]`.
    LocalhostDualStack,
}

pub(crate) struct LoopbackServer {
    v4: TcpListener,
    v6: Option<TcpListener>,
    redirect: Url,
    callback_path: String,
    host_style: LoopbackHostStyle,
}

impl LoopbackServer {
    pub(crate) async fn bind(
        callback_path: &str,
        host_style: LoopbackHostStyle,
        failed_err: &'static str,
    ) -> Result<Self, &'static str> {
        let v4 = TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(|_| failed_err)?;
        let port = v4.local_addr().map_err(|_| failed_err)?.port();
        let (v6, host) = match host_style {
            LoopbackHostStyle::Ipv4Only => (None, "127.0.0.1"),
            LoopbackHostStyle::LocalhostDualStack => {
                (TcpListener::bind(("::1", port)).await.ok(), "localhost")
            }
        };
        let redirect =
            Url::parse(&format!("http://{host}:{port}{callback_path}")).map_err(|_| failed_err)?;
        Ok(Self {
            v4,
            v6,
            redirect,
            callback_path: callback_path.to_owned(),
            host_style,
        })
    }

    pub(crate) fn redirect_url(&self) -> &Url {
        &self.redirect
    }

    async fn accept(&self) -> std::io::Result<TcpStream> {
        if let Some(v6) = self.v6.as_ref() {
            tokio::select! {
                res = self.v4.accept() => res.map(|(s, _)| s),
                res = v6.accept() => res.map(|(s, _)| s),
            }
        } else {
            self.v4.accept().await.map(|(s, _)| s)
        }
    }

    /// Wait up to `timeout_dur` for a matching callback request, verify the request line,
    /// loopback `Host` header, path, and `state`, then invoke `parse(&url)`.
    pub(crate) async fn wait_for_callback<T, F>(
        self,
        timeout_dur: Duration,
        expected_state: &str,
        failed_err: &'static str,
        cancelled_err: &'static str,
        parse: F,
    ) -> Result<T, &'static str>
    where
        F: Fn(&Url) -> Result<T, &'static str>,
    {
        timeout(timeout_dur, async {
            loop {
                let mut stream = self.accept().await.map_err(|_| failed_err)?;
                let Ok(Ok(request)) =
                    timeout(Duration::from_secs(2), read_request(&mut stream)).await
                else {
                    continue;
                };
                let result = parse_callback_url(
                    &request,
                    &self.redirect,
                    &self.callback_path,
                    self.host_style,
                    expected_state,
                )
                .map(|url| parse(&url));
                let reply = build_html_reply(&result);
                let _ = timeout(Duration::from_secs(2), stream.write_all(reply.as_bytes())).await;
                if let Some(outcome) = result {
                    return outcome;
                }
            }
        })
        .await
        .map_err(|_| cancelled_err)?
    }
}

/// Extract a query parameter only when it appears exactly once in `url`.
pub(crate) fn only_query_param(url: &Url, key: &str) -> Option<String> {
    let mut values = url.query_pairs().filter(|(name, _)| name == key);
    values
        .next()
        .filter(|_| values.next().is_none())
        .map(|(_, value)| value.into_owned())
}

fn valid_loopback_host(request: &str, redirect_url: &Url, host_style: LoopbackHostStyle) -> bool {
    let Some(port) = redirect_url.port_or_known_default() else {
        return false;
    };
    let expected_ip = format!("127.0.0.1:{port}");
    let expected_localhost = format!("localhost:{port}");
    let expected_v6 = format!("[::1]:{port}");
    let mut host_header: Option<&str> = None;
    for line in request.lines().skip(1) {
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("host") {
                if host_header.is_some() {
                    return false;
                }
                host_header = Some(value.trim());
            }
        }
    }
    host_header.is_some_and(|host| {
        host.eq_ignore_ascii_case(&expected_ip)
            || host.eq_ignore_ascii_case(&expected_localhost)
            || (host_style == LoopbackHostStyle::LocalhostDualStack
                && host.eq_ignore_ascii_case(&expected_v6))
    })
}

pub(crate) fn parse_callback_url(
    request: &str,
    redirect: &Url,
    expected_path: &str,
    host_style: LoopbackHostStyle,
    expected_state: &str,
) -> Option<Url> {
    let mut parts = request.lines().next()?.split_whitespace();
    if parts.next()? != "GET" {
        return None;
    }
    let target = parts.next()?;
    if !target.starts_with(expected_path) || target.starts_with("//") {
        return None;
    }
    if !valid_loopback_host(request, redirect, host_style) {
        return None;
    }
    let url = redirect.join(target).ok()?;
    if url.origin() != redirect.origin() || url.path() != expected_path {
        return None;
    }
    if only_query_param(&url, "state").as_deref() != Some(expected_state) {
        return None;
    }
    Some(url)
}

/// Extract a standard OAuth `code` parameter (returning `Err(cancelled_err)` when
/// `error` is present or `Err(missing_code_err)` when `code` is missing/empty).
pub(crate) fn extract_auth_code(
    url: &Url,
    cancelled_err: &'static str,
    missing_code_err: &'static str,
) -> Result<String, &'static str> {
    if url.query_pairs().any(|(name, _)| name == "error") {
        return Err(cancelled_err);
    }
    only_query_param(url, "code")
        .filter(|code| !code.is_empty())
        .ok_or(missing_code_err)
}

fn build_html_reply<T>(result: &Option<Result<T, &'static str>>) -> String {
    let (status, title, message, auto_close) = match result {
        Some(Ok(_)) => (
            "200 OK",
            "授权成功",
            "已完成登录，正在返回 Plip（如未自动关闭，请切回 Plip）。",
            true,
        ),
        Some(Err(_)) => (
            "200 OK",
            "已取消登录",
            "登录已取消，你可以关闭此页面并返回 Plip。",
            true,
        ),
        None => (
            "400 Bad Request",
            "无效请求",
            "This request does not match a Plip sign-in.",
            false,
        ),
    };
    let close_script = if auto_close {
        "try{window.close()}catch(_){}"
    } else {
        ""
    };
    let body = format!(
        "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><meta name=color-scheme content='light dark'><title>Plip · {title}</title><style>body{{margin:0;min-height:100vh;display:grid;place-items:center;font-family:-apple-system,BlinkMacSystemFont,sans-serif;background:#f7f7f5;color:#1c1c1e}}.card{{max-width:360px;padding:24px 28px;border-radius:16px;background:#fff;box-shadow:0 8px 30px rgba(0,0,0,.06);text-align:center}}h1{{margin:0 0 8px;font-size:18px;font-weight:600}}p{{margin:0;font-size:14px;line-height:1.5;color:#636366}}@media(prefers-color-scheme:dark){{body{{background:#141415;color:#f5f5f7}}.card{{background:#1c1c1e}}p{{color:#aeaeb2}}}}</style><div class=card><h1>{title}</h1><p>{message}</p></div><script>history.replaceState(null,'','/');{close_script}</script>"
    );
    format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'\r\nX-Content-Type-Options: nosniff\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
        body.len(),
    )
}

async fn read_request(stream: &mut TcpStream) -> std::io::Result<String> {
    let mut request = Vec::with_capacity(2048);
    let mut chunk = [0; 1024];
    while request.len() < 8192 {
        let size = stream.read(&mut chunk).await?;
        if size == 0 {
            break;
        }
        request.extend_from_slice(&chunk[..size]);
        if request.windows(4).any(|bytes| bytes == b"\r\n\r\n") {
            return String::from_utf8(request).map_err(std::io::Error::other);
        }
    }
    Ok(String::new())
}

#[cfg(test)]
mod tests {
    use super::{extract_auth_code, parse_callback_url, LoopbackHostStyle};
    use reqwest::Url;

    #[test]
    fn callback_enforces_loopback_host_header_and_single_state() {
        let redirect = Url::parse("http://127.0.0.1:43210/oauth2/callback").unwrap();
        let valid_ip =
            "GET /oauth2/callback?state=st1&code=cd1 HTTP/1.1\r\nHost: 127.0.0.1:43210\r\n\r\n";
        let valid_localhost =
            "GET /oauth2/callback?state=st1&code=cd1 HTTP/1.1\r\nHost: localhost:43210\r\n\r\n";
        let rebind_host =
            "GET /oauth2/callback?state=st1&code=cd1 HTTP/1.1\r\nHost: evil.example:43210\r\n\r\n";
        let dup_host = "GET /oauth2/callback?state=st1&code=cd1 HTTP/1.1\r\nHost: 127.0.0.1:43210\r\nHost: 127.0.0.1:43210\r\n\r\n";
        let missing_host = "GET /oauth2/callback?state=st1&code=cd1 HTTP/1.1\r\n\r\n";
        let dup_state =
            "GET /oauth2/callback?state=st1&state=st1&code=cd1 HTTP/1.1\r\nHost: 127.0.0.1:43210\r\n\r\n";

        let parsed_ip = parse_callback_url(
            valid_ip,
            &redirect,
            "/oauth2/callback",
            LoopbackHostStyle::Ipv4Only,
            "st1",
        )
        .unwrap();
        assert_eq!(extract_auth_code(&parsed_ip, "cancelled", "missing"), Ok("cd1".to_owned()));

        assert!(parse_callback_url(
            valid_localhost,
            &redirect,
            "/oauth2/callback",
            LoopbackHostStyle::Ipv4Only,
            "st1",
        )
        .is_some());
        assert!(parse_callback_url(
            rebind_host,
            &redirect,
            "/oauth2/callback",
            LoopbackHostStyle::Ipv4Only,
            "st1",
        )
        .is_none());
        assert!(parse_callback_url(
            dup_host,
            &redirect,
            "/oauth2/callback",
            LoopbackHostStyle::Ipv4Only,
            "st1",
        )
        .is_none());
        assert!(parse_callback_url(
            missing_host,
            &redirect,
            "/oauth2/callback",
            LoopbackHostStyle::Ipv4Only,
            "st1",
        )
        .is_none());
        assert!(parse_callback_url(
            dup_state,
            &redirect,
            "/oauth2/callback",
            LoopbackHostStyle::Ipv4Only,
            "st1",
        )
        .is_none());

        let v6_redirect = Url::parse("http://localhost:43210/callback").unwrap();
        let valid_v6 = "GET /callback?state=st1&code=cd2 HTTP/1.1\r\nHost: [::1]:43210\r\n\r\n";
        assert!(parse_callback_url(
            valid_v6,
            &v6_redirect,
            "/callback",
            LoopbackHostStyle::LocalhostDualStack,
            "st1",
        )
        .is_some());
    }
}
