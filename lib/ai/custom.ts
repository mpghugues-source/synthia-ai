import https from 'https';
import dns from 'dns';
import net from 'net';
import { privateIp } from '../media-import';

/**
 * "Custom API" provider: any AI with an OpenAI-compatible API (Agnes, Together, Fireworks, a self-hosted model…).
 * The user types the base URL, so every request is guarded against SSRF:
 *  - the URL must be public https on port 443, without credentials, query or fragment;
 *  - `customAgent` re-checks the IP at connection time (no DNS-rebinding window) and redirects are never followed.
 */

/** Normalise and check a base URL typed by the user. Throws 'invalid_url' / 'https_only' / 'forbidden_host'. */
export async function checkCustomBaseUrl(raw: unknown): Promise<string> {
  if (typeof raw !== 'string' || raw.length > 255) throw new Error('invalid_url');
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw new Error('invalid_url'); }
  if (u.protocol !== 'https:') throw new Error('https_only');
  if (u.username || u.password || u.search || u.hash || (u.port && u.port !== '443')) throw new Error('invalid_url');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!host.includes('.') && !net.isIP(host)) throw new Error('forbidden_host');
  const addrs = net.isIP(host) ? [host] : (await dns.promises.lookup(host, { all: true }).catch(() => [])).map((a) => a.address);
  if (!addrs.length || addrs.some(privateIp)) throw new Error('forbidden_host');
  // ".../v1/chat/completions" pasted by mistake → keep the base
  const path = u.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|models)$/, '');
  return `${u.origin}${path}`;
}

/** HTTPS agent whose DNS lookup refuses private/internal addresses: the check happens on the IP actually used. */
export const customAgent = new https.Agent({
  keepAlive: true,
  lookup: (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, '', 4);
      const list = addresses as dns.LookupAddress[];
      if (!list.length || list.some((a) => privateIp(a.address))) {
        return callback(Object.assign(new Error('forbidden_host'), { code: 'EFORBIDDEN' }), '', 4);
      }
      if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, list);
      callback(null, list[0].address, list[0].family);
    });
  },
});
