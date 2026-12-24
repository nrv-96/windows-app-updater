/**
 * Tests the "Update All" button.
 *
 * Clicks the real button, checks that the batch really starts (the first row
 * becomes active and the footer shows the batch progress) and then stops it
 * again, so that nothing is installed.
 *
 * Usage: npx electron scripts/test-update-all.js
 */

const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const projectRoot = path.join(__dirname, '..');
const dist = path.join(projectRoot, 'dist');
const outputDir = path.join(projectRoot, 'scripts', 'output');

function log(...args) {
  console.log('[update-all]', ...args);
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
    webPreferences: {
      preload: path.join(dist, 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  await win.loadFile(path.join(dist, 'renderer', 'index.html'));

  // Wait for the list.
  let rows = 0;
  for (let i = 0; i < 240; i += 1) {
    rows = await win.webContents.executeJavaScript(
      "document.querySelectorAll('.table tbody tr').length",
    );
    if (rows > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  log(`list rendered with ${rows} rows`);

  const readState = `
    (() => {
      const active = [...document.querySelectorAll('.table tbody tr')]
        .map((row) => ({
          name: row.querySelector('.app-name')?.textContent?.trim(),
          status: row.querySelector('.status')?.textContent?.trim() || null,
          state: row.querySelector('.status')?.className || null,
        }))
        .filter((row) => row.status);
      return {
        active,
        footerCount: document.querySelector('.footer-count')?.textContent?.trim(),
        progress: document.querySelector('.progress-label')?.textContent?.trim() || null,
        progressWidth: document.querySelector('.progress-bar')?.style.width || null,
        stopVisible: !!document.querySelector('.footer .button-ghost'),
      };
    })()
  `;

  log('clicking the Update All button');
  const clicked = await win.webContents.executeJavaScript(`
    (() => {
      const button = [...document.querySelectorAll('.footer button')]
        .find((b) => b.textContent.trim().startsWith('Update All'));
      if (!button) return false;
      button.click();
      return true;
    })()
  `);
  log('clicked:', clicked);

  // Watch until a row becomes active.
  let state = null;
  for (let i = 0; i < 60; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    state = await win.webContents.executeJavaScript(readState);
    if (state.active.length > 0) break;
  }

  log('active rows:', JSON.stringify(state.active, null, 2));
  log('footer:', JSON.stringify({ count: state.footerCount, progress: state.progress, width: state.progressWidth, stopVisible: state.stopVisible }));

  win.show();
  await new Promise((resolve) => setTimeout(resolve, 600));
  const image = await win.webContents.capturePage();
  fs.writeFileSync(path.join(outputDir, 'update-all.png'), image.toPNG());
  log('screenshot written to scripts/output/update-all.png');

  // Stop the batch again, so that nothing is installed.
  const stopped = await win.webContents.executeJavaScript(`
    (() => {
      const button = [...document.querySelectorAll('.footer button')]
        .find((b) => b.textContent.trim() === 'Stop');
      if (!button) return false;
      button.click();
      return true;
    })()
  `);
  log('stopped:', stopped);

  await new Promise((resolve) => setTimeout(resolve, 6000));
  const after = await win.webContents.executeJavaScript(readState);
  log('after stopping:', JSON.stringify({ active: after.active.length, footer: after.footerCount }));

  disposeIpcHandlers();
  await new Promise((resolve) => setTimeout(resolve, 400));
  app.exit(0);
});

app.on('window-all-closed', () => app.exit(0));
