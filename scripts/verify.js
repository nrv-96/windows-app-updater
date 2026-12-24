/**
 * Verification harness.
 *
 * Runs the real WinGet CLI and the real registry reader and prints what the
 * application would show. This is used to validate the table parser against
 * live WinGet output instead of mock data.
 *
 * Usage: node scripts/verify.js
 */

const { spawn } = require('node:child_process');
const path = require('node:path');

const dist = path.join(__dirname, '..', 'dist');

function runWinget(args) {
  return new Promise((resolve) => {
    const child = spawn('winget', args, { shell: false, windowsHide: true });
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

(async () => {
  const { parseWingetTable, toRecords } = require(path.join(dist, 'services', 'wingetParser.js'));
  const { discoverApplications } = require(path.join(dist, 'services', 'packages.js'));
  const { readArpEntries, buildArpIndex, findArpEntry } = require(path.join(dist, 'services', 'registry.js'));

  console.log('=== 1. Parse `winget upgrade` ===');
  const upgrade = await runWinget(['upgrade', '--accept-source-agreements']);
  const upgradeTable = parseWingetTable(upgrade.stdout);
  const upgradeRows = toRecords(upgradeTable);
  console.log('columns:', upgradeTable.columns.map((c) => `${c.name}[${c.start},${c.end})`).join(' '));
  console.log('rows parsed:', upgradeRows.length);
  console.log('trailing lines:', JSON.stringify(upgradeTable.trailing));
  const bad = upgradeRows.filter(
    (r) => !r.Id || !r.Name || !r.Version || !r.Available || !['winget', 'msstore'].includes(r.Source),
  );
  console.log('rows with missing/unexpected fields:', bad.length);
  if (bad.length) console.log(JSON.stringify(bad.slice(0, 5), null, 2));
  console.log('first 5 rows:');
  for (const row of upgradeRows.slice(0, 5)) {
    console.log(`  ${row.Name} | id=${row.Id} | ${row.Version} -> ${row.Available} | ${row.Source}`);
  }
  console.log('last 3 rows:');
  for (const row of upgradeRows.slice(-3)) {
    console.log(`  ${row.Name} | id=${row.Id} | ${row.Version} -> ${row.Available} | ${row.Source}`);
  }

  console.log('');
  console.log('=== 2. Parse `winget list` ===');
  const list = await runWinget(['list', '--accept-source-agreements']);
  const listTable = parseWingetTable(list.stdout);
  const listRows = toRecords(listTable);
  console.log('rows parsed:', listRows.length);
  const emptyAvailable = listRows.filter((r) => !r.Available).length;
  console.log('rows without an available version:', emptyAvailable);
  const sources = {};
  for (const row of listRows) {
    const key = row.Source ? row.Source.split('\\')[0] : '(none)';
    sources[key] = (sources[key] || 0) + 1;
  }
  console.log('source distribution:', JSON.stringify(sources));

  console.log('');
  console.log('=== 3. Read the ARP registry ===');
  const arp = await readArpEntries();
  console.log('ARP entries:', arp.length);
  const withPublisher = arp.filter((e) => e.publisher).length;
  console.log('entries with a publisher:', withPublisher);
  for (const name of ['Google Chrome', 'AnyDesk', '7-Zip 26.02 (x64)', 'Ubisoft Connect']) {
    const hit = arp.find((e) => (e.displayName || '').toLowerCase() === name.toLowerCase());
    console.log(
      `  "${name}" -> ${hit ? `publisher=${hit.publisher} version=${hit.displayVersion} source=${hit.installSource}` : 'NOT FOUND'}`,
    );
  }

  console.log('');
  console.log('=== 4. Full discovery ===');
  const discovery = await discoverApplications();
  console.log('installed packages:', discovery.installed.length);
  console.log('packages with updates:', discovery.updates.length);
  console.log('warnings:', JSON.stringify(discovery.warnings));
  const withPublisherCount = discovery.updates.filter((u) => u.publisher).length;
  console.log(`updates with publisher resolved: ${withPublisherCount}/${discovery.updates.length}`);
  console.log('');
  console.log('sample rows (as the UI would render them):');
  for (const app of discovery.updates.slice(0, 12)) {
    console.log(
      `  ${app.name}\n      publisher=${app.publisher ?? '(none)'} source=${app.installSource ?? '(none)'} id=${app.packageId}\n      installed=${app.installedVersion} available=${app.availableVersion} state=${app.state}`,
    );
  }
  console.log('');
  console.log('rows with a missing publisher:');
  for (const app of discovery.updates.filter((u) => !u.publisher)) {
    console.log(`  ${app.name} (${app.packageId})`);
  }
})();
