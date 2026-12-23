<img src="docs/icon.svg" alt="" width="96">

# uni-git

An easy Git client for Windows and macOS that understands Unity projects. Starts fast, never freezes while git works, updates itself.

![Changes: stage files or single hunks, commit and push](docs/screenshots/changes.png)

## Install

**Windows** (PowerShell):

```powershell
irm https://github.com/roflseech/uni-git/releases/latest/download/install.ps1 | iex
```

**macOS** (Terminal):

```sh
curl -fsSL https://github.com/roflseech/uni-git/releases/latest/download/install.sh | sh
```

No admin rights needed for uni-git itself. If Git, Node.js or WebView2 is missing, the installer adds it.

<details>
<summary>Repair or uninstall</summary>

- **Repair:** run the same line again. Your settings stay.
- **Uninstall:** delete `%LOCALAPPDATA%\Programs\uni-git` and the Start menu shortcut (Windows), or `~/Library/Application Support/uni-git` and `~/Applications/uni-git.app` (macOS). This removes your uni-git settings too.

</details>

## Made for Unity

**Prefab and scene changes you can read.** Objects and values instead of raw YAML.

![A prefab diff as a list of objects with old and new values](docs/screenshots/unity-preview.png)

**Merge conflicts per property.** UnityYAMLMerge from your Unity install runs by itself; you only decide what it could not.

![A prefab conflict: base, ours and theirs for each property](docs/screenshots/unity-conflict.png)

**3D models and images, before and after.** FBX, GLB, PNG and JPG, plus Git LFS files you have downloaded.

![Two versions of a 3D model side by side](docs/screenshots/models.png)

## Everyday Git

**One-click merges.** See the exact git commands before you run them.

![The Branch menu with a preview of the git commands](docs/screenshots/branch-menu.png)

**History with task links.** Jira and ClickUp codes open the tracker. Light and dark themes.

![Commit history in the dark theme](docs/screenshots/history.png)

**All your repositories, in groups.** Point it at a folder and it finds them.

![Repositories grouped by folder](docs/screenshots/repositories.png)

Also: cherry-pick, stash, tags, submodules, browser sign-in, tokens and SSH keys.

## Development

```sh
npm run setup      # on a clean machine: setup.cmd (Windows) or ./setup.sh (macOS)
npm run dev
npm test
```

Neutralino shell, Node/TypeScript backend, TypeScript frontend. Every push to `main` that changes the app is a signed release.

More: [plan and architecture](plan_work.md) · [shell notes](app/README.md) · [UI mockups](docs/wireframes/index.html) · [all commands](CLAUDE.md)
