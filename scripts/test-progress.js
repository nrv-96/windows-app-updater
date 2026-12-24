/**
 * Live test of the download progress.
 *
 * Clicks the real Update button of a real row and records every progress
 * message that the application shows, so the percentage and the remaining
 * size can be checked.
 *
 * Usage: npx electron scripts/test-progress.js <packageId> [manager]
 */

const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const projectRoot = path.join(__dirname, '..');
const dist = path.join(projectRoot, 'dist');
const outputDir = path.join(projectRoot, 'scripts', 'output');

const TARGET_ID = process.argv[2] || 'Google.AntigravityIDE';
const TARGET_MANAGER = process.argv[3] || 'winget';
const SOURCE_LABEL = { winget: 'WinGet', chocolatey: 'Chocolatey', scoop: 'Scoop' }[TARGET_MANAGER];

const findRow = `
  (() => {
    const row = [...document.querySelectorAll('.table tbody tr')].find((r) => {
      const id = r.querySelector('.package-id')?.textContent?.trim();
      const meta = r.querySelector('.app-meta')?.textContent ?? '';
      return id === ${JSON.stringify(TARGET_ID)} && meta.includes(${JSON.stringify(SOURCE_LABEL)});
    });
    if (!row) return null;
    return {
      name: row.querySelector('.app-name')?.textContent?.trim(),
      installed: row.querySelector('.version-installed')?.textContent?.trim(),
      available: row.querySelector('.version-available')?.textContent?.trim(),
      size: row.querySelector('.size-value')?.textContent?.trim(),
    };
  })()
`;

app.whenReady().then(async () => {
  fs.mkdirSync(outputDir, { recursive: true });

  const { registerIpcHandlers, disposeIpcHandlers } = require(path.join(dist, 'main', 'ipc.js'));

  let win = null;
  registerIpcHandlers(() => win);

  win = new BrowserWindow({
    width: 1100,
    height: 720,
    show: false,
    webPreferences: {
      preload: path.join(dist, 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  await win.loadFile(path.join(dist, 'renderer', 'index.html'));
  win.webContents.on('console-message', (event) => {
    console.log('[renderer]', event.message);
  });

  // Wait for the list and for the size to be resolved.
  let target = null;
  for (let i = 0; i < 240; i += 1) {
    target = await win.webContents.executeJavaScript(findRow);
    if (target && target.size && target.size !== '—') break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  if (!target) {
    console.log('[progress] SKIP  the package is not in the update list');
    disposeIpcHandlers();
    app.exit(2);
    return;
  }

  console.log('[progress] target row:', JSON.stringify(target));

  const clicked = await win.webContents.executeJavaScript(`
    (() => {
      const row = [...document.querySelectorAll('.table tbody tr')].find((r) => {
        const id = r.querySelector('.package-id')?.textContent?.trim();
        const meta = r.querySelector('.app-meta')?.textContent ?? '';
        return id === ${JSON.stringify(TARGET_ID)} && meta.includes(${JSON.stringify(SOURCE_LABEL)});
      });
      const button = row?.querySelector('.col-action button');
      if (!button) return false;
      button.click();
      return true;
    })()
  `);
  console.log('[progress] clicked:', clicked);

  const messages = [];
  let screenshotTaken = false;

  for (let i = 0; i < 900; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 200));

    const state = await win.webContents.executeJavaScript(`
      (() => {
        const row = [...document.querySelectorAll('.table tbody tr')].find((r) => {
          const id = r.querySelector('.package-id')?.textContent?.trim();
          const meta = r.querySelector('.app-meta')?.textContent ?? '';
          return id === ${JSON.stringify(TARGET_ID)} && meta.includes(${JSON.stringify(SOURCE_LABEL)});
        });
        if (!row) return { gone: true };
        const bar = row.querySelector('.row-progress-fill');
        return {
          gone: false,
          status: row.querySelector('.status')?.textContent?.trim() || null,
          percent: bar ? bar.style.width : null,
        };
      })()
    `);

    if (state.gone) {
      messages.push('(row removed - the update finished)');
      break;
    }

    if (state.status && messages[messages.length - 1] !== state.status) {
      messages.push(`${state.percent ?? ''} ${state.status}`.trim());
      const percentValue = Number.parseInt(String(state.percent ?? '0').replace('%', ''), 10);
      if (!screenshotTaken && percentValue >= 20 && percentValue <= 90) {
        // Bring the row into view, it may be further down the list.
        await win.webContents.executeJavaScript(`
          (() => {
            const row = [...document.querySelectorAll('.table tbody tr')].find((r) => {
              const id = r.querySelector('.package-id')?.textContent?.trim();
              const meta = r.querySelector('.app-meta')?.textContent ?? '';
              return id === ${JSON.stringify(TARGET_ID)} && meta.includes(${JSON.stringify(SOURCE_LABEL)});
            });
            if (!row) return;
            const container = document.querySelector('.content');
            if (!container) return;
            const rowRect = row.getBoundingClientRect();
            const containerRect = container.getBoundingClientRect();
            container.scrollTop +=
              rowRect.top - containerRect.top - (containerRect.height - rowRect.height) / 2;
          })()
        `);
        await new Promise((resolve) => setTimeout(resolve, 400));
        win.show();
        const image = await win.webContents.capturePage();
        fs.writeFileSync(path.join(outputDir, 'download-progress.png'), image.toPNG());
        screenshotTaken = true;
        console.log('[progress] screenshot taken during the download');
      }
    }
  }

  console.log('[progress] messages the interface showed:');
  for (const message of messages) console.log('   ' + message);

  disposeIpcHandlers();
  // Give stdout a moment to flush before the process is terminated.
  await new Promise((resolve) => setTimeout(resolve, 500));
  app.exit(0);
});

app.on('window-all-closed', () => app.exit(0));
