# Install

Vaaradhi runs on macOS 12 or later (Apple Silicon and Intel), 64-bit Windows, and 64-bit Linux. Download installers from the [releases page](https://github.com/iamgpavan/vaaradhi-releases/releases), or use Homebrew on macOS.

::: info Windows and Linux
Release v0.1.0-beta.7 and earlier have a macOS installer only. Windows and Linux installers are attached to later releases.
:::

## macOS

### With Homebrew (recommended)

Homebrew installs, updates and opens Vaaradhi without a first-launch warning.

```bash
brew tap iamgpavan/vaaradhi    # once
brew trust iamgpavan/vaaradhi  # once: Homebrew asks you to trust third-party taps
brew install vaaradhi
brew upgrade vaaradhi          # later, for updates
```

Homebrew also installs a `vaaradhi` terminal command:

```bash
vaaradhi --version   # print the installed version
vaaradhi update      # check for a newer release and print the upgrade command
vaaradhi --help
```

### By hand

1. Download `Vaaradhi_<version>_universal.dmg` from the [releases page](https://github.com/iamgpavan/vaaradhi-releases/releases).
2. Open the `.dmg` and drag **Vaaradhi** to **Applications**.
3. [Verify the download](#verify-the-download), then open Vaaradhi from Applications.

### First launch of an unsigned build

Builds are not yet signed and notarised with an Apple Developer ID, so Gatekeeper blocks the first launch with "Vaaradhi can't be opened because Apple cannot check it". The Homebrew cask clears this for you. For a download by hand, after verifying it:

- **System Settings:** try to open Vaaradhi once, then open **Privacy & Security** and click **Open Anyway**.
- **Or Terminal:** `xattr -dr com.apple.quarantine /Applications/Vaaradhi.app`

## Windows

1. Download either the `.msi` or the `-setup.exe` installer from the [releases page](https://github.com/iamgpavan/vaaradhi-releases/releases). Both install the same app. MSI versions must be numeric, so the `.msi` of a beta such as `0.1.0-beta.8` is numbered `0.1.0.8`.
2. [Verify the download](#verify-the-download).
3. Run the installer. The installers are not code-signed yet, so SmartScreen shows "Windows protected your PC" on the first run: click **More info**, then **Run anyway**.

If **Smart App Control** is on (Windows 11), Windows can block the installer with no way to continue. Vaaradhi can't be installed there until its installers are signed. Turning Smart App Control off lowers the protection of the whole PC, so we don't recommend it for one app. See the [code signing policy](../security/code-signing).

Production connections ask for Windows Hello. Without Windows Hello set up, Vaaradhi refuses production connections (see [Production safety](./production-safety)).

## Linux

Builds target x86-64 and are made on Ubuntu 22.04, so they need a distribution at least that recent.

| Package | Install |
|---|---|
| `.deb` (Debian, Ubuntu) | `sudo apt install ./<file>.deb` |
| `.rpm` (Fedora, openSUSE) | `sudo dnf install ./<file>.rpm` |
| `.AppImage` (any) | `chmod +x <file>.AppImage`, then run it |

Passwords are stored through the Secret Service, so a keyring such as GNOME Keyring or KWallet must be running. Production connections ask for your password through polkit; the `.deb` and `.rpm` packages install the polkit policy this needs. The AppImage cannot install that policy, so it refuses production connections unless `/usr/share/polkit-1/actions/com.vaaradhi.app.policy` is already present.

## Verify the download

Every release has a `SHA256SUMS` file. Download it next to the installer and check:

::: code-group

```bash [macOS]
cd ~/Downloads && shasum -a 256 -c SHA256SUMS --ignore-missing
```

```bash [Linux]
cd ~/Downloads && sha256sum -c SHA256SUMS --ignore-missing
```

```powershell [Windows]
# Compare this value with the line for the same file in SHA256SUMS
Get-FileHash .\<installer-file> -Algorithm SHA256
```

:::

Releases built from the public source repository also carry a build provenance attestation. With the [GitHub CLI](https://cli.github.com/):

```bash
gh attestation verify <installer-file> --repo iamgpavan/vaaradhi
```

A successful check proves the file was built by this repository's release workflow. Install only builds from [iamgpavan/vaaradhi-releases](https://github.com/iamgpavan/vaaradhi-releases/releases) or the Homebrew tap.

## Updates

The first time Vaaradhi opens, it asks whether to check for updates on launch. The check is off unless you say yes; change it, or check now, with the **Info** button at the bottom of the left rail.

When a newer release is found:

- **Installed with Homebrew, or from a `.deb` or `.rpm`:** the banner shows the command to run, such as `brew upgrade --cask vaaradhi`.
- **Otherwise** (the `.dmg`, the Windows installer, an AppImage): click **Download and install**. Vaaradhi downloads the installer from the GitHub release, checks it against the release's `SHA256SUMS`, saves it to Downloads and opens it. Quit Vaaradhi, then install as usual. On Linux the new AppImage is made executable and its folder opens; replace the old one with it. A download that does not match the checksum is deleted.

Nothing is downloaded or installed until you click. See [the decision record](../decisions/0007-update-download) for how the download is checked.
