import {normalizeAcademicQuery} from './academicSourceCache';
/**
 * A question's scaffolding is not a search term. "Find recent peer-reviewed
 * papers on CRISPR gene editing" asks the index for CRISPR gene editing: the
 * recency is a filter and "find ... papers on" is the question, not the topic.
 * Left in the search string, the scaffolding narrows the index to the papers
 * that happen to mention those words, and the topic falls out of the result.
 */
const ACADEMIC_MODIFIERS='(?:(?:recent|latest|newest|new|current|top|best|leading|most[\\s-]cited|highly[\\s-]cited|peer[\\s-]reviewed|scholarly|academic|influential|important|one|two|three|four|five|six|seven|eight|nine|ten|\\d{1,2})\\s+)*';
const ACADEMIC_NOUN='(?:papers|paper|research|studies|study|articles|article|works|literature|publications)';
const ACADEMIC_PREP='(?:\\s+(?:on|about|for|regarding|covering|related\\s+to)(?:\\s+(?:the|a|an))?)?';
const ACADEMIC_QUESTION_PREFIX=new RegExp('^(?:(?:what|which)\\s+(?:are|is)\\s+(?:the\\s+)?'+ACADEMIC_MODIFIERS+ACADEMIC_NOUN+ACADEMIC_PREP+'|(?:(?:can|could|would)\\s+you\\s+)?(?:find|show|list|search|look\\s+up|get|give)\\s+(?:me\\s+)?(?:(?:for|about)\\s+)?(?:(?:the|some|any|all)\\s+)?'+ACADEMIC_MODIFIERS+'(?:'+ACADEMIC_NOUN+ACADEMIC_PREP+')?)\\s+','i');
export function academicSearchTerms(q:string):string {
 const stripped=q.trim().replace(ACADEMIC_QUESTION_PREFIX,'').replace(/[\s,;:.?!]+$/,'').trim();
 return normalizeAcademicQuery(stripped||q);
}
