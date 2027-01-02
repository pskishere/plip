use super::desktop_impl::*;

#[test]
fn max_tokens_scales_with_input_and_clamps() {
    assert_eq!(max_tokens_for_text("金刚经"), 512);
    assert_eq!(max_tokens_for_text(&"佛".repeat(200)), 800);
    assert_eq!(max_tokens_for_text(&"佛".repeat(1100)), 2048);
}

#[test]
fn ctx_size_scales_with_parallel_slots() {
    assert_eq!(desktop_ctx_size(1), 4096);
    assert_eq!(desktop_ctx_size(4), 12288);
}

#[cfg(target_os = "macos")]
#[test]
fn parse_pid_file_rejects_invalid_and_init_pids() {
    assert_eq!(parse_pid_file("12345\n"), Some(12345));
    assert_eq!(parse_pid_file("0"), None);
    assert_eq!(parse_pid_file("1"), None);
    assert_eq!(parse_pid_file("not-a-pid"), None);
}

#[test]
fn validate_and_install_model_verifies_size_and_sha256() {
    use sha2::{Digest, Sha256};

    let dir = tempfile::tempdir().expect("tempdir");
    let payload = b"test-gguf-payload";
    let expected_hash = format!("{:x}", Sha256::digest(payload));

    // Valid payload installs atomically to destination.
    let staged_ok = dir.path().join("model.part");
    let dest_ok = dir.path().join("model.gguf");
    std::fs::write(&staged_ok, payload).unwrap();
    super::validate_and_install_model(&staged_ok, &dest_ok, payload.len() as u64, &expected_hash)
        .expect("valid model should install");
    assert!(!staged_ok.exists());
    assert_eq!(std::fs::read(&dest_ok).unwrap(), payload);

    // Corrupted checksum removes staged download and refuses to install.
    let staged_bad_hash = dir.path().join("bad-hash.part");
    let dest_bad_hash = dir.path().join("bad-hash.gguf");
    std::fs::write(&staged_bad_hash, payload).unwrap();
    assert!(
        super::validate_and_install_model(
            &staged_bad_hash,
            &dest_bad_hash,
            payload.len() as u64,
            "0000000000000000000000000000000000000000000000000000000000000000"
        )
        .is_err()
    );
    assert!(!staged_bad_hash.exists());
    assert!(!dest_bad_hash.exists());

    // Truncated download removes staged file and refuses to install.
    let staged_short = dir.path().join("short.part");
    let dest_short = dir.path().join("short.gguf");
    std::fs::write(&staged_short, b"short").unwrap();
    assert!(
        super::validate_and_install_model(
            &staged_short,
            &dest_short,
            payload.len() as u64,
            &expected_hash
        )
        .is_err()
    );
    assert!(!staged_short.exists());
    assert!(!dest_short.exists());
}
