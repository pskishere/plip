# Plip control service

The service runs on `tx` as `plip-control.service`. Nginx exposes `https://plip.ycheung.cn`. The Node process listens on `127.0.0.1:8797` and uses the service's systemd state directory for the live release and pseudonymous account records.

## Release management

Open `/admin` and sign in as `plip-admin`. Fill in the current version, release notes, and per-platform download links. Use the desktop update section to enter signed artifacts. `GET /api/releases/latest` returns the published manifest. `GET /api/updates/{target}/{arch}/{current_version}` returns an update for a newer signed version, or HTTP 204.

Tauri desktop updates use the signed updater artifact and its `.sig` contents. Put a DMG in `downloads.macos` for manual installation, and its corresponding signed `.app.tar.gz` and signature in `platforms.darwin-aarch64` for in-app updates. Windows NSIS installers and Linux AppImages can use their platform entry in the same manifest. At the same version, the download link can change and installed apps keep reporting current. iOS and App Store Mac builds receive updates through the App Store or TestFlight. Use a store link for a mobile store release.

The backend keeps only the current release. Keep the signing key in the release build environment. Packages can be hosted on GitHub Releases or served from the root-owned `/var/www/plip-downloads` directory on `tx`.

## OAuth

- Apple requires a Services ID associated with Plip's primary App ID, team and key IDs, and the Sign in with Apple private key. Register `https://plip.ycheung.cn/api/apple/callback`. Set `APPLE_CLIENT_ID`, `APPLE_TEAM_ID`, and `APPLE_KEY_ID` in the service environment. Add `LoadCredential=apple-key:/etc/plip-control/apple-key.p8` in a systemd service drop-in and set `APPLE_PRIVATE_KEY_FILE=/run/credentials/plip-control.service/apple-key` in the environment.
- Google requires a Web OAuth client and its secret. Register `https://plip.ycheung.cn/api/google/callback`. The server must be able to reach the Google token and signing-key endpoints.

The public `/api/auth/providers` endpoint reports which providers are configured. Each configured provider has `POST /api/{provider}/start` and `POST /api/{provider}/status`. Start returns the system browser URL and an opaque poll token. Send the token using the Authorization bearer header, then use the returned identity only when status is complete. Keep `PLIP_IDENTITY_KEY` stable across deployments so returning accounts retain their identifier.

Windows, Linux, Android, and separately distributed macOS builds use the hosted Apple broker. Override its HTTPS origin with the `PLIP_APPLE_AUTH_ORIGIN` build environment variable when self-hosting. Apple store builds use native Apple login. For a web app on a separate origin, build with `VITE_PLIP_APPLE_AUTH_ORIGIN` and list its exact origin in the server's comma-separated `PLIP_WEB_ORIGINS` setting.
