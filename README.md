# Windows App Updater

A small desktop application for Windows 10 and 11 that finds the programs on
your machine that have an update waiting, and installs them with a single
click.

It talks to the package managers that are already on your system — **WinGet**,
**Chocolatey** and **Scoop** — and it does nothing else. There is no account,
no cloud service, no telemetry and no bundled catalogue: every application,
version and status you see comes from a live query against the package manager
that owns the program.

![Windows App Updater](scripts/output/main-window.png)

*The **Size** column shows how large each update is. While an update runs, the
row shows the download progress with the percentage and the remaining
megabytes.*

![Download progress](scripts/output/download-progress.png)

---

## Table of contents

1. [What it does](#what-it-does)
2. [Requirements](#requirements)
3. [Installation](#installation)
4. [Using the application](#using-the-application)
5. [Package managers](#package-managers)
6. [How it works](#how-it-works)
7. [Security](#security)
8. [Development](#development)
9. [Testing](#testing)
10. [Troubleshooting](#troubleshooting)
11. [Known limitations](#known-limitations)
12. [License](#license)

---

## What it does

* **Finds** every installed program that has an update, across WinGet,
  Chocolatey and Scoop.
* **Shows** the installed version, the available version, the download size and
  the publisher of each one.
* **Updates** a single program with its **Update** button, a ticked selection
  with **Update Selected**, or everything at once with **Update All**.
* **Selects several programs at once** — tick rows with their checkboxes, or
  use the **≤ 50 MB** and **≤ 100 MB** quick-select boxes in the footer to tick
  every update at or under that download size.
* **Sorts the list** by application, installed version, available version or
  download size, ascending or descending, by clicking the column header.
* **Reports** progress: the download percentage and the number of megabytes
  that are still missing.
* **Explains** failures in plain language instead of dumping an exit code.
* **Checks** for updates automatically when the window opens, and on demand
  with **Refresh**.

### What it deliberately does not do

* It never installs anything without you clicking a button.
* It never uninstalls anything, and it never modifies an installation outside
  of the package manager's own update mechanism.
* It never bypasses installer hash verification, publisher checks or the
  Windows UAC prompt.
* It never runs a command that came out of package metadata. Only the package
  **identifiers** are passed on, and they are validated first.
* It never installs a package manager. If Chocolatey is not on your machine,
  Chocolatey is simply not used.

---

## Requirements

| Requirement | Notes |
|---|---|
| Windows 10 1809 or Windows 11 | 64-bit |
| Administrator rights | The application asks for them when it is started, because it manages machine wide software. |
| Windows App Installer (`winget`) | Preinstalled on current Windows 11 and Windows 10. Check with `winget --version`. Install it from the [Microsoft Store](https://apps.microsoft.com/detail/9nblggh4nns1) if it is missing. |
| Chocolatey | Optional. Only used when it is installed. |
| Scoop | Optional. Only used when it is installed. |

Node.js is **not** required on the target machine — the installer ships with
its own runtime. You only need Node.js if you want to build the application
from the source.

---

## Installation

1. Get `Windows App Updater-1.0.0-Setup.exe` from the `release` folder.
2. Run it. It installs for the current user, asks for permission to run as
   administrator, and lets you pick the installation directory.
3. Start **Windows App Updater** from the Start menu.

To uninstall, use *Apps & features* in Windows, or run
`Uninstall Windows App Updater.exe` in the installation folder.

---

## Using the application

The window has three parts and nothing else.

### Header

* **Windows App Updater** — the title.
* **Last checked** — when the last scan finished. The value is remembered
  between sessions.
* **Refresh** — starts a new scan. The button is disabled while a scan or an
  update is running, and its icon spins while the scan runs.

### Application list

One row per application that has an update waiting.

| Column | Meaning |
|---|---|
| **Application** | The name, the publisher, the source and the package identifier. The source line also shows *also Scoop* (or similar) when a second package manager knows the same program. |
| **Installed** | The version that is currently installed. It reads *Unknown* when the package manager cannot determine it. |
| **Available** | The version that is waiting. |
| **Size** | How large the download is. A dash means the size could not be determined. |
| **Action** | **Update** starts the update for this program. *Manual* means the package manager cannot update it and you have to do it yourself. |
| **Checkbox** | Ticks the row for **Update Selected**. Rows that can only be updated manually cannot be ticked. |

The **Application**, **Installed**, **Available** and **Size** headers are
buttons: click one to sort the list by that column ascending, click it again
for descending. The active column shows a ▲ or ▼ arrow. Before any header is
clicked the list keeps the order the scan returned. Versions sort naturally
(`2.0` before `10.0`), and programs whose size is still unknown always stay at
the bottom, in both directions.

While an update runs, the row shows a spinner, the current activity, and a
progress bar with the percentage. For example
`Downloading 87% · 56.7 MB left`.

### Footer

* **≤ 50 MB / ≤ 100 MB** — quick-select checkboxes. The number in brackets is
  how many updates are at or under that download size. Checking a box ticks
  every program whose known size fits; the higher checked limit wins, so
  **≤ 100 MB** includes everything **≤ 50 MB** would tick. Sizes resolve in
  the background, so a program whose size arrives late is ticked automatically
  while a box is still checked. Untick a row by hand and it stays unticked;
  checking a wider limit afterwards selects everything up to that limit again.
  Checking a box never starts a download by itself.
* **Update Selected** — updates exactly the ticked programs, one after
  another, just like **Update All**. Disabled while nothing is ticked. The
  selection is empty after every new scan.
* **Update All** — updates everything that is listed. The number in brackets is
  how many programs are waiting.
* **Stop** — appears while a batch is running. It ends the whole batch, not
  just the program that happens to be running.
* **N updates available** and the total progress of the batch.
* **N applications scanned** — how many programs the package managers looked
  at in total.

If no program has an update, the list says *All applications are up to date.*

---

## Package managers

Each package manager is used on its own, and only when it is installed.

| Manager | Detection | Update | Administrator rights |
|---|---|---|---|
| **WinGet** | `winget list` | `winget upgrade --id <id> --exact` | WinGet raises the UAC prompt itself |
| **Chocolatey** | `choco list --limit-output` | `choco upgrade <id> -y` | Required — the application already runs elevated |
| **Scoop** | `scoop list` | `scoop update <id>` | Not required |

A machine with only WinGet behaves exactly like a plain WinGet front end. A
machine with all three sees the union of their updates, one row per program.

### Administrator rights

The application manages machine wide software, so it **asks Windows for
administrator rights when it is started**. The packaged program carries
`requestedExecutionLevel="requireAdministrator"` in its manifest, so the usual
UAC prompt appears when it is launched. Nothing is elevated silently and no
security prompt is bypassed.

Because the application always runs elevated, Chocolatey updates work without
any further action. Chocolatey does not raise the UAC prompt on its own and
would otherwise first wait 20 seconds for a confirmation and then fail with an
access error, which is why the application checks the elevation before it
starts a Chocolatey update and reports the problem straight away if the
unpacked build or the development build is used without rights.

WinGet raises its own UAC prompt for the packages that need elevation.

### Scoop and PowerShell

Scoop is a PowerShell application. It is started through
`pwsh -NoProfile -ExecutionPolicy Bypass -File <scoop.ps1>`, with the
arguments passed as an array so they never reach a command interpreter.

Scoop's own `scoop.cmd` shim prefers PowerShell 7 over Windows PowerShell, and
for a good reason: some Windows PowerShell installations cannot load the
`Microsoft.PowerShell.Utility` module, which makes Scoop's hash check fail with
`Get-FileHash is not recognized`. The application uses the same order.

### De-duplication

The same program is often known to more than one package manager. Node.js for
example is `OpenJS.NodeJS.LTS` in WinGet and `nodejs-lts` in Chocolatey. Such
packages are shown as a single row; the row names the manager that will
perform the update and mentions the other one (*also Chocolatey*).

Two packages are only merged when the match is certain:

* their identifiers have to match (`OpenJS.NodeJS.LTS` and `nodejs-lts` do,
  `Microsoft.VCRedist.2015+.x64` and `vcredist140` do not), and
* their installed versions have to be compatible (`24.18.0` and `24.18.0` do,
  `3.11.9` and `3.12.7` do not).

Scoop is never merged with another manager. Scoop installs into the user's own
directory while WinGet and Chocolatey both work on the machine wide
installation, so the same package id in Scoop and one of the other managers
almost always means two separate installations, and merging them would hide a
real update. When a match is not certain, the application shows both rows
rather than guessing.

---

## How it works

```
  ┌──────────────────────────────┐
  │  Renderer (React)            │   no Node.js, no filesystem, no shell
  │  App.tsx, AppTable, Footer   │
  └──────────────┬───────────────┘
                 │ window.updater.*  (8 functions, contextBridge)
  ┌──────────────▼───────────────┐
  │  Preload                     │   the only bridge between the two
  └──────────────┬───────────────┘
                 │ ipcRenderer.invoke / send
  ┌──────────────▼───────────────┐
  │  Main process                │   every system access happens here
  │  IPC handlers, update engine │
  └──────┬─────────────┬─────────┘
         │             │         │
   ┌─────▼─────┐ ┌─────▼─────┐ ┌─▼──────┐
   │  winget   │ │   choco   │ │ scoop  │
   └───────────┘ └───────────┘ └────────┘
```

The renderer never touches the system. It can only call the eight functions
that the preload script exposes, and every one of them is re-validated in the
main process before anything happens.

### Detecting applications

Each manager is asked what it has installed:

* `winget list` reports the name, identifier, installed version and the source
  of every package Windows knows about, including packages that were installed
  outside of WinGet.
* `choco list --limit-output` reports `id|version` for every Chocolatey
  package. Chocolatey's `--limit-output` is its documented machine readable
  format.
* `scoop list` reports the installed Scoop packages.

### Finding updates

* `winget upgrade` is the authority on what WinGet can update.
* `choco outdated --limit-output` reports `id|installed|available|pinned`.
* `scoop status` reports the Scoop packages that need attention.

Only the rows that actually have an update are shown in the interface.

### Publisher and installation source

None of the managers exposes a publisher in its output. The publisher is
therefore read from the Windows uninstall registry
(`HKLM`/`HKCU\…\CurrentVersion\Uninstall`), which is the same place Windows
itself stores it for *Apps & features*. The entries are matched to the rows by
their ARP identifier, by exact display name, or by display name plus version.
Applications that Windows installed as MSIX packages have no uninstall entry,
so no publisher is shown for them.

### Parsing the manager output

WinGet 1.29 (the version that ships today) **removed the `--output json`
switch**, and neither Chocolatey nor Scoop offers a JSON listing, so the
tables are parsed deterministically instead of by loose regular expressions:

1. The header row is located by finding the horizontal rule below it.
2. The exact column boundaries are derived from the positions of the column
   headers (`Name`, `Id`, `Version`, `Available`, `Source` for WinGet).
3. Every row is sliced with those boundaries.

Because each CLI pads every column to the width of its widest cell, the header
positions describe every row of that table exactly. This also survives cells
that contain spaces, which a naive whitespace split would not. Version cells
that WinGet prefixes with a comparison marker (`< 175.1.0.13416`) are
normalised and shown as *Unknown* rather than as a misleading version.

### The size of an update

None of the package managers knows the size of an update:

* `winget show` in 1.29 does not print an installer size any more.
* `choco info` does not know the size of the payload that the package script
  downloads while it installs.
* Scoop manifests carry a hash but no size.

The size is therefore resolved from the download location itself. The installer
URL is looked up (`winget show` for WinGet, the local bucket manifest for
Scoop) and a `HEAD` request asks the server for the content length. That is
exactly the number of bytes the manager will download, which makes it a
reliable basis for the progress calculation.

The sizes are resolved **in the background**, after the list is shown, so the
list appears immediately and the sizes fill in as they arrive. A size that
cannot be determined is shown as a dash.

The resolved sizes are stored in `update-sizes.json` in the user data
directory, together with the version they belong to. A second scan therefore
shows the sizes right away and does not repeat the lookups.

Two details make the lookup work everywhere:

* The request uses the certificate authorities of the **Windows store**
  (`tls.getCACertificates('system')`). Node only trusts its own bundled list
  by default, and a machine behind a TLS inspecting proxy would otherwise
  refuse every request.
* When a server does not answer a `HEAD` request with a content length, a
  ranged `GET` is used instead; the total size is then part of the
  `Content-Range` header.

Chocolatey sizes are resolved from the package itself. The `.nupkg` is
downloaded (small packages only; large ones carry the payload inside and
their size is used directly), its install scripts are read for the payload
URL — usually a variable or a `url64bit` hashtable entry — and that URL is
probed like a WinGet installer URL. Meta packages without a script of their
own are followed to the exact-version `.install`/`.portable` package they
depend on. A size observed during a later download is cached as well and
reused for the next scan.

### The download progress

None of the package managers writes a progress percentage to a pipe, they only
render a progress bar on a real console. The bytes that are actually written
to disk are therefore measured directly:

* WinGet downloads into `%TEMP%\WinGet\<package id>.<version>\`
* Scoop downloads into `%USERPROFILE%\scoop\cache`
* Chocolatey downloads into `%TEMP%\chocolatey`

The file that grows between two polls is the download. Together with the size
that was resolved from the content length this yields the percentage and the
number of remaining bytes, for example `Downloading 87% · 56.7 MB left`.
Chocolatey reports its own percentage, which is used when it is available.

### Performing updates

Each update runs the command of the manager that owns the package:

```
winget upgrade --id <package id> --exact [--source <source>]
    --accept-package-agreements --accept-source-agreements --silent
choco upgrade <package id> -y --no-progress
scoop update <package id>
```

* **Update All** runs the packages one after another so that each row gets
  its own progress and result, and so that only the packages the user
  actually saw are touched. **Update Selected** runs the same batch over
  just the ticked rows. The **Stop** button ends the whole batch, not
  only the package that is running at the moment. A package that needs
  administrator rights does not hold up the other packages, it is reported and
  the batch continues.
* WinGet raises the normal Windows UAC prompt for packages that need
  elevation. Nothing is bypassed.
* Chocolatey is only started when the application runs elevated; otherwise it
  would first wait 20 seconds for a confirmation and then fail with an access
  error.
* Installer hash verification and publisher checks are left enabled.
* Every call has a hard timeout and the whole process tree is terminated when
  it expires.
* A package that is already being updated cannot be started twice.
* The result of an update is read from the manager's own output, because some
  installers report a non-zero exit code after they have already replaced the
  program.

---

## Security

* `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`.
* The renderer only receives the eight functions listed in
  `src/types/index.ts` through `contextBridge`. It never gets `ipcRenderer`,
  `require`, `process` or `electron` itself.
* Every package identifier is validated against a strict pattern
  (`/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/`) before it reaches a command line.
* All calls use `spawn` with an argument array and `shell: false`, so package
  metadata can never be interpreted as shell syntax.
* All IPC payloads are re-validated in the main process.
* The renderer runs under a restrictive Content Security Policy.
* The application never installs, uninstalls or modifies anything without an
  explicit user action, and never runs a command taken from package metadata.
* The application asks for administrator rights through the normal Windows
  UAC prompt. It never elevates itself silently.

---

## Development

```bash
npm install       # install the dependencies
npm run dev       # start Vite, the TypeScript watcher and Electron
```

`npm run dev` starts three processes:

* `tsc --watch` compiles the main and preload processes into `dist/`,
* `vite` serves the React renderer on <http://127.0.0.1:5273>,
* Electron loads the dev server and reloads the renderer on changes.

> The development build runs **without** administrator rights, so Chocolatey
> updates are refused with a clear message. Start the terminal as administrator
> if you need them.

### Scripts

| Script | What it does |
|---|---|
| `npm run dev` | Development mode with hot reload. |
| `npm run build` | Type-checks and compiles main, preload and renderer into `dist/`. |
| `npm run typecheck` | Type-checks both TypeScript projects without emitting. |
| `npm start` | Runs the compiled application from `dist/`. |
| `npm run pack` | Produces an unpacked build in `release/win-unpacked`. |
| `npm run dist` | Produces the NSIS installer in `release/`. |
| `npm run icon` | Regenerates `build/icon.ico` (no extra tooling required). |
| `npm run verify` | Parses **live** WinGet and registry output and prints the result. |
| `npm run verify:managers` | Parses the live output of all three managers and prints the de-duplication results. |
| `npm run verify:sizes` | Resolves the download size of every pending update and prints the result. |
| `npm run smoke` | Starts the real window and checks the rendered list, the renderer isolation and real package manager calls. |
| `npm run test:progress` | Clicks a real Update button and records every progress message the interface shows. |
| `npm run test:update-all` | Clicks the real **Update All** button, checks that the batch starts and stops it again. |
| `npm run live-update` | Clicks the real **Update** button of a real row and follows the update to the end. Takes an optional package id and manager. |

### Project structure

```
src/
  main/        Electron main process (window, IPC handlers)
  preload/     Secure contextBridge API
  renderer/    React user interface
  services/
    cli.ts         Generic process runner with timeouts and process tree cleanup
    tableParser.ts Fixed width table parser shared by all managers
    winget.ts      WinGet integration
    chocolatey.ts  Chocolatey integration
    scoop.ts       Scoop integration
    packages.ts    Discovery across all managers
    dedupe.ts      Cross manager de-duplication
    size.ts        Download size resolution
    download.ts    Download progress measurement
    registry.ts    ARP registry reader (publisher, installation source)
    updater.ts     Update engine
  types/       Shared TypeScript interfaces
  utils/       Helpers shared by the main process and the renderer
scripts/       Verification, smoke test and icon generation helpers
build/         Application icon
release/       Build output (installer and unpacked build)
```

### Build pipeline

| Step | Tool | Output |
|---|---|---|
| Main and preload | `tsc` | `dist/main`, `dist/preload` (CommonJS) |
| Renderer | `vite` | `dist/renderer` (a single bundled script and stylesheet) |
| Package | `electron-builder` | `release/Windows App Updater-<version>-Setup.exe` |

The packaged application contains no runtime dependencies, so `npm install`
is not needed on the target machine.

---

## Testing

Everything is verified against the **real** package managers on the machine,
never against mock data.

| Command | What it proves |
|---|---|
| `npm run smoke` | The list renders real packages, the renderer stays isolated from Node.js, malformed package identifiers are rejected before they reach a command line, and the update results are classified correctly. |
| `npm run verify:managers` | The output of all three managers is parsed correctly and the de-duplication behaves as documented. |
| `npm run verify:sizes` | How many update sizes can be resolved and how long that takes. |
| `npm run test:progress` | The progress messages the interface really shows during a download. |
| `npm run test:update-all` | That the batch really starts and that **Stop** ends it. |
| `scripts/verify-installer.ps1` | That the installer installs, starts and uninstalls cleanly, and leaves nothing behind. |
| `scripts/verify-elevation.ps1` | That the installed program asks for administrator rights and really runs elevated. |

Helper scripts that are not wired into npm scripts:

| Script | What it does |
|---|---|
| `scripts/verify.js` | Prints what the WinGet parser and the registry reader make of the current machine. |
| `scripts/live-update.js` | Drives a real update through the real user interface. |
| `scripts/install-scoop.ps1` | Installs Scoop (user level) so the Scoop integration can be validated. |
| `scripts/make-scoop-outdated.ps1` | Creates a genuine outdated Scoop package by installing an older version and pointing the installation record at the bucket manifest. |
| `scripts/make-icon.ps1` | Draws the application icon with `System.Drawing` and writes a multi-resolution `build/icon.ico`. |
| `scripts/test-choco-elevated.ps1` | Runs a real Chocolatey upgrade elevated and reports the result. |

> The verification scripts start the packaged application, which asks for
> administrator rights. Nobody has to confirm that prompt for the checks to
> pass — the scripts report the manifest instead and skip the runtime part
> when the prompt is declined.

---

## Troubleshooting

**"No application sources are registered" / the list stays empty**
The App Installer is not installed or its sources are broken. Open a terminal
and run `winget source reset --force`, then restart the application.

**A package is listed but cannot be updated**
Some packages cannot be updated through their package manager. Common reasons:

* *The new version uses a different installer type than the installed one.*
  The application has to be updated with its own updater.
* *The installer needs to run interactively.* Install it manually.
* *The package requires administrator rights.* WinGet raises the UAC prompt on
  its own for those.
* *The package is not managed by the package manager.* It is shown as *Manual*.

**A Chocolatey update fails with "Access to the path ... is denied"**
The application was not started with administrator rights. The packaged
application asks for them when it is started; the development build has to be
started from an elevated terminal.

**A package needs administrator rights**
Some installers refuse to run without them. WinGet raises the UAC prompt for
those; the application reports them as *Manual* when the installer itself
refuses.

**The size of an update is shown as a dash**
The size could not be determined. That happens for Chocolatey packages before
their first update, and for the few installers whose server does not report a
content length. The size is filled in as soon as it is known.

**The download progress stays at 0%**
The download writes its file in one go, for example when the installer is
already in the manager's cache. The progress is measured from the files that
are written, so there is nothing to report in that case.

**An update fails with "A newer version exists, but it does not apply to this system"**
The newer version of the package does not fit this machine, for example because
it needs a different architecture. The package has to be updated with its own
updater.

**A Scoop update fails with "Get-FileHash is not recognized"**
Scoop could not verify the download. This happens with some Windows PowerShell
installations that cannot load the `Microsoft.PowerShell.Utility` module. The
application uses PowerShell 7 when it is available; install PowerShell 7 or
repair Windows PowerShell to fix it.

**The same application appears twice**
Two managers own different installations of the same program, for example
`jq` installed through Chocolatey and through Scoop. The application only
merges packages when it is certain that they are the same installation, and
shows both rows otherwise rather than hiding an update.

**The application does not appear in the list**
Only packages that the package managers report as upgradable are shown. Run
`winget upgrade` in a terminal to see the same list and to read the exact
reason for anything that WinGet itself refuses to upgrade.

**The scan takes a long time**
The first scan downloads the WinGet source index and asks Chocolatey for its
outdated packages, which takes a few seconds on its own. Later scans usually
take a few seconds as well.

---

## Known limitations

* Programs that Windows does not manage through a package manager (MSIX apps
  without a package manager entry, portable applications, programs installed
  by hand) cannot be updated and are not listed.
* A download size can still be missing when the server does not report one
  (no `Content-Length`/`Content-Range`, as with Postman's CDN), when a
  Chocolatey payload URL cannot be determined from the install script, or
  while the Chocolatey CDN throttles the connection. It is retried on the
  next scan.
* The download progress is measured from the files on disk. A download that
  completes within one polling interval is reported as 100% directly.
* The publisher is only known for programs that have an entry in the Windows
  uninstall registry. Programs that Windows installed as MSIX packages have
  none.
* The application talks to the package managers on the machine. It cannot
  update programs on another computer or in a container.

---

## License

MIT
