// Executes the handler against the LIVE pages for every binding that claims a review, and prints whether the
// pinned section still matches over the real fetch path (the handler's own user-agent, timeouts and redirect
// policy). A hash that matched under a different user-agent is not evidence that the handler will match.
import {handleReturnPolicy, reviewState} from '../src/handlers/returnPolicy';
import bindings from '../src/data/returnPolicyBindings.json';

const CORE = ['apple', 'walmart', 'costco', 'ikea', 'target'];

(async () => {
  const keys = [...CORE, ...bindings.map((b: any) => b.key)];
  for (const key of keys) {
    let out: any;
    try {
      out = await handleReturnPolicy({retailer: key});
    } catch (e: any) {
      console.log(`${key.padEnd(12)} THREW ${e?.code ?? e?.message ?? e}`);
      continue;
    }
    const line = `${key.padEnd(12)} days=${String(out.return_window_days).padEnd(5)} verified=${String(out.verified).padEnd(5)} reason=${out.reason_code ?? '-'}`;
    console.log(`${line}\n             ${String(out.answer).slice(0, 150)}`);
  }
})();
