// The gated/live suite: collected ONLY by `npm run test:live`, never by `npm test`.
// The default config includes tests/**/*.test.ts, so a file under tests-live/ is invisible to the per-commit gate;
// that is the point of the split (2026-12-20): the full SEC title scan belongs on a schedule, not in every commit.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests-live/**/*.live.test.ts"],
    setupFiles: ["tests/helpers/pgSchemaSetup.ts"],
    testTimeout: 1_800_000,
    hookTimeout: 120_000,
  },
});
