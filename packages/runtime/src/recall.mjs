// Local preview only. The trusted host supplies already authorized readers,
// token accounting for its model, and a view that replaces (never appends) results.
const terms = text => new Set(text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu));
const present = value => typeof value === 'string' && value.trim().length > 0;

export function recallPreview({realmId,logicalProjectId,readers,countTokens,render,signal,expandLocalQuery}) {
  if (![realmId,logicalProjectId].every(present)) throw new TypeError('Missing project scope');
  if (!(signal instanceof AbortSignal)) throw new TypeError('Missing revocation signal');
  let generation=0, locked=false;
  const hidden=new Set();
  let pending;
  function clear() {
    generation++;
    pending?.abort();
    pending=undefined;
    render([]);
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
  async function search({query,budget,automatic=false,selected=[],relatedTasks=[],approvedLocalQuery}) {
    clear();
    const ticket=generation;
    if (typeof automatic!=='boolean' || !Array.isArray(selected) || !Array.isArray(relatedTasks)) return;
    if (locked || !present(query) || query.length>1024 || !Number.isSafeInteger(budget)
      || budget<=0 || (!automatic && !selected.length)) return;
    const wanted=terms(query);
    const extra=automatic && approvedLocalQuery===query && typeof expandLocalQuery==='function'
      ? await expand(query) : [];
    if (locked || generation!==ticket) return;
    const related=new Set(relatedTasks);
    const manual=new Set(selected);
    const results=[];
    let used=0;
    const seen=new Set(hidden);
    for (const source of ['conversation','summary','vault']) {
      if (locked || generation!==ticket) return;
      const read=readers[source];
      if (!read) continue;
      const rows=await read({realmId,logicalProjectId,query,limit:256});
      if (locked || generation!==ticket) return;
      if (!Array.isArray(rows) || rows.length>256) throw new Error('Reader exceeded recall bounds');
      const candidates=[];
      for (const row of rows) {
        if (row.realmId!==realmId || row.logicalProjectId!==logicalProjectId ||
          ![row.taskId,row.eventId,row.text].every(present) || row.text.length>4096 ||
          seen.has(row.eventId) || (!automatic && !manual.has(row.eventId))) continue;
        const words=terms(row.text);
        const matches=[...wanted].filter(word=>words.has(word));
        const expanded=extra.filter(word=>!wanted.has(word) && words.has(word));
        const linked=related.has(row.taskId);
        if (!linked && !matches.length && !expanded.length && !manual.has(row.eventId)) continue;
        const verified=row.verification==='pass';
        const similarity=matches.length/Math.max(1,wanted.size+words.size-matches.length);
        const score=Number(linked)*2+similarity+Number(verified)*0.1;
        const item={source,eventId:row.eventId,taskId:row.taskId,text:row.text,
          reason:{matches,linked,verified,...(expanded.length?{expanded}:{})}};
        candidates.push({item,score});
      }
      for (const {item} of candidates.sort((a,b)=>b.score-a.score)) {
        if (seen.has(item.eventId)) continue;
        const cost=countTokens(JSON.stringify([...results,item]));
        if (!Number.isSafeInteger(cost) || cost<1) throw new Error('Invalid token count');
        if (cost>budget) continue;
        used=cost;
        results.push(item);
        seen.add(item.eventId);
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
