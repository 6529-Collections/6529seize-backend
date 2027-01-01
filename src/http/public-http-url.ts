import { isIP } from 'node:net';
import { isPublicIpAddress } from '@/http/public-network-address';

export function isPrivateIp(ip: string): boolean {
  return !isPublicIpAddress(ip);
}

export function isForbiddenHostname(hostname: string): boolean {
  const h = hostname.trim().toLowerCase();
  if (h === 'localhost' || h === 'localhost.' || h.endsWith('.localhost')) {
    return true;
  }
  return false;
}

export function parseAndValidatePublicHttpUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid URL: ${url}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs with credentials are not allowed');
  }
  if (!parsed.hostname) {
    throw new Error('URL hostname is required');
  }
  if (isForbiddenHostname(parsed.hostname)) {
    throw new Error(`Forbidden hostname: ${parsed.hostname}`);
  }
  const literal = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isIP(literal) && isPrivateIp(literal)) {
    throw new Error(`Forbidden IP address: ${parsed.hostname}`);
  }
  return parsed;
}
