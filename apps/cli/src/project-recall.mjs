import {RuntimeError} from '../../../packages/runtime/src/contracts.mjs';
import {recallPreview,validRecallPage,validRecallTerms} from '../../../packages/runtime/src/recall.mjs';

const invalid=()=>new RuntimeError('INVALID_ARGUMENT','Check the recall query, byte budget and evidence selection.');
const identifiers=values=>Array.isArray(values) && values.length<=256 &&
  values.every(id=>typeof id==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id));

// A one-shot, opt-in local preview. This command never acquires provider keys
// or passes recalled text to an agent. Compact JSON bytes are the budget unit.
export async function recallProject(registry,id,taskId,input) {
  if (!input || typeof input!=='object' || Array.isArray(input) ||
      Object.keys(input).some(k=>!['query','byteBudget','automatic','selected','dismissed','matchAll','alternatives','latestFailure','candidatePage'].includes(k))) throw invalid();
  const {query,byteBudget,automatic=false,selected=[],dismissed=[],matchAll=false,alternatives=[],latestFailure=false,candidatePage}=input;
  if (typeof query!=='string' || !query.trim() || query.length>1024 || !query.isWellFormed() ||
      !Number.isSafeInteger(byteBudget) || byteBudget<2 || byteBudget>65536 ||
      typeof automatic!=='boolean' || typeof latestFailure!=='boolean' || (latestFailure && !automatic) || !identifiers(selected) || !identifiers(dismissed) ||
      !validRecallPage(automatic,candidatePage) || !validRecallTerms(automatic,matchAll,alternatives) || (automatic && selected.length)) throw invalid();
  if (!automatic && !selected.length) return [];
  const groups=[...alternatives], hidden=[...dismissed];
  const {binding,candidates,relatedTasks}=await registry.projectTasks(id,'recall',[taskId,selected,query,hidden,latestFailure,...(candidatePage===undefined?[]:[candidatePage])]);
  const controller=new AbortController();
  let result=[];
  const api=recallPreview({...binding,signal:controller.signal,readers:{summary:()=>candidates},
    countTokens:Buffer.byteLength,render:items=>{result=items;}});
  try {
    for (const eventId of hidden) api.dismiss(eventId);
    await api.search({query,budget:byteBudget,automatic,selected,relatedTasks,matchAll,alternatives:groups});
    registry.directoryIdentity(binding.checkoutId,binding.hostId);
    return result;
  } finally { controller.abort(); }
}
