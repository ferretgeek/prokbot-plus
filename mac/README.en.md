# ProkBot Plus Mac Patch

[简体中文](README.md)

Connect Grok Bot 1.17.1 for macOS to your Host, on both Apple Silicon and Intel Macs. Requires Node.js 22.12+.

The complete deployment steps are in the [deployment guide](../docs/AI-INSTALL.en.md#client-packages), and how it works is in the [technical documentation](../docs/ARCHITECTURE.en.md#mac-client). `clients/desktop/` is the client's main process; the Windows, Linux and Android clients use its code too.

## Use

```sh
node patchers/desktop/patch.mjs
```

Automatically downloads and verifies the 1.17.1 original for this Mac's chip (the ARM64 build on Apple Silicon, the x64 build on Intel), then generates `output.noindex/Grok Bot.app`. Move it into Applications and enter your Host address and 6-character pairing code. Turn on the Tailcat switch on the connect screen only when pasting the connection link from Remote access in the Host console; leave it off for a LAN or HTTPS address. To build for a Mac with the other chip, add `--arch arm64` or `--arch x64`.

**Apple Silicon & Intel Macs**: the official 1.17.1 release provides separate Apple Silicon and Intel installers with identical application logic and preload modules, differing only in asset hashes and native binaries (the 1.10.0 and 1.11.2 Apple Silicon renderers were minified separately, so some modules used short names of their own, and since 1.11.3 they match the Linux one again; 1.12.1 minified the Windows renderer on its own, and since 1.13.1 all five are the same minification again; the Mac coordinator names a few functions differently from Windows and Linux in 1.12.1, one in 1.14.0 and two in 1.15.0, which the recipes named per platform; since 1.15.1 they match again). Both `patchers/desktop/recipes/` and `patchers/desktop/x64/recipes/` are generated from the same anchored rules via `windows/tools/desktop-recipes/build.mjs` (`--target mac-arm64` / `--target mac-x64`) and add identical project code; Tailcat is provided for arm64 (`dist/network/`) and x86_64 (`dist/network/x64/`). 1.17.1 has passed only the offline checks and has not been tested on a Mac yet (both Mac renderers are the same minification as the Linux one, which was run against a test Host); 1.3.0 was tested working on both Apple Silicon and Intel Macs. If 1.17.1 does not work on your Mac, download the **v1.46.0** Mac release package to build `1.17.0`, the **v1.45.0** one to build `1.16.1`, the **v1.44.0** one to build `1.16.0`, the **v1.43.0** one to build `1.15.1`, the **v1.42.0** one to build `1.15.0`, the **v1.41.0** one to build `1.14.0`, the **v1.40.0** one to build `1.13.1`, the **v1.39.0** one to build `1.12.1`, the **v1.38.0** one to build `1.11.3`, the **v1.37.0** one to build `1.11.2`, the **v1.36.1** one to build `1.11.1`, the **v1.34.0** one to build `1.11.0`, the **v1.33.0** one to build `1.10.2`, the **v1.32.0** one to build `1.10.1`, the **v1.30.0** one to build `1.10.0`, the **v1.27.2** one to build `1.9.0`, the **v1.26.1** one to build `1.7.0`, the **v1.22.2** one to build `1.6.0`, the **v1.20.0** one to build `1.4.0`, the **v1.19.1** one to build `1.3.0`, the **v1.15.0** one to build `1.2.3`, or the **v1.7.0** one to build the `0.71.2` fallback.

To use an existing `.app` or `.dmg`, add `--source "/path/to/Grok Bot.app"`. A DMG is recognized by its size; for an `.app` built for the other chip, also add `--arch`.

`--verify-only` replays the fixed recipes in temporary storage without building a client. A supplied DMG must match the full archive SHA-256, and the Mac tool verifies the input app's signature. See the [version table](../README.en.md#client-versions) for accepted inputs and the latest official releases.

The main executable and its helpers get build UUIDs of their own, so the app no longer shares local network permission with the official client. After you replace an app built by an earlier version, macOS may ask again for local network access the first time it connects to a Host on the LAN; allow it.

## Signing and local control

The default command signs the app ad hoc, so it has no Team ID. Chat, pairing and remote access all work, but a Bot cannot operate this Mac's graphical interface (Computer Use), because the original local-control helper `CUGrokBotService` only accepts signatures that carry a Team ID.

If you already have a certificate, this is the recommended way to build:

```sh
node patchers/desktop/patch.mjs --identity auto
```

Run `security find-identity -v -p codesigning` in Terminal; an Apple Development or Developer ID Application certificate in the list will work. `--identity auto` prefers Developer ID Application, then Apple Development, and updates the trusted Team ID in `CUGrokBotService`. If it finds no usable certificate, it stops with an error and does not build the app. To pick a specific certificate, replace `auto` with its name or SHA-1.

If you don't have one yet, you can create one first; a free Apple account is enough:

1. Install Xcode, open Xcode → Settings → Accounts, click "+" at the bottom left and sign in with your Apple account.
2. Select the team under the account, click "Manage Certificates…", then click "+" and choose "Apple Development".
3. Check with the command above that the certificate is listed, then build again with `--identity auto`.

You can also skip the certificate and use the default command; only local control is unavailable. The first time you use local control, grant Accessibility and Screen Recording access when macOS asks.

## License and support

Noncommercial use only. See [LICENSE](LICENSE). Most of this project's code was written with AI assistance.
