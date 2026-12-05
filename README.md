# Fastmail to Gmail importer

Import Fastmail ZIP exports containing `.eml` messages into your own Gmail account. Each person deploys a private copy of the web app. No configuration file is required.

## Deploy and import

1. Sign in to the destination Google account and create a project in [Apps Script](https://script.google.com/).
2. Copy `Code.gs` and `appsscript.json` into the project. To see the [manifest](https://developers.google.com/apps-script/concepts/manifests), enable **Show "appsscript.json" manifest file in editor** in Project Settings.
3. [Deploy as a web app](https://developers.google.com/apps-script/guides/web#deploy_a_script_as_a_web_app). Keep **Execute as** set to **Me** and **Who has access** set to **Only myself**. Authorize the requested permissions.
4. Open the web app and check the destination address. Choose the original Fastmail ZIPs and select **Start or resume import**. Keep the tab open. To resume later, select the same ZIPs again.

The importer reads the folder from each filename. For example, `user_example_test_2024-Jan-01_Archive_2020_ABCD.zip` maps to `Fastmail Archive/2020`. Inbox, Sent, Sent Items and Trash map to the corresponding Gmail folders. Other folders become labels. Only select Trash exports if you want those messages in Gmail Trash.

## Optional settings

Copy `.env.example` to `.env` locally and fill in the settings you need.

| Setting | Effect |
| --- | --- |
| `GMAIL_MAILBOX` | Refuses to run if the deploying account differs from this address. |
| `FASTMAIL_ZIP_PREFIX` | Accepts only ZIPs with this filename prefix before the date, such as `user_example_test`. This checks the filename only. |
| `TIME_ZONE` | Sets the Apps Script time zone. Defaults to UTC. |

Run `node build.cjs` with Node.js 22 or newer and deploy the two files in `dist/`. Rebuild and redeploy after changing settings. The generated files contain your settings, so keep them private. Git ignores both `.env` and `dist/`.

Run `node --test importer.test.cjs` to test locally with simulated Google services.
