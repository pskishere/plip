# YouTube import on Android

On Android, Plip lists YouTube channels, playlists and search results over
plain HTTP and imports them as collections. It never shells out to `yt-dlp`
there, so nothing has to be installed on the phone and the app works without a
side-loaded binary.

## What the drawer does on Android

The YouTube drawer has three tabs on Android (`链接导入` / `搜索频道` /
`关注频道`):

- **Link import** takes a video, playlist or channel URL. The app recognises
  which one it is (`识别为：频道`), resolves it over HTTP and lists the items
  with cover, duration and date. Two buttons finish the job: `仅创建合集`
  creates a collection with the selected items waiting to be imported,
  `创建并导入 N 个` creates the collection and imports the videos as books in
  one go.
- **Search channels** searches YouTube for channels and offers `浏览播放列表`
  (the channel's public playlists, with the item count) and `转为合集` (turn
  the channel's uploads into a collection). Both go through the same HTTP
  commands as link import.
- **Following channels** reads the signed-in account's subscriptions. This is
  the only tab that needs a YouTube session; see below.

A collection card shows `N 个条目`, which counts the books already imported
into that collection, and `N 个待导入`, which counts the channel's uploads
waiting to be imported. A freshly converted channel therefore shows
`0 个条目 · 100 个待导入` until the videos are imported one by one.

## Signing in

The subscriptions tab needs the `SID` cookie, and on Android the only place
that cookie exists is the login window inside the app:

1. `登录 YouTube` opens a WebView on Google's sign-in page. The user agent
   deliberately does not carry the embedded-WebView marker, otherwise Google
   refuses to sign in. Two-factor prompts are completed by hand in that
   WebView.
2. `完成登录` reads the cookie jar back through Android's `CookieManager` and
   hands it to Rust, which writes a Netscape cookie jar next to the app's
   data directory. The jar is validated first — it has to contain
   `SID`/`SSID`/`SAPISID` — and only then replaces the stored session, so a
   cancelled window can never drop an existing session.
3. From there the existing desktop path takes over unchanged: the jar is
   parsed into a `Cookie` header and sent with every InnerTube request.

The jar has the same format as a desktop `cookies.txt`, and `导入 cookies.txt`
is offered next to the sign-in button for people who already exported one.

Signed out, the tab says so and offers the sign-in button instead of failing:
`登录后读取你的关注频道 / 关注列表只对已登录的账号可见。`

## What Android still cannot do

- **Downloading the video file** and **extracting an audio track for local
  ASR** both need `yt-dlp`/`ffmpeg`. On Android they are refused with a clear
  message (`当前平台不支持下载 YouTube 视频，请改用字幕导入。`) instead of the
  old "组件未就绪", so the reader knows to import subtitles instead.
- **Reading the subscriptions of a real account** could not be verified on
  the emulator: it needs a Google account with a YouTube session, and the
  emulator has none. Everything up to the point of the session cookie is
  verified — the window opens, Google renders its sign-in page, the cookie
  read-back path and the jar validation are covered by unit tests, and the
  signed-out request is answered with `请先登录 YouTube 账号后再获取订阅频道。`
  (an expired session answers `YouTube 登录状态已失效，请重新登录后再获取订阅频道。`).

## What was verified on the emulator

Android emulator (API 36, x86_64) running the debug APK:

| Step | Result |
|---|---|
| App starts, the YouTube drawer opens | ✅ |
| Following-channels tab, signed out | ✅ "登录后读取你的关注频道" with `登录 YouTube` and `导入 cookies.txt` |
| In-app sign-in window | ✅ Google renders its sign-in page in the WebView, `完成登录` / `取消` below it |
| `取消` in the sign-in window | ✅ the drawer reports "登录窗口没有返回结果：已取消登录" |
| Search a channel | ✅ "共 20 个频道" over HTTP, every row offering `浏览播放列表` and `转为合集` |
| A channel's playlists | ✅ `THE YOUTUBE HALL OF FAME 18 个视频`, `48 Hour Film Fest WINNERS 18`, `JFF48 43`, … |
| Link import of a channel | ✅ recognised as `频道`, resolved to "Jacks films · 7 个视频" with all seven uploads |
| Selecting the uploads | ✅ `全选` ticks all seven, the bar reads `已选 7 / 7 个` and `创建并导入 7 个` becomes available |
| Link import → `仅创建合集` | ✅ the shelf shows the collection "Jacks films" with the channel cover |
| Opening that collection | ✅ "0 个条目 · 7 个待导入", every upload with its own `导入` button |
| Importing a video without captions | ✅ the book is imported, and the shelf explains that the audio track cannot be pulled on this platform instead of failing generically |

Not verified on the device:

- Reading the subscriptions of a real signed-in account (no Google account on
  the emulator).
- Importing a video that *has* captions, which exercises the timedtext
  request. `youtube_caption_cues` is a plain HTTP timedtext call, so Android
  and the desktop run the same code; the host-side check returns the cues
  (286 of them for a 3Blue1Brown video), and the only thing a device adds is
  drawing the reading surface — which is where this emulator dies.

## Running it on an emulator

```bash
SDK=~/AppData/Local/Android/Sdk
# the app's own beforeBuildCommand prepares models with `python3`, which is the
# Microsoft Store stub on Windows and exits 49, so skip it and build separately
pnpm build
pnpm tauri android build --ci --debug --apk --target x86_64 \
  --config '{"build":{"beforeBuildCommand":null}}'

"$SDK/emulator/emulator.exe" -avd medium_phone -no-window -no-audio \
  -no-boot-anim -no-snapshot -gpu swiftshader -accel auto -memory 4096
"$SDK/platform-tools/adb.exe" install -d \
  C:/Users/k/Projects/plip/src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk
```

Two traps worth knowing:

- `adb install` needs a **Windows** path (`C:/Users/...`). A Git Bash path
  (`/c/Users/...`) is rewritten and the install fails silently with
  "failed to stat", leaving the previous APK on the device.
- `adb shell screencap` needs `-p`, and Git Bash rewrites `/sdcard/...`;
  `adb exec-out screencap -p > file.png` is the reliable form.

The emulator on this machine (API 36, x86_64, SwiftShader) segfaults
sporadically while the app renders a list of thumbnails, which ends the run
before the screenshots are written. Re-running the walkthrough usually gets
further; the failure is in `qemu-system-x86_64-headless`, not in the app —
logcat never shows an app-side FATAL or ANR.

Two more traps worth knowing when driving it by hand:

- The drawer's tab row moves with the sheet, so a fixed tap offset goes
  stale the moment the sheet changes height (it sits at y≈1906 in the link
  tab and at y≈450 once a search returns results). Screenshot after every
  step and re-aim.
- The soft keyboard pushes the whole sheet up, so close it with `keyevent 4`
  before reading coordinates off the screen.
