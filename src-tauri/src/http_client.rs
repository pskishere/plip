use reqwest::{redirect::Policy, Client};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct ClientKey {
    https_only: bool,
    no_proxy: bool,
    no_redirect: bool,
    connect_timeout_secs: u64,
    timeout_secs: u64,
}

fn cache() -> &'static Mutex<HashMap<ClientKey, Client>> {
    static CLIENTS: OnceLock<Mutex<HashMap<ClientKey, Client>>> = OnceLock::new();
    CLIENTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn get_or_build(key: ClientKey) -> Result<Client, reqwest::Error> {
    if let Ok(guard) = cache().lock() {
        if let Some(existing) = guard.get(&key) {
            return Ok(existing.clone());
        }
    }
    let mut builder = Client::builder()
        .connect_timeout(Duration::from_secs(key.connect_timeout_secs))
        .timeout(Duration::from_secs(key.timeout_secs));
    if key.no_redirect {
        builder = builder.redirect(Policy::none());
    }
    if key.https_only {
        builder = builder.https_only(true);
    }
    if key.no_proxy {
        builder = builder.no_proxy();
    }
    let built = builder.build()?;
    if let Ok(mut guard) = cache().lock() {
        return Ok(guard.entry(key).or_insert_with(|| built.clone()).clone());
    }
    Ok(built)
}

pub fn no_redirect(connect_timeout_secs: u64, timeout_secs: u64) -> Result<Client, reqwest::Error> {
    get_or_build(ClientKey {
        https_only: false,
        no_proxy: false,
        no_redirect: true,
        connect_timeout_secs,
        timeout_secs,
    })
}

pub fn https_only_no_redirect(
    connect_timeout_secs: u64,
    timeout_secs: u64,
) -> Result<Client, reqwest::Error> {
    get_or_build(ClientKey {
        https_only: true,
        no_proxy: false,
        no_redirect: true,
        connect_timeout_secs,
        timeout_secs,
    })
}

pub fn loopback_no_proxy(
    connect_timeout_secs: u64,
    timeout_secs: u64,
    no_redirect: bool,
) -> Result<Client, reqwest::Error> {
    get_or_build(ClientKey {
        https_only: false,
        no_proxy: true,
        no_redirect,
        connect_timeout_secs,
        timeout_secs,
    })
}
