use super::{
    LocalEmbedState, RunningServer, ServerEndpoint, EMBED_BATCH_SIZE, HEALTH_MAX_ATTEMPTS,
    HEALTH_POLL_INTERVAL_MS, MAX_TEXT_CHARS,
};
use crate::local_embed::LocalEmbedResponse;
use serde::Deserialize;
use std::net::TcpListener;
use std::path::Path;
#[cfg(target_os = "windows")]
use std::process::Child;
use std::process::{Command, Stdio};
use std::time::Duration;

/// Normalize a vector in place to unit L2 norm. Non-finite elements are
/// zeroed defensively, and zero-norm vectors stay finite zeros (never NaN).
pub(crate) fn l2_normalize_in_place(vec: &mut [f32]) {
    let mut sum_sq = 0.0_f64;
    for value in vec.iter_mut() {
        if !value.is_finite() {
            *value = 0.0;
            continue;
        }
        let v = f64::from(*value);
        sum_sq += v * v;
    }
    if !sum_sq.is_finite() || sum_sq <= 0.0 {
        for value in vec.iter_mut() {
            *value = 0.0;
        }
        return;
    }
    let norm = sum_sq.sqrt();
    if !norm.is_finite() || norm <= 1e-12 {
        for value in vec.iter_mut() {
            *value = 0.0;
        }
        return;
    }
    for value in vec.iter_mut() {
        let scaled = (f64::from(*value) / norm) as f32;
        *value = if scaled.is_finite() { scaled } else { 0.0 };
    }
}

#[derive(Debug, Deserialize)]
struct OpenAiEmbeddingsResponse {
    data: Vec<OpenAiEmbeddingItem>,
}

#[derive(Debug, Deserialize)]
struct OpenAiEmbeddingItem {
    index: usize,
    embedding: Vec<f32>,
}

/// Parse an OpenAI-compatible `{ data: [{ index, embedding }] }` payload,
/// restoring exact input order and rejecting missing indices, duplicates,
/// empty vectors, mismatched dimensions, and non-finite floats.
pub(crate) fn parse_openai_embeddings_response(
    body: &str,
    expected_count: usize,
    expected_dims: Option<usize>,
) -> Result<(usize, Vec<Vec<f32>>), String> {
    let parsed: OpenAiEmbeddingsResponse = serde_json::from_str(body)
        .map_err(|e| format!("Failed to parse embeddings response JSON: {e}"))?;

    if parsed.data.len() != expected_count {
        return Err(format!(
            "Embeddings response count mismatch: expected {expected_count}, got {}",
            parsed.data.len()
        ));
    }

    if expected_count == 0 {
        return Ok((expected_dims.unwrap_or(0), Vec::new()));
    }

    let mut ordered: Vec<Option<Vec<f32>>> = vec![None; expected_count];
    let mut dims = expected_dims;

    for item in parsed.data {
        if item.index >= expected_count {
            return Err(format!(
                "Embedding index out of range: {} (expected < {expected_count})",
                item.index
            ));
        }
        if ordered[item.index].is_some() {
            return Err(format!("Duplicate embedding index in response: {}", item.index));
        }
        if item.embedding.is_empty() {
            return Err(format!(
                "Empty embedding vector returned at index {}",
                item.index
            ));
        }
        if let Some(expected) = dims {
            if item.embedding.len() != expected {
                return Err(format!(
                    "Embedding dimension mismatch at index {}: expected {expected}, got {}",
                    item.index,
                    item.embedding.len()
                ));
            }
        } else {
            dims = Some(item.embedding.len());
        }
        if !item.embedding.iter().all(|v| v.is_finite()) {
            return Err(format!(
                "Non-finite float in embedding vector at index {}",
                item.index
            ));
        }
        ordered[item.index] = Some(item.embedding);
    }

    let embeddings = ordered
        .into_iter()
        .enumerate()
        .map(|(idx, slot)| {
            slot.ok_or_else(|| format!("Missing embedding vector at index {idx}"))
        })
        .collect::<Result<Vec<_>, _>>()?;

    Ok((dims.unwrap_or(0), embeddings))
}

fn truncate_for_embedding(text: &str) -> String {
    if text.is_empty() {
        return " ".to_string();
    }
    if text.chars().count() <= MAX_TEXT_CHARS {
        return text.to_string();
    }
    text.chars().take(MAX_TEXT_CHARS).collect()
}

pub(super) fn loopback_client() -> Result<reqwest::Client, String> {
    crate::http_client::loopback_no_proxy(5, 120, true)
        .map_err(|e| format!("Failed to create local embedding HTTP client: {e}"))
}

fn pick_free_port() -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("Failed to bind local loopback port: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to read local loopback port: {e}"))?
        .port();
    drop(listener);
    Ok(port)
}

#[cfg(target_os = "windows")]
fn attach_kill_on_close_job(child: &Child) -> Option<std::os::windows::io::OwnedHandle> {
    use std::{
        mem::size_of,
        os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
        ptr,
    };
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    let handle = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
    if handle.is_null() {
        return None;
    }
    let job = unsafe { OwnedHandle::from_raw_handle(handle) };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    let ok = unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    };
    if ok == 0 {
        return None;
    }
    let assigned = unsafe { AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) };
    if assigned == 0 {
        return None;
    }
    Some(job)
}

pub(super) async fn spawn_and_wait_server(
    runtime_bin: &Path,
    model_name: &str,
    model_path: &Path,
    state: &LocalEmbedState,
) -> Result<ServerEndpoint, String> {
    let port = pick_free_port()?;
    let api_key =
        crate::oauth_common::random_b64url(32, "Failed to generate local embedding API key")
            .map_err(str::to_owned)?;
    let gpu_layers = if cfg!(target_os = "macos") { "99" } else { "0" };

    let mut cmd = Command::new(runtime_bin);
    if let Some(parent) = runtime_bin.parent() {
        cmd.current_dir(parent);
    }
    cmd.arg("--model")
        .arg(model_path)
        .args([
            "--embeddings",
            "--pooling",
            "mean",
            "--host",
            "127.0.0.1",
            "--port",
            &port.to_string(),
            "--api-key",
            &api_key,
            "--ctx-size",
            "2048",
            "--ubatch-size",
            "512",
            "--n-gpu-layers",
            gpu_layers,
            "--no-webui",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }

    let child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn llama-server for local embeddings: {e}"))?;
    let spawned_pid = child.id();
    #[cfg(target_os = "windows")]
    let job = attach_kill_on_close_job(&child);

    let endpoint = ServerEndpoint {
        port,
        api_key: api_key.clone(),
    };

    {
        let mut guard = state.server.lock().map_err(|e| e.to_string())?;
        *guard = Some(RunningServer {
            child,
            pid: spawned_pid,
            endpoint: endpoint.clone(),
            model_name: model_name.to_string(),
            model_path: model_path.to_path_buf(),
            #[cfg(target_os = "windows")]
            _job: job,
        });
    }

    let client = loopback_client()?;
    let health_url = format!("http://127.0.0.1:{port}/health");
    for _ in 0..HEALTH_MAX_ATTEMPTS {
        tokio::time::sleep(Duration::from_millis(HEALTH_POLL_INTERVAL_MS)).await;
        {
            let mut guard = state.server.lock().map_err(|e| e.to_string())?;
            match guard.as_mut() {
                Some(srv) if srv.pid == spawned_pid => {
                    if let Ok(Some(exit)) = srv.child.try_wait() {
                        *guard = None;
                        return Err(format!(
                            "Local embedding server exited during startup ({exit})"
                        ));
                    }
                }
                _ => {
                    return Err(
                        "Local embedding server was shut down during startup".to_string()
                    );
                }
            }
        }
        if let Ok(resp) = client.get(&health_url).bearer_auth(&api_key).send().await {
            if resp.status().is_success() {
                state.touch_last_used();
                state.ensure_reaper_running();
                return Ok(endpoint);
            }
        }
    }

    if let Ok(mut guard) = state.server.lock() {
        if guard.as_ref().is_some_and(|srv| srv.pid == spawned_pid) {
            let _ = guard.take();
        }
    }
    Err("Timed out waiting for local embedding server /health".to_string())
}

pub(crate) async fn embed_texts_via_endpoint(
    client: &reqwest::Client,
    port: u16,
    api_key: &str,
    model_name: &str,
    texts: &[String],
    normalize: bool,
) -> Result<LocalEmbedResponse, String> {
    if texts.is_empty() {
        return Ok(LocalEmbedResponse {
            model_name: model_name.to_string(),
            dimensions: 0,
            embeddings: Vec::new(),
        });
    }

    let prepared: Vec<String> = texts.iter().map(|t| truncate_for_embedding(t)).collect();
    let url = format!("http://127.0.0.1:{port}/v1/embeddings");
    let mut all_embeddings = Vec::with_capacity(prepared.len());
    let mut expected_dims: Option<usize> = None;

    for chunk in prepared.chunks(EMBED_BATCH_SIZE) {
        let body = serde_json::json!({
            "model": model_name,
            "input": chunk,
        });
        let resp = client
            .post(&url)
            .bearer_auth(api_key)
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("Local embedding HTTP request failed: {e}"))?;

        if !resp.status().is_success() {
            let status = resp.status();
            let err_body = resp.text().await.unwrap_or_default();
            return Err(format!(
                "Local embedding server returned HTTP {status}: {err_body}"
            ));
        }

        let raw_body = resp
            .text()
            .await
            .map_err(|e| format!("Failed to read local embedding response body: {e}"))?;

        let (dims, mut batch_vectors) =
            parse_openai_embeddings_response(&raw_body, chunk.len(), expected_dims)?;
        expected_dims = Some(dims);

        if normalize {
            for vec in &mut batch_vectors {
                l2_normalize_in_place(vec);
            }
        }
        all_embeddings.extend(batch_vectors);
    }

    Ok(LocalEmbedResponse {
        model_name: model_name.to_string(),
        dimensions: expected_dims.unwrap_or(0),
        embeddings: all_embeddings,
    })
}
