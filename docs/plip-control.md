# Plip control service

The service runs on `tx` as `plip-control.service`. Nginx exposes `https://plip.ycheung.cn`. The Node process listens on `127.0.0.1:8797` and uses the service's systemd state directory for the live release and pseudonymous account records.

## Release management

Open `/admin` and sign in as `plip-admin`. Fill in the current version, release notes, and per-platform download links. Use the desktop update section to enter signed artifacts. `GET /api/releases/latest` returns the published manifest. `GET /api/updates/{target}/{arch}/{current_version}` returns a newer build or HTTP 204.

Tauri desktop updates use the signed updater artifact and its `.sig` contents. Put a DMG in `downloads.macos` for manual installation, and its corresponding signed `.app.tar.gz` and signature in `platforms.darwin-aarch64` for in-app updates. Windows NSIS installers and Linux AppImages can use their platform entry in the same manifest. iOS and App Store Mac builds receive updates through the App Store or TestFlight.

To publish another desktop build of the same version, increment the platform entry's `build` integer and sign the updater artifact with `pnpm tauri signer sign --app-version 1.0.2+build.19 <artifact>` using that version and build. Set `PLIP_UPDATE_BUILD` when running `pnpm app:release:mac` to set the bundle's build and stage a matching signature. The Package Plip workflow takes the Windows and Linux build number through its `desktop_build` input. Older desktop clients that do not send a build number need a one-time reinstall to receive same-version updates.

When manually archiving a Mac app, run `COPYFILE_DISABLE=1 tar -czf Plip.app.tar.gz Plip.app` from the app's parent directory. This keeps AppleDouble metadata out of the updater archive.

The backend keeps only the current release. Keep the signing key in the release build environment. Packages can be hosted on GitHub Releases or served from the root-owned `/var/www/plip-downloads` directory on `tx`.

## OAuth

- Apple requires a Services ID associated with Plip's primary App ID, team and key IDs, and the Sign in with Apple private key. Register `https://plip.ycheung.cn/api/apple/callback`. Set `APPLE_CLIENT_ID`, `APPLE_TEAM_ID`, and `APPLE_KEY_ID` in the service environment. Add `LoadCredential=apple-key:/etc/plip-control/apple-key.p8` in a systemd service drop-in and set `APPLE_PRIVATE_KEY_FILE=/run/credentials/plip-control.service/apple-key` in the environment.
- Google requires a Web OAuth client and its secret. Register `https://plip.ycheung.cn/api/google/callback`. The server must be able to reach the Google token and signing-key endpoints.

The public `/api/auth/providers` endpoint reports which providers are configured. Each configured provider has `POST /api/{provider}/start` and `POST /api/{provider}/status`. Start returns the system browser URL and an opaque poll token. Send the token using the Authorization bearer header, then use the returned identity only when status is complete. Keep `PLIP_IDENTITY_KEY` stable across deployments so returning accounts retain their identifier.

Windows, Linux, Android, and separately distributed macOS builds use the hosted Apple broker. Override its HTTPS origin with the `PLIP_APPLE_AUTH_ORIGIN` build environment variable when self-hosting. Apple store builds use native Apple login. For a web app on a separate origin, build with `VITE_PLIP_APPLE_AUTH_ORIGIN` and list its exact origin in the server's comma-separated `PLIP_WEB_ORIGINS` setting.

## Mobile model accounts

Model authorization lives in **My → Conversation model**. It has separate credentials from Plip sign-in and cloud sync. The API-key connection is still available for each provider.

- ChatGPT uses Sign in with ChatGPT for eligible subscriptions. The system browser returns to an HTTP listener bound to the device's loopback address. The native app stores the provider credential in the OS credential store.
- Gemini requires the build variable `PLIP_GEMINI_PROJECT` and a Google Cloud project with billing and the Vertex AI API enabled. Configure the OAuth consent screen for the Cloud Platform scope and grant each intended user `aiplatform.endpoints.predict` and `serviceusage.services.use` in the project. Use the existing native iOS OAuth client and URL scheme. For Android, register the package and signing certificate fingerprint with an Android OAuth client and use a device with Google Play services.
- Claude uses Anthropic Console Linked Billing. Register an Anthropic OAuth app and workload identity for client assertions. Register `https://plip.ycheung.cn/api/claude-linked/callback` as its redirect URI. Set `PLIP_CLAUDE_CLIENT_ID`, `PLIP_CLAUDE_ASSERTION_AUDIENCE`, `PLIP_CLAUDE_ASSERTION_FILE` (a current assertion at an absolute path), and `PLIP_CLAUDE_STORAGE_KEY` (a stable secret of at least 32 bytes). Set `PLIP_CLAUDE_PROFILES_FILE` to a private JSON object file mapping each device enrollment code shown in Plip to a pre-enrolled Anthropic `uprof_...` identifier. Keep the assertion rotated and enroll one device per linked organization. Console admins approve the billing relationship in the browser. Users can authorize again when the vendor token expires.

## Web library sync

The web reader syncs through Dropbox only.

Register a Dropbox scoped-access app with **App Folder** access and enable `files.metadata.read`, `files.content.read`, and `files.content.write`. Allow public clients for PKCE and register the reader's exact callback URL, including the path and trailing slash, such as `https://plip.ycheung.cn/app/`. Set the public app key as `VITE_PLIP_DROPBOX_APP_KEY` when building the web reader.

After the provider is connected, the reader syncs automatically after book imports, metadata and reading progress edits, notes, bookmarks, translations, or deletions. It also syncs when it starts or returns to the foreground, and from **Sync now**. The browser holds access tokens only in memory and sends sync data directly to the connected provider. Each book has a `plip-book-v2-` sidecar for its metadata, progress, notes, bookmarks, translations, and tasks. The original file and offline assets travel as separate files referenced by that sidecar. A private `plip-device-channel-v1.key` credential shared through the Dropbox App Folder connects the devices to the notification channel, so peers can pull updated sidecars promptly.
