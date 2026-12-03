import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/** Longest we wait for the logo before printing without it. */
export const LOGO_FETCH_TIMEOUT_MS = 5_000;
/** Largest logo we embed (bytes). */
export const LOGO_MAX_BYTES = 2 * 1024 * 1024;

/** Image types we embed. SVG is left out on purpose (it can reference other files). */
const ALLOWED_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
]);

/** Injectable pieces, so the loader is testable without a network. */
export interface LogoLoaderDeps {
  /** `fetch`-compatible function. Defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Resolve a host name to all its addresses. Defaults to `dns.lookup`. */
  resolveHost?: (host: string) => Promise<string[]>;
  /**
   * When true, refuse localhost, private and link-local addresses. Defaults to
   * `NODE_ENV === 'production'`, so a logo served from a local dev server still
   * works on a developer machine.
   */
  blockPrivateHosts?: boolean;
  /** Called with a short reason whenever the logo is dropped. */
  onWarn?: (message: string) => void;
}

/**
 * True for an address that must never be fetched by the server on behalf of a
 * tenant-supplied URL: loopback, private, link-local, carrier-grade NAT,
 * unspecified, and IPv6 unique-local / link-local (also IPv4-mapped IPv6).
 * @param ip an IPv4 or IPv6 literal
 */
export function isPrivateAddress(ip: string): boolean {
  const lower = ip.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (mapped) return isPrivateAddress(mapped[1] as string);
  if (isIP(lower) === 4) {
    const [a, b] = lower.split('.').map(Number) as [number, number];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  if (isIP(lower) === 6) {
    return (
      lower === '::' ||
      lower === '::1' ||
      lower.startsWith('fc') ||
      lower.startsWith('fd') ||
      /^fe[89ab]/.test(lower)
    );
  }
  return false;
}

/** Read the body with a hard byte cap; null when it is empty or too large. */
async function readCapped(res: Response): Promise<Buffer | null> {
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > LOGO_MAX_BYTES) return null;
  const data = Buffer.from(await res.arrayBuffer());
  if (data.length === 0 || data.length > LOGO_MAX_BYTES) return null;
  return data;
}

/**
 * Turn the tenant's logo URL into a `data:` URI that is safe to put in a PDF, or
 * '' when it should be left out. Never throws: a missing, slow or unsafe logo must
 * not delay or fail the invoice print.
 *
 * Rules: only `http(s)` URLs (or an inline PNG/JPEG/GIF/WebP data URI); a
 * `file:` or any other scheme is dropped; in production a host that is
 * localhost or resolves to a private address is dropped; the fetch has a short
 * timeout, does not follow redirects, and the body must be a small raster image.
 * Embedding the bytes also means the PDF renderer never waits on the network.
 * @param url `Tenant.logoUrl`
 * @param deps optional test doubles
 * @returns a data URI, or '' for "no logo"
 */
export async function loadLogoDataUri(
  url: string | null | undefined,
  deps: LogoLoaderDeps = {},
): Promise<string> {
  const raw = (url ?? '').trim();
  if (raw === '') return '';
  const warn = deps.onWarn ?? (() => undefined);

  const inline = /^data:(image\/[a-z+.-]+);base64,/i.exec(raw);
  if (inline) {
    const ok =
      ALLOWED_IMAGE_TYPES.has((inline[1] as string).toLowerCase()) &&
      raw.length <= LOGO_MAX_BYTES * 1.4;
    if (!ok) warn('logo data URI is not a small PNG/JPEG/GIF/WebP');
    return ok ? raw : '';
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    warn('logo URL is not a valid URL');
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    warn(`logo URL scheme ${parsed.protocol} is not allowed`);
    return '';
  }

  const blockPrivate =
    deps.blockPrivateHosts ?? process.env.NODE_ENV === 'production';
  const timer = new AbortController();
  const timeout = setTimeout(() => timer.abort(), LOGO_FETCH_TIMEOUT_MS);
  try {
    if (blockPrivate) {
      const host = parsed.hostname.replace(/^\[|\]$/g, '');
      if (host === 'localhost' || host.endsWith('.localhost')) {
        warn('logo host is localhost');
        return '';
      }
      const addresses = isIP(host)
        ? [host]
        : await (
            deps.resolveHost ??
            (async (h: string) =>
              (await dnsLookup(h, { all: true })).map((a) => a.address))
          )(host);
      if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
        warn('logo host resolves to a private or unknown address');
        return '';
      }
    }

    const res = await (deps.fetchImpl ?? fetch)(parsed.toString(), {
      signal: timer.signal,
      redirect: 'error',
    });
    if (!res.ok) {
      warn(`logo fetch returned ${res.status}`);
      return '';
    }
    const type = (res.headers.get('content-type') ?? '')
      .split(';')[0]
      ?.trim()
      .toLowerCase();
    if (!type || !ALLOWED_IMAGE_TYPES.has(type)) {
      warn(`logo content-type ${type || '(none)'} is not an allowed image`);
      return '';
    }
    const data = await readCapped(res);
    if (!data) {
      warn('logo is empty or larger than the size limit');
      return '';
    }
    return `data:${type};base64,${data.toString('base64')}`;
  } catch (e) {
    warn(`logo could not be loaded: ${(e as Error).message}`);
    return '';
  } finally {
    clearTimeout(timeout);
  }
}
