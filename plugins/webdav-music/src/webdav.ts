// WebDAV request building and PROPFIND parsing. URLs are built from the
// canonical server form plus per-segment encoded paths, and directory
// listings tolerate both prefixed and bare DAV XML responses.

import type { EchoPluginNetwork, EchoPluginOperation, NetworkResponse } from 'echo:plugin-sdk';
import { bytesToBase64, decodeHref, utf8Encode, xmlDecode } from './codec.ts';
import type { WebdavLibraryConfig } from './config.ts';

export type { NetworkResponse };

export interface WebdavEndpoint {
  serverUrl: string;
  username: string;
  password: string;
  rootPath: string;
}

export const COVER_NAMES = [
  'cover.jpg',
  'cover.png',
  'cover.webp',
  'folder.jpg',
  'folder.png',
  'front.jpg',
  'front.png',
  'album.jpg',
  'album.png',
  'albumart.jpg',
  'albumart.png',
];

const PROPFIND_BODY =
  '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:displayname/><d:resourcetype/><d:getcontentlength/><d:getcontenttype/><d:getlastmodified/><d:getetag/></d:prop></d:propfind>';

const RESPONSE_PATTERN =
  /<(?:[\w.-]+:)?response(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w.-]+:)?response\s*>/gi;
const PROPSTAT_PATTERN =
  /<(?:[\w.-]+:)?propstat(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w.-]+:)?propstat\s*>/gi;
const MULTISTATUS_PATTERN = /<(?:[\w.-]+:)?multistatus\b/i;
const COLLECTION_PATTERN = /<(?:[\w.-]+:)?collection[\s/>]/i;

function invalidServerUrl(value: string): Error {
  return new Error(`Invalid server URL: ${redactUrlCredentials(value)}`);
}

/** Remove URL userinfo from diagnostic text; never echo a password back in an
 * error message. Scheme-relative URLs are covered as well as normal URLs. */
export function redactUrlCredentials(value: string): string {
  const text = value ?? '';
  return text
    .replace(/\b([a-z][a-z\d+.-]*:\/\/)([^\s/]+@)/gi, '$1***@')
    .replace(/(^|[\s("'=])\/\/([^\s/]+@)/gi, '$1//***@');
}

export function normalizeServerUrl(value: string): string {
  const original = (value ?? '').trim();
  if (!original) return '';
  // Reject all ASCII controls, including an explicitly embedded NUL.
  if (/[\u0000-\u001f\u007f]/.test(original)) throw invalidServerUrl(original);
  let url = original;
  if (/^https?:\/\//i.test(url)) {
    // Already an HTTP(S) URL.
  } else if (/^[a-z][a-z\d+.-]*:\/\//i.test(url)) {
    throw invalidServerUrl(original);
  } else {
    url = `https://${url}`;
  }
  if (url.indexOf('?') >= 0 || url.indexOf('#') >= 0) throw invalidServerUrl(original);
  // Reject `http:///host` instead of silently promoting `host` to authority.
  const schemeCut = url.indexOf('://');
  if (schemeCut < 0) throw invalidServerUrl(original);
  const rest = url.slice(schemeCut + 3);
  const pathCut = rest.indexOf('/');
  const authority = pathCut >= 0 ? rest.slice(0, pathCut) : rest;
  const path = pathCut >= 0 ? rest.slice(pathCut) : '';
  if (!authority) throw invalidServerUrl(original);
  if (authority.indexOf('@') >= 0) throw invalidServerUrl(original);

  let host = '';
  let port: string | undefined;
  if (authority[0] === '[') {
    const close = authority.indexOf(']');
    if (close <= 1) throw invalidServerUrl(original);
    host = authority.slice(1, close);
    if (host.indexOf(':') < 0 || !/^[0-9a-fA-F:.]+$/.test(host)) {
      throw invalidServerUrl(original);
    }
    const remainder = authority.slice(close + 1);
    if (remainder) {
      if (remainder[0] !== ':') throw invalidServerUrl(original);
      port = remainder.slice(1);
    }
  } else {
    const colon = authority.indexOf(':');
    if (colon >= 0) {
      if (authority.indexOf(':', colon + 1) >= 0) throw invalidServerUrl(original);
      host = authority.slice(0, colon);
      port = authority.slice(colon + 1);
    } else {
      host = authority;
    }
  }
  if (!host || host === '.') throw invalidServerUrl(original);
  if (
    /[\s/\\@?#\u0000-\u001f\u007f]/.test(host) ||
    host.indexOf('%') >= 0 ||
    host.indexOf('[') >= 0 ||
    host.indexOf(']') >= 0
  ) {
    throw invalidServerUrl(original);
  }
  if (port !== undefined) {
    if (!/^\d+$/.test(port)) throw invalidServerUrl(original);
    const portNumber = Number(port);
    if (!isFinite(portNumber) || portNumber < 0 || portNumber > 65535) {
      throw invalidServerUrl(original);
    }
  }
  // Validate percent escaping in the path without requiring it in ordinary
  // spaces or international text; encodePath() will escape those later.
  for (let i = path.indexOf('%'); i >= 0; i = path.indexOf('%', i + 1)) {
    if (!/^[0-9a-fA-F]{2}/.test(path.slice(i + 1, i + 3))) throw invalidServerUrl(original);
  }
  let normalized = url;
  while (normalized.length > 0 && normalized.charCodeAt(normalized.length - 1) === 47) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

export function normalizeDir(value: string): string {
  let path = (value ?? '').replace(/\\/g, '/');
  if (path.indexOf('://') >= 0 && path.indexOf('/', path.indexOf('://') + 3) >= 0) {
    path = path.slice(path.indexOf('/', path.indexOf('://') + 3));
  }
  if (!path.startsWith('/')) path = `/${path}`;
  path = path.replace(/\/{2,}/g, '/');
  while (path.length > 1 && path.charCodeAt(path.length - 1) === 47) path = path.slice(0, -1);
  return path.length === 0 ? '/' : path;
}

/** Directory containing `path`; the root maps to itself. */
export function parentPath(path: string): string {
  const normalized = normalizeDir(path);
  const cut = normalized.lastIndexOf('/');
  return cut <= 0 ? '/' : normalized.slice(0, cut);
}

export function baseName(path: string): string {
  const normalized = normalizeDir(path);
  const cut = normalized.lastIndexOf('/');
  return cut < 0 ? normalized : normalized.slice(cut + 1);
}

export function encodePath(path: string): string {
  const segments = normalizeDir(path).split('/');
  let out = '';
  for (let i = 0; i < segments.length; i += 1) {
    if (i > 0) out += '/';
    if (i === 0 || segments[i].length === 0) {
      out += segments[i];
      continue;
    }
    let segment = segments[i];
    try {
      segment = encodeURIComponent(segment);
    } catch (error) {
      // Keep the raw segment if the engine rejects it.
    }
    out += segment;
  }
  return out;
}

function basicAuthHeader(username: string, password: string): string | null {
  if (!username && !password) return null;
  return `Basic ${bytesToBase64(utf8Encode(`${username ?? ''}:${password ?? ''}`))}`;
}

export function buildAuthUrl(
  serverUrl: string,
  username: string,
  password: string,
  path: string,
): string {
  const url = `${normalizeServerUrl(serverUrl)}${encodePath(path)}`;
  if (!username && !password) return url;
  const schemeCut = url.indexOf('://');
  if (schemeCut < 0) return url;
  const scheme = url.slice(0, schemeCut + 3);
  const rest = url.slice(schemeCut + 3);
  let user = username;
  let pass = password;
  try {
    user = encodeURIComponent(username).replace(/'/g, '%27');
    pass = encodeURIComponent(password).replace(/'/g, '%27');
  } catch (error) {
    // Fall back to the raw credentials.
  }
  return `${scheme}${user}:${pass}@${rest}`;
}

export function endpointOf(library: WebdavLibraryConfig): WebdavEndpoint {
  return {
    serverUrl: normalizeServerUrl(library.serverUrl),
    username: library.username ?? '',
    password: library.password ?? '',
    rootPath: normalizeDir(library.rootPath || '/'),
  };
}

function entryPath(rawHref: string): string {
  let href = rawHref.trim();
  const schemeCut = href.indexOf('://');
  if (schemeCut >= 0) {
    const pathCut = href.indexOf('/', schemeCut + 3);
    href = pathCut >= 0 ? href.slice(pathCut) : '/';
  }
  const queryCut = href.indexOf('?');
  if (queryCut >= 0) href = href.slice(0, queryCut);
  if (href.length === 0) return '/';
  return decodeHref(href);
}

function tagText(block: string, localName: string): string {
  const pattern = new RegExp(
    `<(?:[\\w.-]+:)?${localName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?${localName}\\s*>`,
    'i',
  );
  const match = pattern.exec(block);
  return match ? xmlDecode(match[1].trim()) : '';
}

export interface DavEntry {
  path: string;
  name: string;
  isCollection: boolean;
  contentLength: number;
  contentType: string;
  lastModified: string;
  etag: string;
}

function propstatStatusOk(block: string): boolean {
  const status = tagText(block, 'status').trim();
  if (!status) return true;
  const match = /(?:^|\s)(\d{3})(?:\s|$)/.exec(status);
  if (!match) return false;
  const code = parseInt(match[1], 10);
  return code >= 200 && code < 300;
}

/** WebDAV returns independent propstat groups per property; only properties
 * from successful groups may contribute. Responses without propstat retain
 * compatibility with simple servers and existing callers. */
function successfulPropstat(block: string): string {
  const groups: string[] = [];
  PROPSTAT_PATTERN.lastIndex = 0;
  let match = PROPSTAT_PATTERN.exec(block);
  while (match) {
    if (propstatStatusOk(match[1])) groups.push(match[1]);
    match = PROPSTAT_PATTERN.exec(block);
  }
  if (PROPSTAT_PATTERN.lastIndex === 0 && !/<(?:[\w.-]+:)?propstat\b/i.test(block)) return block;
  return groups.join('\n');
}

export function parsePropfind(xml: string): DavEntry[] {
  const entries: DavEntry[] = [];
  if (!xml || xml.indexOf('response') < 0) return entries;
  RESPONSE_PATTERN.lastIndex = 0;
  let match = RESPONSE_PATTERN.exec(xml);
  while (match) {
    const block = match[1];
    const href = tagText(block, 'href');
    if (href) {
      const path = normalizeDir(entryPath(href));
      const properties = successfulPropstat(block);
      const contentType = tagText(properties, 'getcontenttype');
      const lengthText = tagText(properties, 'getcontentlength');
      const parsedLength = lengthText ? Number(lengthText) : 0;
      entries.push({
        path,
        name: tagText(properties, 'displayname').trim() || baseName(path),
        isCollection:
          COLLECTION_PATTERN.test(properties) ||
          contentType.toLowerCase().indexOf('directory') >= 0,
        contentLength:
          isFinite(parsedLength) && parsedLength > 0
            ? Math.min(Math.floor(parsedLength), Number.MAX_SAFE_INTEGER)
            : 0,
        contentType,
        lastModified: tagText(properties, 'getlastmodified'),
        etag: tagText(properties, 'getetag'),
      });
    }
    match = RESPONSE_PATTERN.exec(xml);
  }
  return entries;
}

function headerValue(headers: Record<string, string | string[]> | undefined, name: string): string {
  if (!headers) return '';
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    const value = headers[key];
    if (Array.isArray(value)) return value.join(', ');
    return typeof value === 'string' ? value : '';
  }
  return '';
}

/** True only for an actual DAV multistatus document, not an HTML login page
 * or an arbitrary 200 response. Content-Type is checked when supplied. */
export function propfindResponseOk(response: NetworkResponse): boolean {
  if (!propfindStatusOk(response.status)) return false;
  const contentType = headerValue(response.headers, 'content-type').toLowerCase();
  if (contentType.indexOf('html') >= 0) return false;
  const body = typeof response.data === 'string' ? response.data : '';
  if (/<(?:html|!doctype\s+html)\b/i.test(body)) return false;
  return MULTISTATUS_PATTERN.test(body);
}

export function propfindStatusOk(status: number): boolean {
  return status === 207 || status === 200;
}

function davHeaders(endpoint: WebdavEndpoint, depth: string): Record<string, string> {
  const headers: Record<string, string> = { Depth: depth };
  const auth = basicAuthHeader(endpoint.username, endpoint.password);
  if (auth) headers.Authorization = auth;
  return headers;
}

/** Lists one directory (Depth 1). Completes with status 207 on success. */
export function propfindRequest(
  net: EchoPluginNetwork,
  endpoint: WebdavEndpoint,
  path: string,
  timeoutMs: number,
): EchoPluginOperation<NetworkResponse> {
  return net.request({
    url: `${normalizeServerUrl(endpoint.serverUrl)}${encodePath(path)}`,
    method: 'PROPFIND',
    headers: davHeaders(endpoint, '1'),
    body: PROPFIND_BODY,
    responseType: 'text',
    timeoutMs,
    maxResponseBytes: 8 * 1024 * 1024,
  });
}

/** Reads a byte range (used for tag heads and directory covers). */
export function readRangeRequest(
  net: EchoPluginNetwork,
  endpoint: WebdavEndpoint,
  path: string,
  start: number,
  endInclusive: number,
  timeoutMs: number,
): EchoPluginOperation<NetworkResponse> {
  const headers = davHeaders(endpoint, '0');
  headers.Range = `bytes=${start}-${endInclusive}`;
  return net.request({
    url: `${normalizeServerUrl(endpoint.serverUrl)}${encodePath(path)}`,
    method: 'GET',
    headers,
    responseType: 'arrayBuffer',
    timeoutMs,
    maxResponseBytes: Math.max(endInclusive - start + 1, 0) + 64 * 1024,
  });
}

// ── Per-session Range-support memo ─────────────────────────────────────────
//
// The host network layer fails (never truncates) a response that exceeds
// maxResponseBytes. A server that ignores Range headers answers every
// ranged GET with the whole file, so a tag head or cover probe on a large
// file burns a full download per request and always ends in
// ResponseTooLarge. Remember such servers for the session and skip further
// ranged reads against them — metadata then degrades to filename parsing
// plus online completion instead of paying a full-file transfer per track.

const rangeUnsupportedServers = new Set<string>();

/** Records that a server ignores Range headers (observed via ResponseTooLarge). */
export function markRangeUnsupported(serverUrl: string): void {
  let normalized = '';
  try {
    normalized = normalizeServerUrl(serverUrl);
  } catch (error) {
    return;
  }
  if (normalized) rangeUnsupportedServers.add(normalized);
}

/** True when earlier reads proved this server ignores Range headers. */
export function isRangeUnsupported(serverUrl: string): boolean {
  try {
    return rangeUnsupportedServers.has(normalizeServerUrl(serverUrl));
  } catch (error) {
    return false;
  }
}

/** True when the error is the host's response-size abort — the signature of
 * a Range-ignoring server on a file larger than the read budget. */
export function isResponseTooLarge(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; message?: unknown };
  if (candidate.code === 'ResponseTooLarge') return true;
  return (
    typeof candidate.message === 'string' &&
    /ResponseTooLarge|maxResponseBytes/i.test(candidate.message)
  );
}

/** Test/deactivation hook: forget the per-session Range-support memo. */
export function resetRangeSupportMemo(): void {
  rangeUnsupportedServers.clear();
}
