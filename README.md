# Cartflip

<p align="center">
  <img src="src/icon.png" alt="Cartflip icon: an orange game cartridge" width="128">
</p>

> [!NOTE]
> **Personal tool, written with AI.** This repository was written with an AI coding assistant. It is a tool for my own dumps. It is not a product, it is not offered to anyone else, and it is not affiliated with Nintendo.

Cartflip is a small desktop app for Nintendo Switch dump files. Drop a file or a folder on the window, choose where the new files should go, then press Start.

It runs on Windows, macOS, and Linux. The conversion code is plain JavaScript, with no native addons.

## The window

The cartridge rocks while the window is empty, and flips when a file is held over it.

| Waiting for a drop | Holding a file over the window |
| --- | --- |
| ![Empty Cartflip window, with Open files and Open folder](docs/empty.png) | ![Cartflip while a file is dragged over it: the cartridge is flipped and the window edge is highlighted](docs/drop.png) |

Nothing runs until you press Start. Choose Convert or Extract on that bar, and keep the results next to each file or pick another folder. The name below is a sample file, not a real game.

<p align="center">
  <img src="docs/queue.png" alt="A file waiting in the queue, with Convert and Extract, Next to each file, and Start" width="720">
</p>

## What it does

- **NSP → XCI.** Repacks the NCA files from a package into a gamecard image.
- **XCI → NSP.** Pulls those NCA files back out into a package.
- **MIG dump folder → one XCI.** Joins the split parts from a MIG Dumper (or nxdumptool) folder into a single `.xci` an emulator can open.
- **Extract.** Unpacks an NSP or XCI into a folder named after that file. `Harbor.nsp` becomes a folder called `Harbor`. With prod.keys loaded, the NCA files are decrypted and the files inside are written out (`romfs`, `exefs`, `control`, and so on). Without keys, the NCA files are copied still encrypted.

You can queue several items. Cartflip runs one at a time, copies in 1 MB chunks, and only keeps headers in memory, so a 16 GB game does not get loaded all at once. Cancel stops the current job and deletes the half-written file.

## What it does not do

Cartflip repacks containers, joins split files, and can unpack a container into a folder. It does not include console keys, and it does not decrypt game data. Encrypted NCA contents are copied through unchanged. An emulator uses its own keys to run a game.

If you choose your own `prod.keys` file, Cartflip reads it when you extract and when you convert. The key stays in that file. It is not copied into the app or into the output.

On extract, `header_key` decrypts each NCA header. Game-card NCAs are then decrypted with `key_area_key_application_XX` (and the ocean or system key when the header asks for it). A download NSP whose ticket is a common ticket is decrypted with `titlekek_XX`. A personalized ticket needs the title key in a `title.keys` file sitting next to `prod.keys`, one line per title: the rights id, an equals sign, and the 16-byte key in hex. Converting between NSP and XCI still only changes the distribution type in the header. The rest of each NCA is copied unchanged. An update stored in the same file is applied onto the base game. Compressed NCZ files are not decrypted.

Use it for dumps of games you own. Cartflip is not affiliated with Nintendo. Switch is a trademark of Nintendo.

## MIG folders it understands

- A folder named `Game.xci` containing `00`, `01`, `02`, …
- Parts named `Game.xci.00`, `Game.xci.01`, …
- Parts named `Game.xc0`, `Game.xc1`, …
- A folder that contains one of those dump folders
- A folder that already holds a finished `.xci` file, which is copied out as a real file

Certificate, card ID, and initial-data `.bin` files are left out of the join. They are not part of the image.

If the dump folder is already named `Game.xci`, the new file is saved as `Game.joined.xci` next to it. A file and a folder cannot share that name.

## Run

Node.js 20 or newer:

```bash
npm install
npm start
```

Open files or a dump folder from the File menu, or drop them on the window. Nothing runs until you press Start. On that bar, choose Convert or Extract, then keep the results next to each file or pick another folder. Choose prod.keys from the same File menu, or from the button at the bottom of the window. Finished files can be shown in Finder, Explorer, or your file manager from the row.

## Tests

```bash
npm test
```

The tests build tiny NSP and XCI containers, round-trip the game data, join split folders, and check that a cancelled job does not leave a partial file.

## Installers

Downloads for macOS, Windows, and Linux are attached to each [GitHub release](https://github.com/scatteredbra1n/Cartflip/releases). Pushing a tag such as `v1.1.0` (the same version as `package.json`) builds them and publishes the release. What changed is in [CHANGELOG.md](CHANGELOG.md). You can also run the Release workflow by hand from the Actions tab; it tags whatever version is in `package.json`.

| File | System |
| --- | --- |
| `Cartflip-1.1.0-mac-arm64.dmg` | macOS on Apple silicon |
| `Cartflip-1.1.0-mac-x64.dmg` | macOS on Intel |
| `Cartflip-1.1.0-win-x64-setup.exe` | Windows installer |
| `Cartflip-1.1.0-win-x64-portable.exe` | Windows, no install |
| `Cartflip-1.1.0-linux-x86_64.AppImage` | Linux |
| `Cartflip-1.1.0-linux-amd64.deb` | Debian and Ubuntu |

These builds are not code-signed. On macOS, if Gatekeeper blocks the app, right-click Cartflip and choose Open. On Windows, if SmartScreen appears, choose More info, then Keep anyway. On Linux, `chmod +x` the AppImage before running it.

To build on your own machine instead:

```bash
npm install
npm run dist
```

That produces the installers for the system you are on, in `dist/`. Cross-compiling the other systems is limited, which is why the release workflow builds each one on its own runner.

## Sources

The app code is original. The container layout and the dump-folder rules follow these public descriptions. No console keys, title keys, or header keys are included or copied from other tools.

- [NCA](https://switchbrew.org/wiki/NCA), Switchbrew. The header is `0xC00` bytes, encrypted with AES-XTS under `header_key`. The tweak's endianness is reversed from a normal sector number. The four bytes at `0x200` are the magic `NCA3`, and the next byte, `0x204`, is the distribution type: `0` for a download, `1` for a game card. When a prod.keys file supplies `header_key`, Cartflip sets that byte and encrypts the header again. It does not re-sign the header. Extract uses the same header decrypt, then decrypts each section with AES-CTR or AES-XTS and writes the PFS0 (ExeFS) or RomFS inside. [Ticket](https://switchbrew.org/wiki/Ticket) describes the common title key and the rights id. [RomFS](https://switchbrew.org/wiki/RomFS) is the file table used for the game data.
- [XCI](https://switchbrew.org/wiki/XCI), Switchbrew. Gamecard image layout: `HEAD` at offset `0x100` in the card header, 512-byte media pages, `RomSize`, and the root HFS0. The hashed region of an HFS0 file entry is the pre-filedata portion of a nested partition, and usually the first `0x200` bytes of an NCA.
- [Format: PFS0 and HFS0](https://reverseengineering.wiki/index.php/Format:PFS0_and_HFS0). NSP packages are PFS0 (16-byte header, 0x18-byte entries). XCI partitions are HFS0 (0x40-byte entries with a SHA-256). File data begins after the string table. Names are null-terminated strings in that table.
- [libhac `xci.rs`](https://docs.rs/libhac/latest/src/libhac/xci.rs.html). How a trimmed image (header at byte 0) and a full dump (header after a `0x1000` key area) both locate `HEAD`, and how the root HFS0 offset is stored relative to that header.
- [nx-archive `xci.rs`](https://docs.rs/nx-archive/latest/src/nx_archive/formats/xci.rs.html). The `RomSize` byte values used when writing a new image (`0xFA` through `0xE2` for 1 GB through 32 GB). Cross-checked against the Switchbrew table above.
- [Backup your games](https://migflash.org/pages/backup-your-games), MIG Flash. A dump is a folder named `Something.xci` containing sequential parts `00`, `01`, and so on. Certificate, card ID, and initial-data `.bin` files sit beside those parts and are not part of the image. The same page describes the nxdumptool split layout Cartflip joins by concatenation.
- [MIG Switch file management guide](https://www.reddit.com/r/mig_switch/comments/1c0vnar/mig_switch_file_management_guide/), r/mig_switch. The other split names Cartflip accepts: `name.xci.00`, `name.xci.01`, and `name.xc0`, `name.xc1`.
- [Electron](https://www.electronjs.org/docs/latest/). Desktop shell. The window uses a sandboxed preload and `contextIsolation`. Installers are built with [electron-builder](https://www.electron.build/). Tests use the [Node.js test runner](https://nodejs.org/api/test.html).
