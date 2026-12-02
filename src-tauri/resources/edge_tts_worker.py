import asyncio
import json
import os
import sys
import edge_tts


async def handle_request(req: dict) -> dict:
    req_id = req.get("id", 0)
    text = str(req.get("text", "")).strip()
    voice = str(req.get("voice", "zh-CN-XiaoxiaoNeural")).strip() or "zh-CN-XiaoxiaoNeural"
    rate = str(req.get("rate", "+0%")).strip() or "+0%"
    out_path = str(req.get("outPath", "")).strip()

    if not text or not out_path:
        return {"id": req_id, "ok": False, "error": "Invalid synthesis request"}

    tmp_path = out_path + ".tmp"
    last_err = None
    for attempt in range(2):
        try:
            comm = edge_tts.Communicate(text=text, voice=voice, rate=rate)
            await comm.save(tmp_path)
            if os.path.isfile(tmp_path) and os.path.getsize(tmp_path) > 100:
                os.replace(tmp_path, out_path)
                return {"id": req_id, "ok": True, "bytes": os.path.getsize(out_path)}
            last_err = "Empty audio stream"
        except Exception as exc:
            last_err = str(exc)
            if os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass
            if attempt == 0:
                await asyncio.sleep(0.25)

    return {"id": req_id, "ok": False, "error": last_err or "Edge TTS synthesis failed"}


async def main():
    print(json.dumps({"ready": True, "version": getattr(edge_tts, "__version__", "7.3.1")}), flush=True)
    loop = asyncio.get_running_loop()

    while True:
        raw_line = await loop.run_in_executor(None, sys.stdin.readline)
        if not raw_line:
            break
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            resp = await handle_request(req)
        except Exception as exc:
            resp = {"id": 0, "ok": False, "error": str(exc)}
        print(json.dumps(resp), flush=True)


if __name__ == "__main__":
    asyncio.run(main())
