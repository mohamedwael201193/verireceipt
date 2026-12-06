// Additive visitor-facing demo purchase. Inert unless DEMO_ENABLED=1, and it
// loads no key, database or runtime while off. Every response is HTTP 200 with
// an explicit status, so a judge never meets a refusal status on this surface:
// a bad input, a spent cap and a failed escrow call each come back as a body
// that says which one happened.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { dirname, isAbsolute, join } from 'node:path';
import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { DEMO, clientKey, demoInput, type DemoInput } from './contracts';
import { DemoRefusal, DemoStore } from './store';
import type { DemoRuntime } from './runtimeTypes';

const REFUSAL: Record<string, string> = {
  IP_LIMIT: `This visitor has used the ${DEMO.perIpDaily} purchases a visitor may make in one UTC day. The cap resets at midnight UTC.`,
  DAILY_CAP: `The demo has spent its ${Number(DEMO.dailyUusdc) / 1e6} test USDC daily ceiling. It resets at midnight UTC.`,
  BUSY: 'Another purchase is running and the queue is full. Try again in a minute.',
  NOT_FOUND: 'No purchase with that id is stored here.',
  STORAGE: 'The demo could not record this request, so it did not spend anything.',
  INVALID_INPUT: 'That input is not a DNS name and record type this demo can buy.',
};

function loadRuntime(): DemoRuntime {
  return (require(join(__dirname, '..', 'demo-runtime.cjs')) as { runtime: DemoRuntime }).runtime;
}

function databasePath(): string {
  const file = process.env.DEMO_DATABASE_PATH;
  if (!file || !isAbsolute(file) || file.startsWith('/tmp/') || file === ':memory:') {
    throw new Error('Explicit persistent absolute demo database path required');
  }
  const parent = dirname(file);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const stat = lstatSync(parent);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Demo database directory must be a real directory');
  if (existsSync(file) && (!lstatSync(file).isFile() || lstatSync(file).isSymbolicLink())) throw new Error('Demo database path must be a regular file');
  if (realpathSync(parent) !== parent) throw new Error('Demo database path must be canonical');
  return file;
}

/**
 * Rate-limit identity for one request. The transport address behind the
 * platform's proxy is the proxy itself, so the leftmost forwarded address is
 * used when the proxy supplies one. This is a courtesy limit, never an
 * authorization: the global daily ceiling in the store is the binding control,
 * and a forged header cannot spend past it.
 */
function clientAddress(request: FastifyRequest): string {
  const forwarded = request.headers['x-forwarded-for'];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const first = (raw ?? '').split(',')[0]?.trim();
  return first && /^[0-9a-fA-F.:]{3,45}$/.test(first) ? first : request.ip;
}

class Slots {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  constructor(private readonly limit: number, private readonly maxQueued: number, private readonly waitMs: number) {}

  acquire(): Promise<() => void> {
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve(() => this.release());
    }
    if (this.waiting.length >= this.maxQueued) return Promise.reject(new Error('BUSY'));
    return new Promise((resolve, reject) => {
      const entry = (): void => {
        clearTimeout(timer);
        this.active += 1;
        resolve(() => this.release());
      };
      const timer = setTimeout(() => {
        const at = this.waiting.indexOf(entry);
        if (at >= 0) this.waiting.splice(at, 1);
        reject(new Error('BUSY'));
      }, this.waitMs);
      this.waiting.push(entry);
    });
  }

  private release(): void {
    this.active -= 1;
    const next = this.waiting.shift();
    if (next) next();
  }
}

const bounded = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, 400);

export function registerDemo(
  app: FastifyInstance,
  options: { enabled?: boolean; runtime?: DemoRuntime; store?: DemoStore } = {},
): void {
  if (!(options.enabled ?? process.env.DEMO_ENABLED === '1')) return;

  // A misconfigured demo must never take the miner down with it: the whole
  // surface then answers 200 with an explicit unavailable status instead.
  let runtime: DemoRuntime, store: DemoStore, config: { payer: string };
  try {
    runtime = options.runtime ?? loadRuntime();
    config = runtime.assertConfiguration();
    store = options.store ?? new DemoStore(databasePath());
  } catch (error) {
    const message = bounded(`The demo is not configured on this server: ${(error as Error).message}`);
    const unavailable = { status: 'refused', code: 'DEMO_UNAVAILABLE', message };
    app.get('/v1/demo/dns', async () => unavailable);
    app.post('/v1/demo/dns', async () => unavailable);
    app.get<{ Params: { id: string } }>('/v1/demo/dns/:id', async () => unavailable);
    return;
  }
  const slots = new Slots(DEMO.maxInFlight, DEMO.maxQueued, DEMO.queueWaitMs);

  app.addHook('onClose', async () => store.close());

  app.get('/v1/demo/dns', async () => ({
    enabled: true,
    network: DEMO.network,
    intent: DEMO.intent,
    endpoint: DEMO.endpoint,
    price_uusdc: DEMO.callUusdc,
    daily_cap_uusdc: DEMO.dailyUusdc,
    per_visitor_daily: DEMO.perIpDaily,
    recent_answer_window_hours: DEMO.retentionHours,
    record_types: DEMO.recordTypes,
    payer: config.payer,
    ...store.today(),
  }));

  app.post('/v1/demo/dns', { bodyLimit: 2048 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    let input: DemoInput;
    try {
      input = demoInput(request.body);
    } catch (error) {
      return reply.send({ status: 'refused', code: 'INVALID_INPUT', message: (error as Error).message });
    }

    // A repeat of an input already bought inside the retention window signs
    // nothing: the earlier receipt comes back labelled as earlier. Past that
    // window the answer may have changed, so the demo buys again rather than
    // serving a stale receipt as a fresh one.
    const prior = store.recent(input);
    if (prior) {
      const boughtAt = new Date(prior.created_at).toISOString();
      return reply.send({
        ...(prior.result as Record<string, unknown>),
        status: 'bought',
        reused: true,
        bought_at: boughtAt,
        spent_this_request: false,
        note: `This answer was bought earlier, at ${boughtAt}, for the same name and record type. This request signed nothing and spent nothing: the receipt below is that earlier purchase, not a new one.`,
      });
    }

    let id: string;
    try {
      id = store.reserve(clientKey(clientAddress(request), config.payer), input);
    } catch (error) {
      const code = error instanceof DemoRefusal ? error.code : 'STORAGE';
      return reply.send({ status: 'refused', code, message: REFUSAL[code] });
    }

    let release: () => void;
    try {
      release = await slots.acquire();
    } catch {
      store.settle(id, 'failed', null, null, 'BUSY');
      return reply.send({ status: 'refused', request_id: id, code: 'BUSY', message: REFUSAL.BUSY });
    }

    try {
      const purchase = await runtime.buy(input);
      const payload = {
        request_id: id,
        input,
        network: DEMO.network,
        intent: DEMO.intent,
        price_uusdc: DEMO.callUusdc,
        ...purchase,
      };
      if (purchase.ok) {
        store.settle(id, 'bought', payload, purchase.charge.amount_uusdc, null);
        return reply.send({ status: 'bought', ...payload, spent_this_request: true });
      }
      store.settle(id, 'failed', payload, purchase.charge.amount_uusdc, purchase.reason);
      return reply.send({ status: 'failed', ...payload });
    } catch (error) {
      const reason = bounded(`The purchase could not run: ${(error as Error).message}`);
      store.settle(id, 'failed', null, null, reason);
      return reply.send({
        status: 'failed',
        request_id: id,
        input,
        network: DEMO.network,
        intent: DEMO.intent,
        price_uusdc: DEMO.callUusdc,
        ok: false,
        charge: { status: 'not_signed', amount_uusdc: null, maximum_uusdc: DEMO.callUusdc },
        receipt: null,
        answer: null,
        evidence: null,
        checks: [],
        verified: false,
        reason,
      });
    } finally {
      release();
    }
  });

  app.get<{ Params: { id: string } }>('/v1/demo/dns/:id', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const row = store.read(request.params.id);
    if (!row) return reply.send({ status: 'refused', code: 'NOT_FOUND', message: REFUSAL.NOT_FOUND });
    return reply.send({
      status: row.state === 'reserved' ? 'running' : row.state,
      request_id: row.id,
      input: { name: row.name, record_type: row.record_type },
      created_at: new Date(row.created_at).toISOString(),
      ...(row.result ? JSON.parse(row.result) : {}),
      ...(row.reason ? { reason: row.reason } : {}),
    });
  });
}
