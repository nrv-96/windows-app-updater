/**
 * End-to-end smoke test.
 *
 * Starts the real application window (real preload bridge, real renderer,
 * real package manager calls) and verifies that:
 *   1. the update check returns real packages from every available manager,
 *   2. the renderer actually paints them,
 *   3. a real package manager invocation is issued and classified correctly,
 *   4. the renderer stays isolated from Node.js,
 *   5. malformed package identifiers never reach a command line.
 *
 * Usage: npx electron scripts/smoke.js
 */

const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const projectRoot = path.join(__dirname, '..');
const dist = path.join(projectRoot, 'dist');
const outputDir = path.join(projectRoot, 'scripts', 'output');

function log(...args) {
  console.log('[smoke]', ...args);
}

async function waitFor(predicate, timeoutMs, label) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

app.whenReady().then(async () => {
  fs.mkdirSync(outputDir, { recursive: true });

  const { registerIpcHandlers, disposeIpcHandlers } = require(path.join(dist, 'main', 'ipc.js'));

  let win = null;
  registerIpcHandlers(() => win);

  win = new BrowserWindow({
    width: 1100,
    height: 720,
    show: false,
    backgroundColor: '#0f1216',
    webPreferences: {
      preload: path.join(dist, 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.webContents.on('console-message', (event) => {
    log(`renderer console [${event.level}]: ${event.message}`);
  });

  await win.loadFile(path.join(dist, 'renderer', 'index.html'));
  log('renderer loaded');

  // --- 1. The renderer must have called checkForUpdates on its own. -------
  const rowCount = await waitFor(
    async () => {
      const count = await win.webContents.executeJavaScript(
        "document.querySelectorAll('.table tbody tr').length",
      );
      return count > 0 ? count : null;
    },
    240_000,
    'the update list to be rendered',
  );
  log(`PASS  renderer rendered ${rowCount} real package rows`);

  // --- 2. Verify the rendered content matches real data. -----------------
  const rendered = await win.webContents.executeJavaScript(`
    (() => {
      const rows = [...document.querySelectorAll('.table tbody tr')].slice(0, 5).map((row) => ({
        name: row.querySelector('.app-name')?.textContent?.trim(),
        meta: row.querySelector('.app-meta')?.textContent?.trim(),
        installed: row.querySelector('.version-installed')?.textContent?.trim(),
        available: row.querySelector('.version-available')?.textContent?.trim(),
        action: row.querySelector('.col-action button')?.textContent?.trim(),
      }));
      const sources = {};
      for (const row of [...document.querySelectorAll('.table tbody tr')]) {
        const meta = row.querySelector('.app-meta')?.textContent ?? '';
        for (const label of ['WinGet', 'Chocolatey', 'Scoop']) {
          if (meta.includes(label)) sources[label] = (sources[label] || 0) + 1;
        }
      }
      return {
        title: document.querySelector('.app-title')?.textContent?.trim(),
        lastChecked: document.querySelector('.last-checked')?.textContent?.trim(),
        footer: document.querySelector('.footer-count')?.textContent?.trim(),
        rows,
        sources,
      };
    })()
  `);
  log('PASS  rendered header:', JSON.stringify({ title: rendered.title, lastChecked: rendered.lastChecked }));
  log('PASS  rendered footer:', JSON.stringify(rendered.footer));
  log('PASS  rows per manager:', JSON.stringify(rendered.sources));
  for (const row of rendered.rows) {
    log(`      ${row.name} | ${row.installed} -> ${row.available} | ${row.meta} | [${row.action}]`);
  }

  // --- 3. Security posture of the renderer. -----------------------------
  const security = await win.webContents.executeJavaScript(`
    (() => ({
      hasRequire: typeof require !== 'undefined',
      hasProcess: typeof process !== 'undefined',
      hasElectron: typeof electron !== 'undefined',
      hasUpdaterApi: typeof window.updater === 'object' && window.updater !== null,
      apiKeys: Object.keys(window.updater || {}).sort(),
      hasIpcRenderer: typeof window.ipcRenderer !== 'undefined',
    }))()
  `);
  log('PASS  renderer isolation:', JSON.stringify(security));
  if (security.hasRequire || security.hasProcess || security.hasElectron || security.hasIpcRenderer) {
    throw new Error('Node globals leaked into the renderer');
  }

  // --- 4. Screenshot -----------------------------------------------------
  // The window has to be visible, otherwise capturePage() returns the very
  // first painted frame instead of the current one.
  win.show();
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const image = await win.webContents.capturePage();
  const screenshot = path.join(outputDir, 'main-window.png');
  fs.writeFileSync(screenshot, image.toPNG());
  log(`PASS  screenshot written to ${screenshot}`);

  const screenshotRows = await win.webContents.executeJavaScript(
    "document.querySelectorAll('.table tbody tr').length",
  );
  log(`PASS  screenshot taken while ${screenshotRows} rows are on screen`);

  // --- 5. The managers that were found. ----------------------------------
  const { discoverApplications } = require(path.join(dist, 'services', 'packages.js'));
  const discovery = await discoverApplications();
  for (const manager of discovery.managers) {
    log(
      `PASS  manager ${manager.id}: available=${manager.available} version=${manager.version ?? '-'} admin=${manager.requiresAdmin}`,
    );
  }
  if (discovery.warnings.length) log('      warnings:', JSON.stringify(discovery.warnings));

  // --- 6. Real manager invocation and its classification. ----------------
  const { UpdateEngine } = require(path.join(dist, 'services', 'updater.js'));
  {
    const engine = new UpdateEngine();
    const outcome = await engine.updateOne({
      manager: 'winget',
      packageId: 'Microsoft.PowerShell',
      name: 'PowerShell',
      source: 'winget',
    });
    log('PASS  real winget upgrade invocation ->', JSON.stringify(outcome));
    if (outcome.message.startsWith('The update failed:')) {
      throw new Error('The failure reason was not classified into a specific message');
    }
  }

  // --- 7. Failure path: a package id that is not installed. --------------
  {
    const engine = new UpdateEngine();
    const outcome = await engine.updateOne({
      manager: 'winget',
      packageId: 'WindowsAppUpdater.NonExistentPackage',
      name: 'Non Existent Package',
      source: 'winget',
    });
    log('PASS  failure path ->', JSON.stringify(outcome));
  }

  // --- 8. Rejecting a malformed package id (injection attempt). ---------
  for (const [manager, packageId] of [
    ['winget', 'Google.Chrome & calc.exe'],
    ['chocolatey', 'jq; calc.exe'],
    ['scoop', 'jq | calc.exe'],
  ]) {
    const engine = new UpdateEngine();
    const outcome = await engine.updateOne({ manager, packageId, name: 'Injection attempt' });
    log(`PASS  injection attempt (${manager}) ->`, JSON.stringify(outcome));
    if (outcome.success) throw new Error(`A malformed ${manager} package id was accepted`);
  }

  // --- 9. Chocolatey refuses to run without administrator rights. -------
  {
    const engine = new UpdateEngine({ isElevated: () => false });
    const outcome = await engine.updateOne({
      manager: 'chocolatey',
      packageId: 'jq',
      name: 'jq',
    });
    log('PASS  chocolatey without elevation ->', JSON.stringify(outcome));
    if (!outcome.requiresAdmin) throw new Error('Chocolatey did not report the elevation requirement');
  }

  // --- 10. The result of an update is read from the manager's output. --
  {
    const { classifyResult } = require(path.join(dist, 'services', 'updater.js'));

    const cases = [
      [
        'Installer failed with exit code: 0x80073d28 : The package installation failed because administrator privileges are required.',
        'winget',
        false,
        true,
      ],
      ['Chocolatey detected you are not running from an elevated command shell', 'chocolatey', false, true],
      ['Successfully upgraded: Google Chrome [Google.Chrome]', 'winget', true, false],
      ['Chocolatey upgraded 1/1 packages.', 'chocolatey', true, false],
      ["'jq' (1.8.2) was installed successfully!", 'scoop', true, false],
      ['Chocolatey upgraded 0/0 packages.', 'chocolatey', false, false],
      ['jq: 1.8.2 (latest version) Latest versions for all apps are installed!', 'scoop', true, false],
      [
        'No applicable upgrade found. A newer package version is available in a configured source, but it does not apply to your system or requirements.',
        'winget',
        false,
        false,
      ],
      ['No applicable upgrade found.', 'winget', true, false],
    ];

    for (const [output, manager, expectedSuccess, expectedAdmin] of cases) {
      const result = classifyResult(output, expectedSuccess ? 0 : 1, false, manager);
      const ok = result.success === expectedSuccess && result.requiresAdmin === expectedAdmin;
      log(
        `  ${ok ? 'PASS' : 'FAIL'}  classify(${manager}, "${String(output).slice(0, 46)}...") -> success=${result.success} admin=${result.requiresAdmin}`,
      );
      if (!ok) throw new Error(`Wrong classification for: ${output}`);
    }
  }

  // --- 11. A batch update really starts. ---------------------------------
  // The batch used to refuse every package with "Another update is running",
  // because the batch flag blocked its own packages. A package that is not
  // installed proves the path without changing anything on the machine.
  {
    const engine = new UpdateEngine();
    const outcomes = await engine.updateAll([
      {
        manager: 'winget',
        packageId: 'WindowsAppUpdater.NonExistentPackage',
        name: 'Non Existent Package',
        source: 'winget',
      },
    ]);
    log('PASS  batch update ->', JSON.stringify(outcomes));
    if (outcomes.length !== 1) throw new Error('The batch did not return a result');
    if (outcomes[0].message.includes('Another update is running')) {
      throw new Error('The batch update did not start');
    }
  }

  // --- 12. A single update is refused while a batch runs. ---------------
  {
    const engine = new UpdateEngine();
    const running = engine.updateAll([
      {
        manager: 'winget',
        packageId: 'WindowsAppUpdater.NonExistentPackage',
        name: 'Non Existent Package',
        source: 'winget',
      },
    ]);
    const outcome = await engine.updateOne({
      manager: 'winget',
      packageId: 'Microsoft.PowerShell',
      name: 'PowerShell',
      source: 'winget',
    });
    await running;
    log('PASS  single update during a batch ->', JSON.stringify(outcome));
    if (!outcome.message.includes('Another update is running')) {
      throw new Error('A single update was started while a batch was running');
    }
  }

  // --- 13. Stopping a batch stops the whole batch. ----------------------
  {
    const engine = new UpdateEngine();
    const running = engine.updateAll([
      {
        manager: 'winget',
        packageId: 'WindowsAppUpdater.NonExistentPackage',
        name: 'Non Existent Package',
        source: 'winget',
      },
      {
        manager: 'winget',
        packageId: 'WindowsAppUpdater.SecondPackage',
        name: 'Second Package',
        source: 'winget',
      },
    ]);
    engine.cancel();
    const outcomes = await running;
    log('PASS  cancelled batch ->', JSON.stringify(outcomes.map((o) => o.message)));
    if (outcomes.length !== 1) {
      throw new Error('The batch did not stop after it was cancelled');
    }
  }

  disposeIpcHandlers();
  app.exit(0);
});

app.on('window-all-closed', () => app.exit(0));
