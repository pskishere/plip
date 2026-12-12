#[cfg(target_os = "ios")]
#[path = "ios_browser.rs"]
mod ios_browser;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine as _};
use reqwest::{Client, Url};
use ring::signature;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::AppHandle;
#[cfg(not(target_os = "ios"))]
use tauri_plugin_opener::OpenerExt;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    time::timeout,
};

pub const API: &str = "https://api.openai.com/v1";
pub const PLAN_SCOPE: &str = "chatgpt.tokens.use.direct";
const ISSUER: &str = "https://auth.openai.com";
const CALLBACK: &str = "/auth/callback";
const SCOPES: &str =
    "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";

#[derive(Deserialize)]
pub struct Provider {
    issuer: String,
    authorization_endpoint: Url,
    pub token_endpoint: Url,
    jwks_uri: Url,
    pub revocation_endpoint: Option<Url>,
}

#[derive(Deserialize)]
pub struct Token {
    pub access_token: String,
    pub refresh_token: String,
    pub token_type: String,
    pub expires_in: u64,
    pub scope: Option<String>,
    pub id_token: Option<String>,
}

#[derive(Deserialize)]
pub struct Identity {
    pub sub: String,
    pub email: Option<String>,
    iss: String,
    aud: serde_json::Value,
    exp: u64,
    iat: u64,
    azp: Option<String>,
    nonce: Option<String>,
}

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

pub fn random_bytes() -> Result<[u8; 32], &'static str> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|_| "chatgptUnavailable")?;
    Ok(bytes)
}

pub async fn discover(http: &Client) -> Result<Provider, &'static str> {
    let provider: Provider = http
        .get(format!("{ISSUER}/.well-known/openid-configuration"))
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|_| "chatgptUnavailable")?
        .json()
        .await
        .map_err(|_| "chatgptUnavailable")?;
    let urls = [
        &provider.authorization_endpoint,
        &provider.token_endpoint,
        &provider.jwks_uri,
    ]
    .into_iter()
    .chain(provider.revocation_endpoint.iter());
    if provider.issuer != ISSUER
        || urls.into_iter().any(|url| {
            url.origin().ascii_serialization() != ISSUER
                || !url.username().is_empty()
                || url.password().is_some()
        })
    {
        return Err("chatgptUnavailable");
    }
    Ok(provider)
}

pub async fn token(
    http: &Client,
    provider: &Provider,
    form: &[(&str, &str)],
) -> Result<Token, &'static str> {
    let response = http
        .post(provider.token_endpoint.clone())
        .form(form)
        .send()
        .await
        .map_err(|_| "chatgptUnavailable")?;
    if !response.status().is_success() {
        return Err(if response.status().is_client_error() {
            "chatgptReconnect"
        } else {
            "chatgptUnavailable"
        });
    }
    let token: Token = response.json().await.map_err(|_| "chatgptReconnect")?;
    if token.access_token.is_empty()
        || token.refresh_token.is_empty()
        || token.expires_in == 0
        || !token.token_type.eq_ignore_ascii_case("bearer")
    {
        return Err("chatgptReconnect");
    }
    Ok(token)
}

pub fn permits_inference(scope: &str) -> bool {
    let mut scopes = scope.split_ascii_whitespace();
    scopes.clone().any(|value| value == PLAN_SCOPE)
        && scopes.any(|value| value == "resource.invoke")
}

pub async fn verify_identity(
    http: &Client,
    provider: &Provider,
    jwt: &str,
    client: &str,
    nonce: Option<&str>,
) -> Result<Identity, &'static str> {
    #[derive(Deserialize)]
    struct Header {
        alg: String,
        kid: String,
    }
    #[derive(Deserialize)]
    struct Key {
        kid: String,
        kty: String,
        n: Option<String>,
        e: Option<String>,
    }
    #[derive(Deserialize)]
    struct Keys {
        keys: Vec<Key>,
    }
    const INVALID: &str = "chatgptReconnect";
    let (signed, sig) = jwt.rsplit_once('.').ok_or(INVALID)?;
    let (header, claims) = signed.split_once('.').ok_or(INVALID)?;
    let header: Header =
        serde_json::from_slice(&B64.decode(header).map_err(|_| INVALID)?).map_err(|_| INVALID)?;
    if header.alg != "RS256" {
        return Err(INVALID);
    }
    let keys: Keys = http
        .get(provider.jwks_uri.clone())
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|_| "chatgptUnavailable")?
        .json()
        .await
        .map_err(|_| "chatgptUnavailable")?;
    let key = keys
        .keys
        .into_iter()
        .find(|key| key.kty == "RSA" && key.kid == header.kid)
        .ok_or(INVALID)?;
    let public_key = signature::RsaPublicKeyComponents {
        n: B64.decode(key.n.ok_or(INVALID)?).map_err(|_| INVALID)?,
        e: B64.decode(key.e.ok_or(INVALID)?).map_err(|_| INVALID)?,
    };
    public_key
        .verify(
            &signature::RSA_PKCS1_2048_8192_SHA256,
            signed.as_bytes(),
            &B64.decode(sig).map_err(|_| INVALID)?,
        )
        .map_err(|_| INVALID)?;
    let claims: Identity =
        serde_json::from_slice(&B64.decode(claims).map_err(|_| INVALID)?).map_err(|_| INVALID)?;
    let audience = claims.aud.as_str() == Some(client)
        || claims.aud.as_array().is_some_and(|aud| {
            aud.iter().any(|value| value.as_str() == Some(client))
                && (aud.len() == 1 || claims.azp.as_deref() == Some(client))
        });
    let time = now();
    if claims.iss != ISSUER
        || claims.sub.is_empty()
        || !audience
        || claims.exp.saturating_add(5) <= time
        || claims.iat > time.saturating_add(5)
        || claims.azp.as_deref().is_some_and(|value| value != client)
        || nonce.is_some_and(|value| claims.nonce.as_deref() != Some(value))
    {
        return Err(INVALID);
    }
    Ok(claims)
}

pub struct Code {
    pub value: String,
    pub client_id: String,
}

fn callback(
    request: &str,
    redirect: &Url,
    state: &str,
    saved_client: Option<&str>,
) -> Option<Result<Code, &'static str>> {
    let mut parts = request.lines().next()?.split_whitespace();
    if parts.next()? != "GET" {
        return None;
    }
    let target = parts.next()?;
    if !target.starts_with(CALLBACK) || target.starts_with("//") {
        return None;
    }
    let url = redirect.join(target).ok()?;
    if url.origin() != redirect.origin() || url.path() != CALLBACK {
        return None;
    }
    let only = |key| {
        let mut values = url.query_pairs().filter(|(name, _)| name == key);
        values
            .next()
            .filter(|_| values.next().is_none())
            .map(|(_, value)| value.into_owned())
    };
    if only("state").as_deref() != Some(state) {
        return None;
    }
    if url.query_pairs().any(|(name, _)| name == "error") {
        return Some(Err("chatgptCancelled"));
    }
    Some((|| {
        let client_id = only("client_id")
            .or_else(|| {
                (!url.query_pairs().any(|(name, _)| name == "client_id"))
                    .then(|| saved_client.map(str::to_owned))
                    .flatten()
            })
            .filter(|value| {
                !value.is_empty()
                    && value.len() <= 200
                    && value != "dynamic_agent_client"
                    && value
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
                    && saved_client.is_none_or(|previous| previous == value)
            })
            .ok_or("chatgptReconnect")?;
        let value = only("code")
            .filter(|value| !value.is_empty())
            .ok_or("chatgptReconnect")?;
        Ok(Code { value, client_id })
    })())
}

async fn handle_callback(
    mut stream: TcpStream,
    redirect: &Url,
    state: &str,
    saved_client: Option<&str>,
) -> Option<Result<Code, &'static str>> {
    use tokio::io::AsyncReadExt;
    let mut reader = BufReader::new((&mut stream).take(8192));
    let mut request = String::new();
    reader.read_line(&mut request).await.ok()?;
    let mut host = None;
    loop {
        let mut header = String::new();
        if reader.read_line(&mut header).await.ok()? == 0 {
            return None;
        }
        if header == "\r\n" || header == "\n" {
            break;
        }
        if let Some((name, value)) = header.split_once(':') {
            if name.eq_ignore_ascii_case("host") && host.replace(value.trim().to_owned()).is_some()
            {
                return None;
            }
        }
    }
    let expected_host = format!("127.0.0.1:{}", redirect.port()?);
    let result = if host.as_deref() == Some(expected_host.as_str()) {
        callback(&request, redirect, state, saved_client)
    } else {
        None
    };
    let (status, message) = match &result {
        Some(Ok(_)) => ("200 OK", "Return to Plip to finish signing in."),
        Some(Err(_)) => ("200 OK", "Return to Plip to check your sign-in."),
        None => (
            "400 Bad Request",
            "This request does not match a Plip sign-in.",
        ),
    };
    let body = format!("<!doctype html><html lang=en><meta charset=utf-8><meta name=viewport content=\"width=device-width, initial-scale=1\"><meta name=color-scheme content=\"light dark\"><title>Plip</title><p>{message}</p><script>history.replaceState(null,'','/')</script></html>");
    let reply = format!("HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'; script-src 'unsafe-inline'; frame-ancestors 'none'\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}", body.len());
    let _ = stream.write_all(reply.as_bytes()).await;
    result
}

async fn wait_for_callback(
    listener: TcpListener,
    redirect: &Url,
    state: &str,
    saved_client: Option<&str>,
) -> Result<Code, &'static str> {
    timeout(Duration::from_secs(300), async {
        loop {
            let (stream, _) = listener.accept().await.map_err(|_| "chatgptUnavailable")?;
            if let Ok(Some(result)) = timeout(
                Duration::from_secs(2),
                handle_callback(stream, redirect, state, saved_client),
            )
            .await
            {
                return result;
            }
        }
    })
    .await
    .map_err(|_| "chatgptCancelled")?
}

pub async fn authorize(
    _app: &AppHandle,
    provider: &Provider,
    host_id: &str,
    saved_client: Option<&str>,
) -> Result<(Code, Url, String, String), &'static str> {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|_| "chatgptUnavailable")?;
    let address = listener.local_addr().map_err(|_| "chatgptUnavailable")?;
    let redirect =
        Url::parse(&format!("http://{address}{CALLBACK}")).map_err(|_| "chatgptUnavailable")?;
    let state = B64.encode(random_bytes()?);
    let nonce = B64.encode(random_bytes()?);
    let verifier = B64.encode(random_bytes()?);
    let challenge = B64.encode(Sha256::digest(&verifier));
    let mut url = provider.authorization_endpoint.clone();
    url.query_pairs_mut().extend_pairs([
        ("client_id", saved_client.unwrap_or("dynamic_agent_client")),
        ("response_type", "code"),
        ("redirect_uri", redirect.as_str()),
        ("scope", SCOPES),
        ("resource", API),
        ("state", &state),
        ("nonce", &nonce),
        ("code_challenge_method", "S256"),
        ("code_challenge", &challenge),
        ("ext_agent_host_id", host_id),
        ("prompt", "consent"),
    ]);
    if saved_client.is_none() {
        url.query_pairs_mut().append_pair("agent_name_hint", "Plip");
    }
    let callback = wait_for_callback(listener, &redirect, &state, saved_client);
    #[cfg(target_os = "ios")]
    let code = {
        // Keep Plip active while Safari follows the provider's HTTP loopback redirect.
        let mut browser = ios_browser::Browser::open(&url)?;
        tokio::select! {
            biased;
            result = callback => result,
            reason = browser.wait_for_exit() => Err(reason),
        }?
    };
    #[cfg(not(target_os = "ios"))]
    let code = {
        #[cfg(target_os = "android")]
        let browser = Some("inAppBrowser");
        #[cfg(not(target_os = "android"))]
        let browser = None::<&str>;
        _app.opener()
            .open_url(url.as_str(), browser)
            .map_err(|_| "chatgptUnavailable")?;
        callback.await?
    };
    Ok((code, redirect, verifier, nonce))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inference_requires_both_grants() {
        assert!(!permits_inference("openid profile"));
        assert!(!permits_inference("openid chatgpt.tokens.use.direct"));
        assert!(permits_inference(SCOPES));
    }

    #[test]
    fn callback_checks_state_and_client_registration() {
        let redirect = Url::parse("http://127.0.0.1:54321/auth/callback").unwrap();
        let parse = |target: &str, saved| {
            callback(&format!("GET {target} HTTP/1.1"), &redirect, "valid", saved)
        };
        assert!(parse("/auth/callback?state=other&code=a&client_id=b", None).is_none());
        assert!(parse(
            "/auth/callback?state=valid&state=valid&code=a&client_id=b",
            None
        )
        .is_none());
        assert!(
            parse("/auth/callback?state=valid&code=a&client_id=b", Some("c"))
                .unwrap()
                .is_err()
        );
        assert_eq!(
            parse("/auth/callback?state=valid&code=a&client_id=b", None)
                .unwrap()
                .unwrap()
                .client_id,
            "b"
        );
        assert_eq!(
            parse("/auth/callback?state=valid&code=a", Some("c"))
                .unwrap()
                .unwrap()
                .client_id,
            "c"
        );
    }

    #[tokio::test]
    async fn listens_on_http_loopback_until_a_matching_callback() {
        use tokio::io::AsyncReadExt;

        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        let redirect = Url::parse(&format!("http://{address}{CALLBACK}")).unwrap();
        let send = |host, callback_state| async move {
            let mut stream = TcpStream::connect(address).await.unwrap();
            stream
                .write_all(
                    format!("GET {CALLBACK}?state={callback_state}&code=secret&client_id=oaiapp_test HTTP/1.1\r\nHost: {host}\r\n\r\n").as_bytes(),
                )
                .await
                .unwrap();
            let mut reply = String::new();
            stream.read_to_string(&mut reply).await.unwrap();
            reply
        };
        let browser = async {
            let host = address.to_string();
            assert!(send("plip.invalid".to_owned(), "valid")
                .await
                .starts_with("HTTP/1.1 400"));
            assert!(send(host.clone(), "wrong")
                .await
                .starts_with("HTTP/1.1 400"));
            let reply = send(host, "valid").await;
            assert!(reply.starts_with("HTTP/1.1 200"));
            assert!(reply.contains("Cache-Control: no-store\r\n"));
            assert!(!reply.contains("secret"));
        };
        let (code, ()) = timeout(Duration::from_secs(5), async {
            tokio::join!(
                wait_for_callback(listener, &redirect, "valid", None),
                browser
            )
        })
        .await
        .unwrap();
        assert_eq!(code.unwrap().client_id, "oaiapp_test");
    }
}
