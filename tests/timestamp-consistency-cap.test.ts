import {expect, it} from 'vitest';
import {
  BLOCK_TIME_SEC,
  CHECKPOINT_TIMESTAMP_SEC,
  HEIGHT_ANCHOR_TOLERANCE_BLOCKS_PAST,
  TIMESTAMP_CONSISTENCY_MAX_LEAD_BLOCKS,
  TIMESTAMP_CONSISTENCY_MAX_LEAD_SEC,
  appliedTimestampConsistencyLeadSec,
  impliedBlockTimestamp,
  isQuorumBlockTimestampConsistent,
  timestampConsistencyToleranceSec,
} from '../src/handlers/optimalRoute';

// A PURE-FUNCTION test: no fake timers, no handler clock, no stubs. The high side of the number-vs-timestamp window used
// to be the drift tolerance alone, which grows with wall-clock time while the height anchor stays fixed - so the guard
// expired on 2027-01-05T10:11Z and refused nothing. This pins the cap that stops that, at a date far past the expiry.

const DAYS_200 = 200 * 24 * 60 * 60;
const NOW_200D = CHECKPOINT_TIMESTAMP_SEC + DAYS_200;

it('at 200 days the uncapped tolerance has grown past the cap, and the applied allowance is the cap', () => {
  const uncapped = timestampConsistencyToleranceSec(NOW_200D);
  // 3% of 17,280,000 s = 518,400 s, plus the 600 s fixed slack.
  expect(uncapped).toBe(519_000);
  expect(uncapped).toBeGreaterThan(TIMESTAMP_CONSISTENCY_MAX_LEAD_SEC);
  expect(appliedTimestampConsistencyLeadSec(NOW_200D)).toBe(TIMESTAMP_CONSISTENCY_MAX_LEAD_SEC);
  expect(TIMESTAMP_CONSISTENCY_MAX_LEAD_SEC).toBe(48_000);
});

it('the cap sits strictly inside the anchor past side, so a 4,001 to 10,000 block forgery is still refused', () => {
  expect(TIMESTAMP_CONSISTENCY_MAX_LEAD_SEC).toBeLessThan(HEIGHT_ANCHOR_TOLERANCE_BLOCKS_PAST * BLOCK_TIME_SEC);
  expect(TIMESTAMP_CONSISTENCY_MAX_LEAD_SEC).toBe(TIMESTAMP_CONSISTENCY_MAX_LEAD_BLOCKS * BLOCK_TIME_SEC);
});

it('4,000 blocks behind is served and 4,001 is refused, at a date past the uncapped expiry', () => {
  const atBlocksBehind = (blocks: number) => {
    const block = 26_642_389;
    // A "fresh" forged pin: the timestamp claims now, the number is `blocks` behind what that timestamp implies.
    const claimed = impliedBlockTimestamp(block) + blocks * BLOCK_TIME_SEC;
    return isQuorumBlockTimestampConsistent(block, claimed, NOW_200D);
  };
  expect(atBlocksBehind(TIMESTAMP_CONSISTENCY_MAX_LEAD_BLOCKS)).toBe(true);
  expect(atBlocksBehind(TIMESTAMP_CONSISTENCY_MAX_LEAD_BLOCKS + 1)).toBe(false);
});

it('the mutation this test exists for: without the cap, 4,001 blocks behind would be served at 200 days', () => {
  // If appliedTimestampConsistencyLeadSec ever stops capping, the assertion below is the one that goes red.
  expect(appliedTimestampConsistencyLeadSec(NOW_200D)).toBeLessThan(timestampConsistencyToleranceSec(NOW_200D));
});
