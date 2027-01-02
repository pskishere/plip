# Plip sign-in

Reading statistics are scoped to the signed-in account. The library itself syncs via user-configured WebDAV storage.

## Apple on Windows

Create a Services ID associated with Plip's Sign in with Apple App ID. Register your HTTPS domain and the return URL `https://your-domain/api/apple/callback`. Create the corresponding Sign in with Apple private key.

Run `node server/apple-sign-in.mjs` on one persistent Node.js instance behind HTTPS. Forward `/api/apple/` to the service, which listens on `127.0.0.1:8787` by default. Set `APPLE_CLIENT_ID` to the Services ID, `APPLE_CALLBACK_URL` to the exact return URL, and `APPLE_TEAM_ID`, `APPLE_KEY_ID`, and `APPLE_PRIVATE_KEY` in the server environment. Keep the Apple private key on the server. A service restart cancels any sign-ins in progress.

Set `PLIP_APPLE_AUTH_ORIGIN` to the HTTPS origin when building the Windows app.

## Gemini on desktop

Create a dedicated Google Cloud project with the Vertex AI API enabled. Configure its OAuth consent screen and a Desktop OAuth client. Give each testing account permission to run Gemini in that project. Build Plip with `PLIP_GEMINI_PROJECT`, `PLIP_GEMINI_CLIENT_ID`, and `PLIP_GEMINI_CLIENT_SECRET`. Keep the client credentials outside source control.

In the build, Gemini is available in the AI model settings. Users authorize through their browser. Gemini requests use the configured Google Cloud project's quota and billing.

## Claude on desktop

Install the [official Claude `ant` CLI](https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart) and select Claude → Account authorization in Plip. The browser signs you in to Claude Console. Plip keeps the CLI's credentials in its own application data directory and uses the associated Claude Console workspace for model requests.
