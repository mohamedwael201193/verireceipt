// Executes the handler itself, with fetch stubbed, and prints the answer text. Claims about what a branch
// does have to come from a run, not from the diff.
import {readFileSync} from 'node:fs';
import {handleReturnPolicy} from '../src/handlers/returnPolicy';

const target = readFileSync('tests/fixtures/return-policy/target.html', 'utf8');
const walmart = readFileSync('tests/fixtures/return-policy/walmart.html', 'utf8');

function stub(body: string | null, status = 200) {
  (globalThis as any).fetch = async () => {
    if (body === null) throw new Error('injected network failure');
    return new Response(body, {status});
  };
}

async function run(label: string, retailer: string, body: string | null, status = 200) {
  stub(body, status);
  const out: any = await handleReturnPolicy({retailer});
  console.log(`\n== ${label} (${retailer})`);
  console.log('   answer      :', out.answer);
  console.log('   days        :', out.return_window_days, '| verified:', out.verified, '| reason:', out.reason_code ?? '-', '| status:', out.data_status ?? '-');
}

(async () => {
  // the four dark bindings: a stubbed pinned body must not reach a window
  await run('dark, old pinned body served', 'Walmart US', walmart);
  await run('dark, old pinned body served', 'Best Buy', '<html>stub</html>');
  await run('dark, old pinned body served', "Macy's", '<html>stub</html>');
  await run('dark, old pinned body served', 'L.L.Bean', '<html>stub</html>');
  await run('dark, carve-out question', 'What is Walmart return policy for electronics?', walmart);
  // the eleven active bindings
  await run('active, confirmed page', 'Target US', target);
  await run('active, carve-out from the confirmed page', 'What is Target return policy for electronics?', target);
  await run('active, page changed', 'Target US', target.replace('90 days for most items', '60 days for most items'));
  await run('active, network failure', 'Target US', null);
})();
