/**
 * A real game server (HTTP on 127.0.0.1, a random port) around a seeded test world with the
 * influence API enabled and the mock provider. Requests go over real sockets, so status order,
 * headers and body limits are the server's own.
 */
import { request, type IncomingHttpHeaders } from 'node:http';
import { startServer, type RunningServer } from '../../src/server/net/server.ts';
import type { Engine } from '../../src/server/sim/engine.ts';
import type { InfluenceBudget, InfluenceEndpoint, InfluenceEntry } from '../../src/shared/influence.ts';
import { createTestWorld, type TestWorld, type TestWorldOptions } from './world.ts';

/** 32+ printable ASCII characters, as `influence.enabled` requires. */
export const INFLUENCE_TEST_TOKEN = 'influence-acceptance-token-0123456789abcdef';

export interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
  json: <T = Record<string, unknown>>() => T;
}

export interface CallOptions {
  headers?: Record<string, string>;
  /** A string body, or this many bytes streamed in 64 KiB chunks. */
  body?: string | { bytes: number };
}

export interface InfluenceServer {
  world: TestWorld;
  engine: Engine;
  server: RunningServer;
  url: string;
  port: number;
  token: string;
  /** Every response this server gave through the helpers, in order (for header checks). */
  replies: Reply[];
  /** Raw request with exactly the given headers. */
  call(method: string, path: string, opts?: CallOptions): Promise<Reply>;
  /** POST /api/influence/<endpoint> with the token and a JSON body. */
  post(endpoint: InfluenceEndpoint | string, body: unknown, headers?: Record<string, string>): Promise<Reply>;
  /** GET /api/influence/log with the token. */
  log(query?: string): Promise<{ status: number; entries: InfluenceEntry[]; budget: InfluenceBudget | null }>;
  /** Plain GET (observer API), no token. */
  get<T = unknown>(path: string): Promise<T>;
  close(): Promise<void>;
}

export interface InfluenceServerOptions extends TestWorldOptions {
  /** Merged into `influence` (enabled with INFLUENCE_TEST_TOKEN by default). */
  influence?: { enabled?: boolean; token?: string; perGameDay?: number; logMax?: number };
  /** Listen address (default 127.0.0.1). */
  host?: string;
}

export const authHeaders = (token = INFLUENCE_TEST_TOKEN) => ({ authorization: `Bearer ${token}` });
export const jsonHeaders = (token = INFLUENCE_TEST_TOKEN) => ({
  ...authHeaders(token),
  'content-type': 'application/json',
});

/**
 * Resolves on the response, even if the server drops the socket while the body is still streaming.
 * A socket error with no response within 2 s rejects, so a reset cannot hang the test.
 */
export function rawCall(port: number, method: string, path: string, opts: CallOptions = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    let responded = false;
    const req = request({ host: '127.0.0.1', port, method, path, headers: opts.headers ?? {} }, (res) => {
      responded = true;
      let raw = '';
      res.on('data', (c: Buffer) => (raw += c));
      const done = () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: raw,
          json: <T>() => JSON.parse(raw) as T,
        });
      res.on('end', done);
      res.on('error', done);
      res.on('aborted', done);
    });
    req.on('error', (err) => {
      // A reset while writing a big body can arrive just before the response is parsed.
      if (!req.destroyed || !('code' in err)) reject(err);
      else setTimeout(() => responded || reject(err), 2_000);
    });
    const body = opts.body;
    if (typeof body === 'string') req.end(body);
    else if (body) {
      const chunk = Buffer.alloc(64 * 1024, 'a');
      let left = body.bytes;
      const pump = () => {
        while (left > 0) {
          const n = Math.min(left, chunk.length);
          left -= n;
          if (!req.write(chunk.subarray(0, n))) return void req.once('drain', pump);
        }
        req.end();
      };
      req.on('error', () => (left = 0));
      pump();
    } else req.end();
  });
}

export async function startInfluenceServer(opts: InfluenceServerOptions = {}): Promise<InfluenceServer> {
  const { influence, host, config, ...worldOpts } = opts;
  const token = influence?.token ?? INFLUENCE_TEST_TOKEN;
  const world = await createTestWorld({
    ...worldOpts,
    config: { ...config, influence: { enabled: true, token, ...config?.influence, ...influence } },
  });
  const engine = world.engine as unknown as Engine;
  const server = await startServer({
    host: host ?? '127.0.0.1',
    port: 0,
    staticDir: 'dist/client',
    debug: false,
    llm: { provider: 'mock', model: 'mock', embeddings: null },
    engine,
    observer: { config: engine.config.observer, source: engine },
    influence: { config: engine.config.influence },
  });
  const replies: Reply[] = [];
  const call = async (method: string, path: string, o: CallOptions = {}) => {
    const r = await rawCall(server.port, method, path, o);
    replies.push(r);
    return r;
  };
  return {
    world,
    engine,
    server,
    url: `http://127.0.0.1:${server.port}`,
    port: server.port,
    token,
    replies,
    call,
    post: (endpoint, body, headers = jsonHeaders(token)) =>
      call('POST', `/api/influence/${endpoint}`, { headers, body: JSON.stringify(body) }),
    async log(query = '') {
      const r = await call('GET', `/api/influence/log${query}`, { headers: authHeaders(token) });
      const budget = r.headers['x-influence-budget'];
      return {
        status: r.status,
        entries: r.status === 200 ? r.json<InfluenceEntry[]>() : [],
        budget: typeof budget === 'string' ? (JSON.parse(budget) as InfluenceBudget) : null,
      };
    },
    async get<T>(path: string) {
      const r = await call('GET', path);
      if (r.status !== 200) throw new Error(`GET ${path}: ${r.status} ${r.body}`);
      return r.json<T>();
    },
    async close() {
      await server.close();
      world.dispose();
    },
  };
}
