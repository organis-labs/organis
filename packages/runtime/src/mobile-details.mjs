import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {RuntimeError} from './contracts.mjs';
import {uuid} from './mobile-packet.mjs';

const execute=promisify(execFile);
const check=value=>{
  if (!value) throw new RuntimeError('SCOPE_DENIED','Task details unavailable.');
};
const safe=value=>typeof value==='string' && value===value.trim() && value.length>0 &&
  value.isWellFormed() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
const commit=value=>typeof value==='string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);

// This allowlist is provided by the host for a particular completed run.
// A controller must not populate it from the message, model or mobile request.
export function selection(input) {
  check(input && Array.isArray(input.children) && input.children.length<=32);
  const children=Array.from(input.children,child=>{
    check(safe(child.title) && Buffer.byteLength(child.title)<=256);
    return {taskId:uuid(child.taskId),title:child.title};
  });
  check(new Set(children.map(child=>child.taskId)).size===children.length);
  if (!input.range) return {children,range:null};
  const {base,head,paths}=input.range;
  check(commit(base) && commit(head) && base.length===head.length && base!==head &&
    Array.isArray(paths) && paths.length<=100);
  const approved=Array.from(paths,path=>{
    check(safe(path) && Buffer.byteLength(path)<=512 && !/[:\\]/.test(path) &&
      path.split('/').every(part=>safe(part) && !['.','..','.git'].includes(part.toLowerCase())));
    return path;
  });
  check(new Set(approved).size===approved.length);
  return {children,range:{base,head,paths:approved}};
}

async function changes(cwd,{base,head,paths}) {
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k)));
  const git=async (...args)=>{
    const {stdout}=await execute('git',['--no-optional-locks','--no-replace-objects','-c','core.fsmonitor=false',...args],
      {cwd,env:{...env,GIT_TERMINAL_PROMPT:'0',GIT_NO_LAZY_FETCH:'1',GIT_CONFIG_NOSYSTEM:'1',
        GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null'},
      timeout:10000,maxBuffer:1024*1024,encoding:'buffer',windowsHide:true});
    return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(stdout);
  };
  for (const oid of [base,head]) check((await git('cat-file','-t',oid)).trim()==='commit');
  const parts=(await git('diff-tree','--no-commit-id','--no-renames','--no-ext-diff','--no-textconv',
    '--ignore-submodules=none','--name-status','-r','-z',base,head,'--')).split('\0');
  check(parts.pop()==='' && parts.length%2===0);
  const approved=new Set(paths), files=[];
  for(let i=0;i<parts.length;i+=2) {
    if (!approved.has(parts[i+1])) continue;
    check(['A','D','M','T'].includes(parts[i]));
    files.push({path:parts[i+1],kind:parts[i]});
  }
  return {base,head,files};
}

export async function reviewedDetails(registry,scope,target,review) {
  const {projectId,taskId,checkoutId}=target;
  try {
    const {workspace,fileId}=await registry.codexTarget(projectId);
    const initial=await registry.executionBinding(projectId,taskId,fileId);
    check(initial.realmId===scope.realmId && initial.logicalProjectId===scope.logicalProjectId &&
      initial.hostId===scope.ownerHostId && initial.checkoutId===checkoutId);
    const range=review.range?await changes(workspace,review.range):null;
    const {binding,tasks,edges}=await registry.projectTasks(projectId);
    check(binding.realmId===scope.realmId && binding.logicalProjectId===scope.logicalProjectId &&
      binding.registrationId===projectId && binding.checkoutId===checkoutId && binding.hostId===scope.ownerHostId &&
      registry.directoryIdentity(checkoutId,binding.hostId)===fileId && tasks.some(task=>task.taskId===taskId));
    const direct=new Set(edges.filter(edge=>edge.kind==='parent' && edge.from===taskId).map(edge=>edge.to));
    for(const child of review.children) check(direct.has(child.taskId) &&
      tasks.some(task=>task.taskId===child.taskId && task.title===child.title));
    return {children:review.children,range};
  } catch { check(false); }
}
