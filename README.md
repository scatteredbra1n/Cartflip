# Cartflip

Cartflip is a small desktop app for Nintendo Switch dump files. Drop a file or a folder on the window, choose where the new files should go, then press Start.

It runs on Windows, macOS, and Linux. The conversion code is plain JavaScript, with no native addons.

## What it does

- **NSP → XCI.** Repacks the NCA files from a package into a gamecard image.
- **XCI → NSP.** Pulls those NCA files back out into a package.
- **MIG dump folder → one XCI.** Joins the split parts from a MIG Dumper (or nxdumptool) folder into a single `.xci` an emulator can open.

You can queue several items. Cartflip runs one at a time, copies in 1 MB chunks, and only keeps headers in memory, so a 16 GB game does not get loaded all at once. Cancel stops the current job and deletes the half-written file.

## What it does not do

Cartflip repacks containers and joins split files. It does not decrypt game data, and it does not include console keys. Encrypted game data is copied through unchanged. An emulator uses its own keys to run a game.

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

Open files or a dump folder from the File menu, or drop them on the window. Nothing runs until you press Start. Choose a folder in that bar, or leave it as next to each file. Finished files can be shown in Finder, Explorer, or your file manager from the row.

## Tests

```bash
npm test
```

The tests build tiny NSP and XCI containers, round-trip the game data, join split folders, and check that a cancelled job does not leave a partial file.

## Installers

```bash
npm run dist
```

Build on the system you want to ship. macOS produces a dmg, Windows an installer and a portable exe, Linux an AppImage and a deb. Cross-compiling installers is limited, so the GitHub workflow runs the tests on all three systems instead of building installers there.
