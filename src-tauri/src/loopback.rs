//! The loopback server an OAuth sign-in comes back to.
//!
//! The providers (Google, Dropbox) all open the browser and wait for the
//! provider to redirect to `http://127.0.0.1:<port>/oauth2/callback`. The
//! three helpers here were written twice, once per provider, so they live
//! here instead.
//!
//! The server binds the loopback interface of the device, so it works the
//! same on the desktop and on a phone.

use reqwest::Url;
use std::time::Duration;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};

pub(crate) const CALLBACK_PATH: &str = "/oauth2/callback";

/// Pick the authorization code out of the callback request.
///
/// `None` means the request was not ours and the caller should keep
/// listening; `Some(Err)` means the user cancelled.
pub(crate) fn callback(
    request: &str,
    redirect: &str,
    state: &str,
) -> Option<Result<String, &'static str>> {
    let mut parts = request.lines().next()?.split_whitespace();
    if parts.next()? != "GET" {
        return None;
    }
    let (path, query) = parts.next()?.split_once('?')?;
    if path != CALLBACK_PATH {
        return None;
    }
    let mut url = Url::parse(redirect).ok()?;
    url.set_query(Some(query));
    let params = url.query_pairs();
    let mut states = params
        .filter(|(key, _)| key == "state")
        .map(|(_, value)| value);
    if states.next().as_deref() != Some(state) || states.next().is_some() {
        return None;
    }
    let mut codes = params
        .filter(|(key, _)| key == "code")
        .map(|(_, value)| value);
    match (codes.next(), codes.next()) {
        (Some(code), None) if !code.is_empty() => Some(Ok(code.into_owned())),
        _ => Some(Err("cancelled")),
    }
}

/// Read one HTTP request from the socket.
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

/// Wait for the callback and answer the browser with a short page.
pub(crate) async fn wait_for_code(
    listener: &TcpListener,
    redirect: &str,
    state: &str,
    failed: &'static str,
) -> Result<String, &'static str> {
    loop {
        let (mut stream, _) = listener.accept().await.map_err(|_| failed)?;
        let Ok(Ok(request)) = timeout(Duration::from_secs(2), read_request(&mut stream)).await
        else {
            continue;
        };
        let result = callback(&request, redirect, state);
        let (status, title, message, auto_close) = match &result {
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
            "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><title>Plip · {title}</title><style>body{{margin:0;min-height:100vh;display:grid;place-items:center;font-family:-apple-system,BlinkMacSystemFont,sans-serif;background:#f7f7f5;color:#1c1c1e}}.card{{max-width:360px;padding:24px 28px;border-radius:16px;background:#fff;box-shadow:0 8px 30px rgba(0,0,0,.06);text-align:center}}h1{{margin:0 0 8px;font-size:18px;font-weight:600}}p{{margin:0;font-size:14px;line-height:1.5;color:#636366}}</style><div class=card><h1>{title}</h1><p>{message}</p></div><script>history.replaceState(null,'','/');{close_script}</script>"
        );
        let reply = format!(
            "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
            body.len(),
        );
        let _ = timeout(Duration::from_secs(2), stream.write_all(reply.as_bytes())).await;
        if let Some(code) = result {
            return code;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_matching_state_and_callback_are_accepted() {
        let redirect = "http://127.0.0.1:12345/oauth2/callback";
        assert_eq!(
            callback(
                "GET /oauth2/callback?code=xyz&state=abc HTTP/1.1",
                redirect,
                "abc"
            ),
            Some(Ok("xyz".into()))
        );
        assert_eq!(
            callback(
                "GET /oauth2/callback?code=xyz&state=other HTTP/1.1",
                redirect,
                "abc"
            ),
            None
        );
        assert_eq!(
            callback(
                "GET /oauth2/callback?code=xyz&state=abc&state=abc HTTP/1.1",
                redirect,
                "abc"
            ),
            None
        );
        assert_eq!(
            callback("GET /?code=xyz&state=abc HTTP/1.1", redirect, "abc"),
            None
        );
        assert_eq!(
            callback(
                "GET /oauth2/callback?error=access_denied&state=abc HTTP/1.1",
                redirect,
                "abc"
            ),
            Some(Err("cancelled"))
        );
    }
}
