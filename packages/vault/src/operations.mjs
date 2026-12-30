// Trusted host only. One short-lived monitor per project and account session.
// No event bodies, paths, prompt contents, credentials or network transport.
export const cancelledApproval=Symbol('cancelled approval');
export class MissingBackupObject extends Error {
  constructor() { super('Vault sync rejected: missing backup object'); }
}
const monitors=new WeakMap();

export function vaultOperations({space,realmId,logicalProjectId}) {
  if (![space,realmId,logicalProjectId].every(x=>typeof x==='string' && x.trim()))
    throw Error('Invalid monitoring scope');
  const approvals={approved:0,cancelled:0,denied:0,unavailable:0};
  const latest=new Map();
  let searchMs=null,missingRestores=0;
  function snapshot() {
    const last=name=>latest.get(name)?.result??null;
    return Object.freeze({approvals:Object.freeze({...approvals}),searchMs,missingRestores,upload:last('upload'),
      recovery:last('recovery')});
  }
  const handle=Object.freeze({snapshot});
  monitors.set(handle,{space,realmId,logicalProjectId,snapshot,
    decision(value) {
      if (value===true) approvals.approved++;
      else if (value===cancelledApproval) approvals.cancelled++;
      else if (value===false) approvals.denied++;
      else approvals.unavailable++;
    },
    searched(start) { searchMs=Math.ceil(performance.now()-start); },
    start(name) {
      const started=performance.now();
      const attempt={result:Object.freeze({status:'pending',durationMs:null})};
      latest.set(name,attempt);
      return (status,queueMs=null)=>{
        if (name==='recovery' && status==='missing') missingRestores++;
        attempt.result=Object.freeze({status,durationMs:Math.ceil(performance.now()-started),
          ...(name==='upload'?{queueMs}:{})});
      };
    }
  });
  return handle;
}

export function bindOperations(handle,{space,realmId,logicalProjectId}) {
  if (handle===undefined) return;
  const entry=monitors.get(handle);
  if (!entry || entry.space!==space || entry.realmId!==realmId || entry.logicalProjectId!==logicalProjectId)
    throw Error('Monitoring scope mismatch');
  return entry;
}
