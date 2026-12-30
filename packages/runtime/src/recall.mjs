// Local preview only. The trusted host supplies already authorized readers,
// token accounting for its model, and a view that replaces (never appends) results.
const terms = text => new Set(text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu));
export {terms as recallTerms};
const present = value => typeof value === 'string' && value.trim().length > 0;

export function validRecallPage(automatic,page) {
  return page===undefined || (automatic===true && Number.isSafeInteger(page) && page>=1 && page<=16);
}

// Alternatives are explicit, local-only word groups. Never send them to
// a reader or query expansion adapter, or match a partial alternative.
export function validRecallTerms(automatic,matchAll,alternatives) {
  return typeof matchAll==='boolean' && Array.isArray(alternatives) && alternatives.length<=4 &&
    (automatic===true || (!matchAll && !alternatives.length)) &&
    Array.from(alternatives).every(text=>present(text) && text.length<=128 &&
      text.isWellFormed() && terms(text).size>0 && terms(text).size<=16);
}

export function recallPreview({realmId,logicalProjectId,readers,countTokens,render,signal,expandLocalQuery}) {
  if (![realmId,logicalProjectId].every(present)) throw new TypeError('Missing project scope');
  if (!(signal instanceof AbortSignal)) throw new TypeError('Missing revocation signal');
  let generation=0, locked=false;
  const hidden=new Set();
  let pending;
  function invalidate() {
    const ticket=++generation;
    const previous=pending;
    pending=undefined;
    previous?.abort();
    if (ticket===generation) render([]);
    return ticket;
  }
  function clear() {
    invalidate();
  }
  function lock() {
    if (locked) return;
    signal.removeEventListener('abort',lock);
    locked=true;
    hidden.clear();
    clear();
  }
  function dismiss(eventId) {
    if (!locked) hidden.add(eventId);
    clear();
  }
  // Only the exact query can leave the keyword matcher. The host supplies
  // an offline adapter. No evidence, task IDs or project metadata are passed.
  async function expand(query) {
    const controller=new AbortController();
    pending=controller;
    const stop=new Promise(resolve=>controller.signal.addEventListener('abort',()=>resolve([]),{once:true}));
    const timer=setTimeout(()=>controller.abort(),250);
    try {
      const words=await Promise.race([stop,expandLocalQuery(query,controller.signal)]);
      if (!Array.isArray(words) || words.length>8 ||
          !Array.from(words).every(x=>present(x) && x.length<=64 && x.isWellFormed())) return [];
      return [...terms(words.join(' '))].slice(0,16);
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
      if (pending===controller) pending=undefined;
    }
  }
  async function search({query,budget,automatic=false,selected=[],relatedTasks=[],approvedLocalQuery,matchAll=false,alternatives=[],followTask=false}) {
    const ticket=invalidate();
    if (ticket!==generation) return;
    if (typeof automatic!=='boolean' || !Array.isArray(selected) || !Array.isArray(relatedTasks)) return;
    if (locked || !present(query) || query.length>1024 || !Number.isSafeInteger(budget)
      || budget<=0 || (!automatic && !selected.length)) return;
    if (!validRecallTerms(automatic,matchAll,alternatives)) return;
    if (typeof followTask!=='boolean' || (followTask && (!automatic || !matchAll || selected.length))) return;
    const context=new Map();
    const groups=alternatives.map(text=>[...terms(text)]);
    const wanted=terms(query);
    const extra=automatic && !matchAll && approvedLocalQuery===query && typeof expandLocalQuery==='function'
      ? await expand(query) : [];
    if (locked || generation!==ticket) return;
    const related=new Set(relatedTasks);
    const manual=new Set(selected);
    const results=[];
    let used=0;
    const seen=new Set(hidden);
    for (const source of ['conversation','summary','vault']) {
      if (locked || generation!==ticket) return;
      if (!automatic && [...manual].every(id=>seen.has(id))) break;
      const read=readers[source];
      if (!read) continue;
      // Stop waiting even when the adapter ignores cancellation. Keep a
      // handler on the old promise so a late rejection cannot surface.
      const controller=new AbortController();
      pending=controller;
      const stop=Promise.withResolvers();
      const cancel=()=>stop.resolve([]);
      controller.signal.addEventListener('abort',cancel,{once:true});
      let rows;
      try {
        rows=await Promise.race([stop.promise,
          read({realmId,logicalProjectId,query,limit:256,signal:controller.signal})]);
      } catch (error) {
        if (locked || generation!==ticket) return;
        throw error;
      } finally {
        controller.signal.removeEventListener('abort',cancel);
        if (pending===controller) pending=undefined;
      }
      if (locked || generation!==ticket) return;
      if (!Array.isArray(rows) || rows.length>256) throw new Error('Reader exceeded recall bounds');
      const candidates=[];
      for (const row of rows) {
        if (row.realmId!==realmId || row.logicalProjectId!==logicalProjectId ||
          ![row.taskId,row.eventId,row.text].every(present) || row.text.length>4096 ||
          seen.has(row.eventId) || (!automatic && !manual.has(row.eventId))) continue;
        const words=terms(row.text);
        // An authorized journal reader can report primary query terms found
        // outside the visible excerpt. Never feed them to expansion or aliases.
        const omittedFields=source==='summary' && Array.isArray(row.omittedFields)
          ? ['goal','decision','rationale'].filter(field=>row.omittedFields.includes(field)) : [];
        const omitted=source==='summary' && (row.omittedUnresolved>0 || omittedFields.length>0) &&
          Array.isArray(row.omittedMatches) && row.omittedMatches.length<=wanted.size
          ? new Set(row.omittedMatches) : new Set();
        const matches=[...wanted].filter(word=>words.has(word) || omitted.has(word));
        const hiddenHits=matches.filter(word=>!words.has(word)).length;
        const expanded=extra.filter(word=>!wanted.has(word) && words.has(word));
        const linked=related.has(row.taskId);
        const direct=matches.length>0 && (!matchAll || matches.length===wanted.size);
        const alternative=direct ? undefined : groups.find(group=>group.every(word=>words.has(word)));
        // Only earlier, actually displayed full matches may contribute.
        // Compare visible terms locally. Never ask a reader for additional data.
        let contextEvent;
        if (followTask && !direct && !linked && !alternative && matches.length>hiddenHits &&
            row.superseded!==true && context.has(row.taskId)) {
          const prior=context.get(row.taskId);
          for (const word of words) if (prior.has(word)) {
            contextEvent=prior.get(word);
            break;
          }
        }
        if (!contextEvent && !linked && !direct && !alternative && !expanded.length && !manual.has(row.eventId)) continue;
        const superseded=source==='summary' && row.superseded===true;
        const verified=!superseded && row.verification==='pass';
        const similarity=alternative ? alternative.length/words.size :
          matches.length/Math.max(1,wanted.size+words.size+hiddenHits-matches.length);
        const score=Number(linked)*2+similarity+Number(verified)*0.1;
        const item={source,eventId:row.eventId,taskId:row.taskId,text:row.text,
          reason:{matches,linked,verified,...(alternative?{alternative}:{}),...(expanded.length?{expanded}:{})}};
        if (source==='summary' && row.latestFailure===true && row.verification==='fail')
          item.reason.latestFailure=true;
        if (contextEvent) item.reason.contextEvent=contextEvent;
        if (superseded) {
          item.reason.superseded=true;
          if (['pass','fail','not-run'].includes(row.verification)) item.reason.previousVerification=row.verification;
        }
        if (omittedFields.length) item.reason.omittedFields=omittedFields;
        if (hiddenHits) item.reason.matchedOmitted=true;
        if (source==='summary' && Number.isSafeInteger(row.unresolvedCount) && row.unresolvedCount>0 &&
            Number.isSafeInteger(row.omittedUnresolved) && row.omittedUnresolved>=0 &&
            row.omittedUnresolved<=row.unresolvedCount) {
          item.reason.unresolvedCount=row.unresolvedCount;
          item.reason.omittedUnresolved=row.omittedUnresolved;
        }
        const anchor=followTask && direct && !hiddenHits && !superseded ? words : null;
        candidates.push({item,score:contextEvent ? -1 : score,anchor});
      }
      for (const {item,anchor} of candidates.sort((a,b)=>b.score-a.score)) {
        if (locked || generation!==ticket) return;
        if (seen.has(item.eventId)) continue;
        const cost=countTokens(JSON.stringify([...results,item]));
        if (!Number.isSafeInteger(cost) || cost<1) throw new Error('Invalid token count');
        if (cost>budget) continue;
        used=cost;
        results.push(item);
        seen.add(item.eventId);
        if (anchor) {
          const prior=context.get(item.taskId) ?? new Map();
          for (const word of anchor) {
            if (!wanted.has(word) && /\p{L}/u.test(word) && Array.from(word).length>=3 && !prior.has(word))
              prior.set(word,item.eventId);
          }
          context.set(item.taskId,prior);
        }
        if (cost===budget) break;
      }
      if (used===budget) break;
    }
    if (!locked && generation===ticket) render(results);
  }
  if (signal.aborted) lock();
  else signal.addEventListener('abort',lock,{once:true});
  return Object.freeze({search,clear,dismiss,lock});
}
