// The rule this file pins: our miner.yaml declares, for every intent whose official response format we hold, exactly
// the official fields - never a field beyond the captured contract. Checked empirically before the weather-history
// change (9 captured formats: 8 in intent14-response-formats.json plus the weather capture) and there was no intent
// where we already carried an extra, so a new field cannot be declared here either. A value this handler wants to add
// rides in the response envelope instead, where the caller reads it without the yaml claiming it.
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {expect,it} from 'vitest';
import {load} from 'js-yaml';

const yaml=load(readFileSync(resolve('miner.yaml'),'utf8')) as any;
const captured=JSON.parse(readFileSync(resolve('tests/fixtures/intent14-response-formats.json'),'utf8')).intents as any;
const weatherContract=JSON.parse(readFileSync(resolve('tests/fixtures/weather-history/official-format.json'),'utf8'));

const official:Record<string,string[]>={};
for(const [intent,spec] of Object.entries<any>(captured)) official[intent]=spec.response.fields.map((f:any)=>f.name);
official['WEATHER_FORECAST_VERIFY_GENERAL']=weatherContract.response.fields.map((f:any)=>f.name);

it('holds an official capture for every intent it checks',()=>{
 expect(Object.keys(official)).toHaveLength(9);
});

it.each(Object.keys(official))('%s declares exactly the official fields, with no field of our own',intent=>{
 const output=yaml.intent_mapping[intent].output as Record<string,unknown>;
 expect(Object.keys(output).sort()).toEqual([...official[intent]].sort());
});
