// Additive visitor-facing demo purchase. Inert unless DEMO_ENABLED=1, and it
// loads no key, database or runtime while off. Every response is HTTP 200 with
// an explicit status, so a judge never meets a refusal status on this surface:
// a bad input, a spent cap and a failed escrow call each come back as a body
// that says which one happened. A server where the demo is switched off or
// misconfigured answers the same way, with DEMO_UNAVAILABLE, rather than 404.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { dirname, isAbsolute, join } from 'node:path';
import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { DEMO, clientKey, demoInput, type DemoInput } from './contracts';
import { DemoRefusal, DemoStore } from './store';
import type { DemoPurchase, DemoRuntime } from './runtimeTypes';

const REFUSAL: Record<string, string> = {
  IP_LIMIT: `This visitor has used the ${DEMO.perIpDaily} purchases a visitor may make in one UTC day. The cap resets at midnight UTC.`,
  DAILY_CAP: `The demo has spent its ${Number(DEMO.dailyUusdc) / 1e6} test USDC daily ceiling. It resets at midnight UTC.`,
  BUSY: 'Another purchase is running and the queue is full. Try again in a minute.',
  NOT_FOUND: 'No purchase with that id is stored here.',
  STORAGE: 'The demo could not record this request, so it did not spend anything.',
  INVALID_INPUT: 'That input is not a DNS name and record type this demo can buy.',
};

// Fixed bodies, never an interpolated error: an error message can carry a
// filesystem path, and this surface is public.
const NOT_ENABLED = 'The live demo is not switched on for this deployment, so no purchase can be made here. Nothing else on this miner is affected.';
const NOT_READY = 'The live demo is switched on but is not ready on this server, so no purchase can be made here right now. Nothing was signed and nothing was spent.';
const UNRECORDED_BOUGHT = 'The purchase above is real and the receipt is the purchase, but this server could not store a record of the request. A repeat of this question will be bought again rather than answered from the record.';
const UNRECORDED_OTHER = 'This server could not store a record of the request. Nothing above is stored, and nothing was reused.';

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

/** The three demo routes, answering one explicit unavailable body. */
function registerUnavailable(app: FastifyInstance, message: string): void {
  const body = { status: 'refused', code: 'DEMO_UNAVAILABLE', message };
  app.get('/v1/demo/dns', async () => body);
  app.post('/v1/demo/dns', async () => body);
  app.get<{ Params: { id: string } }>('/v1/demo/dns/:id', async () => body);
}

export function registerDemo(
  app: FastifyInstance,
  options: { enabled?: boolean; runtime?: DemoRuntime; store?: DemoStore; queueWaitMs?: number } = {},
): void {
  if (!(options.enabled ?? process.env.DEMO_ENABLED === '1')) {
    // A missing or misspelled flag must not turn a judge-reachable route into a
    // 404. Nothing is loaded here: no key, no database, no runtime.
    registerUnavailable(app, NOT_ENABLED);
    return;
  }

  // A misconfigured demo must never take the miner down with it: the whole
  // surface then answers 200 with an explicit unavailable status instead.
  let runtime: DemoRuntime, store: DemoStore, config: { payer: string };
  try {
    runtime = options.runtime ?? loadRuntime();
    config = runtime.assertConfiguration();
    store = options.store ?? new DemoStore(databasePath());
  } catch (error) {
    // The reason is for the operator's log, never for the public body.
    app.log.error({ err: (error as Error).message }, 'demo unavailable');
    registerUnavailable(app, NOT_READY);
    return;
  }
  const slots = new Slots(DEMO.maxInFlight, DEMO.maxQueued, options.queueWaitMs ?? DEMO.queueWaitMs);

  app.addHook('onClose', async () => store.close());

  /** A store write that fails after the escrow call must not become a 5xx. */
  const settleQuietly = (id: string, state: 'bought' | 'failed', result: unknown, amountUusdc: string | null, reason: string | null): boolean => {
    try {
      store.settle(id, state, result, amountUusdc, reason);
      return true;
    } catch (error) {
      app.log.error({ err: (error as Error).message, request_id: id }, 'demo settle failed');
      return false;
    }
  };

  app.get('/v1/demo/dns', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    // This is the page's first fetch. A storage fault must not answer 5xx: the
    // counters are simply absent, and everything the page needs to render the
    // form and its caps is still here.
    let counters: { requests: number; spent_uusdc: string; remaining_uusdc: string } | null = null;
    let countersUnreadable = false;
    try {
      counters = store.today();
    } catch (error) {
      countersUnreadable = true;
      request.log.error({ err: (error as Error).message }, 'demo counters unreadable');
    }
    return reply.send({
      enabled: true,
      network: DEMO.network,
      intent: DEMO.intent,
      endpoint: DEMO.endpoint,
      price_uusdc: DEMO.callUusdc,
      daily_cap_uusdc: DEMO.dailyUusdc,
      per_visitor_daily: DEMO.perIpDaily,
      record_types: DEMO.recordTypes,
      recent_answer_window_hours: DEMO.retentionHours,
      payer: config.payer,
      ...(counters ?? {}),
      ...(countersUnreadable ? { counters_unreadable: true } : {}),
    });
  });

  app.post('/v1/demo/dns', { bodyLimit: 2048 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    let input: DemoInput;
    try {
      input = demoInput(request.body);
    } catch (error) {
      return reply.send({ status: 'refused', code: 'INVALID_INPUT', message: (error as Error).message });
    }

    // A repeat of a question already bought inside the retention window is
    // answered from the stored purchase: no slot, no reservation, no signature.
    // Past that window the answer may have changed, so it is bought again
    // rather than serving a stale receipt as a fresh one.
    let prior: { id: string; created_at: number; result: unknown } | null = null;
    let reuseCheckFailed = false;
    try {
      prior = store.recent(input);
    } catch (error) {
      reuseCheckFailed = true;
      request.log.warn({ err: (error as Error).message }, 'demo reuse lookup failed, buying again');
    }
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

    // A slot is taken before anything is reserved, and a refused slot takes no
    // reservation with it: a request that bought nothing must not spend the
    // visitor's daily count or the demo's daily ceiling.
    let release: () => void;
    try {
      release = await slots.acquire();
    } catch {
      return reply.send({ status: 'refused', code: 'BUSY', message: REFUSAL.BUSY });
    }

    try {
      let id: string;
      try {
        id = store.reserve(clientKey(clientAddress(request), config.payer), input);
      } catch (error) {
        const code = error instanceof DemoRefusal ? error.code : 'STORAGE';
        return reply.send({ status: 'refused', code, message: REFUSAL[code] });
      }

      let purchase: DemoPurchase;
      try {
        purchase = await runtime.buy(input);
      } catch (error) {
        const reason = bounded(`The purchase could not run: ${(error as Error).message}`);
        settleQuietly(id, 'failed', null, null, reason);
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
      }

      const payload = {
        request_id: id,
        input,
        network: DEMO.network,
        intent: DEMO.intent,
        price_uusdc: DEMO.callUusdc,
        ...purchase,
      };
      const recorded = settleQuietly(id, purchase.ok ? 'bought' : 'failed', payload, purchase.charge.amount_uusdc, purchase.ok ? null : purchase.reason);
      const extras = {
        ...(recorded ? {} : { record_note: purchase.ok ? UNRECORDED_BOUGHT : UNRECORDED_OTHER }),
        ...(reuseCheckFailed ? { reuse_check_failed: true } : {}),
      };
      if (purchase.ok) return reply.send({ status: 'bought', ...payload, spent_this_request: true, ...extras });
      return reply.send({ status: 'failed', ...payload, ...extras });
    } finally {
      release();
    }
  });

  app.get<{ Params: { id: string } }>('/v1/demo/dns/:id', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    let row;
    try {
      row = store.read(request.params.id);
    } catch (error) {
      app.log.error({ err: (error as Error).message }, 'demo read failed');
      return reply.send({ status: 'refused', code: 'STORAGE', message: REFUSAL.STORAGE });
    }
    if (!row) return reply.send({ status: 'refused', code: 'NOT_FOUND', message: REFUSAL.NOT_FOUND });
    let stored: Record<string, unknown> = {};
    try {
      stored = row.result ? (JSON.parse(row.result) as Record<string, unknown>) : {};
    } catch {
      stored = {};
    }
    return reply.send({
      status: row.state === 'reserved' ? 'running' : row.state,
      request_id: row.id,
      input: { name: row.name, record_type: row.record_type },
      created_at: new Date(row.created_at).toISOString(),
      reused: false,
      ...(row.state === 'bought' ? { bought_at: new Date(row.created_at).toISOString(), spent_this_request: true } : {}),
      ...stored,
      ...(row.reason ? { reason: row.reason } : {}),
    });
  });
}
