# System App Nuker

Hides preinstalled system apps on Magisk, KernelSU, and APatch without modifying the system partition.

[![Release](https://img.shields.io/github/v/release/chisewaguri/systemapp_nuker?logo=github&label=Release)](https://github.com/chisewaguri/systemapp_nuker/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/chisewaguri/systemapp_nuker/total?logo=github&label=Downloads)](https://github.com/chisewaguri/systemapp_nuker/releases)
[![Changelog](https://img.shields.io/badge/Changelog-read-orange)](CHANGELOG.md)
[![Telegram](https://img.shields.io/badge/Telegram-group-26A5E4?logo=telegram&logoColor=fff)](https://t.me/systemapp_nuker)

> [!WARNING]
> Removal levels come from UAD-ng and are advice, not a guarantee. Removing an Unsafe app can stop your phone from booting.

## Install and use

Flash the release ZIP in [Magisk](https://github.com/topjohnwu/Magisk), [KernelSU](https://github.com/tiann/KernelSU), or [APatch](https://github.com/bmax121/APatch), then reboot. Newer KernelSU builds also need a metamodule such as [mountify](https://github.com/backslashxx/mountify).

- KernelSU and APatch: open the WebUI from the module page.
- Magisk: tap the module action button. It opens [KSUWebUIStandalone](https://github.com/KOWX712/KsuWebUIStandalone) or [WebUI X](https://github.com/MMRLApp/WebUI-X-Portable), or installs KSUWebUIStandalone if neither is present.

Select apps on Home, tap the nuke button, and reboot. Bring apps back the same way from Restore.

## Features

- Three hiding modes: overlay whiteouts (keeps APKs on the system partition), whiteout + uninstall, or `pm uninstall --user 0` only.
- Raw whiteouts for arbitrary system paths (enabled under Settings).
- App descriptions and removal levels from [UAD-ng](https://github.com/Universal-Debloater-Alliance/universal-android-debloater-next-generation), updatable in Settings.
- Config import and export.
- Bootloop protection that rolls back on a failed boot and disables the module after two failures in a row.

## Credits

- [mountify](https://github.com/backslashxx/mountify) for mounting scripts and whiteout handling.
- [UAD-ng](https://github.com/Universal-Debloater-Alliance/universal-android-debloater-next-generation) for app descriptions and removal levels (GPL-3.0).
- [Tricky Addon](https://github.com/KOWX712/Tricky-Addon-Update-Target-List) for inspiring the WebUI.
- [zygisk-detach](https://github.com/j-hc/zygisk-detach) for the earlier app list handling.
- Contributors who sent code, logs, and bug reports.

See [CONTRIBUTING.md](CONTRIBUTING.md) to build or contribute. Licensed under [GPL-3.0](LICENSE).
