#![allow(dead_code)]
use std::os::raw::{c_char, c_float, c_void};

// ---- sherpa-onnx v1.13.8 C API structs ----

#[repr(C)]
#[derive(Clone, Copy)]
pub(super) struct SherpaOnnxOfflineTtsVitsModelConfig {
    pub(super) model: *const c_char,
    pub(super) lexicon: *const c_char,
    pub(super) tokens: *const c_char,
    pub(super) data_dir: *const c_char,
    pub(super) noise_scale: c_float,
    pub(super) noise_scale_w: c_float,
    pub(super) length_scale: c_float,
    pub(super) dict_dir: *const c_char,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(super) struct SherpaOnnxOfflineTtsMatchaModelConfig {
    pub(super) acoustic_model: *const c_char,
    pub(super) vocoder: *const c_char,
    pub(super) lexicon: *const c_char,
    pub(super) tokens: *const c_char,
    pub(super) data_dir: *const c_char,
    pub(super) noise_scale: c_float,
    pub(super) length_scale: c_float,
    pub(super) dict_dir: *const c_char,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(super) struct SherpaOnnxOfflineTtsKokoroModelConfig {
    pub(super) model: *const c_char,
    pub(super) voices: *const c_char,
    pub(super) tokens: *const c_char,
    pub(super) data_dir: *const c_char,
    pub(super) length_scale: c_float,
    pub(super) dict_dir: *const c_char,
    pub(super) lexicon: *const c_char,
    pub(super) lang: *const c_char,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(super) struct SherpaOnnxOfflineTtsKittenModelConfig {
    pub(super) model: *const c_char,
    pub(super) voices: *const c_char,
    pub(super) tokens: *const c_char,
    pub(super) data_dir: *const c_char,
    pub(super) length_scale: c_float,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(super) struct SherpaOnnxOfflineTtsZipvoiceModelConfig {
    pub(super) tokens: *const c_char,
    pub(super) encoder: *const c_char,
    pub(super) decoder: *const c_char,
    pub(super) vocoder: *const c_char,
    pub(super) data_dir: *const c_char,
    pub(super) lexicon: *const c_char,
    pub(super) feat_scale: c_float,
    pub(super) t_shift: c_float,
    pub(super) target_rms: c_float,
    pub(super) guidance_scale: c_float,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(super) struct SherpaOnnxOfflineTtsPocketModelConfig {
    pub(super) lm_flow: *const c_char,
    pub(super) lm_main: *const c_char,
    pub(super) encoder: *const c_char,
    pub(super) decoder: *const c_char,
    pub(super) text_conditioner: *const c_char,
    pub(super) vocab_json: *const c_char,
    pub(super) token_scores_json: *const c_char,
    pub(super) voice_embedding_cache_capacity: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(super) struct SherpaOnnxOfflineTtsSupertonicModelConfig {
    pub(super) duration_predictor: *const c_char,
    pub(super) text_encoder: *const c_char,
    pub(super) vector_estimator: *const c_char,
    pub(super) vocoder: *const c_char,
    pub(super) tts_json: *const c_char,
    pub(super) unicode_indexer: *const c_char,
    pub(super) voice_style: *const c_char,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(super) struct SherpaOnnxOfflineTtsModelConfig {
    pub(super) vits: SherpaOnnxOfflineTtsVitsModelConfig,
    pub(super) num_threads: i32,
    pub(super) debug: i32,
    pub(super) provider: *const c_char,
    pub(super) matcha: SherpaOnnxOfflineTtsMatchaModelConfig,
    pub(super) kokoro: SherpaOnnxOfflineTtsKokoroModelConfig,
    pub(super) kitten: SherpaOnnxOfflineTtsKittenModelConfig,
    pub(super) zipvoice: SherpaOnnxOfflineTtsZipvoiceModelConfig,
    pub(super) pocket: SherpaOnnxOfflineTtsPocketModelConfig,
    pub(super) supertonic: SherpaOnnxOfflineTtsSupertonicModelConfig,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(super) struct SherpaOnnxOfflineTtsConfig {
    pub(super) model: SherpaOnnxOfflineTtsModelConfig,
    pub(super) rule_fsts: *const c_char,
    pub(super) max_num_sentences: i32,
    pub(super) rule_fars: *const c_char,
    pub(super) silence_scale: c_float,
}

#[repr(C)]
pub(super) struct SherpaOnnxWave {
    pub(super) samples: *const c_float,
    pub(super) sample_rate: i32,
    pub(super) num_samples: i32,
}

#[repr(C)]
pub(super) struct SherpaOnnxGeneratedAudio {
    pub(super) samples: *const c_float,
    pub(super) n: i32,
    pub(super) sample_rate: i32,
}

#[repr(C)]
pub(super) struct SherpaOnnxGenerationConfig {
    pub(super) silence_scale: c_float,
    pub(super) speed: c_float,
    pub(super) sid: i32,
    pub(super) reference_audio: *const c_float,
    pub(super) reference_audio_len: i32,
    pub(super) reference_sample_rate: i32,
    pub(super) reference_text: *const c_char,
    pub(super) num_steps: i32,
    pub(super) extra: *const c_char,
}

pub(super) type FnCreateOfflineTts =
    unsafe extern "C" fn(*const SherpaOnnxOfflineTtsConfig) -> *const c_void;
pub(super) type FnDestroyOfflineTts = unsafe extern "C" fn(*const c_void);
pub(super) type FnReadWave = unsafe extern "C" fn(*const c_char) -> *const SherpaOnnxWave;
pub(super) type FnFreeWave = unsafe extern "C" fn(*const SherpaOnnxWave);
pub(super) type FnGenerateWithConfig = unsafe extern "C" fn(
    *const c_void,
    *const c_char,
    *const SherpaOnnxGenerationConfig,
    *const c_void,
    *const c_void,
) -> *const SherpaOnnxGeneratedAudio;
pub(super) type FnDestroyGeneratedAudio = unsafe extern "C" fn(*const SherpaOnnxGeneratedAudio);

#[cfg(plip_ios_sherpa_static)]
extern "C" {
    pub(super) fn SherpaOnnxCreateOfflineTts(config: *const SherpaOnnxOfflineTtsConfig) -> *const c_void;
    pub(super) fn SherpaOnnxDestroyOfflineTts(tts: *const c_void);
    pub(super) fn SherpaOnnxReadWave(filename: *const c_char) -> *const SherpaOnnxWave;
    pub(super) fn SherpaOnnxFreeWave(wave: *const SherpaOnnxWave);
    pub(super) fn SherpaOnnxOfflineTtsGenerateWithConfig(
        tts: *const c_void,
        text: *const c_char,
        config: *const SherpaOnnxGenerationConfig,
        callback: *const c_void,
        arg: *const c_void,
    ) -> *const SherpaOnnxGeneratedAudio;
    pub(super) fn SherpaOnnxDestroyOfflineTtsGeneratedAudio(audio: *const SherpaOnnxGeneratedAudio);
}

