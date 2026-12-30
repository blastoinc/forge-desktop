# Blasto Forge Desktop

Describe a CLI tool or small local desktop app, generate a Blasto project with Blasto Core, review its files and refine it before building. GitHub Actions builds Windows x64, Apple silicon and Linux x64 executables. Forge Desktop checks the downloaded bytes against the build manifest before saving them to Downloads. It never runs downloaded programs.

Blasto Forge Desktop is free, with no license key, plan or limit. AI providers and hosting companies may still charge you for what your builds uses.

Download it from [blasto.dev/download](https://blasto.dev/download/) or the [latest GitHub Release](https://github.com/blastoinc/forge-desktop/releases/latest). See [how versions are published](docs/DESKTOP_RELEASE.md).

## Run locally

Use Node.js 22.12 or later and npm.

```sh
npm install --no-audit --no-fund
npm start
```

1. Enter the URL of your self-hosted Blasto Core. Bare hostnames become `https://`. `http://localhost` and `http://127.0.0.1` are allowed. Forge Desktop uses the public client `quick-desktop`. That client is registered for S256 authorization code flow, refresh grants and `http://127.0.0.1:*/auth/callback`.
2. Sign in through your browser. The primary action opens the entered self-hosted Core URL in the system browser so a password manager can match that origin. You can also sign in with a QR code, or use the collapsed username and password form to continue in the browser. After sign-in, Link a mobile device (QR code) shows a second code with a countdown. Saved accounts live in the shared Blasto account store so other Blasto desktop apps can restore the same login. The apps take turns to write to it, and a login renewed in one app keeps working in the others. Core must grant access to task submission and job status. Forge Desktop leaves model selection to Core. It submits a code task with chat routing to keep the answer out of the default repository.
3. Choose the app type and platforms, then generate. For desktop apps, the prompt requests a local Blasto executable that opens an embedded offline interface in the default browser. Review the code and request changes before building. Files stay in memory in Forge Desktop. Core receives your prompt and any refinement context.
4. Settings shows your current repository. Expand the repository field only to choose a different trusted GitHub repository containing `.github/workflows/build-generated-app.yml` on `main`. The default is `blastoinc/forge-desktop`. Search the repository list, pick an existing `owner/name`, or create a new repository after GitHub sign-in or a Core session. Type `owner/name` if neither is available yet. Sign in to GitHub from Settings. Forge Desktop asks GitHub for a short code, opens the GitHub device page, and stores the resulting sign-in for repository access and Actions. Creating a repository also needs permission to create repositories. OS encryption protects saved credentials. If secure storage is unavailable, credentials remain in memory only. The settings folder and the operating system key keep the earlier name, Blasto Quick Desktop, so upgrades keep saved settings and sign-ins. Settings and GitHub sign-ins saved for the default repository's earlier name, `blastoinc/app-quick-desktop`, apply to `blastoinc/forge-desktop`. A macOS Keychain prompt may show that name.
5. Build sends the displayed project to GitHub Actions and always requests signing. Base64 does not protect the contents. Keep secrets out of prompts, source files and workflow inputs. The signing badge reports the configured workflow's verification result. Select Download to verify size and SHA-256 and reveal the saved program. Stopping local polling leaves remote jobs running and completed platforms available for download.

## Build runner

The workflow accepts `project_payload` or `project_ref`, exactly one. A ref is a branch, tag or commit in the workflow repository containing a project at its root. Only `blasto.toml` and `.blasto` files are copied to a fresh build directory. The desktop sends a UTF-8 JSON object encoded in standard base64.

```json
{
  "files": [
    { "path": "blasto.toml", "content": "[package]\nname = \"hello\"\nversion = \"0.1.0\"\nentry = \"src/main.blasto\"" },
    { "path": "src/main.blasto", "content": "function main(): void { console.log(\"Hello!\"); }" }
  ]
}
```

Include `project_name` (lowercase slug), `app_type` (`cli` or `desktop`), comma-separated `targets`, `blasto_version` (default `0.7.0`) and `sign` (boolean). The optional `request_id` distinguishes concurrent desktop runs. Canonical project JSON is limited to 45,000 UTF-8 bytes and 64 files. Paths are relative and unique across case-insensitive filesystems.

The desktop and runner parse `blasto.toml`. Omit the entry point to use the default, or set every `entry`, `main`, `bin` or `[[bin]]` path to exactly `src/main.blasto`. The preview opens this file first.

| Target | Runner | Compiler archive suffix |
| --- | --- | --- |
| `x86_64-pc-windows-msvc` | Windows x64 | `win32-x64.zip` |
| `aarch64-apple-darwin` | macOS arm64 | `darwin-arm64.tar.gz` |
| `x86_64-unknown-linux-gnu` | Ubuntu x64 | `linux-x64.tar.gz` |

The workflow verifies the official [Blasto compiler release](https://github.com/blastoinc/blasto/releases) archive against `SHA256SUMS`, then runs `blasto build --release` on the native runner. Native modules in 0.7.0 require omitting `--target`. Final artifacts are `binary-<target>` and `manifest-<target>`. The full binary archive includes `build-manifest.json`, `SHA256SUMS` and any detached signatures. Signed Linux artifacts also include `SHA256SUMS.asc` and `blasto-release-key.asc`. The separate manifest lets the app show build status without downloading all binaries.

## Verification and packaging

```sh
npm install --no-audit --no-fund
npm run lint:syntax
npm test
npm run bundle
node scripts/verify-compiled.js --dir dist-app
python3 scripts/blastospec_coverage.py
npm run lint:workflows
```

The Linux signing test uses GnuPG and an ephemeral test key. `npm run icons` regenerates the vector and PNG icons. `npm run build` packages the current platform without publishing. The manual Forge Desktop packaging workflow verifies the compiled directory and each customer ASAR with `node scripts/verify-compiled.js --dir dist-app --asar dist`. The app checks for updates from Settings and asks before installing.

See [signing setup](docs/CODE_SIGNING.md), [how versions are published](docs/DESKTOP_RELEASE.md), [BlastoSpec enforcement](docs/blastospec-enforcement.md) and the [service contract](spec/service.blastospec).
