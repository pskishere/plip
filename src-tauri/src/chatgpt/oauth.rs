use crate::loopback::{only_query_param, LoopbackHostStyle, LoopbackServer};
use crate::oauth_common;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine as _};
use reqwest::{Client, Url};
use ring::signature;
use serde::Deserialize;
use std::time::Duration;
use tauri::AppHandle;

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

pub use crate::oauth_common::now_secs as now;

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

fn parse_chatgpt_callback(url: &Url, saved_client: Option<&str>) -> Result<Code, &'static str> {
    if url.query_pairs().any(|(name, _)| name == "error") {
        return Err("chatgptCancelled");
    }
    let client_id = only_query_param(url, "client_id")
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
    let value = only_query_param(url, "code")
        .filter(|value| !value.is_empty())
        .ok_or("chatgptReconnect")?;
    Ok(Code { value, client_id })
}

pub async fn authorize(
    app: &AppHandle,
    provider: &Provider,
    host_id: &str,
    saved_client: Option<&str>,
) -> Result<(Code, Url, String, String), &'static str> {
    let server =
        LoopbackServer::bind(CALLBACK, LoopbackHostStyle::Ipv4Only, "chatgptUnavailable").await?;
    let redirect = server.redirect_url().clone();
    let state = oauth_common::random_b64url(32, "chatgptUnavailable")?;
    let nonce = oauth_common::random_b64url(32, "chatgptUnavailable")?;
    let (verifier, challenge) = oauth_common::pkce_pair(32, "chatgptUnavailable")?;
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

    let mut browser =
        oauth_common::open_auth_browser(app, &url, "chatgptBusy", "chatgptUnavailable")?;
    let code = oauth_common::wait_with_auth_browser(
        &mut browser,
        server.wait_for_callback(
            Duration::from_secs(300),
            &state,
            "chatgptUnavailable",
            "chatgptCancelled",
            |cb_url| parse_chatgpt_callback(cb_url, saved_client),
        ),
        "chatgptCancelled",
        "chatgptUnavailable",
    )
    .await?;
    browser.close();
    Ok((code, redirect, verifier, nonce))
}
