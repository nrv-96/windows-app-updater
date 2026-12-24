/**
 * Cross manager de-duplication.
 *
 * The same application is frequently known to more than one package manager:
 * Node.js is installed through WinGet as `OpenJS.NodeJS.LTS` and through
 * Chocolatey as `nodejs-lts`, Visual Studio as
 * `Microsoft.VisualStudio.2022.Community` and `visualstudio2022community`,
 * and so on.
 *
 * Two packages are only merged when the match is certain:
 *
 *  1. Their identifiers have to match token wise. A token is a word, a
 *     digit group or a single letter; `Microsoft.OpenJDK.17` and
 *     `microsoft-openjdk17` both yield `microsoft`, `openjdk` and `17`.
 *     One side has to be a subset of the other.
 *  2. Their installed versions have to be compatible. Versions are compared
 *     by their numeric segments; `14.51.36247` and `14.51.36247.0` are the
 *     same version, `3.11.9` and `3.12.7` are not.
 *
 * When two versions differ the packages are treated as separate installs,
 * because merging them would leave one of them outdated without telling the
 * user. A false split only shows an application twice, which is the safe
 * direction to err in.
 */

import type { PackageManager, UpdatableApplication } from '../types';

/** Priority: the first manager that knows a package wins. */
export const MANAGER_PRIORITY: PackageManager[] = ['winget', 'chocolatey', 'scoop'];

/**
 * Split an identifier into comparable tokens.
 */
export function tokenize(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .flatMap((part) => {
      // Split letter/digit boundaries: `openjdk17` -> `openjdk`, `17`.
      return part.match(/[A-Za-z]+|[0-9]+/g) ?? [];
    })
    .map((token) => token.toLowerCase())
    .filter((token) => token.length > 0);
}

/**
 * Reduce an identifier to letters and digits only.
 *
 * The managers use different spellings for the same product:
 * `OpenJS.NodeJS.LTS` (WinGet) and `nodejs-lts` (Chocolatey). The compact
 * form makes them comparable.
 */
export function compactIdentifier(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/**
 * True when the two identifiers describe the same package.
 */
export function identifiersMatch(left: string, right: string): boolean {
  const leftCompact = compactIdentifier(left);
  const rightCompact = compactIdentifier(right);
  if (!leftCompact || !rightCompact) return false;

  if (leftCompact === rightCompact) return true;

  // One identifier is contained in the other, for example `vlc` inside
  // `videolanvlc`. Short identifiers are skipped because they collide too
  // easily.
  const shorter = leftCompact.length <= rightCompact.length ? leftCompact : rightCompact;
  const longer = leftCompact.length <= rightCompact.length ? rightCompact : leftCompact;
  if (shorter.length >= 4 && longer.includes(shorter)) return true;

  // Fall back to comparing word tokens: one side has to be a subset of the
  // other.
  const leftTokens = new Set(tokenize(left));
  const rightTokens = new Set(tokenize(right));
  if (leftTokens.size === 0 || rightTokens.size === 0) return false;

  const leftIsSubset = [...rightTokens].every((token) => leftTokens.has(token));
  const rightIsSubset = [...leftTokens].every((token) => rightTokens.has(token));
  return leftIsSubset || rightIsSubset;
}

/**
 * Split a version into its numeric segments.
 */
export function versionSegments(value: string): number[] {
  return (value.match(/\d+/g) ?? []).map((segment) => Number.parseInt(segment, 10));
}

/**
 * True when two version strings describe the same or a compatible version.
 */
export function versionsCompatible(left: string, right: string): boolean {
  const leftSegments = versionSegments(left);
  const rightSegments = versionSegments(right);
  if (leftSegments.length === 0 || rightSegments.length === 0) return false;

  const shared = Math.min(leftSegments.length, rightSegments.length);
  for (let i = 0; i < shared; i += 1) {
    if (leftSegments[i] !== rightSegments[i]) return false;
  }
  // One version is a prefix of the other: `14.51.36247` and `14.51.36247.0`.
  return true;
}

/**
 * True when the two packages describe the same application.
 *
 * Scoop is never merged with another manager. Scoop installs into the user's
 * own directory while WinGet and Chocolatey both work on the machine wide
 * installation, so the same package id in Scoop and one of the other managers
 * almost always means two separate installations. Merging them would hide a
 * real update.
 */
export function isSameApplication(left: UpdatableApplication, right: UpdatableApplication): boolean {
  if (left.manager === right.manager) {
    return left.packageId.toLowerCase() === right.packageId.toLowerCase();
  }
  if (left.manager === 'scoop' || right.manager === 'scoop') return false;
  if (!identifiersMatch(left.packageId, right.packageId)) return false;
  return versionsCompatible(left.installedVersion, right.installedVersion);
}

/**
 * Merge the update lists of the different managers.
 *
 * The package of the manager with the higher priority is kept and the other
 * managers are recorded in `alsoManagedBy`.
 */
export function mergeUpdates(
  lists: Array<{ manager: PackageManager; applications: UpdatableApplication[] }>,
): UpdatableApplication[] {
  const ordered = [...lists].sort(
    (a, b) => MANAGER_PRIORITY.indexOf(a.manager) - MANAGER_PRIORITY.indexOf(b.manager),
  );

  const result: UpdatableApplication[] = [];

  for (const group of ordered) {
    for (const application of group.applications) {
      const existing = result.find((candidate) => isSameApplication(candidate, application));

      if (!existing) {
        result.push({ ...application });
        continue;
      }

      const others = new Set(existing.alsoManagedBy ?? []);
      others.add(application.manager);
      existing.alsoManagedBy = [...others];
    }
  }

  return result;
}
