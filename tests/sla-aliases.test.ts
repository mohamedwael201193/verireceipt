import {expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {resolveSlaHost,STATUSPAGES} from '../src/handlers/slaCompliance';
import {sanitizeAnswerClass} from '../src/core/answerClass';
it.each([['GitHub','www.githubstatus.com'],['Git Hub','www.githubstatus.com'],['vercel.com','www.vercel-status.com'],['OpenAI API','status.openai.com'],['Cloudflare Inc','www.cloudflarestatus.com'],['Sentry.io','status.sentry.io'],['  VER CEL service  ','www.vercel-status.com']])('exact normalized binding %s', (name,host)=>{expect(resolveSlaHost(name)).toBe(host);});
it.each(['githubish','vercel.com.attacker','github-api','github/status','x github','status github','open ai labs','cloudflareish Inc','constructor','toString','__proto__','AWS','Google Cloud','Slack','Stripe','Heroku','zoom','datadog','pagerduty','linear','notion','supabase','anthropic','twitch','sendgrid','gitlab','slack','okta','intercom','docker','plaid','hashicorp','medium'])('near miss/unbound refuses %s',name=>{expect(resolveSlaHost(name)).toBeNull();});
it('every bound name and exact hostname maps to itself',()=>{for(const[name,host]of Object.entries(STATUSPAGES)){expect(resolveSlaHost(name)).toBe(host);expect(resolveSlaHost(host)).toBe(host);}expect(Object.keys(STATUSPAGES)).toHaveLength(39);});

it('thirty-two derived summary captures identify each newly bound host',()=>{for(const name of ['vercel','netlify','discord','dropbox','npm','figma','coinbase','shopify','sentry','mongodb','circleci','snowflake','hubspot','asana','box','newrelic','bitbucket','trello','airtable','canva','segment','contentful','render','cloudinary','squarespace','quickbooks','gusto','wix','godaddy','linode','vimeo','mapbox']){const host=STATUSPAGES[name];const d=JSON.parse(readFileSync(join(__dirname,'fixtures/sla-bindings',host+'.json'),'utf8'));expect(new URL(d.page.url).hostname).toBe(host);expect(Array.isArray(d.components)).toBe(true);}});

it('every bound alias is a member of the closed alias_name log vocabulary, so no label is silently dropped',()=>{for(const name of Object.keys(STATUSPAGES))expect(sanitizeAnswerClass('SLA_COMPLIANCE_GENERAL',{alias_name:name})).toEqual({alias_name:name});expect(sanitizeAnswerClass('SLA_COMPLIANCE_GENERAL',{alias_name:'zoom'})).toBeUndefined();});

it.each(['box office api','render pipeline','render farm service','segment io','box office','gusto of wind','asana pose','discord server','snowflake schema','wix sites','canva design'])('ordinary-word alias prefix does not bind a vendor: %s',s=>{expect(resolveSlaHost(s)).toBeNull();});
it.each([['box','status.box.com'],['the render service','status.render.com'],["box's 'sign' component",'status.box.com'],['github actions','www.githubstatus.com']])('exact, wrapper, possessive and safe-alias prefix still bind: %s',(s,h)=>{expect(resolveSlaHost(s)).toBe(h);});
