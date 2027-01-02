mod download;
mod routes;
#[cfg(test)]
mod tests;

pub use download::*;
pub use routes::*;

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::Duration;

pub(super) const MIRROR_MANIFEST_URL: &str = "https://plip.ycheung.cn/api/model-mirrors.json";
pub(super) const OFFICIAL_BERGAMOT_BASE: &str =
    "https://storage.googleapis.com/moz-fx-translations-data--303e-prod-translations-data/";
pub(super) const SITE_BERGAMOT_BASE: &str = "https://plip.ycheung.cn/app/api/translation-models/";
pub(super) const MANIFEST_CACHE_TTL: Duration = Duration::from_secs(15 * 60);
pub(super) const PROBE_CACHE_TTL: Duration = Duration::from_secs(5 * 60);
pub(super) const PROBE_TIMEOUT: Duration = Duration::from_secs(4);
pub(super) const CHUNK_STALL_TIMEOUT: Duration = Duration::from_secs(20);
pub(super) const MAX_SAME_SOURCE_RETRIES: usize = 2;
pub(super) const MAX_BERGAMOT_ASSET_BYTES: usize = 128 * 1024 * 1024;
pub(super) const ROUTE_FILE_NAME: &str = "download-route.json";
pub(super) const MANIFEST_CACHE_FILE_NAME: &str = "model-mirrors-cache.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum DownloadRoute {
    #[default]
    Auto,
    Cn,
    Official,
}

impl DownloadRoute {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Cn => "cn",
            Self::Official => "official",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "auto" => Some(Self::Auto),
            "cn" | "china" | "mirror" | "domestic" => Some(Self::Cn),
            "official" | "direct" | "global" => Some(Self::Official),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SourceKind {
    Domestic,
    Official,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CandidateSource {
    pub url: String,
    pub kind: SourceKind,
}

#[derive(Debug, Clone, Copy)]
pub struct AssetSpec {
    pub id: &'static str,
    pub official_url: &'static str,
    pub builtin_domestic_urls: &'static [&'static str],
    pub size: u64,
    pub sha256: &'static str,
}

pub const ASSET_HY_MT3_Q4: AssetSpec = AssetSpec {
    id: "hy-mt3-1.8b-q4_k_m",
    official_url: "https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF/resolve/02969629feae5b30a9c084179517a5de188f8862/Hy-MT3-1.8B-Q4_K_M.gguf",
    builtin_domestic_urls: &[
        "https://www.modelscope.cn/models/Tencent-Hunyuan/Hy-MT3-1.8B-GGUF/resolve/d90a5d2b61c8598c9cc313464bd74930f526fb2b/Hy-MT3-1.8B-Q4_K_M.gguf",
        "https://hf-mirror.com/tencent/Hy-MT3-1.8B-GGUF/resolve/02969629feae5b30a9c084179517a5de188f8862/Hy-MT3-1.8B-Q4_K_M.gguf",
    ],
    size: 1_348_432_160,
    sha256: "bae6e591103654ff43ef0de7d1492f6e6df1f955505f6bb2cc52e86fc399a942",
};

#[allow(dead_code)]
pub const ASSET_LLAMA_MACOS_ARM64: AssetSpec = AssetSpec {
    id: "llama-cpp-b12894-macos-arm64",
    official_url: "https://github.com/ggml-org/llama.cpp/releases/download/b12894/llama-b12894-bin-macos-arm64.tar.gz",
    builtin_domestic_urls: &[],
    size: 16_978_875,
    sha256: "98c11a603b1f2ccc68ef127741335a43731c10f734a6a5dd2006d90440ba91b8",
};

#[allow(dead_code)]
pub const ASSET_LLAMA_MACOS_X64: AssetSpec = AssetSpec {
    id: "llama-cpp-b12894-macos-x64",
    official_url: "https://github.com/ggml-org/llama.cpp/releases/download/b12894/llama-b12894-bin-macos-x64.tar.gz",
    builtin_domestic_urls: &[],
    size: 12_708_962,
    sha256: "cc8b0a76c8458fbaf32b5dc201526d44d71ac755ec2636289985a7847e910189",
};

#[allow(dead_code)]
pub const ASSET_LLAMA_WIN_ARM64: AssetSpec = AssetSpec {
    id: "llama-cpp-b12894-win-arm64",
    official_url: "https://github.com/ggml-org/llama.cpp/releases/download/b12894/llama-b12894-bin-win-cpu-arm64.zip",
    builtin_domestic_urls: &[],
    size: 13_457_189,
    sha256: "c2cab6857415cb4b74d4d4dd1f82c4cb888bca5de47a40dae42660036c3de0f8",
};

#[allow(dead_code)]
pub const ASSET_LLAMA_WIN_X64: AssetSpec = AssetSpec {
    id: "llama-cpp-b12894-win-x64",
    official_url: "https://github.com/ggml-org/llama.cpp/releases/download/b12894/llama-b12894-bin-win-cpu-x64.zip",
    builtin_domestic_urls: &[],
    size: 25_430_926,
    sha256: "98ce6d0a8b081afd9fc5b89f2af9ead030fc4ea9d54957eddd778e573c7ae52f",
};

#[allow(dead_code)]
pub const ASSET_SHERPA_MACOS_ARM64: AssetSpec = AssetSpec {
    id: "sherpa-onnx-v1.13.8-macos-arm64",
    official_url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.13.8/sherpa-onnx-v1.13.8-osx-arm64-shared-lib.tar.bz2",
    builtin_domestic_urls: &[],
    size: 8_773_198,
    sha256: "ae77050cdae565496059d96f5ab33d77b397a0864282a4e4a26e3b3b3effb948",
};

#[allow(dead_code)]
pub const ASSET_SHERPA_MACOS_X64: AssetSpec = AssetSpec {
    id: "sherpa-onnx-v1.13.8-macos-x64",
    official_url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.13.8/sherpa-onnx-v1.13.8-osx-x64-shared-lib.tar.bz2",
    builtin_domestic_urls: &[],
    size: 10_014_197,
    sha256: "0f88371565a06372889c76266e253abd1b415fcc6f98232cabd968933efb0711",
};

#[allow(dead_code)]
pub const ASSET_SHERPA_WIN_X64: AssetSpec = AssetSpec {
    id: "sherpa-onnx-v1.13.8-win-x64",
    official_url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.13.8/sherpa-onnx-v1.13.8-win-x64-shared-MT-Release-lib.tar.bz2",
    builtin_domestic_urls: &[],
    size: 8_032_957,
    sha256: "b8eedf41bd6d3779218887b48367bb7a3ece5aaa7667f01f69ee823a12b0a9e7",
};

#[allow(dead_code)]
pub const ASSET_SHERPA_WIN_ARM64: AssetSpec = AssetSpec {
    id: "sherpa-onnx-v1.13.8-win-arm64",
    official_url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.13.8/sherpa-onnx-v1.13.8-win-arm64-shared-MT-Release-lib.tar.bz2",
    builtin_domestic_urls: &[],
    size: 7_622_849,
    sha256: "22cd2b2b5e35c1132abc74a91ee77f683645437382617af6a4bd5818b9c509f4",
};

#[allow(dead_code)]
pub const ASSET_ZIPVOICE_INT8: AssetSpec = AssetSpec {
    id: "sherpa-zipvoice-int8-zh-en",
    official_url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/sherpa-onnx-zipvoice-distill-int8-zh-en-emilia.tar.bz2",
    builtin_domestic_urls: &[],
    size: 109_162_785,
    sha256: "77219c8b40f4ee8d73a7f902305ff6c1128ef9b54461c41b4ca6ed890b6c2803",
};

#[allow(dead_code)]
pub const ASSET_ZIPVOICE_FP32: AssetSpec = AssetSpec {
    id: "sherpa-zipvoice-fp32-zh-en",
    official_url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/sherpa-onnx-zipvoice-distill-fp32-zh-en-emilia.tar.bz2",
    builtin_domestic_urls: &[],
    size: 477_800_463,
    sha256: "3b6729d03bf4ba64deeec113048bdbbe55dbc30580b609be76342e0099fd23a8",
};

#[allow(dead_code)]
pub const ASSET_ZIPVOICE_VOCODER: AssetSpec = AssetSpec {
    id: "sherpa-vocos-24khz",
    official_url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/vocoder-models/vocos_24khz.onnx",
    builtin_domestic_urls: &[],
    size: 54_157_409,
    sha256: "bcb3b970e384161c4d634f0bb9e999ff1c471b34c9bc0b1049a5014065ed3cc0",
};

#[allow(dead_code)]
pub const ASSET_SENSE_VOICE_INT8: AssetSpec = AssetSpec {
    id: "sherpa-sense-voice-int8",
    official_url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2",
    builtin_domestic_urls: &[],
    size: 163_002_883,
    sha256: "7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e",
};

#[allow(dead_code)]
pub const ASSET_SPEECH_CPP_MACOS_ARM64: AssetSpec = AssetSpec {
    id: "speech-cpp-v0.20.3-macos-arm64",
    official_url: "https://github.com/nyosegawa/speech.cpp/releases/download/v0.20.3/speech-0.20.3-macos-arm64-metal.zip",
    builtin_domestic_urls: &[],
    size: 7_305_581,
    sha256: "5e572f8b8fa0c000ada1bebea43a8afb4155fc99d570368375d26d4fe4d8ed22",
};

#[allow(dead_code)]
pub const ASSET_SPEECH_CPP_WIN_X64: AssetSpec = AssetSpec {
    id: "speech-cpp-v0.20.3-win-x64",
    official_url: "https://github.com/nyosegawa/speech.cpp/releases/download/v0.20.3/speech-0.20.3-windows-x64-vulkan.zip",
    builtin_domestic_urls: &[],
    size: 21_526_457,
    sha256: "e4e7c6d9d8e4d136f0dd5227088a5bcbe2f360810c33c42697c047a409d72089",
};

#[allow(dead_code)]
pub const ASSET_QWEN3_TTS_0_6B_Q6_K: AssetSpec = AssetSpec {
    id: "qwen3-tts-0.6b-customvoice-q6_k",
    official_url: "https://huggingface.co/sakasegawa/Qwen3-TTS-12Hz-0.6B-CustomVoice-GGUF/resolve/fd9df9364613a92a86b4137074bc281204823033/Qwen3-TTS-12Hz-0.6B-CustomVoice-Q6_K.gguf",
    builtin_domestic_urls: &[
        "https://hf-mirror.com/sakasegawa/Qwen3-TTS-12Hz-0.6B-CustomVoice-GGUF/resolve/fd9df9364613a92a86b4137074bc281204823033/Qwen3-TTS-12Hz-0.6B-CustomVoice-Q6_K.gguf",
    ],
    size: 994_183_424,
    sha256: "417a2e42aaa992cc1d3eb8aad48fe5bafa78af0c3eaeccc0d8c068a20d4045c5",
};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MirrorManifest {
    #[serde(default)]
    pub assets: HashMap<String, Vec<String>>,
    #[serde(default)]
    pub bergamot_bases: Vec<String>,
    #[serde(default)]
    pub github_prefixes: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteProbeSummary {
    pub configured: String,
    pub effective: String,
    pub domestic_ms: Option<u64>,
    pub official_ms: Option<u64>,
    pub mirror_manifest_loaded: bool,
}

