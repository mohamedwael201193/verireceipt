import {describe,it,expect} from 'vitest';
import {resolveSlaHost,parseSlaService,STATUSPAGES} from '../src/handlers/slaCompliance';
describe('URL-form service resolves only to a verified bound host',()=>{
 it.each([
  ['https://github.com','www.githubstatus.com'],['https://www.cloudflare.com','www.cloudflarestatus.com'],['https://status.github.com','www.githubstatus.com'],
  ['https://www.githubstatus.com','www.githubstatus.com'],['http://github.com/','www.githubstatus.com'],['https://github.com.','www.githubstatus.com'],['HTTPS://WWW.OPENAI.COM','status.openai.com'],['https://api.twilio.com','status.twilio.com'],['https://hubspot.com','status.hubspot.com'],
 ])('%s',(u,h)=>{expect(resolveSlaHost(u)).toBe(h);expect(parseSlaService(u).component).toBeNull();});
 it.each(['https://www.google.com','https://google.com','https://github.com.evil.example','https://evil.example/github.com','https://github.com/foo','https://github.com?x=1','https://github.com#a','https://user:pw@github.com','https://github.com:8443','ftp://github.com','http://localhost','https://github.org','https://sub.github.com','https://notgithub.com','https://'])('refused, no guessed destination: %s',u=>{expect(resolveSlaHost(u)).toBeNull();});
 it('bound host is always a STATUSPAGES value',()=>{for(const n of Object.keys(STATUSPAGES))expect(Object.values(STATUSPAGES)).toContain(resolveSlaHost(`https://www.${n}.com`));});
});
