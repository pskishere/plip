# Plip sign-in

Reading statistics are scoped to the signed-in account. Apple sign-in on Apple platforms retains its native iCloud integration.

## Google

- **Windows, macOS, Linux** use the system browser and a PKCE loopback callback. Set `PLIP_GOOGLE_DESKTOP_CLIENT_SECRET` from the Desktop OAuth client before building. To use your own Desktop client, also set `PLIP_GOOGLE_CLIENT_ID`. Keep the downloaded client JSON out of the repository.
- **iOS** uses the system sign-in sheet and the iOS OAuth client registered for `com.pskishere.plip`. If you change the client or bundle ID, update the Swift client ID, callback scheme, and Xcode URL types together.
- **Android** uses Credential Manager. Create an Android OAuth client for `com.pskishere.plip` and the SHA-1 of the signing certificate. A debug and a release signer require separate clients. An alternate Google project also needs its Web client ID in `PLIP_GOOGLE_ANDROID_SERVER_CLIENT_ID`.
- **Web** uses Google Identity Services. The bundled local configuration covers `http://127.0.0.1:5173` and `http://localhost:5173`. For a hosted build, register its exact origin in Google Cloud and build with `VITE_GOOGLE_WEB_CLIENT_ID`.

The package workflow reads the Desktop secret from GitHub Actions secrets and the hosted Web client ID from Actions variables. While the project's consent screen is in testing mode, use an account listed in its test audience.

## Apple on Windows

Create a Services ID associated with Plip's Sign in with Apple App ID. Register your HTTPS domain and the return URL `https://your-domain/api/apple/callback`. Create the corresponding Sign in with Apple private key.

Run `node server/apple-sign-in.mjs` on one persistent Node.js instance behind HTTPS. Forward `/api/apple/` to the service, which listens on `127.0.0.1:8787` by default. Set `APPLE_CLIENT_ID` to the Services ID, `APPLE_CALLBACK_URL` to the exact return URL, and `APPLE_TEAM_ID`, `APPLE_KEY_ID`, and `APPLE_PRIVATE_KEY` in the server environment. Keep the Apple private key on the server. A service restart cancels any sign-ins in progress.

Set `PLIP_APPLE_AUTH_ORIGIN` to the HTTPS origin when building the Windows app.
