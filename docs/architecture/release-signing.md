# Release signing and notarization

Spec #67 Round 4 (W7, issue #110). This document describes how the project-owned native
binaries in the publishable tarballs are code-signed and notarized for a release.

## What gets signed

Only binaries built by this repository are signed:

| Platform | Artifact |
| --- | --- |
| Windows | `packages/memory/native/dsh_copilot_memory_core.node`, `packages/media/bin/win32-<arch>/dsh-copilot-media-worker.exe` |
| macOS | `packages/memory/native/dsh_copilot_memory_core.node`, `packages/media/bin/darwin-<arch>/dsh-copilot-media-worker` |

The list is defined once in `scripts/release/sign-targets.mjs` and asserted against the
worker build path by `test/release-signing.test.mjs`.

Not signed, on purpose:

- `sqlite-vec`'s `vec0` shared library (`packages/memory/native/sqlite-vec/vec0.*`) is a
  third-party payload redistributed unmodified. Signing another vendor's binary with our
  certificate would misrepresent its origin.
- Linux ELF artifacts are not Authenticode/notarization targets; the Linux tarballs are
  published unsigned. If a distribution policy later requires ELF signatures, that is a
  new requirement, not a gap in this pipeline.
- The npm tarballs themselves are not signed; the native binaries inside them are, and
  `pnpm verify:package` still checks payload presence before publishing.

## Workflow

`.github/workflows/release-signing.yml` runs only on release tags (`v*`) and on manual
`workflow_dispatch`. It is deliberately not part of the pull-request CI: GitHub secrets are
never exposed to pull requests from forks, and the regular CI keeps testing unsigned builds.

### Windows (`windows-sign`)

1. `pnpm install --frozen-lockfile && pnpm build`
2. `node scripts/release/sign-windows.mjs`
   - reads the certificate from `WINDOWS_CERT_PFX_BASE64` (base64 PKCS#12) and
     `WINDOWS_CERT_PASSWORD`; only the signing step receives those secrets;
   - `signtool sign /fd SHA256 /tr <WINDOWS_TIMESTAMP_URL> /td SHA256 /f <pfx> /p <redacted> /d "dsh-copilot native runtime" <files>`
     (default timestamp: `http://timestamp.digicert.com`);
   - `signtool verify /pa /all /v <files>` must pass before the job continues.
3. smoke the signed addon and worker (`smoke-native.mjs`, `smoke-media-worker.mjs`);
4. `node scripts/release/pack-tarballs.mjs` packs contracts/memory/media/root tarballs into
   `release-artifacts/`, uploaded as `signed-release-windows`.

Required GitHub secrets: `WINDOWS_CERT_PFX_BASE64`, `WINDOWS_CERT_PASSWORD`.

### macOS (`macos-sign`)

1. `pnpm install --frozen-lockfile && pnpm build`
2. `node scripts/release/sign-macos.mjs`
   - imports the PKCS#12 (`MACOS_CERT_P12_BASE64`, `MACOS_CERT_PASSWORD`) into a throwaway
     keychain (password `MACOS_KEYCHAIN_PASSWORD`) that is deleted in `finally`;
   - `codesign --force --options runtime --timestamp --keychain <tmp> --sign <MACOS_SIGNING_IDENTITY> <files>`
     then `codesign --verify --strict --verbose=2 <files>`;
   - stages the signed binaries into a zip and runs
     `xcrun notarytool submit <zip> --apple-id <...> --team-id <...> --password <...> --wait --output-format json`;
     the job fails unless the JSON verdict has `status: Accepted` (and prints the notary log on
     anything else). Notarization tickets cannot be stapled to loose Mach-O binaries, so the
     signed+notarized binaries are packed right after the accepted verdict;
   - command lines in error messages redact the keychain, certificate and notary passwords.
3. smoke the signed addon and worker, then pack and upload `signed-release-macos`.

Required GitHub secrets: `MACOS_CERT_P12_BASE64`, `MACOS_CERT_PASSWORD`,
`MACOS_SIGNING_IDENTITY`, `MACOS_KEYCHAIN_PASSWORD`, `MACOS_NOTARY_APPLE_ID`,
`MACOS_NOTARY_TEAM_ID`, `MACOS_NOTARY_PASSWORD`.

If a secret is missing the signing script fails with an explicit message naming the variable:
there is no silent unsigned release path.

## Local verification (no production certificate needed)

On Windows with a Windows 10/11 SDK (`signtool.exe`) installed:

```bash
pnpm build
pnpm verify:windows-signing
```

`scripts/release/verify-windows-selfsigned.mjs` creates a throwaway self-signed code-signing
certificate in `Cert:\CurrentUser\My`, signs copies of the built addon and worker through the
same `scripts/release/sign-windows.mjs` used by the release job (`--verify-policy=signer`,
because the untrusted self-signed root cannot satisfy `signtool /pa`), and then checks with
Windows' `Get-AuthenticodeSignature`:

- every signed copy has `SignatureType=Authenticode` and the signer thumbprint equals the
  throwaway certificate; `Status=UnknownError` is expected because the self-signed root is
  not trusted;
- flipping one byte of each signed copy makes Windows report `HashMismatch`;
- the throwaway certificate and all temporary files are removed afterwards.

`node scripts/release/sign-windows.mjs --dry-run` and `node scripts/release/sign-macos.mjs
--dry-run` print the exact artifact list and steps without needing secrets (they still check
that the platform's built artifacts exist).

## Production credential dependency (external waiver)

The production Windows code-signing certificate and Apple Developer ID / notary credentials
are not in this repository and cannot be created by code. Round 4 records them as the
explicit external dependency allowed by the Round 4 plan §5 (accepted by the lead): the
pipeline, local self-signed verification and failure behaviour are complete; a real signed
release needs those secrets configured in GitHub. No further code round is required.
