import type { DemoInput } from './contracts';

export interface DemoCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface DemoPurchase {
  ok: boolean;
  charge: { status: 'receipt' | 'uncertain' | 'not_signed'; amount_uusdc: string | null; maximum_uusdc: string };
  receipt: Record<string, unknown> | null;
  answer: Record<string, unknown> | null;
  evidence: {
    receipt_id: string;
    raw_response_sha256: string;
    raw_bytes: number | null;
    upstream_url: string | null;
    audit_url: string;
    raw_url: string;
  } | null;
  checks: DemoCheck[];
  verified: boolean;
  reason: string | null;
}

export interface DemoRuntime {
  assertConfiguration: () => { payer: string };
  buy: (input: DemoInput) => Promise<DemoPurchase>;
}
