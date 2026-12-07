// Durable authority for the visitor-facing demo: one SQLite file that holds
// every request, its state and its outcome, and the counters the caps are
// enforced against. Reservations are taken in an IMMEDIATE transaction so two
// visitors cannot both spend the last slot of the day's ceiling.
import Database from 'better-sqlite3';
import { chmodSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { DEMO, type DemoInput } from './contracts';

export type DemoRefusalCode = 'IP_LIMIT' | 'DAILY_CAP' | 'NOT_FOUND' | 'STORAGE';

export class DemoRefusal extends Error {
  constructor(readonly code: DemoRefusalCode) {
    super(code);
    this.name = 'DemoRefusal';
  }
}

export interface DemoRow {
  id: string;
  name: string;
  record_type: string;
  created_at: number;
  state: 'reserved' | 'bought' | 'failed';
  amount_uusdc: string | null;
  result: string | null;
  reason: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS demo_requests(
 id TEXT PRIMARY KEY,
 client_key TEXT NOT NULL,
 name TEXT NOT NULL,
 record_type TEXT NOT NULL,
 created_at INTEGER NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('reserved','bought','failed')),
 amount_uusdc TEXT,
 result TEXT,
 reason TEXT
);
CREATE INDEX IF NOT EXISTS demo_requests_created ON demo_requests(created_at);
CREATE INDEX IF NOT EXISTS demo_requests_client ON demo_requests(client_key, created_at);
CREATE INDEX IF NOT EXISTS demo_requests_input ON demo_requests(name, record_type, created_at);
`;

const DAY = 86_400_000;
const dayStart = (ms: number): number => Math.floor(ms / DAY) * DAY;

/**
 * How long a reserved row still counts against the day. A purchase holds a slot
 * for at most the queue wait plus one escrow call, so a row that is still
 * 'reserved' after this long was abandoned by a process that died: it bought
 * nothing we can name, and it must not hold the ceiling shut until midnight.
 */
const IN_FLIGHT_MS = 10 * 60_000;

export class DemoStore {
  private readonly db: Database.Database;

  constructor(filename: string, private readonly clock: () => number = Date.now) {
    this.db = new Database(filename, { timeout: 5000 });
    if (filename !== ':memory:') chmodSync(filename, 0o600);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = FULL');
    this.db.exec(SCHEMA);
    this.db.prepare('DELETE FROM demo_requests WHERE created_at < ?').run(this.clock() - DEMO.retentionHours * 3_600_000);
  }

  /**
   * What this UTC day has committed, and in how many calls: a reserved row that
   * is still in flight commits the flat price, and a settled row commits what it
   * was actually charged - nothing, for a call that failed before it signed.
   * Counting every row regardless of state let a run of failures close the demo
   * for the day without buying anything.
   */
  private committed(start: number, now: number, forClient?: string): { calls: number; uusdc: number } {
    const sql = `
      SELECT
        COALESCE(SUM(CASE
          WHEN state = 'reserved' AND created_at >= @inFlight THEN @price
          WHEN state <> 'reserved' THEN CAST(COALESCE(amount_uusdc, '0') AS INTEGER)
          ELSE 0 END), 0) AS uusdc,
        COALESCE(SUM(CASE
          WHEN state = 'reserved' AND created_at >= @inFlight THEN 1
          WHEN state <> 'reserved' AND CAST(COALESCE(amount_uusdc, '0') AS INTEGER) > 0 THEN 1
          ELSE 0 END), 0) AS calls
      FROM demo_requests
      WHERE created_at >= @start${forClient === undefined ? '' : ' AND client_key = @client'}`;
    const row = this.db
      .prepare(sql)
      .get({ inFlight: now - IN_FLIGHT_MS, price: Number(DEMO.callUusdc), start, ...(forClient === undefined ? {} : { client: forClient }) }) as {
      uusdc: number;
      calls: number;
    };
    return { calls: Number(row.calls), uusdc: Number(row.uusdc) };
  }

  /** Take one slot for this client, or refuse with the cap that was hit. */
  reserve(clientKey: string, input: DemoInput): string {
    const now = this.clock();
    const start = dayStart(now);
    const id = randomUUID();
    this.db.transaction(() => {
      if (this.committed(start, now).uusdc >= Number(DEMO.dailyUusdc)) throw new DemoRefusal('DAILY_CAP');
      if (this.committed(start, now, clientKey).calls >= DEMO.perIpDaily) throw new DemoRefusal('IP_LIMIT');
      this.db.prepare('INSERT INTO demo_requests(id,client_key,name,record_type,created_at,state) VALUES(?,?,?,?,?,?)')
        .run(id, clientKey, input.name, input.record_type, now, 'reserved');
    }).immediate();
    return id;
  }

  settle(id: string, state: 'bought' | 'failed', result: unknown, amountUusdc: string | null, reason: string | null): void {
    // One transition only: a settled row is never rewritten by a late caller.
    this.db.prepare("UPDATE demo_requests SET state = ?, result = ?, amount_uusdc = ?, reason = ? WHERE id = ? AND state = 'reserved'")
      .run(state, result === null ? null : JSON.stringify(result), amountUusdc, reason, id);
  }

  read(id: string): DemoRow | null {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) return null;
    const row = this.db.prepare('SELECT id,name,record_type,created_at,state,amount_uusdc,result,reason FROM demo_requests WHERE id = ?').get(id) as DemoRow | undefined;
    return row ?? null;
  }

  /**
   * The newest purchase already made for this exact input inside the retention
   * window, or null. A repeat inside the window is answered from here and signs
   * nothing; past the window the answer may have changed, so it is bought again.
   */
  recent(input: DemoInput): { id: string; created_at: number; result: unknown } | null {
    const since = this.clock() - DEMO.retentionHours * 3_600_000;
    const row = this.db
      .prepare(
        "SELECT id, created_at, result FROM demo_requests WHERE name = ? AND record_type = ? AND state = 'bought' AND created_at >= ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(input.name, input.record_type, since) as { id: string; created_at: number; result: string | null } | undefined;
    if (!row || !row.result) return null;
    return { id: row.id, created_at: row.created_at, result: JSON.parse(row.result) };
  }

  /** Today's usage, so the page can state the real remaining headroom. */
  today(): { requests: number; spent_uusdc: string; remaining_uusdc: string } {
    const now = this.clock();
    const { calls, uusdc } = this.committed(dayStart(now), now);
    const remaining = Math.max(0, Number(DEMO.dailyUusdc) - uusdc);
    return { requests: calls, spent_uusdc: String(uusdc), remaining_uusdc: String(remaining) };
  }

  close(): void {
    this.db.close();
  }
}
