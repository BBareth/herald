import { NextFunction, Request, Response } from 'express';

const DOT_SEGMENT_RE = /(?:^|\/)\.\.?(?:\/|$)/;
const ENCODED_UNSAFE_RE = /%(?:00|2e|2f|5c)/i;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * Strips control characters (including CR/LF) and caps length before untrusted
 * values are written to logs, preventing log forging and log flooding.
 */
export function sanitizeLogValue(value: string, maxLen = 120): string {
  const cleaned = value.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

/**
 * Rejects path-traversal, encoded-delimiter, backslash, NUL, and double-slash
 * tricks before any router or static handler sees the request.
 */
export function rejectUnsafePaths(req: Request, res: Response, next: NextFunction): void {
  const url = req.url || '/';
  const queryIndex = url.indexOf('?');
  const rawPath = queryIndex === -1 ? url : url.slice(0, queryIndex);

  if (
    rawPath.includes('\0') ||
    rawPath.includes('\\') ||
    rawPath.includes('//') ||
    ENCODED_UNSAFE_RE.test(rawPath) ||
    DOT_SEGMENT_RE.test(rawPath)
  ) {
    res.status(400).json({ error: 'Invalid path' });
    return;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    res.status(400).json({ error: 'Invalid path' });
    return;
  }

  if (
    decoded.includes('\0') ||
    decoded.includes('\\') ||
    decoded.includes('//') ||
    DOT_SEGMENT_RE.test(decoded)
  ) {
    res.status(400).json({ error: 'Invalid path' });
    return;
  }

  next();
}

function parseHostname(rawUrl: string | undefined): string | null {
  if (!rawUrl) {
    return null;
  }
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function extractHeaderHostname(hostHeader: string | undefined): string | null {
  if (!hostHeader) {
    return null;
  }
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    return end > 0 ? trimmed.slice(0, end + 1) : trimmed;
  }
  const colon = trimmed.indexOf(':');
  return colon === -1 ? trimmed : trimmed.slice(0, colon);
}

/**
 * Returns the WebSub callback hostname when it is dedicated solely to push
 * delivery (i.e. distinct from PUBLIC_BASE_URL and not loopback).
 */
export function resolveDedicatedWebSubHost(
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const websubHost = parseHostname(env.WEBSUB_CALLBACK_BASE_URL);
  if (!websubHost || LOOPBACK_HOSTS.has(websubHost)) {
    return null;
  }
  const publicHost = parseHostname(env.PUBLIC_BASE_URL);
  if (publicHost && publicHost === websubHost) {
    return null;
  }
  return websubHost;
}

/**
 * Origin-side defence in depth: when requests arrive on the dedicated WebSub
 * host, allow only GET/POST on the exact /api/websub/callback endpoint so the
 * dashboard and management API cannot be reached even if an upstream proxy or
 * WAF rule is bypassed or misconfigured.
 */
export function restrictDedicatedWebSubHost(
  getWebSubHost: () => string | null = () => resolveDedicatedWebSubHost()
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const dedicatedHost = getWebSubHost();
    if (!dedicatedHost) {
      next();
      return;
    }

    const reqHost = (req.hostname || '').toLowerCase();
    const headerHost = extractHeaderHostname(
      typeof req.headers.host === 'string' ? req.headers.host : undefined
    );

    if (reqHost === dedicatedHost || headerHost === dedicatedHost) {
      const isCallback =
        req.path === '/api/websub/callback' && (req.method === 'GET' || req.method === 'POST');
      if (!isCallback) {
        res.status(404).json({ error: 'Not found' });
        return;
      }
    }

    next();
  };
}
