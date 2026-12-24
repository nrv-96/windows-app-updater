/**
 * Verifies the download size resolution against the live package managers.
 *
 * Usage: node scripts/verify-sizes.js [manager]
 */

const path = require('node:path');

const dist = path.join(__dirname, '..', 'dist');

(async () => {
  const { discoverApplications } = require(path.join(dist, 'services', 'packages.js'));
  const { resolveSizeFor, formatBytes } = require(path.join(dist, 'services', 'size.js'));

  const discovery = await discoverApplications();
  console.log(`packages with updates: ${discovery.updates.length}`);

  const targets = discovery.updates;
  const startedAt = Date.now();
  const resolved = [];

  // A small number of parallel requests keeps the package managers happy.
  let index = 0;
  const worker = async () => {
    for (;;) {
      const current = index;
      index += 1;
      const entry = targets[current];
      if (!entry) return;
      const bytes = await resolveSizeFor(entry.manager, entry.packageId);
      resolved.push({ ...entry, bytes });
    }
  };
  await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);

  const elapsed = (Date.now() - startedAt) / 1000;
  const known = resolved.filter((entry) => entry.bytes);
  const unknown = resolved.filter((entry) => !entry.bytes);

  console.log(`resolved ${known.length}/${resolved.length} sizes in ${elapsed.toFixed(1)}s`);
  console.log('');

  const byManager = {};
  for (const entry of resolved) {
    byManager[entry.manager] = byManager[entry.manager] ?? { known: 0, unknown: 0 };
    byManager[entry.manager][entry.bytes ? 'known' : 'unknown'] += 1;
  }
  console.log('per manager:', JSON.stringify(byManager));
  console.log('');

  console.log('largest updates:');
  known
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 10)
    .forEach((entry) => {
      console.log(`  ${formatBytes(entry.bytes).padStart(10)}  ${entry.manager}  ${entry.name}`);
    });

  console.log('');
  console.log('sample of the first 8 rows:');
  resolved.slice(0, 8).forEach((entry) => {
    console.log(
      `  ${entry.name.padEnd(38)} ${formatBytes(entry.bytes).padStart(10)}  (${entry.manager})`,
    );
  });

  if (unknown.length) {
    console.log('');
    console.log(`without a size (${unknown.length}):`);
    unknown.slice(0, 8).forEach((entry) => console.log(`  ${entry.manager}  ${entry.name}`));
  }
})();
