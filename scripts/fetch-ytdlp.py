#!/usr/bin/env python3
"""Fetch the standalone binaries the video download feature needs.

Three components are bundled into the app so downloading works without any
tooling installed on the user's machine:

- yt-dlp   the downloader itself
- quickjs  a JavaScript engine; yt-dlp needs one to solve YouTube's
           signature challenges (without it even progressive MP4 fails)
- ffmpeg   merges the separate video/audio streams yt-dlp downloads

Run manually or via scripts/build-app.mjs before packaging. Each component is
skipped when the local copy already matches the latest release tag.
"""
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEST = os.path.join(ROOT, 'src-tauri', 'resources', 'bin')
TAG_FILE = os.path.join(DEST, '.tags.json')

USER_AGENT = 'plip-build'

# The GitHub API answers an unauthenticated request at a rate that a
# shared build machine runs into easily. A token raises that limit a
# long way, so one is used when the environment offers it.
GITHUB_TOKEN = os.environ.get('GITHUB_TOKEN', '')


def api_headers() -> dict:
    headers = {'User-Agent': USER_AGENT, 'Accept': 'application/vnd.github+json'}
    if GITHUB_TOKEN:
        headers['Authorization'] = f'Bearer {GITHUB_TOKEN}'
    return headers


def fetch(url: str, dest: str) -> None:
    req = urllib.request.Request(url, headers={'User-Agent': USER_AGENT})
    with urllib.request.urlopen(req, timeout=300) as response, open(dest, 'wb') as out:
        shutil.copyfileobj(response, out)


def latest_release(repo: str) -> dict:
    """The newest release of a repository.

    The API refuses an unauthenticated request that runs into its rate
    limit, and a build machine shares its address with many others. The
    release page itself answers with the same information and has no
    limit, so it is read first and the API is only asked when the page
    cannot be parsed.
    """
    data = release_from_page(repo)
    if data:
        return data
    url = f'https://api.github.com/repos/{repo}/releases/latest'
    for attempt in range(4):
        req = urllib.request.Request(url, headers=api_headers())
        try:
            with urllib.request.urlopen(req, timeout=30) as response:
                return json.loads(response.read())
        except urllib.error.HTTPError as error:
            if error.code not in (403, 429):
                raise
            wait = 20 * (attempt + 1)
            print(f'{repo}: the API is rate limited, waiting {wait}s', flush=True)
            time.sleep(wait)
    raise RuntimeError(f'The GitHub API stayed rate limited for {repo}.')


def release_from_page(repo: str) -> dict | None:
    """The newest release, read from the pages that show it.

    The pages are not the API, so they answer no matter how many machines
    share the address. The list of assets is a page of its own, and it
    carries the name and the address of each of them.
    """
    tag = release_tag(repo)
    if not tag:
        return None
    try:
        req = urllib.request.Request(
            f'https://github.com/{repo}/releases/expanded_assets/{tag}',
            headers={'User-Agent': USER_AGENT})
        with urllib.request.urlopen(req, timeout=30) as response:
            page = response.read().decode('utf-8', 'replace')
    except (urllib.error.URLError, OSError):
        return None
    assets = []
    for match in re.finditer(
        r'href="(/' + re.escape(repo) + r'/releases/download/[^"]+)"', page
    ):
        href = match.group(1)
        name = href.rsplit('/', 1)[-1]
        assets.append({'name': name, 'browser_download_url': f'https://github.com{href}'})
    if not assets:
        return None
    return {'tag_name': tag, 'assets': assets}


def release_tag(repo: str) -> str:
    """The name of the newest release of a repository."""
    try:
        req = urllib.request.Request(
            f'https://github.com/{repo}/releases/latest',
            headers={'User-Agent': USER_AGENT})
        with urllib.request.urlopen(req, timeout=30) as response:
            page = response.read().decode('utf-8', 'replace')
    except (urllib.error.URLError, OSError):
        return ''
    # The page carries a template with the same shape, so only a name
    # that looks like a real tag is taken.
    for match in re.finditer(r'/releases/tag/([^"\'/?]+)', page):
        name = match.group(1)
        if name and name != '*name':
            return name
    return ''


def asset_of(data: dict, name: str) -> dict | None:
    return next((a for a in data.get('assets', []) if a['name'] == name), None)


def read_tags() -> dict:
    try:
        with open(TAG_FILE) as handle:
            return json.load(handle)
    except (OSError, ValueError):
        return {}


def write_tags(tags: dict) -> None:
    with open(TAG_FILE, 'w') as out:
        json.dump(tags, out, indent=2, sort_keys=True)


def arch() -> str:
    # os.uname() does not exist on Windows; platform.machine() works everywhere.
    machine = platform.machine().lower()
    return 'aarch64' if machine in ('arm64', 'aarch64') else 'x86_64'


def binary_name(system: str, name: str) -> str:
    """Windows needs the .exe suffix for the bundled binary to run."""
    return f'{name}.exe' if system == 'win32' else name


def make_executable(dest: str) -> None:
    """Make a downloaded binary usable inside the app bundle.

    macOS refuses to run a file that still carries the quarantine attribute
    of its download, and on Apple Silicon every executable has to be signed.
    The app bundle itself is signed ad-hoc, so the helpers are signed the
    same way.
    """
    os.chmod(dest, 0o755)
    if platform.system() != 'Darwin':
        return
    subprocess.run(['xattr', '-cr', dest], check=False)
    # Do not clobber a Developer ID signature (applied during release/notarization)
    # with an ad-hoc signature when build-app.mjs re-runs fetch-ytdlp.py.
    inspect = subprocess.run(['codesign', '-dvv', dest], capture_output=True, text=True, check=False)
    if 'Authority=Developer ID Application:' in (inspect.stderr or ''):
        return
    subprocess.run(['codesign', '--force', '--sign', '-', dest], check=False)


def install_ytdlp(system: str, tags: dict) -> bool:
    """yt-dlp ships a single universal macOS binary and Windows builds."""
    data = latest_release('yt-dlp/yt-dlp')
    tag = data['tag_name']
    if tags.get('yt-dlp') == tag:
        print(f'yt-dlp {tag} already fetched')
        return True
    machine = arch()
    if system == 'darwin':
        asset = asset_of(data, 'yt-dlp_macos')
        if not asset:
            print('yt-dlp_macos not found in the latest release')
            return False
        dest = os.path.join(DEST, binary_name(system, 'yt-dlp'))
        print(f'downloading yt-dlp {tag} ({asset.get("size", 0) // 1024 // 1024}MB)...')
        fetch(asset['browser_download_url'], dest)
    elif system == 'win32':
        # The Windows release ships two kinds of build: `yt-dlp_win.zip` is a
        # PyInstaller *onedir* bundle whose executable only works next to its
        # `_internal` folder, and the single-file builds, which are the ones
        # that can be bundled next to the app.
        names = {
            'x86_64': 'yt-dlp.exe',
            'aarch64': 'yt-dlp_arm64.exe',
        }
        asset_name = names.get(machine)
        if not asset_name:
            print(f'no yt-dlp build for windows/{machine}, skipping')
            return True
        asset = asset_of(data, asset_name)
        if not asset:
            print(f'{asset_name} not found in yt-dlp {tag}')
            return False
        dest = os.path.join(DEST, binary_name(system, 'yt-dlp'))
        print(f'downloading yt-dlp {tag} ({asset.get("size", 0) // 1024 // 1024}MB)...')
        fetch(asset['browser_download_url'], dest)
    elif system == 'linux':
        # Linux has its own standalone builds. They are what the app
        # bundles, so the downloader is there on Linux too.
        names = {
            'x86_64': 'yt-dlp_linux',
            'aarch64': 'yt-dlp_linux_aarch64',
        }
        asset_name = names.get(machine)
        if not asset_name:
            print(f'no yt-dlp build for linux/{machine}, skipping')
            return True
        asset = asset_of(data, asset_name)
        if not asset:
            print(f'{asset_name} not found in yt-dlp {tag}')
            return False
        dest = os.path.join(DEST, binary_name(system, 'yt-dlp'))
        print(f'downloading yt-dlp {tag} ({asset.get("size", 0) // 1024 // 1024}MB)...')
        fetch(asset['browser_download_url'], dest)
    else:
        print(f'unsupported platform {system}, skipping yt-dlp')
        return True
    make_executable(dest)
    tags['yt-dlp'] = tag
    return True


def install_quickjs(system: str, tags: dict) -> bool:
    """quickjs-ng provides a small standalone engine (about 1MB)."""
    data = latest_release('quickjs-ng/quickjs')
    tag = data['tag_name']
    if tags.get('quickjs') == tag:
        print(f'quickjs {tag} already fetched')
        return True
    machine = arch()
    names = {
        'darwin': {'aarch64': 'qjs-darwin-arm64', 'x86_64': 'qjs-darwin-x86_64'},
        'linux': {'aarch64': 'qjs-linux-aarch64', 'x86_64': 'qjs-linux-x86_64'},
        'win32': {'aarch64': 'qjs-windows-x86_64.exe', 'x86_64': 'qjs-windows-x86_64.exe'},
    }
    asset_name = names.get(system, {}).get(machine)
    if not asset_name:
        print(f'no quickjs build for {system}/{machine}, skipping')
        return True
    asset = asset_of(data, asset_name)
    if not asset:
        print(f'{asset_name} not found in quickjs {tag}')
        return False
    dest = os.path.join(DEST, binary_name(system, 'qjs'))
    print(f'downloading quickjs {tag} ({asset.get("size", 0) // 1024 // 1024}KB)...')
    fetch(asset['browser_download_url'], dest)
    make_executable(dest)
    tags['quickjs'] = tag
    return True


def install_ffmpeg(system: str, tags: dict) -> bool:
    """A static ffmpeg build; yt-dlp needs it to merge separate streams."""
    data = latest_release('eugeneware/ffmpeg-static')
    tag = data['tag_name']
    if tags.get('ffmpeg') == tag:
        print(f'ffmpeg {tag} already fetched')
        return True
    machine = arch()
    names = {
        'darwin': {'aarch64': 'ffmpeg-darwin-arm64', 'x86_64': 'ffmpeg-darwin-x64'},
        'linux': {'aarch64': 'ffmpeg-linux-arm64', 'x86_64': 'ffmpeg-linux-x64'},
        'win32': {'aarch64': 'ffmpeg-win32-x64', 'x86_64': 'ffmpeg-win32-x64'},
    }
    asset_name = names.get(system, {}).get(machine)
    if not asset_name:
        print(f'no ffmpeg build for {system}/{machine}, skipping')
        return True
    asset = asset_of(data, asset_name)
    if not asset:
        print(f'{asset_name} not found in ffmpeg {tag}')
        return False
    dest = os.path.join(DEST, binary_name(system, 'ffmpeg'))
    print(f'downloading ffmpeg {tag} ({asset.get("size", 0) // 1024 // 1024}MB)...')
    fetch(asset['browser_download_url'], dest)
    make_executable(dest)
    tags['ffmpeg'] = tag
    return True


def main() -> int:
    os.makedirs(DEST, exist_ok=True)
    system = sys.platform
    tags = read_tags()
    ok = True
    for installer in (install_ytdlp, install_quickjs, install_ffmpeg):
        if not installer(system, tags):
            ok = False
    if system == 'darwin':
        # A binary that was fetched by an earlier run still carries the
        # quarantine flag of its download and no signature, so it cannot run
        # inside the bundle until it is prepared again.
        for name in ('yt-dlp', 'qjs', 'ffmpeg'):
            dest = os.path.join(DEST, name)
            if os.path.isfile(dest):
                make_executable(dest)
    write_tags(tags)
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
