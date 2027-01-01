# Windows Release Code Signing (SignPath Foundation)

This runbook explains how BotArk's Windows release executables are signed with [SignPath.io](https://about.signpath.io/) using a free [SignPath Foundation](https://signpath.org/) open-source certificate, and how the repository owner enables it.

Public policy pages (required by SignPath Foundation):

- Repository home page: [`README.md` → Code signing policy](../README.md#code-signing-policy)
- Official website / download page: [`https://botark.space/#code-signing-policy`](https://botark.space/#code-signing-policy) (source: `site/src/LandingApp.tsx`)

## How the release workflow behaves

The `build (windows-latest)` leg of [`.github/workflows/release.yml`](../.github/workflows/release.yml) checks the SignPath configuration before building:

| SignPath configuration | Behavior |
| :--- | :--- |
| **None** of the 5 values set | Emits a `::notice::`, builds and uploads **unsigned** Windows `.exe` / `.blockmap` / `latest.yml` directly to the draft release — identical to releases before SignPath. |
| **All 5** values set | Builds with `--publish never`, uploads the two unsigned `.exe` files as a workflow artifact, submits a SignPath signing request and waits up to **2 hours** for manual approval, replaces the unsigned `.exe` files with the signed ones, **rebuilds `BotArk-Setup-<version>-x64.exe.blockmap` and rewrites `latest.yml`**, verifies every `.exe` with `Get-AuthenticodeSignature` (`Status -eq 'Valid'` and signer containing `SignPath Foundation`), and only then uploads to the draft release. Any failure stops the job before anything unsigned is published (fail closed). |
| **Partially** set (1–4 values) | Fails immediately with an `::error::` listing the missing names, so a typo never silently ships an unsigned release. |

macOS, Linux, and Android jobs, PR CI, and release asset names are unaffected.

## Signing scope (confirm with SignPath during review)

Only these two outer executables — built by `electron-builder` from this repository's source and `electron-builder.config.cjs` — are submitted to and signed by BotArk's SignPath subscription:

- `BotArk-Setup-<version>-x64.exe` — NSIS installer (assisted, per-user; `deleteAppDataOnUninstall: false`)
- `BotArk-Portable-<version>-x64.exe` — NSIS self-extracting portable build

Both carry `ProductName = "BotArk"` and `ProductVersion = "<package.json version>"`, written by `electron-builder`'s NSIS `VIAddVersionKey` entries, and the Artifact Configuration below enforces both values.

**Included inside those packages but _not_ signed by BotArk's SignPath subscription** (per SignPath Foundation's rule that upstream OSS binaries may ship unsigned inside signed packages, but must not be signed under our subscription):

- The upstream [Electron](https://github.com/electron/electron) runtime (`electron.exe` renamed to `BotArk.exe` with BotArk's icon/version resources, plus `*.dll` such as `ffmpeg.dll`)
- The NSIS-generated uninstaller embedded in the installer
- BotArk's own `resources/app.asar` (JavaScript bundle, not a PE binary)

The inner `BotArk.exe` is therefore still unsigned after installation. When applying, state this scope explicitly so SignPath confirms it during project review. Signing inner binaries would require a custom `electron-builder` `win.sign` hook calling SignPath's PowerShell module during packaging, which is intentionally out of scope here.

## Owner setup (one time)

1. **Apply for SignPath Foundation OSS signing**
   - Submit the application at <https://signpath.org/apply> for `https://github.com/qybaihe/botark` (MIT-licensed, actively maintained, already released).
   - Reference the **Code signing policy** sections on `README.md` and `https://botark.space/#code-signing-policy`, and [`PRIVACY.md`](../PRIVACY.md).
   - Describe the signing scope above.
   - Enable multi-factor authentication on both GitHub and SignPath accounts (required by SignPath Foundation).

2. **Install the SignPath GitHub App**
   - Install <https://github.com/apps/signpath> on the `qybaihe` GitHub account with access to the `qybaihe/botark` repository (used by SignPath for origin verification and audit-log checks).

3. **Add the GitHub.com Trusted Build System in SignPath**
   - In <https://app.signpath.io/>, open **Organization → Trusted Build Systems**, add the predefined **GitHub.com** build system, and link it to the BotArk project created in the next step. See [SignPath GitHub docs](https://docs.signpath.io/trusted-build-systems/github).

4. **Create the Project, Signing Policy, and Artifact Configuration**
   - **Project**: slug `botark`, linked to the GitHub.com trusted build system.
   - **Artifact Configuration**: slug `botark-windows` (or any slug — use the same value for `SIGNPATH_ARTIFACT_CONFIGURATION_SLUG`). Paste the XML from the next section.
   - **Signing Policy**: slug `release-signing`, certificate = the SignPath Foundation OSS code-signing certificate, approval = **manual approval required** (assign yourself / maintainers as **Approvers**).

5. **Create a CI Submitter API token**
   - In SignPath, create a dedicated CI user (or token) with **Submitter** permission on the `botark` project and `release-signing` policy, and generate an API token ([API token docs](https://docs.signpath.io/redirects/connectors/api-token)).

6. **Add the GitHub Actions secret and variables**
   In `qybaihe/botark` → **Settings → Secrets and variables → Actions**, add **exactly** these names (all 5 are required to enable signing):

   | Name | Kind | Example value |
   | :--- | :--- | :--- |
   | `SIGNPATH_API_TOKEN` | Repository **secret** | Token from step 5 |
   | `SIGNPATH_ORGANIZATION_ID` | Repository **variable** | SignPath organization ID (GUID) |
   | `SIGNPATH_PROJECT_SLUG` | Repository **variable** | `botark` |
   | `SIGNPATH_SIGNING_POLICY_SLUG` | Repository **variable** | `release-signing` |
   | `SIGNPATH_ARTIFACT_CONFIGURATION_SLUG` | Repository **variable** | `botark-windows` |

   The legacy `WIN_CSC_LINK` / `WIN_CSC_KEY_PASSWORD` PFX secrets are ignored while SignPath is enabled.

7. **Cut a release and approve it**
   - Push a `v<version>` tag matching `package.json` as usual.
   - Open the running `Release` workflow → `build (windows-latest)` job → **Summary**. The **SignPath Windows signing request** section contains a direct link (`signing-request-web-url`) to the approval page.
   - Approve the request in SignPath within **2 hours** (`wait-for-completion-timeout-in-seconds: 7200`). If it is not approved in time, or is rejected, the Windows job fails and the release stays in draft (macOS/Linux uploads remain in the draft and can be re-run after fixing the cause).

## Ready-to-paste SignPath Artifact Configuration

`actions/upload-artifact@v7` wraps the staged directory in a ZIP whose root contains exactly the two executables below, so the root element must be `<zip-file>`. The workflow passes `parameters: version: "<package.json version>"` (for example `version: "0.31.0"`), which pins both the filenames and the enforced `ProductVersion` metadata.

```xml
<?xml version="1.0" encoding="utf-8"?>
<artifact-configuration xmlns="http://signpath.io/artifact-configuration/v1">
  <parameters>
    <parameter name="version" required="true" />
  </parameters>
  <zip-file>
    <pe-file path="BotArk-Setup-${version}-x64.exe"
             product-name="BotArk"
             product-version="${version}">
      <authenticode-sign />
    </pe-file>
    <pe-file path="BotArk-Portable-${version}-x64.exe"
             product-name="BotArk"
             product-version="${version}">
      <authenticode-sign />
    </pe-file>
  </zip-file>
</artifact-configuration>
```

References: [Artifact configuration syntax](https://docs.signpath.io/artifact-configuration/syntax), [Authenticode & PE metadata restrictions](https://docs.signpath.io/artifact-configuration/reference).

## Why `latest.yml` and `.blockmap` are rebuilt after signing

Authenticode signing appends a `WIN_CERTIFICATE` table to the `.exe`, changing both its byte length and SHA-512 digest. `electron-updater` verifies the downloaded installer against `latest.yml` and uses `BotArk-Setup-<version>-x64.exe.blockmap` for differential updates, so publishing the pre-signature metadata would break Windows auto-update.

[`scripts/signpath-finalize-windows.mjs`](../scripts/signpath-finalize-windows.mjs) (logic and unit tests in [`src/main/windowsReleaseManifest.ts`](../src/main/windowsReleaseManifest.ts)) runs after signing and:

1. Validates `latest.yml` up front (parses as YAML, has a matching `files[]` entry, and any top-level `path` matches the installer) so a malformed manifest fails closed before anything in `release/` is modified.
2. Verifies SignPath returned exactly the expected two `.exe` files and atomically replaces the unsigned copies in `release/`.
3. Rebuilds `BotArk-Setup-<version>-x64.exe.blockmap` with `electron-builder`'s own gzip v2 Rabin blockmap builder and verifies its block sizes sum to the signed file size.
4. Rewrites `latest.yml` (`files[].sha512`, `files[].size`, top-level `sha512`, and `releaseDate`) to match the signed installer.

`BotArk-Portable-<version>-x64.exe` has no `.blockmap` and is not referenced by `latest.yml`.

## Disabling or rotating

- **Disable signing** (revert to unsigned Windows releases): delete all 5 `SIGNPATH_*` secrets/variables.
- **Rotate the API token**: update `SIGNPATH_API_TOKEN`; no workflow change is needed.
- **Published release notes**: SignPath Foundation asks for the "Code signing policy" reference on home and download/release pages. `README.md` and `botark.space` carry it permanently; when publishing a release you may optionally append a link to `https://github.com/qybaihe/botark#code-signing-policy` to the generated release notes.
