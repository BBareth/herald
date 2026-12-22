import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

/** Points DATABASE_PATH at a fresh temp file; call before requiring src/database. */
export function useTempDatabase(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `herald-${prefix}-`));
  const dbPath = path.join(dir, 'test.db');
  process.env.DATABASE_PATH = dbPath;
  return dbPath;
}

export interface TestResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: any;
}

/** Raw HTTP client so tests that stub global fetch can still reach the app. */
export function request(
  port: number,
  method: string,
  urlPath: string,
  options: { body?: unknown; headers?: Record<string, string> } = {}
): Promise<TestResponse> {
  return new Promise((resolve, reject) => {
    const payload =
      options.body === undefined
        ? undefined
        : typeof options.body === 'string'
        ? options.body
        : JSON.stringify(options.body);
    const headers: Record<string, string> = { ...(options.headers || {}) };
    if (payload !== undefined && !headers['content-type']) {
      headers['content-type'] = 'application/json';
    }
    if (payload !== undefined) {
      headers['content-length'] = String(Buffer.byteLength(payload));
    }

    const req = http.request(
      { host: '127.0.0.1', port, method, path: urlPath, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          let json: any = undefined;
          try {
            json = body ? JSON.parse(body) : undefined;
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode || 0, headers: res.headers, body, json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

export async function withServer(
  app: express.Application,
  fn: (port: number) => Promise<void>
): Promise<void> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    await fn(address.port);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
