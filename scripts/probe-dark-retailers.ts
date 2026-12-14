// Bounded probe of alternative OFFICIAL surfaces for the four dark return-policy bindings, using the handler's
// own user-agent and no workarounds. The question is only: does the retailer serve the policy to us on a surface
// other than the one we pinned? Every surface that withholds is recorded as withholding.
import {execFileSync} from 'node:child_process';

const UA = 'VeriReceipt/2.0 public-source observer';
const SURFACES: Record<string, string[]> = {
  walmart: [
    'https://corporate.walmart.com/policies',
    'https://www.walmart.com/help/article/walmart-return-policy/',
    'https://corporate.walmart.com/purpose/return-policy',
    'https://www.walmart.com/cp/returns/1231920',
  ],
  'best buy': [
    'https://www.bestbuy.com/site/help-topics/return-exchange-policy/pcmcat260800050014.c?id=pcmcat260800050014',
    'https://www.bestbuy.com/site/help-topics/returns-and-exchanges/pcmcat260800050014.c',
  ],
  "macy's": [
    'https://www.macys.com/customer-service/articles/what-is-macys-return-policy',
    'https://customerservice.macys.com/',
    'https://www.macys.com/p/return-policy/',
  ],
  llbean: [
    'https://www.llbean.com/llb/shop/510624?page=returns-and-exchanges',
    'https://www.llbean.com/llb/shop/510622?page=return-policy',
  ],
};

const MARKERS = ['return', 'refund', 'day'];

for (const [retailer, urls] of Object.entries(SURFACES)) {
  console.log(`\n=== ${retailer}`);
  for (const url of urls) {
    let out = '';
    try {
      out = execFileSync('curl', ['-sL', '-m', '20', '-A', UA, '-H', 'accept: text/html', '--max-filesize', '4000000',
        '-o', '/tmp/probe.html', '-w', '%{http_code} %{size_download}', url], {encoding: 'utf8'});
    } catch (e: any) {
      out = `curl failed: ${e.status ?? e.message}`;
    }
    let hits = 0, daySentence = '';
    try {
      const html = require('node:fs').readFileSync('/tmp/probe.html', 'utf8') as string;
      const text = html.replace(/<(script|style)\b[^>]*>[^]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
      hits = MARKERS.filter(m => new RegExp(m, 'i').test(text)).length;
      const m = text.match(/[^.]{0,80}\b\d{1,3}\s+days?\b[^.]{0,80}/i);
      daySentence = m ? m[0].trim().slice(0, 110) : '';
    } catch {}
    console.log(`  ${out.padEnd(22)} markers=${hits}  ${url}`);
    if (daySentence) console.log(`      ${daySentence}`);
  }
}
