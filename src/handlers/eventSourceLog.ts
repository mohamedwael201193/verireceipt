/**
 * WHAT WAS ASKED, NOT WHAT WAS HOPED (2026-12-19). The event resolver used to report three named sources missed when
 * one venue had been asked: namedEvent() and wikidataTitle() refuse an ask's SHAPE before any read, and the caller
 * could not tell a shape refusal from a searched-and-not-found because both surfaced as EVENT_NOT_FOUND. The log
 * records a name at the moment a read is issued and a refusal at the moment a source declines to be asked, so the
 * list the answer and the answer_class report is produced by the same code that makes the calls and cannot drift
 * from them.
 */
export type EventSourceLog={issued:string[];refused:string[]};
export function eventSourceLog():EventSourceLog{return {issued:[],refused:[]};}
export function noteIssued(log:EventSourceLog|undefined,name:string):void{if(log&&!log.issued.includes(name))log.issued.push(name);}
export function noteRefused(log:EventSourceLog|undefined,name:string):void{if(log&&!log.refused.includes(name))log.refused.push(name);}
