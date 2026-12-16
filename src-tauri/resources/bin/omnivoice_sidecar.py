"""OmniVoice sidecar for PLiP offline audiobook generation.

Keeps one OmniVoice model loaded per Python process and serves one JSON
request per invocation:

    python3 omnivoice_sidecar.py --mode check
        Prints {"ok": true, "ready": bool, "error": str?} telling whether the
        `omnivoice` package (and torch) can be imported. Exit code 0 either
        way when the check itself ran; nonzero only on unexpected failure.

    python3 omnivoice_sidecar.py --mode tts
        Reads a JSON request from stdin:
        {"text": "...", "instruct": "...", "refAudio": "path.wav",
         "refText": "...", "numStep": 16, "speed": 1.0}
        Loads the model once (cached on disk under PLIP_OMNIVOICE_HOME),
        synthesizes, writes a 24 kHz mono WAV to `outPath`, and prints
        {"ok": true, "bytes": N} to stdout. On failure prints
        {"ok": false, "error": "..."} and exits nonzero.

The first TTS call downloads the model (~3.3 GB) from Hugging Face into
PLIP_OMNIVOICE_HOME (default: ~/.cache/omnivoice). Set HF_ENDPOINT to a
mirror (e.g. https://hf-mirror.com) when huggingface.co is unreachable.
"""

import argparse
import json
import os
import sys

MODEL_REPO = "k2-fsa/OmniVoice"

MODEL_HOME = os.environ.get("PLIP_OMNIVOICE_HOME") or os.path.join(
    os.path.expanduser("~"), ".cache", "omnivoice"
)


def _model_dir() -> str:
    """Local snapshot directory, so a bundled build does not depend on
    whichever cache huggingface_hub happens to default to."""
    return MODEL_HOME


def _check() -> int:
    ready = True
    error = ""
    try:
        import torch  # noqa: F401
    except Exception as exc:  # pragma: no cover - environment probe
        ready = False
        error = f"torch unavailable: {exc}"
    if ready:
        try:
            import omnivoice  # noqa: F401
        except Exception as exc:
            ready = False
            error = f"omnivoice unavailable: {exc}"
    print(json.dumps({"ok": True, "ready": ready, "error": error}))
    return 0


def _best_device() -> str:
    import torch

    if torch.backends.mps.is_available():
        return "mps"
    if torch.cuda.is_available():
        return "cuda"
    return "cpu"


def _tts(request: dict) -> int:
    text = str(request.get("text", "")).strip()
    out_path = str(request.get("outPath", "")).strip()
    if not text or not out_path:
        print(json.dumps({"ok": False, "error": "invalid request"}))
        return 2

    try:
        import torch
        import soundfile as sf
        from omnivoice.models.omnivoice import OmniVoice
    except Exception as exc:
        print(json.dumps({"ok": False, "error": f"omnivoice unavailable: {exc}"}))
        return 2

    device = _best_device()
    os.makedirs(_model_dir(), exist_ok=True)
    model = OmniVoice.from_pretrained(MODEL_REPO, device_map=device, dtype=torch.float16)

    kwargs = {}
    instruct = str(request.get("instruct", "")).strip()
    ref_audio = str(request.get("refAudio", "")).strip()
    ref_text = str(request.get("refText", "")).strip()
    if ref_audio and os.path.isfile(ref_audio):
        kwargs["ref_audio"] = ref_audio
        if ref_text:
            kwargs["ref_text"] = ref_text
    elif instruct:
        kwargs["instruct"] = instruct
    num_step = request.get("numStep")
    if isinstance(num_step, (int, float)) and num_step > 0:
        kwargs["num_step"] = int(num_step)
    speed = request.get("speed")
    if isinstance(speed, (int, float)) and speed > 0:
        kwargs["speed"] = float(speed)

    try:
        with torch.no_grad():
            audios = model.generate(text=text, **kwargs)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": f"generate failed: {exc}"}))
        return 3

    wav = audios[0]
    try:
        wav = wav.detach().cpu().numpy() if hasattr(wav, "detach") else wav
    except Exception:
        pass
    sf.write(out_path, wav, model.sampling_rate)
    print(json.dumps({"ok": True, "bytes": os.path.getsize(out_path)}))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="PLiP OmniVoice sidecar")
    parser.add_argument("--mode", choices=["check", "tts"], required=True)
    args = parser.parse_args()

    if args.mode == "check":
        return _check()

    try:
        request = json.load(sys.stdin)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": f"bad stdin request: {exc}"}))
        return 2
    return _tts(request)


if __name__ == "__main__":
    sys.exit(main())