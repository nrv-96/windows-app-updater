/**
 * Resolves the download size of a pending update.
 *
 * None of the package managers reports the size of an update:
 *  - `winget show` in 1.29 does not print an installer size any more.
 *  - `choco info` does not know the size of the payload that the package
 *    script downloads later.
 *  - Scoop manifests carry a hash but no size.
 *
 * The size is therefore resolved from the download location itself: the
 * installer URL is looked up and a HEAD request asks the server for the
 * content length. That value is exactly the number of bytes the manager will
 * download, which makes it a reliable basis for the progress calculation.
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { getCACertificates } from 'node:tls';
import { runWinget } from './winget';

export interface ResolvedSize {
  /** Total download size in bytes, or `null` when it could not be resolved. */
  bytes: number | null;
  /** The installer URL the size belongs to. */
  url?: string;
}

/** User agent sent with the size request. */
const USER_AGENT = 'WindowsAppUpdater/1.0';

/**
 * The certificate authorities of the machine.
 *
 * Node trusts its own bundled list, but a machine that sits behind a TLS
 * inspecting proxy has the proxy's root certificate in the Windows store
 * only. WinGet and the browser use the Windows store, so the same list is
 * used here.
 */
let systemCertificates: string[] | undefined;

function certificateAuthorities(): string[] | undefined {
  if (systemCertificates) return systemCertificates.length ? systemCertificates : undefined;
  try {
    systemCertificates = getCACertificates('system');
  } catch {
    systemCertificates = [];
  }
  return systemCertificates.length ? systemCertificates : undefined;
}

interface ProbeResult {
  /** The size of the file, when it could be determined. */
  bytes: number | null;
  /** The URL the request was finally answered by. */
  finalUrl: string;
}

/**
 * Send a request and read the size from the response.
 *
 * `Range: bytes=0-0` is used as a fallback for servers that do not answer a
 * HEAD request with a content length; the total size is then part of the
 * `Content-Range` header.
 */
function probe(url: string, method: 'HEAD' | 'GET', redirectsLeft = 5): Promise<ProbeResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: ProbeResult): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      finish({ bytes: null, finalUrl: url });
      return;
    }

    const agent = parsed.protocol === 'http:' ? httpRequest : httpsRequest;
    const headers: Record<string, string> = { 'user-agent': USER_AGENT };
    if (method === 'GET') headers.range = 'bytes=0-0';

    const options = {
      method,
      timeout: 20_000,
      headers,
      ...(parsed.protocol === 'https:' ? { ca: certificateAuthorities() } : {}),
    };

    const req = agent(url, options, (res: IncomingMessage) => {
      const status = res.statusCode ?? 0;
      const location = res.headers.location;

      if (status >= 300 && status < 400 && location && redirectsLeft > 0) {
        res.resume();
        let next: string;
        try {
          next = new URL(location, url).toString();
        } catch {
          finish({ bytes: null, finalUrl: url });
          return;
        }
        void probe(next, method, redirectsLeft - 1).then(finish);
        return;
      }

      // The response of a ranged request carries the total size.
      const range = res.headers['content-range'];
      if (range) {
        const match = /\/\s*(\d+)\s*$/.exec(range);
        res.destroy();
        finish({ bytes: match?.[1] ? Number.parseInt(match[1], 10) : null, finalUrl: url });
        return;
      }

      const length = res.headers['content-length'];
      const size = length !== undefined ? Number.parseInt(String(length), 10) : Number.NaN;
      res.destroy();
      finish({
        bytes: Number.isFinite(size) && size > 0 ? size : null,
        finalUrl: url,
      });
    });

    req.on('error', () => finish({ bytes: null, finalUrl: url }));
    req.on('timeout', () => {
      req.destroy();
      finish({ bytes: null, finalUrl: url });
    });
    req.end();
  });
}

/**
 * Ask a server for the size of a file without downloading it.
 */
export async function headContentLength(url: string): Promise<number | null> {
  const head = await probe(url, 'HEAD');
  if (head.bytes !== null) return head.bytes;

  // Some servers do not answer a HEAD request with a content length, or
  // redirect it to a placeholder page. A ranged GET is answered with the
  // total size in the Content-Range header.
  const ranged = await probe(url, 'GET');
  if (ranged.bytes !== null) return ranged.bytes;

  return null;
}

/**
 * Remove the parts of an installer URL that are not part of the download.
 *
 * WinGet appends `#winget` and Scoop appends `#/file.exe` to mark the file
 * inside an archive.
 */
export function cleanInstallerUrl(url: string): string {
  const hashIndex = url.indexOf('#');
  return (hashIndex === -1 ? url : url.slice(0, hashIndex)).trim();
}

/**
 * Look up the installer URL of a WinGet package.
 */
export async function resolveWingetInstallerUrl(packageId: string): Promise<string | null> {
  const result = await runWinget({
    args: ['show', '--id', packageId, '--exact', '--accept-source-agreements'],
    timeoutMs: 60_000,
  });

  if (result.exitCode !== 0) return null;

  for (const line of result.stdout.split(/\r?\n/)) {
    const match = /^\s*Installer Url:\s*(\S+)\s*$/i.exec(line);
    if (match?.[1]) return cleanInstallerUrl(match[1]);
  }

  return null;
}

/**
 * Find the manifest of an installed Scoop package in the local buckets.
 */
export function findScoopManifest(packageId: string): string | null {
  const userProfile = process.env.USERPROFILE;
  if (!userProfile) return null;

  const bucketsRoot = join(userProfile, 'scoop', 'buckets');
  if (!existsSync(bucketsRoot)) return null;

  let entries: string[] = [];
  try {
    entries = readdirSync(bucketsRoot);
  } catch {
    return null;
  }

  for (const bucket of entries) {
    const manifest = join(bucketsRoot, bucket, 'bucket', `${packageId}.json`);
    if (!existsSync(manifest)) continue;
    try {
      const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as {
        url?: string;
        architecture?: Record<string, { url?: string }>;
      };
      const url =
        parsed.architecture?.['64bit']?.url ??
        parsed.architecture?.x64?.url ??
        parsed.url;
      if (url) return cleanInstallerUrl(url);
    } catch {
      // Ignore a manifest that cannot be read.
    }
  }

  return null;
}

/**
 * Resolve the download size of a WinGet package.
 */
export async function resolveWingetSize(packageId: string): Promise<ResolvedSize> {
  try {
    const url = await resolveWingetInstallerUrl(packageId);
    if (!url) return { bytes: null };
    const bytes = await headContentLength(url);
    return { bytes, url };
  } catch {
    return { bytes: null };
  }
}

/**
 * Resolve the download size of a Scoop package.
 */
export async function resolveScoopSize(packageId: string): Promise<ResolvedSize> {
  try {
    const url = findScoopManifest(packageId);
    if (!url) return { bytes: null };
    const bytes = await headContentLength(url);
    return { bytes, url };
  } catch {
    return { bytes: null };
  }
}

/**
 * Resolve the download size of a Chocolatey package.
 *
 * Chocolatey downloads the real payload from inside the package script, so
 * the size is not known before the first update. The size that is observed
 * during the download is cached by the caller instead.
 */
export async function resolveChocolateySize(_packageId: string): Promise<ResolvedSize> {
  return { bytes: null };
}

/**
 * Format a number of bytes for the interface.
 */
export { formatBytes } from '../utils/format';

/* -------------------------------------------------------------------------
 * Size cache
 * ---------------------------------------------------------------------- */

type ManagerId = 'winget' | 'chocolatey' | 'scoop';

const sizeCache = new Map<string, number>();

function cacheKey(manager: ManagerId, packageId: string, version?: string): string {
  return `${manager}:${packageId.toLowerCase()}:${version ?? ''}`;
}

/** Remember the size of an update. */
export function cacheSize(
  manager: ManagerId,
  packageId: string,
  bytes: number,
  version?: string,
): void {
  if (bytes > 0) sizeCache.set(cacheKey(manager, packageId, version), bytes);
}

/** The known size of an update, or `null`. */
export function getCachedSize(
  manager: ManagerId,
  packageId: string,
  version?: string,
): number | null {
  return sizeCache.get(cacheKey(manager, packageId, version)) ?? null;
}

/** A stored size, in a form that can be written to disk. */
export interface SizeCacheEntry {
  manager: ManagerId;
  packageId: string;
  version?: string;
  bytes: number;
}

/** All known sizes. */
export function exportSizeCache(): SizeCacheEntry[] {
  const entries: SizeCacheEntry[] = [];
  for (const [key, bytes] of sizeCache) {
    const [manager, packageId, version] = key.split(':');
    if (!manager || !packageId) continue;
    entries.push({
      manager: manager as ManagerId,
      packageId,
      version: version || undefined,
      bytes,
    });
  }
  return entries;
}

/** Restore sizes that were stored earlier. */
export function importSizeCache(entries: SizeCacheEntry[]): void {
  for (const entry of entries) {
    if (!entry || typeof entry.bytes !== 'number') continue;
    sizeCache.set(cacheKey(entry.manager, entry.packageId, entry.version), entry.bytes);
  }
}

/**
 * Resolve the download size of an update and remember it.
 */
export async function resolveSizeFor(
  manager: ManagerId,
  packageId: string,
  version?: string,
): Promise<number | null> {
  const cached = getCachedSize(manager, packageId, version);
  if (cached !== null) return cached;

  let result: ResolvedSize;
  if (manager === 'winget') {
    result = await resolveWingetSize(packageId);
  } else if (manager === 'scoop') {
    result = await resolveScoopSize(packageId);
  } else {
    result = await resolveChocolateySize(packageId);
  }

  if (result.bytes) {
    cacheSize(manager, packageId, result.bytes, version);
    return result.bytes;
  }
  return null;
}

/**
 * Resolve the sizes of many packages with a bounded number of parallel
 * requests, so that the package managers are not flooded.
 */
export async function resolveSizes(
  packages: Array<{ manager: ManagerId; packageId: string; version?: string }>,
  onResolved: (manager: ManagerId, packageId: string, bytes: number) => void,
  concurrency = 6,
): Promise<void> {
  let index = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      const current = index;
      index += 1;
      const entry = packages[current];
      if (!entry) return;

      const bytes = await resolveSizeFor(entry.manager, entry.packageId, entry.version);
      if (bytes) onResolved(entry.manager, entry.packageId, bytes);
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, packages.length) }, () => worker());
  await Promise.all(workers);
}
