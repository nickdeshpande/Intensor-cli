import dns from 'node:dns/promises';
import net from 'node:net';

export interface SafeFetchOptions extends RequestInit {
  /** Opt-in for local custom LLM / SearXNG / WordPress endpoints. Cloud metadata is ALWAYS blocked. */
  allowLocal?: boolean;
  /** Request timeout in milliseconds (default 15000). */
  timeoutMs?: number;
  /** Maximum redirect hops to follow manually (default 5). */
  maxRedirects?: number;
  /** Optional DNS lookup override for testing. */
  lookupFn?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}

const CLOUD_METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.internal',
  'instance-data',
]);

const CLOUD_METADATA_IPS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '169.254.169.253',
  'fd00:ec2::254',
  '100.100.100.200', // Alibaba Cloud metadata
]);

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = (value << 8) + n;
  }
  return value >>> 0;
}

function inCidr4(ip: string, base: string, bits: number): boolean {
  const ipNum = ipv4ToInt(ip);
  const baseNum = ipv4ToInt(base);
  if (ipNum === null || baseNum === null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ipNum & mask) === (baseNum & mask);
}

function normalizeIp(rawIp: string): string {
  const trimmed = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '');
  // Extract IPv4-mapped IPv6 addresses like ::ffff:169.254.169.254 or ::ffff:a9fe:a9fe
  if (trimmed.startsWith('::ffff:')) {
    const tail = trimmed.slice(7);
    if (net.isIPv4(tail)) return tail;
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }
  return trimmed;
}

export function isCloudMetadataIp(rawIp: string): boolean {
  const ip = normalizeIp(rawIp);
  if (CLOUD_METADATA_IPS.has(ip)) return true;
  if (ip.startsWith('fd00:ec2:')) return true;
  return false;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = normalizeIp(rawIp);
  if (isCloudMetadataIp(ip)) return true;

  if (net.isIPv4(ip)) {
    return (
      inCidr4(ip, '0.0.0.0', 8) || // Unspecified
      inCidr4(ip, '10.0.0.0', 8) || // RFC1918
      inCidr4(ip, '100.64.0.0', 10) || // Carrier-grade NAT
      inCidr4(ip, '127.0.0.0', 8) || // Loopback
      inCidr4(ip, '169.254.0.0', 16) || // Link-local / Metadata
      inCidr4(ip, '172.16.0.0', 12) || // RFC1918
      inCidr4(ip, '192.0.0.0', 24) || // IETF protocol assignments
      inCidr4(ip, '192.0.2.0', 24) || // TEST-NET-1
      inCidr4(ip, '192.168.0.0', 16) || // RFC1918
      inCidr4(ip, '198.18.0.0', 15) || // Benchmarking
      inCidr4(ip, '198.51.100.0', 24) || // TEST-NET-2
      inCidr4(ip, '203.0.113.0', 24) || // TEST-NET-3
      inCidr4(ip, '224.0.0.0', 4) || // Multicast
      inCidr4(ip, '240.0.0.0', 4) // Reserved
    );
  }

  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true; // Unique local
    if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) return true; // Link-local
    if (ip.startsWith('ff')) return true; // Multicast
    return false;
  }

  return true; // Unknown format: fail closed
}

export async function validateOutboundUrl(
  rawUrl: string,
  options: { allowLocal?: boolean; lookupFn?: SafeFetchOptions['lookupFn'] } = {}
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Blocked URL protocol: ${parsed.protocol}`);
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname) {
    throw new Error('URL hostname is required');
  }

  // Always block cloud metadata hostnames regardless of allowLocal
  if (CLOUD_METADATA_HOSTS.has(hostname) || hostname.endsWith('.metadata.google.internal')) {
    throw new Error('Cloud metadata hostname is strictly blocked');
  }

  // If hostname is a literal IP
  if (net.isIP(hostname) !== 0) {
    if (isCloudMetadataIp(hostname)) {
      throw new Error('Cloud metadata IP is strictly blocked');
    }
    if (!options.allowLocal && isPrivateOrReservedIp(hostname)) {
      throw new Error(`Private or loopback IP blocked: ${hostname}`);
    }
    return parsed;
  }

  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    if (!options.allowLocal) {
      throw new Error('Localhost access requires explicit opt-in');
    }
    return parsed;
  }

  // Resolve DNS records and validate every returned IP
  const lookup =
    options.lookupFn ??
    (async (h: string) => {
      const results = await dns.lookup(h, { all: true, verbatim: true });
      return results;
    });

  const addresses = await lookup(hostname);
  if (!addresses || addresses.length === 0) {
    throw new Error(`DNS resolution returned no addresses for ${hostname}`);
  }

  for (const record of addresses) {
    if (isCloudMetadataIp(record.address)) {
      throw new Error('Resolved IP points to cloud metadata service (blocked)');
    }
    if (!options.allowLocal && isPrivateOrReservedIp(record.address)) {
      throw new Error(`Resolved IP is private or reserved: ${record.address}`);
    }
  }

  return parsed;
}

/**
 * SSRF-hardened fetch with DNS/IP blocking on every redirect hop and combined AbortSignal timeouts.
 */
export async function safeFetch(url: string | URL, init: SafeFetchOptions = {}): Promise<Response> {
  const {
    allowLocal = false,
    timeoutMs = 15000,
    maxRedirects = 5,
    lookupFn,
    signal: userSignal,
    ...fetchInit
  } = init;

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => {
    controller.abort(new DOMException(`Request timed out after ${timeoutMs}ms`, 'TimeoutError'));
  }, Math.max(100, timeoutMs));

  const combinedSignal = userSignal
    ? AbortSignal.any([userSignal, controller.signal])
    : controller.signal;

  try {
    let currentUrl = typeof url === 'string' ? url : url.toString();
    let currentMethod = (fetchInit.method || 'GET').toUpperCase();
    let currentBody = fetchInit.body;
    const currentHeaders = new Headers(fetchInit.headers);

    for (let hop = 0; hop <= maxRedirects; hop++) {
      const validated = await validateOutboundUrl(currentUrl, { allowLocal, lookupFn });

      const response = await fetch(validated.toString(), {
        ...fetchInit,
        method: currentMethod,
        body: currentBody,
        headers: currentHeaders,
        redirect: 'manual',
        signal: combinedSignal,
      });

      const isRedirect = response.status >= 300 && response.status < 400;
      const location = response.headers.get('location');

      if (!isRedirect || !location) {
        return response;
      }

      if (hop === maxRedirects) {
        throw new Error(`Exceeded maximum redirect hops (${maxRedirects})`);
      }

      // Resolve relative redirects against the validated URL
      const nextUrl = new URL(location, validated).toString();
      // Validate cross-origin header stripping (never leak Authorization/API keys to redirected origins)
      if (new URL(nextUrl).origin !== validated.origin) {
        currentHeaders.delete('authorization');
        currentHeaders.delete('x-api-key');
        currentHeaders.delete('x-goog-api-key');
        currentHeaders.delete('cookie');
      }

      if (response.status === 303 || ((response.status === 301 || response.status === 302) && currentMethod === 'POST')) {
        currentMethod = 'GET';
        currentBody = undefined;
      }

      currentUrl = nextUrl;
    }

    throw new Error('Unexpected redirect loop termination');
  } finally {
    clearTimeout(timeoutHandle);
  }
}
