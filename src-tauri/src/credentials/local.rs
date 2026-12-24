#[cfg(target_os = "android")]
pub(crate) fn credential(account: &str) -> Result<keyring::Entry, &'static str> {
    static READY: std::sync::OnceLock<Result<(), &'static str>> = std::sync::OnceLock::new();
    (*READY.get_or_init(|| {
        android_keyring::set_android_keyring_credential_builder().map_err(|_| "appleKeychain")
    }))?;
    // The service name stays as it is, so the credentials already stored under
    // it keep working.
    keyring::Entry::new("com.pskishere.plip.apple-account", account).map_err(|_| "appleKeychain")
}
