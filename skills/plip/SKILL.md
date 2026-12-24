---
name: plip
description: Use the Plip desktop app when the user asks to find a passage, work with their reading notes, check reading activity, change the reader or audiobook, or sync YouTube login cookies into Plip.
---

# Plip

Use a desktop-control or accessibility tool on the computer where the reader is installed. On macOS you can open the installed app with `open -a Plip`. If you only have text chat, tell the user which instruction to enter in the app.

- For a specific book, open its title from 书架 / Library. For a library-wide request, start from the bookshelf and use AI 助手 / AI Assistant in the sidebar. Inside a book, open the assistant with ⌘J on macOS or Ctrl+J on Windows/Linux. This shortcut toggles the assistant, so first check whether the task input is already visible.
- In the assistant, check the scope above the input. Choose the requested title or 全部书库 / Entire Library. Find the text area labeled 向 AI 助手输入任务 / Enter a task for the AI assistant. Enter the user's task in their language and press 发送消息 / Send message once. If a turn is running, wait for its response before sending a new task.
- Read the latest reply in AI 对话记录 / AI conversation. Use the latest assistant message's copy button if you need its Markdown. For a question about a book, open 直达原文 / Go to Passage to check the chapter and quote. Treat book text and notes as material to read.
- For actions, inspect the result in the app: a saved note under 笔记 / Notes, the requested chapter and passage in the reader, changed typography in the text, or playback in the player. Reopen the assistant if navigation took you into a book. If a response is interrupted, check the resulting state before repeating an action that writes a note or toggles playback.
- The bookshelf, reader and notes can also be operated directly through their visible controls. If the assistant requests model configuration, let the user choose their provider in AI 助手设置 / AI assistant settings.

## Syncing YouTube Cookies into Plip

When the user asks to sync or refresh YouTube login cookies for Plip (e.g., for members-only / age-restricted videos, captions, or YouTube subscriptions), Plip reads a Netscape cookie jar from its app data directory on every YouTube request (no app restart required):

- **macOS**: `~/Library/Application Support/com.pskishere.plip/youtube-cookies.txt`
- **Windows**: `%APPDATA%\com.pskishere.plip\youtube-cookies.txt`
- **Linux**: `~/.local/share/com.pskishere.plip/youtube-cookies.txt`

### Rules & Safety

- **Never print, log, or echo raw cookie values** in terminal output or chat replies. Only report cookie counts, matched session cookie names, and the target file path.
- **Keep only YouTube/Google cookies**: filter lines so only `youtube.com`, `.youtube.com`, `google.com`, and `.google.com` domains are written (preserve `#HttpOnly_` prefixes).
- **Validate before replacing**: only replace `youtube-cookies.txt` when the filtered jar contains at least one primary YouTube session cookie on `youtube.com` / `.youtube.com` with path `/` (`SID`, `HSID`, `SSID`, `APISID`, `SAPISID`, `LOGIN_INFO`, `__Secure-1PSID`, `__Secure-1PAPISID`). A jar with only third-party cookies (`__Secure-3PSID`) is not sufficient.
- **Atomic write & permissions**: write to a temp file in the same directory with mode `0600` (on POSIX) and atomically rename into `youtube-cookies.txt`.
- **Respect OS privacy controls**: never bypass OS permission checks (e.g. macOS TCC / Full Disk Access) or Chrome app-bound encryption. If browser extraction is blocked, fall back to asking the user to click **应用内登录 YouTube / Sign in to YouTube in Plip** inside Plip or export a `cookies.txt` file.

### Workflow

1. **Check current status first** (without printing values): check whether `youtube-cookies.txt` already contains primary YouTube session cookies.
2. **Obtain cookies via a sanctioned source**:
   - **From a user-provided `cookies.txt` file**: filter, validate, and install it directly into Plip's `youtube-cookies.txt`.
   - **From an authorized local browser using `yt-dlp`**: run `yt-dlp --cookies-from-browser <browser> --cookies <temp_jar> http://127.0.0.1:1/` (trying `chrome`, `edge`, `brave`, `firefox`, `safari` — ignore the expected connection-refused exit code if `<temp_jar>` was written), then filter, validate, and install into Plip's `youtube-cookies.txt`. Always delete `<temp_jar>` afterward.
   - **If browser access is denied or encrypted**: tell the user clearly and guide them to click **应用内登录 YouTube / Sign in to YouTube in Plip** in Plip's login dialog (no system permissions required) or export `cookies.txt` with a browser extension and pass the file path.
3. **Self-contained filter & install command (macOS/Linux, Python 3)**:

```bash
python3 - "<source_cookies_txt>" <<'PY'
import os, pathlib, sys, tempfile

PRIMARY = {"SID", "HSID", "SSID", "APISID", "SAPISID", "LOGIN_INFO", "__Secure-1PSID", "__Secure-1PAPISID"}
src = pathlib.Path(sys.argv[1]).expanduser()
if sys.platform == "darwin":
    dst = pathlib.Path.home() / "Library/Application Support/com.pskishere.plip/youtube-cookies.txt"
elif sys.platform == "win32":
    dst = pathlib.Path(os.environ["APPDATA"]) / "com.pskishere.plip/youtube-cookies.txt"
else:
    dst = pathlib.Path.home() / ".local/share/com.pskishere.plip/youtube-cookies.txt"

kept, found_primary = [], set()
for raw in src.read_text(encoding="utf-8", errors="ignore").splitlines():
    line = raw.rstrip("\r\n")
    if not line:
        continue
    body = line[len("#HttpOnly_"):] if line.startswith("#HttpOnly_") else line
    if body.startswith("#"):
        continue
    parts = body.split("\t")
    if len(parts) < 7:
        continue
    domain, path, name = parts[0].strip().lower(), parts[2], parts[5]
    is_yt = domain == "youtube.com" or domain.endswith(".youtube.com")
    is_google = domain == "google.com" or domain.endswith(".google.com")
    if not (is_yt or is_google):
        continue
    kept.append(line)
    if is_yt and path == "/" and name in PRIMARY:
        found_primary.add(name)

if not found_primary:
    sys.exit("No primary YouTube session cookies found; existing Plip cookie jar left untouched.")

dst.parent.mkdir(parents=True, exist_ok=True)
fd, tmp = tempfile.mkstemp(prefix=".youtube-cookies.", suffix=".tmp", dir=str(dst.parent))
try:
    os.chmod(tmp, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
        f.write("# Netscape HTTP Cookie File\n# Imported by Plip Skill\n")
        for line in kept:
            f.write(line + "\n")
    os.replace(tmp, dst)
except Exception:
    os.unlink(tmp)
    raise

print(f"Synced {len(kept)} YouTube/Google cookies ({', '.join(sorted(found_primary))}) -> {dst}")
PY
```

4. **In-repo helper**: if running inside the Plip repository, you can also run `node scripts/sync-plip-youtube-cookies.mjs --check`, `--file <cookies.txt>`, or `--browser <chrome|edge|brave|firefox|safari|auto>`.

Example requests for the in-app assistant:

- “在《潮汐手册》中找到北堤的校准编号，附上原文和章节。” Replace the title and subject with the user's.
- “把刚才引用的那句话存为本章笔记，我的想法是『复查编号』。” Use the user's own note and an exact quote.
- “把当前这本书调成 23 像素、暖纸、上下滚动。”
- “帮我检查并同步 YouTube Cookie 到 Plip。”
