import {fixtureMemoryRows} from './worker-observation.mjs';
import {promisify} from 'node:util';
import {execFile,spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {pidAlive} from './process-tree.mjs';

// One trusted, fixed two-process tree per supervisor. Caller supplies no
// executable, environment, shell command, PID or exit assertion. A recreated
// supervisor cannot attest to a process launched by the previous instance.
export function fixtureSupervisor({memory}={}) {
  if (memory!==undefined) {
    const {budget,lease,now=Date.now,intervalMs=1000}=memory;
    if (typeof budget?.observeTree!=='function' || typeof lease!=='string' || !lease ||
        typeof now!=='function' || !Number.isSafeInteger(intervalMs) || intervalMs<250 || intervalMs>60000)
      throw Error('Invalid fixture observer');
    return treeSupervisor(false,{budget,lease,now,intervalMs});
  }
  return treeSupervisor(false);
}
export function transferFixtureSupervisor() { return treeSupervisor(true); }

function treeSupervisor(transfer,memory) {
  let owned;
  function launch(request,attempt,grant) {
    const approved=transfer ? grant?.route==='new-session' && grant.attempt===attempt &&
      ['codex','claude'].includes(grant.provider) && /^[a-f0-9]{64}$/.test(request.artifact) :
      request.artifact==='fixture-tree';
    if (owned || !approved || request.args.length ||
        !request.hash || !attempt) throw Error('Expected one approved fixture attempt');
    const env={ORGANIS_FIXTURE:'1'};
    if (process.platform==='win32') env.SystemRoot=process.env.SystemRoot ?? process.env.SYSTEMROOT;
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE='1';
    const ready=Promise.withResolvers(), closed=Promise.withResolvers();
    const record={attempt,hash:request.hash,descendant:null,reaped:false,exited:false,closed:false,invalid:false};
    owned=record;
    const child=spawn(process.execPath,[
      fileURLToPath(new URL('./fixture-process.mjs',import.meta.url)),
      '--role','child','--mode','wait','--report','exit'
    ],{shell:false,windowsHide:true,stdio:['ignore','ignore','ignore','ipc'],env});
    const monitor=memory && monitorMemory(memory,child,record,request.target,ready.promise);
    record.command=request.command;
    record.stop=()=>{
      monitor?.stop();
      if (child.connected && !record.exited) child.send({type:'cancel'},()=>{});
    };
    child.on('error',()=>{ record.invalid=true; ready.resolve(false); });
    child.on('message',message=>{
      if (message?.type==='descendant_closed') {
        if (!record.descendant || message.pid!==child.pid || message.grandchildPid!==record.descendant ||
            record.reaped) record.invalid=true;
        else record.reaped=true;
        return;
      }
      if (message?.type!=='ready') return;
      const pid=message.grandchildPid;
      if (record.descendant || message.pid!==child.pid || !Number.isSafeInteger(pid) ||
          pid<=0 || pid===child.pid || pid===process.pid) record.invalid=true;
      else record.descendant=pid;
      ready.resolve(!record.invalid);
    });
    child.once('exit',()=>{ record.exited=true; monitor?.stop(); });
    child.once('close',()=>{
      record.closed=true;
      monitor?.stop();
      ready.resolve(false);
      closed.resolve();
    });
    function cancel(claims,input) {
      if (input.command!==request.command) throw Error('Wrong fixture command');
      const result=claims.cancel(input);
      if (result.attempt!==attempt || result.state!=='cancelling') throw Error('Wrong fixture attempt');
      record.stop();
      return result;
    }
    return Object.freeze({ready:ready.promise,closed:closed.promise,...(monitor?{memory:monitor.view}:{}),...(transfer?{}:{cancel})});
  }
  function verifyExit(request,attempt) {
    return Boolean(owned && !owned.invalid && owned.attempt===attempt && owned.hash===request.hash &&
      owned.exited && owned.closed && owned.reaped && owned.descendant && !pidAlive(owned.descendant));
  }
  function requestStop(command,attempt,hash) {
    if (!owned || owned.command!==command || owned.attempt!==attempt ||
        ((!transfer || hash!==undefined) && hash!==owned.hash)) return false;
    owned.stop();
    return true;
  }
  return Object.freeze({launch,verifyExit,requestStop});
}

const execute=promisify(execFile);
async function readTree(parent,child,signal) {
  if (![parent,child].every(pid=>Number.isSafeInteger(pid) && pid>0)) throw Error();
  const options={signal,timeout:3000,maxBuffer:1024,shell:false,windowsHide:true};
  let result;
  if (process.platform==='win32') {
    const root='C:\\Windows', system=root+'\\System32', home=system+'\\WindowsPowerShell\\v1.0';
    if (process.env.SystemRoot?.toLowerCase()!==root.toLowerCase()) throw Error();
    const command=[
      "$ErrorActionPreference='Stop'",
      "$PSModuleAutoLoadingPreference='None'",
      'Import-Module "$PSHOME\\Modules\\CimCmdlets\\CimCmdlets.psd1"',
      '$rows=Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,WorkingSetSize -Filter "ProcessId='+
        parent+' OR ProcessId='+child+'"',
      'foreach ($row in $rows) { [Console]::WriteLine("{0} {1} {2}",$row.ProcessId,$row.ParentProcessId,$row.WorkingSetSize) }'
    ].join(';');
    result=await execute(home+'\\powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-Command',command],
      {...options,cwd:system,env:{SystemRoot:root,WINDIR:root,PATH:system,PSModulePath:home+'\\Modules'}});
  } else {
    if (!['darwin','linux'].includes(process.platform)) throw Error();
    result=await execute('/bin/ps',['-p',parent+','+child,'-o','pid=,ppid=,rss='],
      {...options,cwd:'/',env:{LC_ALL:'C'}});
  }
  if (result.stderr || signal.aborted) throw Error();
  return fixtureMemoryRows(result.stdout,process.pid,parent,child,process.platform);
}

function monitorMemory({budget,lease,now,intervalMs},child,record,device,ready) {
  const controller=new AbortController();
  const {signal}=controller;
  const first=Promise.withResolvers();
  let timer,samples=0,missed=0,peakMiB=null;
  const status=()=>Object.freeze({samples,missed,peakMiB,stopped:signal.aborted});
  function stop() {
    clearTimeout(timer);
    controller.abort();
    first.resolve(status());
  }
  const live=()=>!signal.aborted && !record.invalid && !record.reaped && !record.exited &&
    !record.closed && child.connected && child.exitCode===null && child.signalCode===null;
  async function poll() {
    if (!live()) return stop();
    try {
      const at=now();
      const usage=await readTree(child.pid,record.descendant,signal);
      if (!live()) return stop();
      const result=budget.observeTree(lease,{attempt:record.attempt,device,at,...usage});
      peakMiB=result.peakMiB;
      samples++;
    } catch {
      if (!live()) return stop();
      missed++;
    }
    first.resolve(status());
    if (live()) timer=setTimeout(poll,intervalMs).unref();
    else stop();
  }
  ready.then(ok=>ok?poll():stop());
  return {stop,view:Object.freeze({first:first.promise,status})};
}
