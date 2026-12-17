# Changelog

## 1.1.0

- Extract an NSP or XCI into a folder named after that file.
- With your own `prod.keys`, Extract decrypts the NCA files and writes `romfs`, `exefs`, `control`, `legal`, `meta`, and `public`. Without a keys file, those NCAs are copied still encrypted.
- A merged XCI is one cartridge image of NCAs. Base game, update, and add-on content in the same file are all decrypted. An update patch is applied onto the base game.
- An update NSP uses the base NSP or XCI sitting in the same folder. If that base is not there, Extract still writes the update's own files and says how many unchanged files were left out.
- A common ticket is unlocked with `titlekek`. A personalized ticket can use a `title.keys` file next to `prod.keys`.
- Convert still only rewrites the distribution type in each NCA header. Header decryption works in the desktop app.

## 1.0.0

- First release. Convert NSP and XCI, join MIG dump folders, and queue work until you press Start.
- Unsigned installers for macOS, Windows, and Linux.
