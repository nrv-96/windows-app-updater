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

import { readFileSync, readdirSync, existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { X509Certificate } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { getCACertificates } from 'node:tls';
import { inflateRawSync } from 'node:zlib';
import { runWinget } from './winget';
import { resolveExecutable, runCli } from './cli';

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
    // The Windows certificate store contains expired certificates. Under
    // Electron's Node version, handing OpenSSL the unfiltered list makes
    // chain building pick an expired root or intermediate and every TLS
    // connection then fails with CERT_HAS_EXPIRED, so drop expired entries.
    // Certificates that cannot be parsed are kept, to never remove a valid
    // root over a parsing quirk.
    const now = new Date();
    systemCertificates = getCACertificates('system').filter((pem) => {
      try {
        return new Date(new X509Certificate(pem).validTo) > now;
      } catch {
        return true;
      }
    });
  } catch {
    systemCertificates = [];
  }
  return systemCertificates.length ? systemCertificates : undefined;
}

/** Whether a TLS failure looks like a certificate-chain problem. */
function isCertificateError(code: string | undefined): boolean {
  return (
    code !== undefined &&
    (code.startsWith('CERT_') || code.startsWith('UNABLE_TO') || code.includes('SELF_SIGNED'))
  );
}

interface ProbeResult {
  /** The size of the file, when it could be determined. */
  bytes: number | null;
  /** The URL the request was finally answered by. */
  finalUrl: string;
  /** Set when the request failed while validating the server certificate. */
  certError?: boolean;
}

/**
 * Send a request and read the size from the response.
 *
 * `Range: bytes=0-0` is used as a fallback for servers that do not answer a
 * HEAD request with a content length; the total size is then part of the
 * `Content-Range` header.
 */
function probe(
  url: string,
  method: 'HEAD' | 'GET',
  redirectsLeft = 5,
  useSystemCa = true,
): Promise<ProbeResult> {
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
      ...(parsed.protocol === 'https:' && useSystemCa
        ? { ca: certificateAuthorities() }
        : {}),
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
        void probe(next, method, redirectsLeft - 1, useSystemCa).then(finish);
        return;
      }

      // An HTML answer is an error page, a challenge page or a placeholder,
      // never the payload itself, whatever its reported length says.
      const contentType = (res.headers['content-type'] ?? '').toLowerCase();
      if (contentType.includes('text/html')) {
        res.destroy();
        finish({ bytes: null, finalUrl: url });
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

    req.on('error', (error: NodeJS.ErrnoException) =>
      finish({ bytes: null, finalUrl: url, certError: isCertificateError(error.code) }),
    );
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
export async function headContentLength(
  url: string,
  allowCurlFallback = true,
): Promise<number | null> {
  // First try with the system certificate store (needed behind TLS-inspecting
  // proxies). When that fails certificate validation, retry once with the
  // bundled CAs, which is what a plain browser would fall back to.
  for (const useSystemCa of [true, false]) {
    const head = await probe(url, 'HEAD', 5, useSystemCa);
    if (head.bytes !== null) return head.bytes;

    // Some servers do not answer a HEAD request with a content length, or
    // redirect it to a placeholder page. A ranged GET is answered with the
    // total size in the Content-Range header.
    const ranged = await probe(url, 'GET', 5, useSystemCa);
    if (ranged.bytes !== null) return ranged.bytes;

    if (!head.certError && !ranged.certError) break;
  }

  if (!allowCurlFallback) return null;

  // Last resort: some CDNs reject this process's TLS fingerprint or answer
  // Node's requests with redirect loops, while the system curl (a different
  // TLS stack, shipped with Windows) succeeds on the same URL.
  return curlContentLength(url);
}

/**
 * Ask the system curl for a URL's content length, following redirects.
 */
async function curlContentLength(url: string): Promise<number | null> {
  try {
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
    const executable = resolveExecutable([join(systemRoot, 'System32', 'curl.exe')], 'curl.exe');
    const result = await runCli({
      executable,
      args: ['-s', '-I', '-L', '--max-time', '25', '-A', USER_AGENT, url],
      timeoutMs: 30_000,
    });
    if (result.timedOut) return null;

    const blocks = result.stdout.split(/\r?\n\r?\n/).filter((block) => /^HTTP\//.test(block));
    const last = blocks[blocks.length - 1];
    if (!last) return null;

    const match = /^content-length:\s*(\d+)/im.exec(last);
    const size = match?.[1] ? Number.parseInt(match[1], 10) : Number.NaN;
    return Number.isFinite(size) && size > 0 ? size : null;
  } catch {
    return null;
  }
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

/* -------------------------------------------------------------------------
 * Chocolatey size resolution
 *
 * A Chocolatey package is a .nupkg, which is a zip archive. Three shapes
 * exist:
 *  - script packages: a tools/*.ps1 script downloads the payload from a URL
 *    that is written in the script (often via a variable or a $packageArgs
 *    hashtable);
 *  - embedded packages: the installer itself is inside the nupkg, so the
 *    nupkg size is the download size;
 *  - meta packages: no script of their own, the nuspec depends on an
 *    exact-version "<id>.install" (or ".portable") package carrying the
 *    payload.
 *
 * Small nupkgs are downloaded and parsed. Large ones are embedded by
 * construction, so their HEAD length is used directly. Reading only the
 * zip tail would be cheaper, but the Chocolatey CDN answers Range requests
 * with 403, so that is not an option.
 * ---------------------------------------------------------------------- */

/** Largest nupkg downloaded in full just to read its install script. */
const CHOCO_NUPKG_DOWNLOAD_CAP = 16 * 1024 * 1024;

interface ZipEntry {
  name: string;
  method: number;
  compSize: number;
  uncompSize: number;
  localOffset: number;
}

function parseZipEntries(buf: Buffer): ZipEntry[] {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw new Error('End of central directory not found');

  const entries: ZipEntry[] = [];
  let p = buf.readUInt32LE(eocd + 16);
  while (p + 46 <= buf.length && buf.readUInt32LE(p) === 0x02014b50) {
    const nameLen = buf.readUInt16LE(p + 28);
    entries.push({
      name: buf.subarray(p + 46, p + 46 + nameLen).toString('utf8'),
      method: buf.readUInt16LE(p + 10),
      compSize: buf.readUInt32LE(p + 20),
      uncompSize: buf.readUInt32LE(p + 24),
      localOffset: buf.readUInt32LE(p + 42),
    });
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return entries;
}

function zipEntryText(buf: Buffer, entry: ZipEntry, maxBytes: number): string | null {
  if (entry.uncompSize > maxBytes || entry.localOffset + 30 > buf.length) return null;
  try {
    const nameLen = buf.readUInt16LE(entry.localOffset + 26);
    const extraLen = buf.readUInt16LE(entry.localOffset + 28);
    const start = entry.localOffset + 30 + nameLen + extraLen;
    const data = buf.subarray(start, start + entry.compSize);
    const out = entry.method === 8 ? inflateRawSync(data) : entry.method === 0 ? data : null;
    return out ? out.toString('utf8') : null;
  } catch {
    return null;
  }
}

interface FetchedBuffer {
  body: Buffer;
  status: number;
  truncated: boolean;
  certError: boolean;
}

function fetchBufferFollowing(
  url: string,
  maxBytes: number,
  useSystemCa: boolean,
  redirectsLeft = 6,
): Promise<FetchedBuffer> {
  return new Promise((resolve) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let request: { destroy: () => void } | undefined;
    // Overall deadline, independent of the socket inactivity timeout: a
    // server trickling bytes a few at a time would otherwise keep a worker
    // busy indefinitely.
    const deadline = setTimeout(() => {
      request?.destroy();
      finish({ body: Buffer.concat(chunks), status: 0, truncated: true, certError: false });
    }, 45_000);
    deadline.unref?.();
    const finish = (value: FetchedBuffer): void => {
      if (!settled) {
        settled = true;
        clearTimeout(deadline);
        resolve(value);
      }
    };
    const empty: FetchedBuffer = { body: Buffer.alloc(0), status: 0, truncated: false, certError: false };

    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      finish(empty);
      return;
    }

    const agent = parsed.protocol === 'http:' ? httpRequest : httpsRequest;
    const options = {
      method: 'GET',
      timeout: 30_000,
      headers: { 'user-agent': USER_AGENT },
      ...(parsed.protocol === 'https:' && useSystemCa ? { ca: certificateAuthorities() } : {}),
    };

    const req = agent(url, options, (res: IncomingMessage) => {
      request = req;
      const status = res.statusCode ?? 0;
      const location = res.headers.location;
      if (status >= 300 && status < 400 && location && redirectsLeft > 0) {
        res.resume();
        void fetchBufferFollowing(new URL(location, url).toString(), maxBytes, useSystemCa, redirectsLeft - 1).then(finish);
        return;
      }

      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (chunk: Buffer) => {
        if (settled) return;
        total += chunk.length;
        if (total > maxBytes) {
          finish({ body: Buffer.concat(chunks), status, truncated: true, certError: false });
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      const expected = Number(res.headers['content-length']);
      res.on('end', () =>
        finish({
          body: Buffer.concat(chunks),
          status,
          truncated: Number.isFinite(expected) && total < expected,
          certError: false,
        }),
      );
      res.on('error', () => finish({ body: Buffer.concat(chunks), status, truncated: true, certError: false }));
    });

    req.on('error', (error: NodeJS.ErrnoException) =>
      finish({ ...empty, certError: isCertificateError(error.code) }),
    );
    req.on('timeout', () => {
      req.destroy();
      finish(empty);
    });
    req.end();
  });
}

async function fetchNupkg(url: string): Promise<Buffer | null> {
  const first = await fetchBufferFollowing(url, CHOCO_NUPKG_DOWNLOAD_CAP, true);
  // Retry once on a certificate failure (the bundled CAs may fare better
  // than the system store), on a truncated or reset download, and on a
  // Cloudflare 403. The Chocolatey CDN occasionally trickles a connection
  // at a few KB/s until it is dropped, resets it, or refuses Node's TLS
  // fingerprint outright; a fresh connection often succeeds.
  const chosen =
    first.certError || first.truncated || first.status === 0 || first.status === 403
      ? await fetchBufferFollowing(url, CHOCO_NUPKG_DOWNLOAD_CAP, false)
      : first;
  if (!chosen.truncated && chosen.status === 200) return chosen.body;
  return curlDownload(url);
}

/**
 * Download a nupkg with the system curl as a last resort, for CDNs that
 * refuse this process's HTTPS connections outright.
 */
async function curlDownload(url: string): Promise<Buffer | null> {
  let tempPath: string | null = null;
  try {
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
    const executable = resolveExecutable([join(systemRoot, 'System32', 'curl.exe')], 'curl.exe');
    tempPath = join(
      tmpdir(),
      `windows-app-updater-${Date.now()}-${Math.floor(Math.random() * 1_000_000_000)}.nupkg`,
    );
    const result = await runCli({
      executable,
      args: ['-s', '-L', '--max-time', '60', '-A', USER_AGENT, '-o', tempPath, url],
      timeoutMs: 75_000,
    });
    if (result.timedOut) return null;

    const buf = readFileSync(tempPath);
    return buf.length > 0 && buf.length <= CHOCO_NUPKG_DOWNLOAD_CAP ? buf : null;
  } catch {
    return null;
  } finally {
    if (tempPath) {
      try {
        unlinkSync(tempPath);
      } catch {
        // Already gone or locked; the temp directory is swept by the OS.
      }
    }
  }
}

/**
 * Expand `$variables` in a script string. Returns `null` when a variable
 * cannot be resolved, so half-built URLs are never probed.
 */
function expandScriptVars(
  value: string,
  vars: ReadonlyMap<string, string>,
): string | null {
  let unresolved = false;
  const replaced = value.replace(
    /\$\{([A-Za-z_]\w*)(?::[^}]+)?\}|\$([A-Za-z_][\w:]*)/g,
    (_whole: string, name1?: string, name2?: string) => {
      const resolved = vars.get((name1 ?? name2 ?? '').toLowerCase());
      if (resolved === undefined) {
        unresolved = true;
        return '';
      }
      return resolved;
    },
  );
  return unresolved ? null : replaced;
}

/**
 * Collect the simple `$var = 'literal' [+ ...]` assignments of a script.
 * PowerShell variable names are case-insensitive, so keys are lower-case.
 */
function scriptVariables(scripts: string[], version: string): Map<string, string> {
  const vars = new Map<string, string>([
    ['version', version],
    ['packageversion', version],
  ]);

  const evaluate = (rhs: string): string | null => {
    let out = '';
    for (const part of rhs.matchAll(/'([^']*)'|"([^"]*)"|\$([A-Za-z_][\w:]*)/g)) {
      if (part[1] !== undefined) {
        out += part[1];
      } else if (part[2] !== undefined) {
        const expanded = expandScriptVars(part[2], vars);
        if (expanded === null) return null;
        out += expanded;
      } else {
        const resolved = vars.get((part[3] ?? '').toLowerCase());
        if (resolved === undefined) return null;
        out += resolved;
      }
    }
    return out;
  };

  const assignment =
    /\$([A-Za-z_]\w*)\s*=\s*((?:'[^']*'|"[^"]*"|\$[A-Za-z_][\w:]*)(?:\s*\+\s*(?:'[^']*'|"[^"]*"|\$[A-Za-z_][\w:]*))*)/g;
  // Two passes, so a variable defined below its first use still resolves.
  for (let pass = 0; pass < 2; pass++) {
    for (const script of scripts) {
      for (const match of script.matchAll(assignment)) {
        const name = match[1];
        const rhs = match[2];
        if (!name || !rhs) continue;
        const value = evaluate(rhs);
        if (value !== null) vars.set(name.toLowerCase(), value);
      }
    }
  }
  return vars;
}

/** Hosts that only ever appear in example or placeholder URLs in scripts. */
const PLACEHOLDER_HOST = /(^|\/\/)(somewhere\.com|example\.(com|org|net)|localhost)([:/]|$)/i;

/**
 * The payload URLs a Chocolatey install script would download, taken from
 * the arguments of the download helpers, from `$packageArgs` hashtable
 * entries (`url64bit = '...'`), and from URL-shaped variables. URLs that
 * merely appear somewhere in the script text are handled separately by
 * {@link chocolateyLiteralUrls}.
 */
function chocolateyPrimaryUrls(scripts: string[], version: string): string[] {
  const vars = scriptVariables(scripts, version);
  const text = scripts.join('\n');
  const candidates: string[] = [];

  const push = (value: string | null): void => {
    if (
      value &&
      /^https?:\/\//i.test(value) &&
      !PLACEHOLDER_HOST.test(value) &&
      !candidates.includes(value)
    ) {
      candidates.push(value);
    }
  };
  const expand = (value: string): string | null => expandScriptVars(value, vars);

  const rankOf = (name: string): number => (/64/.test(name) ? 0 : /32/.test(name) ? 2 : 1);

  // 1. Arguments passed to the download helpers.
  const helperArgs: Array<{ rank: number; url: string | null }> = [];
  const helperArg = /-(Url64bit|Url32bit|Url)\s+(\$[A-Za-z_]\w*|'[^']*'|"[^"]*")/gi;
  for (const match of text.matchAll(helperArg)) {
    const argName = match[1] ?? '';
    const token = match[2] ?? '';
    let url: string | null = null;
    if (token.startsWith('$')) {
      url = vars.get(token.slice(1).toLowerCase()) ?? null;
    } else if (token.startsWith("'")) {
      url = token.slice(1, -1);
    } else if (token.startsWith('"')) {
      url = expand(token.slice(1, -1));
    }
    helperArgs.push({ rank: rankOf(argName), url });
  }
  helperArgs.sort((a, b) => a.rank - b.rank);
  for (const entry of helperArgs) push(entry.url);

  // 2. $packageArgs hashtable entries.
  for (const key of ['url64bit', 'url32bit', 'url']) {
    for (const quote of ["'", '"']) {
      const entry = new RegExp(`\\b${key}\\s*=\\s*${quote}([^${quote}]+)${quote}`, 'gi');
      for (const match of text.matchAll(entry)) {
        push(match[1] ? (quote === '"' ? expand(match[1]) : match[1]) : null);
      }
    }
  }

  // 3. URL-shaped variables.
  const urlVars = [...vars.entries()]
    .filter(([name]) => /url/i.test(name))
    .sort((a, b) => rankOf(a[0]) - rankOf(b[0]));
  for (const [, value] of urlVars) push(value);

  // Prefer x64 payloads, whichever tier they were found in.
  return [
    ...candidates.filter((url) => /x64|amd64/i.test(url)),
    ...candidates.filter((url) => !/x64|amd64/i.test(url)),
  ];
}

/**
 * Any remaining literal URLs in the scripts, minus obvious non-download
 * links. These are only probed when nothing better was found, so they are
 * kept separate from the primary candidates.
 */
function chocolateyLiteralUrls(scripts: string[], version: string): string[] {
  const vars = scriptVariables(scripts, version);
  const text = scripts.join('\n');
  const junkLink =
    /(?:\/issues\/|\/pull\/|\/wiki\/|ch0\.co|chocolatey\.org\/packages\/|community\.chocolatey\.org\/packages\/)/i;
  const urls: string[] = [];
  for (const match of text.matchAll(/https?:\/\/[^\s'"`\)\]}<>]+/gi)) {
    const url = match[0] ? expandScriptVars(match[0], vars) : null;
    if (url && !junkLink.test(url) && !PLACEHOLDER_HOST.test(url) && !urls.includes(url)) {
      urls.push(url);
    }
  }
  return urls;
}

/** The exact-version `<id>.install` (or similar) dependency of a meta package. */
function metaDependency(
  nuspecText: string,
  packageId: string,
): { id: string; version: string } | null {
  for (const match of nuspecText.matchAll(/<dependency\b[^>]*>/gi)) {
    const tag = match[0];
    const id = /\bid\s*=\s*"([^"]+)"/i.exec(tag)?.[1];
    const versionAttr = /\bversion\s*=\s*"([^"]+)"/i.exec(tag)?.[1];
    const exact = versionAttr ? /^\[([^\]]+)\]$/.exec(versionAttr.trim()) : null;
    if (id && exact?.[1] && id.toLowerCase().startsWith(`${packageId.toLowerCase()}.`)) {
      return { id, version: exact[1] };
    }
  }
  return null;
}

/**
 * Resolve the download size of a Chocolatey package from its nupkg: probe
 * the payload URL its install script uses, use the nupkg size for embedded
 * payloads, and follow meta-package dependencies.
 */
export async function resolveChocolateySize(
  packageId: string,
  version?: string,
  depth = 0,
): Promise<ResolvedSize> {
  try {
    if (!version || depth > 2) return { bytes: null };

    const pkgUrl = `https://community.chocolatey.org/api/v2/package/${encodeURIComponent(packageId)}/${encodeURIComponent(version)}`;
    const head = await probe(pkgUrl, 'HEAD');
    const nupkgBytes = head.bytes;

    // Large nupkgs carry the payload inside themselves; downloading them just
    // to read the script would cost more than the information is worth.
    if (nupkgBytes !== null && nupkgBytes > CHOCO_NUPKG_DOWNLOAD_CAP) {
      return { bytes: nupkgBytes, url: pkgUrl };
    }

    const buf = await fetchNupkg(pkgUrl);
    if (!buf) return { bytes: null };

    let entries: ZipEntry[];
    try {
      entries = parseZipEntries(buf);
    } catch {
      return { bytes: null };
    }

    const scripts: string[] = [];
    for (const entry of entries) {
      if (/^tools\//i.test(entry.name) && /\.ps1$/i.test(entry.name)) {
        const text = zipEntryText(buf, entry, 512 * 1024);
        if (text) scripts.push(text);
      }
    }

    const payloadEntries = entries.filter(
      (entry) => /\.(exe|msi|zip|7z|jar)$/i.test(entry.name) && entry.uncompSize > 1024 * 1024,
    );

    // An embedded payload is certainly the download itself. Checking it
    // first keeps packages whose scripts merely mention sample URLs in
    // comments from burning minutes probing them.
    if (nupkgBytes !== null && payloadEntries.length > 0) {
      return { bytes: nupkgBytes, url: pkgUrl };
    }

    // Primary candidates next, strictly bounded: a handful of slow servers
    // must not stall the whole background resolution. Script URLs are not
    // given the curl fallback; that is reserved for the WinGet CDNs that
    // need it, and every extra attempt costs a full timeout round.
    const probeScriptUrl = async (url: string): Promise<number | null> => {
      const timedOut = new Promise<null>((resolve) => {
        const timer = setTimeout(() => resolve(null), 30_000);
        timer.unref?.();
      });
      const bytes = await Promise.race([headContentLength(url, false), timedOut]);
      // Anything below this is far more likely to be an error page or a
      // placeholder than a real installer payload.
      return bytes !== null && bytes >= 64 * 1024 ? bytes : null;
    };

    for (const url of chocolateyPrimaryUrls(scripts, version).slice(0, 2)) {
      const bytes = await probeScriptUrl(url);
      if (bytes !== null) return { bytes, url };
    }

    // An embedded payload makes the nupkg itself the download. This comes
    // before the literal-URL scan, whose matches are often documentation
    // links that happen to answer a HEAD request. Some packages embed the
    // payload expanded into a folder tree instead of as one archive file —
    // Maven ships its jars at the package root, not under tools/ — so count
    // every non-metadata entry in the package, not just tools/.
    const payloadBytes = entries
      .filter(
        (entry) =>
          !/^(_rels\/|package\/|legal\/)/i.test(entry.name) &&
          !/\.(ps1|nuspec|md|txt|xml|rels)$/i.test(entry.name),
      )
      .reduce((sum, entry) => sum + entry.uncompSize, 0);
    const embedded = payloadEntries.length > 0 || payloadBytes > 1024 * 1024;
    if (embedded && nupkgBytes !== null) {
      return { bytes: nupkgBytes, url: pkgUrl };
    }

    // Meta packages carry the payload in the package they depend on.
    const nuspecEntry = entries.find((entry) => /\.nuspec$/i.test(entry.name));
    if (nuspecEntry) {
      const text = zipEntryText(buf, nuspecEntry, 256 * 1024);
      const dep = text ? metaDependency(text, packageId) : null;
      if (dep) return resolveChocolateySize(dep.id, dep.version, depth + 1);
    }

    for (const url of chocolateyLiteralUrls(scripts, version).slice(0, 1)) {
      const bytes = await probeScriptUrl(url);
      if (bytes !== null) return { bytes, url };
    }

    return { bytes: null };
  } catch {
    return { bytes: null };
  }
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
  const exact = sizeCache.get(cacheKey(manager, packageId, version)) ?? null;
  if (exact !== null || !version || manager !== 'chocolatey') return exact;

  // Chocolatey sizes are only learned while a download runs, where no version
  // is available, so they are stored under the version-less key. Without this
  // fallback those entries could never be read back: every lookup passes the
  // available version. The size of the previous version is the best estimate
  // until the package is downloaded again. Other managers keep exact-version
  // matching so that a miss still triggers a live resolution.
  return sizeCache.get(cacheKey(manager, packageId)) ?? null;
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
    result = await resolveChocolateySize(packageId, version);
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
