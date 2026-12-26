/**
 * Discovery of installed applications and available updates.
 *
 * WinGet is the primary engine. Chocolatey and Scoop are queried as well, but
 * only for the packages they own; the results are merged afterwards.
 *
 * The ARP registry is only used to enrich the rows with publisher and
 * installation source information, which the package managers do not expose.
 */

import { runWinget, getWingetVersion, resolveWingetPath, assertPackageId } from './winget';
import { getCachedSize } from './size';
import { parseWingetTable, toRecords, normaliseVersion } from './wingetParser';
import {
  buildArpIndex,
  findArpEntry,
  readArpEntries,
  type ArpEntry,
  type ArpIndex,
} from './registry';
import {
  getChocoVersion,
  listChocoOutdated,
  listChocoPackages,
  resolveChocoPath,
} from './chocolatey';
import { getScoopVersion, listScoopOutdated, listScoopPackages, resolveScoopScript } from './scoop';
import { mergeUpdates } from './dedupe';
import type {
  InstalledApplication,
  ManagerInfo,
  PackageLookupResult,
  PackageSourceKind,
  UpdatableApplication,
} from '../types';

export interface DiscoveryResult {
  /** Every application the package managers were able to see. */
  installed: InstalledApplication[];
  /** Only the applications that have a newer version available. */
  updates: UpdatableApplication[];
  warnings: string[];
  /** The package managers that were found on this machine. */
  managers: ManagerInfo[];
}

/** The result of querying a single package manager. */
interface ManagerDiscovery {
  installed: InstalledApplication[];
  updates: UpdatableApplication[];
  warnings: string[];
  info: ManagerInfo;
}

/** Classify the origin of a WinGet package from the `Source` column. */
export function classifySource(sourceCell: string, packageId: string): PackageSourceKind {
  const source = sourceCell.trim().toLowerCase();
  if (source === 'winget' || source === 'winget-font') return 'winget';
  if (source === 'msstore') return 'msstore';
  if (packageId.toLowerCase().startsWith('msix\\')) return 'msix';
  if (packageId.toLowerCase().startsWith('arp\\')) return 'arp';
  if (source.startsWith('msix')) return 'msix';
  if (source.startsWith('arp')) return 'arp';
  return 'unknown';
}

/**
 * True when the identifier can be handed to `winget upgrade --id`.
 *
 * ARP and MSIX identifiers are internal bookkeeping identifiers; they cannot
 * be used to drive an update.
 */
export function isDrivablePackageId(packageId: string): boolean {
  const id = packageId.trim().toLowerCase();
  if (!id) return false;
  if (id.startsWith('arp\\') || id.startsWith('msix\\')) return false;
  return true;
}

/** Human readable label for the origin of a package. */
export function describeSource(kind: PackageSourceKind, rawSource: string): string {
  switch (kind) {
    case 'winget':
      return 'WinGet';
    case 'msstore':
      return 'Microsoft Store';
    case 'msix':
      return 'MSIX package';
    case 'arp':
      return 'Installed application';
    default:
      return rawSource || 'Unknown';
  }
}

/**
 * The ARP `InstallSource` value is only useful when it names a source rather
 * than a folder. Some installers write a temporary path into it, which would
 * be confusing in the interface.
 */
export function meaningfulInstallSource(arp: ArpEntry | undefined): string | undefined {
  const value = arp?.installSource?.trim();
  if (!value) return undefined;
  if (value.length > 32) return undefined;
  if (/[\\/]/.test(value)) return undefined;
  return value;
}

/**
 * Look up the publisher for a package that is managed by Chocolatey or Scoop.
 *
 * Their package ids (`googlechrome`, `7zip`) are much shorter than the
 * display names Windows uses (`Google Chrome`, `7-Zip 26.02 (x64)`), so the
 * lookup is best effort only.
 */
function lookupPublisher(arpIndex: ArpIndex, name: string, version: string): ArpEntry | undefined {
  return findArpEntry(arpIndex, { name, packageId: '', version });
}

/* -------------------------------------------------------------------------
 * WinGet
 * ---------------------------------------------------------------------- */

/** Map one `winget upgrade` record onto an updatable application. */
function wingetUpdateFromRecord(
  record: Record<string, string>,
  arpIndex: ArpIndex,
): UpdatableApplication | undefined {
  const name = (record.Name ?? '').trim();
  const packageId = (record.Id ?? '').trim();
  if (!name || !packageId) return undefined;

  const sourceCell = (record.Source ?? '').trim();
  const sourceKind = classifySource(sourceCell, packageId);
  const { version: installedVersion, comparison } = normaliseVersion((record.Version ?? '').trim());
  const { version: availableVersion } = normaliseVersion((record.Available ?? '').trim());

  const arp = findArpEntry(arpIndex, { name, packageId, version: installedVersion });
  const drivable = isDrivablePackageId(packageId);

  return {
    manager: 'winget',
    name,
    packageId,
    installedVersion,
    installedVersionKnown: comparison !== '<',
    availableVersion,
    publisher: arp?.publisher,
    installSource: meaningfulInstallSource(arp) ?? describeSource(sourceKind, sourceCell),
    sourceKind,
    requiresManualUpdate: !drivable,
    state: drivable ? 'idle' : 'manual',
    message: drivable
      ? undefined
      : 'This application is not managed by WinGet and has to be updated manually.',
  } satisfies UpdatableApplication;
}

async function discoverWinget(arpIndex: ArpIndex): Promise<ManagerDiscovery> {
  const info: ManagerInfo = {
    id: 'winget',
    available: false,
    version: await getWingetVersion(),
    path: resolveWingetPath(),
    requiresAdmin: false,
  };

  if (!info.version) {
    return {
      installed: [],
      updates: [],
      warnings: ['Windows Package Manager (WinGet) is not available on this machine.'],
      info,
    };
  }
  info.available = true;

  const warnings: string[] = [];

  const [listResult, upgradeResult] = await Promise.all([
    queryWingetTable(['list', '--accept-source-agreements'], 180_000),
    queryWingetTable(['upgrade', '--accept-source-agreements'], 180_000),
  ]);

  if (listResult.failed) {
    warnings.push('WinGet could not list the installed applications.');
  }
  if (upgradeResult.failed) {
    warnings.push('WinGet could not query the available updates.');
  } else if (
    upgradeResult.records.length === 0 &&
    !/no applicable upgrade found/i.test(upgradeResult.output)
  ) {
    // An empty table that is not the documented "nothing to upgrade" message
    // means the query did not complete. Reporting "all up to date" in that
    // case would be misleading, so it is surfaced as a warning instead.
    warnings.push('WinGet did not return an update list, so the result may be incomplete.');
  }

  const installed: InstalledApplication[] = listResult.records.map((record) => {
    const name = (record.Name ?? '').trim();
    const packageId = (record.Id ?? '').trim();
    const rawVersion = (record.Version ?? '').trim();
    const sourceCell = (record.Source ?? '').trim();
    const sourceKind = classifySource(sourceCell, packageId);
    const { version, comparison } = normaliseVersion(rawVersion);

    const arp = findArpEntry(arpIndex, { name, packageId, version });

    return {
      manager: 'winget',
      name,
      packageId,
      installedVersion: version,
      installedVersionKnown: comparison !== '<',
      publisher: arp?.publisher,
      installSource: meaningfulInstallSource(arp) ?? describeSource(sourceKind, sourceCell),
      sourceKind,
      requiresManualUpdate: !isDrivablePackageId(packageId),
    } satisfies InstalledApplication;
  });

  const updates: UpdatableApplication[] = upgradeResult.records
    .map((record) => wingetUpdateFromRecord(record, arpIndex))
    .filter((entry): entry is UpdatableApplication => entry !== undefined);

  return { installed, updates, warnings, info };
}

async function queryWingetTable(
  args: string[],
  timeoutMs: number,
): Promise<{
  records: Array<Record<string, string>>;
  failed: boolean;
  output: string;
}> {
  const result = await runWinget({ args, timeoutMs });
  const table = parseWingetTable(result.stdout);
  const failed = result.exitCode !== 0 && table.rows.length === 0;
  return {
    records: toRecords(table),
    failed,
    output: `${result.stdout}\n${result.stderr}`,
  };
}

/* -------------------------------------------------------------------------
 * Chocolatey
 * ---------------------------------------------------------------------- */

async function discoverChocolatey(arpIndex: ArpIndex): Promise<ManagerDiscovery> {
  const info: ManagerInfo = {
    id: 'chocolatey',
    available: false,
    version: await getChocoVersion(),
    path: await resolveChocoPath(),
    requiresAdmin: true,
  };

  if (!info.version) {
    return {
      installed: [],
      updates: [],
      warnings: [],
      info,
    };
  }
  info.available = true;

  const warnings: string[] = [];

  let installedPackages: Awaited<ReturnType<typeof listChocoPackages>> = [];
  let outdatedPackages: Awaited<ReturnType<typeof listChocoOutdated>> = [];

  try {
    [installedPackages, outdatedPackages] = await Promise.all([
      listChocoPackages(),
      listChocoOutdated(),
    ]);
  } catch {
    warnings.push('Chocolatey could not be queried.');
  }

  const installed: InstalledApplication[] = installedPackages.map((entry) => {
    const arp = lookupPublisher(arpIndex, entry.id, entry.installedVersion);
    return {
      manager: 'chocolatey',
      name: entry.id,
      packageId: entry.id,
      installedVersion: entry.installedVersion,
      installedVersionKnown: true,
      publisher: arp?.publisher,
      installSource: 'Chocolatey',
      sourceKind: 'unknown',
      requiresManualUpdate: false,
    } satisfies InstalledApplication;
  });

  const updates: UpdatableApplication[] = outdatedPackages
    .filter((entry) => !entry.pinned && entry.availableVersion)
    .map((entry) => {
      const arp = lookupPublisher(arpIndex, entry.id, entry.installedVersion);
      return {
        manager: 'chocolatey',
        name: entry.id,
        packageId: entry.id,
        installedVersion: entry.installedVersion,
        installedVersionKnown: true,
        availableVersion: entry.availableVersion ?? '',
        publisher: arp?.publisher,
        installSource: 'Chocolatey',
        sourceKind: 'unknown',
        requiresManualUpdate: false,
        state: 'idle',
      } satisfies UpdatableApplication;
    });

  return { installed, updates, warnings, info };
}

/* -------------------------------------------------------------------------
 * Scoop
 * ---------------------------------------------------------------------- */

async function discoverScoop(arpIndex: ArpIndex): Promise<ManagerDiscovery> {
  const info: ManagerInfo = {
    id: 'scoop',
    available: false,
    version: await getScoopVersion(),
    path: resolveScoopScript(),
    requiresAdmin: false,
  };

  if (!info.version) {
    return {
      installed: [],
      updates: [],
      warnings: [],
      info,
    };
  }
  info.available = true;

  const warnings: string[] = [];

  let installedPackages: Awaited<ReturnType<typeof listScoopPackages>> = [];
  let outdatedPackages: Awaited<ReturnType<typeof listScoopOutdated>> = [];

  try {
    [installedPackages, outdatedPackages] = await Promise.all([
      listScoopPackages(),
      listScoopOutdated(),
    ]);
  } catch {
    warnings.push('Scoop could not be queried.');
  }

  const installed: InstalledApplication[] = installedPackages.map((entry) => {
    const arp = lookupPublisher(arpIndex, entry.id, entry.installedVersion);
    return {
      manager: 'scoop',
      name: entry.id,
      packageId: entry.id,
      installedVersion: entry.installedVersion,
      installedVersionKnown: true,
      publisher: arp?.publisher,
      installSource: 'Scoop',
      sourceKind: 'unknown',
      requiresManualUpdate: false,
    } satisfies InstalledApplication;
  });

  const updates: UpdatableApplication[] = outdatedPackages
    .filter((entry) => entry.availableVersion)
    .map((entry) => {
      const arp = lookupPublisher(arpIndex, entry.id, entry.installedVersion);
      return {
        manager: 'scoop',
        name: entry.id,
        packageId: entry.id,
        installedVersion: entry.installedVersion,
        installedVersionKnown: true,
        availableVersion: entry.availableVersion ?? '',
        publisher: arp?.publisher,
        installSource: 'Scoop',
        sourceKind: 'unknown',
        requiresManualUpdate: false,
        state: 'idle',
      } satisfies UpdatableApplication;
    });

  return { installed, updates, warnings, info };
}

/* -------------------------------------------------------------------------
 * Orchestration
 * ---------------------------------------------------------------------- */

/**
 * Scan the machine for installed applications and available updates.
 *
 * The package managers are queried in parallel, because the Chocolatey query
 * alone can take a few seconds.
 */
export async function discoverApplications(): Promise<DiscoveryResult> {
  const arpEntries = await readArpEntries().catch(() => [] as ArpEntry[]);
  const arpIndex = buildArpIndex(arpEntries);

  const [winget, chocolatey, scoop] = await Promise.all([
    discoverWinget(arpIndex),
    discoverChocolatey(arpIndex),
    discoverScoop(arpIndex),
  ]);

  const managers = [winget, chocolatey, scoop].map((manager) => manager.info);

  const updates = mergeUpdates([
    { manager: 'winget', applications: winget.updates },
    { manager: 'chocolatey', applications: chocolatey.updates },
    { manager: 'scoop', applications: scoop.updates },
  ]);

  const warnings = [...winget.warnings, ...chocolatey.warnings, ...scoop.warnings];
  if (arpEntries.length === 0) {
    warnings.push(
      'Publisher information is unavailable because the uninstall registry could not be read.',
    );
  }

  return {
    installed: [...winget.installed, ...chocolatey.installed, ...scoop.installed],
    updates,
    warnings,
    managers,
  };
}

/**
 * Look up a single package by ID in every manager. This finds packages that
 * the regular scan does not report as upgradable (for example because an
 * exact-version query reports them differently than the full `upgrade`
 * list), and tells apart "installed and up to date" from "not installed
 * through any supported manager".
 */
export async function lookupApplicationById(rawPackageId: string): Promise<PackageLookupResult> {
  let packageId: string;
  try {
    packageId = assertPackageId(rawPackageId.trim());
  } catch {
    return { status: 'not-found' };
  }
  const wanted = packageId.toLowerCase();

  let installedFound = false;
  let update: UpdatableApplication | null = null;

  try {
    const arpIndex = buildArpIndex(await readArpEntries().catch(() => [] as ArpEntry[]));

    // WinGet: the exact-ID list query proves installation. An exact-ID
    // `winget upgrade` must not be used to check for an update, because
    // without an agreement prompt it would start the upgrade itself, so
    // the catalogue version is read read-only via `winget show` instead
    // and compared with the installed version.
    if (await getWingetVersion()) {
      const list = await queryWingetTable(
        ['list', '--id', packageId, '--exact', '--accept-source-agreements'],
        180_000,
      );
      const installedRecord = list.records.find(
        (record) => (record.Id ?? '').trim().toLowerCase() === wanted,
      );
      if (installedRecord) {
        installedFound = true;

        const installedName = (installedRecord.Name ?? '').trim();
        const canonicalId = (installedRecord.Id ?? '').trim() || packageId;
        const sourceCell = (installedRecord.Source ?? '').trim();
        const sourceKind = classifySource(sourceCell, canonicalId);
        const { version: installedVersion, comparison } = normaliseVersion(
          (installedRecord.Version ?? '').trim(),
        );

        const show = await runWinget({
          args: ['show', '--id', packageId, '--exact', '--accept-source-agreements'],
          timeoutMs: 180_000,
        }).catch(() => null);
        // The catalogue version sits either on the "Found ..." line itself
        // or on the "Version:" line immediately below it, depending on the
        // WinGet version.
        const showLines = show?.stdout.split(/\r?\n/) ?? [];
        const foundIndex = showLines.findIndex((line) => /^\s*Found\s+.*\[.*\]/i.test(line));
        let catalogueVersion = '';
        if (foundIndex >= 0) {
          const sameLine = /Version\s+(\S+)\s*$/i.exec(showLines[foundIndex] ?? '')?.[1];
          const below = showLines.slice(foundIndex + 1, foundIndex + 4).join('\n');
          const versionLine = /^Version:\s*(\S+)/im.exec(below)?.[1];
          catalogueVersion = normaliseVersion(sameLine ?? versionLine ?? '').version;
        }

        if (catalogueVersion && catalogueVersion !== installedVersion) {
          const arp = findArpEntry(arpIndex, {
            name: installedName,
            packageId: canonicalId,
            version: installedVersion,
          });
          const drivable = isDrivablePackageId(canonicalId);
          update = {
            manager: 'winget',
            name: installedName,
            packageId: canonicalId,
            installedVersion,
            installedVersionKnown: comparison !== '<',
            availableVersion: catalogueVersion,
            publisher: arp?.publisher,
            installSource: meaningfulInstallSource(arp) ?? describeSource(sourceKind, sourceCell),
            sourceKind,
            requiresManualUpdate: !drivable,
            state: drivable ? 'idle' : 'manual',
            message: drivable
              ? undefined
              : 'This application is not managed by WinGet and has to be updated manually.',
          };
        }
      }
    }

    // Chocolatey.
    if (!update && (await getChocoVersion())) {
      try {
        const outdated = await listChocoOutdated().catch(() => []);
        const found = outdated.find(
          (entry) => entry.id.toLowerCase() === wanted && !entry.pinned && entry.availableVersion,
        );
        if (found) {
          const arp = lookupPublisher(arpIndex, found.id, found.installedVersion);
          update = {
            manager: 'chocolatey',
            name: found.id,
            packageId: found.id,
            installedVersion: found.installedVersion,
            installedVersionKnown: true,
            availableVersion: found.availableVersion ?? '',
            publisher: arp?.publisher,
            installSource: 'Chocolatey',
            sourceKind: 'unknown',
            requiresManualUpdate: false,
            state: 'idle',
          };
        } else {
          const installedList = await listChocoPackages().catch(() => []);
          if (installedList.some((entry) => entry.id.toLowerCase() === wanted)) {
            installedFound = true;
          }
        }
      } catch {
        // Chocolatey unavailable or failed; the other managers still count.
      }
    }

    // Scoop.
    if (!update && (await getScoopVersion())) {
      try {
        const outdated = await listScoopOutdated().catch(() => []);
        const found = outdated.find(
          (entry) => entry.id.toLowerCase() === wanted && entry.availableVersion,
        );
        if (found) {
          const arp = lookupPublisher(arpIndex, found.id, found.installedVersion);
          update = {
            manager: 'scoop',
            name: found.id,
            packageId: found.id,
            installedVersion: found.installedVersion,
            installedVersionKnown: true,
            availableVersion: found.availableVersion ?? '',
            publisher: arp?.publisher,
            installSource: 'Scoop',
            sourceKind: 'unknown',
            requiresManualUpdate: false,
            state: 'idle',
          };
        } else {
          const installedList = await listScoopPackages().catch(() => []);
          if (installedList.some((entry) => entry.id.toLowerCase() === wanted)) {
            installedFound = true;
          }
        }
      } catch {
        // Scoop unavailable or failed; the other managers still count.
      }
    }
  } catch {
    return { status: 'not-found' };
  }

  if (!update) {
    return { status: installedFound ? 'up-to-date' : 'not-found' };
  }

  const cached = getCachedSize(update.manager, update.packageId, update.availableVersion);
  if (cached !== null) {
    update = { ...update, updateSizeBytes: cached };
  }
  return { status: 'update', app: update };
}
