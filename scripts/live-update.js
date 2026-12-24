/**
 * Live update test.
 *
 * Drives the real application window and clicks the real "Update" button of a
 * real row, so the whole chain is exercised: renderer -> IPC -> main process
 * -> the package manager -> progress events -> row state.
 *
 * Usage: npx electron scripts/live-update.js <packageId> [manager]
 *   packageId  the package identifier shown in the row (for example `jq`)
 *   manager    winget (default), chocolatey or scoop
 */

const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');

const projectRoot = path.join(__dirname, '..');
const dist = path.join(projectRoot, 'dist');
const outputDir = path.join(projectRoot, 'scripts', 'output');

const TARGET_ID = process.argv[2] || 'AntibodySoftware.WizTree';
const TARGET_MANAGER = process.argv[3] || 'winget';

const SOURCE_LABEL = {
  winget: 'WinGet',
  chocolatey: 'Chocolatey',
  scoop: 'Scoop',
};

function log(...args) {
  console.log('[live]', ...args);
}

function runWinget(args) {
  return new Promise((resolve) => {
    const child = spawn('winget', args, { shell: false, windowsHide: true });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => {
      stdout += c;
    });
    child.on('close', () => resolve(stdout));
    child.on('error', () => resolve(stdout));
  });
}

async function waitFor(predicate, timeoutMs, label) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 400));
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

  await win.loadFile(path.join(dist, 'renderer', 'index.html'));
  log('renderer loaded');

  await waitFor(
    async () => {
      const count = await win.webContents.executeJavaScript(
        "document.querySelectorAll('.table tbody tr').length",
      );
      return count > 0 ? count : null;
    },
    180_000,
    'the update list',
  );
  log('update list rendered');

  const label = SOURCE_LABEL[TARGET_MANAGER] ?? TARGET_MANAGER;

  const findRow = `
    (() => {
      const row = [...document.querySelectorAll('.table tbody tr')].find((r) => {
        const id = r.querySelector('.package-id')?.textContent?.trim();
        const meta = r.querySelector('.app-meta')?.textContent ?? '';
        return id === ${JSON.stringify(TARGET_ID)} && meta.includes(${JSON.stringify(label)});
      });
      if (!row) return null;
      return {
        name: row.querySelector('.app-name')?.textContent?.trim(),
        meta: row.querySelector('.app-meta')?.textContent?.trim(),
        installed: row.querySelector('.version-installed')?.textContent?.trim(),
        available: row.querySelector('.version-available')?.textContent?.trim(),
      };
    })()
  `;

  const before = await win.webContents.executeJavaScript(findRow);

  if (!before) {
    log(`SKIP  ${TARGET_ID} (${TARGET_MANAGER}) is not in the update list`);
    disposeIpcHandlers();
    app.exit(2);
    return;
  }
  log('target row:', JSON.stringify(before));

  const clicked = await win.webContents.executeJavaScript(`
    (() => {
      const row = [...document.querySelectorAll('.table tbody tr')].find((r) => {
        const id = r.querySelector('.package-id')?.textContent?.trim();
        const meta = r.querySelector('.app-meta')?.textContent ?? '';
        return id === ${JSON.stringify(TARGET_ID)} && meta.includes(${JSON.stringify(label)});
      });
      const button = row?.querySelector('.col-action button');
      if (!button) return false;
      button.click();
      return true;
    })()
  `);
  log(clicked ? 'clicked the Update button' : 'could not click the Update button');
  if (!clicked) {
    disposeIpcHandlers();
    app.exit(3);
    return;
  }

  const outcome = await waitFor(
    async () => {
      const state = await win.webContents.executeJavaScript(`
        (() => {
          const row = [...document.querySelectorAll('.table tbody tr')].find((r) => {
            const id = r.querySelector('.package-id')?.textContent?.trim();
            const meta = r.querySelector('.app-meta')?.textContent ?? '';
            return id === ${JSON.stringify(TARGET_ID)} && meta.includes(${JSON.stringify(label)});
          });
          if (!row) return { gone: true };
          const status = row.querySelector('.status');
          return {
            gone: false,
            status: status?.textContent?.trim() || null,
            className: status?.className || null,
          };
        })()
      `);
      if (state.gone) return { gone: true, status: 'row removed (package is up to date)' };
      if (state.className && !/status-updating/.test(state.className)) return state;
      return null;
    },
    20 * 60 * 1000,
    'the update to finish',
  );

  log('row outcome:', JSON.stringify(outcome));

  win.show();
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const image = await win.webContents.capturePage();
  fs.writeFileSync(path.join(outputDir, `live-update-${TARGET_MANAGER}.png`), image.toPNG());
  log(`screenshot written to scripts/output/live-update-${TARGET_MANAGER}.png`);

  if (TARGET_MANAGER === 'winget') {
    const after = await runWinget(['list', '--id', TARGET_ID, '--exact']);
    log('winget list after the update:');
    log(after.split(/\r?\n/).slice(0, 6).join('\n'));
  }

  disposeIpcHandlers();
  app.exit(0);
});

app.on('window-all-closed', () => app.exit(0));
