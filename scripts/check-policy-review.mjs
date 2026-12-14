// Fails the build when the reviewed return-policy interpretation has lapsed or is invalid, and warns inside the
// lead time so the re-review starts before the answer turns into a sentence about this route's process.
//
// It reads src/data/policyReview.json, the SAME registry the runtime reads. The first version of this check
// parsed a global constant that the runtime had stopped using: moving that constant failed the build while
// moving the actual binding expiry left it green, which is the original bug wearing a helmet. It also warns
// with the real binding names and the real deadline, so the person who sees it knows which page to re-read.
import {readFileSync} from 'node:fs';

const DAY = 86400000;
const registry = JSON.parse(readFileSync(new URL('../src/data/policyReview.json', import.meta.url), 'utf8'));

const fail = message => {
  console.error(`policy review check: ${message}`);
  process.exit(1);
};

const reviewedOn = Date.parse(registry.reviewed_on);
const validUntil = Date.parse(registry.valid_until);
const leadDays = registry.lead_days;
const windowDays = registry.window_days;
const reviewed = Array.isArray(registry.reviewed) ? registry.reviewed : null;
const dark = registry.dark ?? {};

if (!Number.isFinite(reviewedOn)) fail(`reviewed_on is not a date: ${JSON.stringify(registry.reviewed_on)}`);
if (!Number.isFinite(validUntil)) fail(`valid_until is not a date: ${JSON.stringify(registry.valid_until)}`);
if (!Number.isInteger(leadDays) || leadDays < 0) fail(`lead_days is not a whole number of days: ${JSON.stringify(leadDays)}`);
if (!Number.isInteger(windowDays) || windowDays <= 0) fail(`window_days is not a positive whole number: ${JSON.stringify(windowDays)}`);
if (!reviewed) fail('reviewed is not a list of binding keys');
if (reviewedOn >= validUntil) fail(`the review date ${registry.reviewed_on} is not before the expiry ${registry.valid_until}`);
if (validUntil - reviewedOn > (windowDays + 1) * DAY) {
  fail(`the window from ${registry.reviewed_on} to ${registry.valid_until} is longer than the declared ${windowDays} days`);
}
for (const key of Object.keys(dark)) {
  if (reviewed.includes(key)) fail(`${key} is listed as reviewed and as dark at the same time`);
}
if (!reviewed.length) fail('no binding is listed as reviewed');

const now = Date.now();
if (now > validUntil) {
  fail(
    `the reviewed interpretation LAPSED on ${new Date(validUntil).toISOString()}. ` +
    `${reviewed.length} binding(s) are listed as reviewed and every one of them now answers a sentence about ` +
    `this route's process with a null window: ${reviewed.join(', ')}. Re-read each official page, then move ` +
    `reviewed_on and valid_until together, or move the binding into "dark" with the reason.`,
  );
}
const daysLeft = Math.floor((validUntil - now) / DAY);
if (daysLeft <= leadDays) {
  console.warn(
    `policy review check: the review lapses on ${new Date(validUntil).toISOString()} in ${daysLeft} day(s). ` +
    `Re-review now: ${reviewed.join(', ')}. ${Object.keys(dark).length} binding(s) are dark: ${Object.keys(dark).join(', ')}.`,
  );
}
