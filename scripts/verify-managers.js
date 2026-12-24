/**
 * Verification harness for the package manager integrations.
 *
 * Parses the live output of WinGet, Chocolatey and Scoop and prints what the
 * application would show, including the cross manager de-duplication.
 *
 * Usage:
 *   node scripts/verify-managers.js
 *   node scripts/verify-managers.js --simulate-scoop-update
 *
 * The `--simulate-scoop-update` flag temporarily raises the version of a Scoop
 * bucket manifest so that a real outdated Scoop package exists. The manifest
 * is restored from the bucket's git repository afterwards.
 */

const { spawn } = require('node:child_process');
const path = require('node:path');

const dist = path.join(__dirname, '..', 'dist');

function run(command, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { shell: false, windowsHide: true, ...options });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => {
      stdout += c;
    });
    child.stderr.on('data', (c) => {
      stderr += c;
    });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.on('error', (e) => resolve({ code: null, stdout, stderr: stderr + e.message }));
  });
}

const simulate = process.argv.includes('--simulate-scoop-update');

async function simulateScoopUpdate() {
  const home = process.env.USERPROFILE;
  const bucket = path.join(home, 'scoop', 'buckets', 'main');
  const names = ['jq', 'yq'];

  for (const name of names) {
    const file = path.join(bucket, 'bucket', `${name}.json`);
    const result = await run('powershell.exe', [
      '-NoProfile',
      '-Command',
      `$j = Get-Content '${file}' -Raw | ConvertFrom-Json; $j.version = "$($j.version).9"; $j | ConvertTo-Json -Depth 10 | Set-Content '${file}' -Encoding UTF8`,
    ]);
    if (result.code !== 0) console.log(`  could not raise ${name}: ${result.stderr}`);
  }
  console.log(`  raised the bucket versions of ${names.join(', ')} (will be restored)`);
}

async function restoreScoopBucket() {
  const home = process.env.USERPROFILE;
  const bucket = path.join(home, 'scoop', 'buckets', 'main');
  await run('git', ['-C', bucket, 'checkout', '--', 'bucket/jq.json', 'bucket/yq.json']);
  const status = await run('git', ['-C', bucket, 'status', '--short']);
  console.log(`  bucket restored (git status: ${status.stdout.trim() || 'clean'})`);
}

(async () => {
  if (simulate) {
    console.log('=== Simulating an available Scoop update ===');
    await simulateScoopUpdate();
  }

  const { discoverApplications } = require(path.join(dist, 'services', 'packages.js'));
  const { listChocoOutdated, listChocoPackages } = require(path.join(
    dist,
    'services',
    'chocolatey.js',
  ));
  const { listScoopOutdated, listScoopPackages } = require(path.join(dist, 'services', 'scoop.js'));
  const { mergeUpdates, identifiersMatch, versionsCompatible, isSameApplication } = require(path.join(
    dist,
    'services',
    'dedupe.js',
  ));

  console.log('');
  console.log('=== Chocolatey: `choco list --limit-output` ===');
  const chocoInstalled = await listChocoPackages();
  console.log(`  installed packages: ${chocoInstalled.length}`);
  console.log('  first 5:');
  for (const entry of chocoInstalled.slice(0, 5)) {
    console.log(`    ${entry.id} ${entry.installedVersion}`);
  }

  console.log('');
  console.log('=== Chocolatey: `choco outdated --limit-output` ===');
  const chocoOutdated = await listChocoOutdated();
  console.log(`  outdated packages: ${chocoOutdated.length}`);
  for (const entry of chocoOutdated.slice(0, 8)) {
    console.log(`    ${entry.id} ${entry.installedVersion} -> ${entry.availableVersion}`);
  }

  console.log('');
  console.log('=== Scoop: `scoop list` ===');
  const scoopInstalled = await listScoopPackages();
  console.log(`  installed packages: ${scoopInstalled.length}`);
  for (const entry of scoopInstalled) {
    console.log(`    ${entry.id} ${entry.installedVersion}`);
  }

  console.log('');
  console.log('=== Scoop: `scoop status` ===');
  const scoopOutdated = await listScoopOutdated();
  console.log(`  packages reported by scoop status: ${scoopOutdated.length}`);
  for (const entry of scoopOutdated) {
    console.log(
      `    ${entry.id} ${entry.installedVersion} -> ${entry.availableVersion ?? '(none)'} ${
        entry.info ? `[${entry.info}]` : ''
      }`,
    );
  }

  console.log('');
  console.log('=== Full discovery ===');
  const discovery = await discoverApplications();
  console.log(`  installed packages: ${discovery.installed.length}`);
  console.log(`  packages with updates: ${discovery.updates.length}`);
  console.log('  managers:');
  for (const manager of discovery.managers) {
    console.log(
      `    ${manager.id}: available=${manager.available} version=${manager.version ?? '-'} admin=${manager.requiresAdmin} path=${manager.path ?? '-'}`,
    );
  }
  console.log(`  warnings: ${JSON.stringify(discovery.warnings)}`);

  const byManager = { winget: 0, chocolatey: 0, scoop: 0 };
  for (const app of discovery.updates) byManager[app.manager] += 1;
  console.log(`  updates per manager: ${JSON.stringify(byManager)}`);

  console.log('');
  console.log('=== De-duplication ===');
  const merged = discovery.updates.filter((app) => (app.alsoManagedBy ?? []).length > 0);
  console.log(`  merged rows: ${merged.length}`);
  for (const app of merged) {
    console.log(`    ${app.name} (${app.manager}) also known to ${app.alsoManagedBy.join(', ')}`);
  }

  console.log('');
  console.log('=== Dedupe unit checks ===');
  const cases = [
    ['winget', 'OpenJS.NodeJS.LTS', 'chocolatey', 'nodejs-lts', '24.18.0', '24.18.0', true],
    ['winget', 'Microsoft.OpenJDK.17', 'chocolatey', 'microsoft-openjdk17', '17.0.20.101', '17.0.19', false],
    ['winget', 'Microsoft.VCRedist.2015+.x64', 'chocolatey', 'vcredist140', '14.51.36247.0', '14.51.36247', false],
    ['winget', 'VideoLAN.VLC', 'chocolatey', 'vlc', '4.0.0-dev', '3.0.23', false],
    ['winget', 'Microsoft.VisualStudio.2022.Community', 'chocolatey', 'visualstudio2022community', '17.14.40', '117.14.34', false],
    ['winget', 'Git.Git', 'chocolatey', 'git', '2.44.1', '2.55.0', false],
    ['winget', '7zip.7zip', 'chocolatey', '7zip', '26.02', '26.02', true],
    ['winget', 'Microsoft.WindowsTerminal', 'chocolatey', 'windows-terminal', '1.24.12741.0', '1.24.12741.0', true],
    ['chocolatey', 'jq', 'scoop', 'jq', '1.8.1', '1.8.1', false],
    ['winget', 'jq', 'scoop', 'jq', '1.8.1', '1.8.1', false],
  ];
  for (const [leftManager, left, rightManager, right, leftVersion, rightVersion, expected] of cases) {
    const leftApp = { manager: leftManager, packageId: left, installedVersion: leftVersion };
    const rightApp = { manager: rightManager, packageId: right, installedVersion: rightVersion };
    const idMatch = identifiersMatch(left, right);
    const versionMatch = versionsCompatible(leftVersion, rightVersion);
    const merged2 = isSameApplication(leftApp, rightApp);
    const ok = merged2 === expected ? 'PASS' : 'FAIL';
    console.log(
      `  ${ok}  ${leftManager}:${left} (${leftVersion}) vs ${rightManager}:${right} (${rightVersion}) -> id=${idMatch} version=${versionMatch} merged=${merged2}`,
    );
  }

  console.log('');
  console.log('=== Sample rows (as the UI renders them) ===');
  for (const app of discovery.updates.slice(0, 6)) {
    console.log(
      `  ${app.name}\n      manager=${app.manager} publisher=${app.publisher ?? '(none)'} source=${app.installSource ?? '(none)'}\n      ${app.installedVersion} -> ${app.availableVersion}${
        app.alsoManagedBy ? ` also: ${app.alsoManagedBy.join(', ')}` : ''
      }`,
    );
  }

  if (simulate) {
    console.log('');
    console.log('=== Restoring the Scoop bucket ===');
    await restoreScoopBucket();
  }
})();
