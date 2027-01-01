const projectApi = window.organisProjects;
const projectSelect = document.querySelector('#saved-project');
const projectStatus = document.querySelector('#project-status');
const projectDetails = document.querySelector('#project-details');
const projectDraft = document.querySelector('#project-draft');
const projectAccess = document.querySelector('#project-access');
const projectRemove = document.querySelector('#remove-project');
const projectFile = document.querySelector('#pick-project-file');
const projectFolder = document.querySelector('#pick-project-folder');
const projectSave = document.querySelector('#save-project-path');
const projectActions = [projectSelect, ...document.querySelectorAll('#projects button, #projects select')];
let draft;

function clearDraft() {
  draft = undefined;
  projectDraft.hidden = true;
}

const viewTask = document.querySelector('#view-task');
const taskStatus = document.querySelector('#task-status');
const taskDetails = document.querySelector('#task-details');
let taskGeneration = 0;
let taskLoading=false;
const deviceButton = document.querySelector('#view-devices');
const devices = document.querySelector('#device-details');
let deviceGeneration = 0, devicePoll, deviceDeadline, deviceTimeout;
let viewingDevices=false;

const sessionInput=document.querySelector('#session-query');
const sessionButton=document.querySelector('#search-sessions');
const sessionClear=document.querySelector('#clear-sessions');
const sessionStatus=document.querySelector('#session-status');
const sessionList=document.querySelector('#session-results');
let sessionGeneration=0,sessionPoll,sessionDeadline,projectGeneration=0;

function clearSessions(reset=false,message='') {
  sessionGeneration++;
  if (sessionPoll) clearTimeout(sessionPoll);
  if (sessionDeadline) clearTimeout(sessionDeadline);
  sessionList.replaceChildren();
  sessionList.hidden=true;
  sessionStatus.textContent=message;
  if (reset) {
    sessionInput.value='';
    sessionInput.disabled=true;
  }
  sessionButton.disabled=sessionInput.disabled;
  sessionClear.hidden=!sessionInput.value;
}
sessionClear.addEventListener('click',()=>{
  sessionInput.value='';
  clearSessions();
  sessionInput.focus();
});
sessionInput.addEventListener('input',()=>clearSessions());
function concealSessions() {
  sessionInput.value='';
  clearSessions();
}
document.addEventListener?.('visibilitychange',()=>{if(document.hidden) concealSessions();});
window.addEventListener?.('pagehide',concealSessions);
window.addEventListener?.('blur',concealSessions);

document.querySelector('#session-search').addEventListener('submit',async event=>{
  event.preventDefault();
  const id=projectSelect.value;
  if (!id || sessionButton.disabled || sessionInput.disabled || document.hidden) return;
  clearSessions();
  const generation=sessionGeneration;
  const current=()=>generation===sessionGeneration && id===projectSelect.value && !document.hidden;
  const expire=()=>{
    if (!current()) return;
    sessionInput.value='';
    clearSessions(false,'Session results cleared. Search again.');
  };
  sessionStatus.textContent='Searching this checkout…';
  sessionButton.disabled=true;
  sessionClear.hidden=false;
  sessionDeadline=setTimeout(expire,30000);
  try {
    const {stamp,rows}=await projectApi.sessions(id,sessionInput.value);
    if (!current()) return;
    if (!stamp || await projectApi.sessionStamp(id)!==stamp) return expire();
    if (!current()) return;
    for(const row of rows) {
      const item=document.createElement('li');
      const title=document.createElement('strong');
      const detail=document.createElement('span');
      title.textContent=row.title || 'Untitled';
      detail.textContent='Codex · '+new Date(row.updatedAt).toLocaleString();
      const identity=document.createElement('code');
      identity.textContent=row.sessionId;
      item.append(title,detail,identity);
      sessionList.append(item);
    }
    sessionList.hidden=!rows.length;
    sessionStatus.textContent=rows.length
      ? 'Local matches: '+rows.length+' (maximum 20). Read only.'
      : 'No matching local sessions.';
    sessionButton.disabled=false;
    async function recheck() {
      if (!current()) return;
      try {
        if (await projectApi.sessionStamp(id)!==stamp) return expire();
        if (current()) sessionPoll=setTimeout(recheck,2000);
      } catch {expire();}
    }
    if (rows.length) sessionPoll=setTimeout(recheck,2000);
  } catch {
    if (current()) clearSessions(false,'Session search unavailable. Check the linked checkout.');
  }
});

const briefPath=document.querySelector('#brief-path');
const briefButton=document.querySelector('#view-brief');
const briefDetails=document.querySelector('#brief-details');
let briefGeneration=0;
let briefPoll,briefDeadline;

function mountLineage(container,id,task,stamp,current) {
  const section=document.createElement('details'), label=document.createElement('summary');
  const result=document.createElement('div');
  section.id='task-lineage';
  label.textContent='Trace forks and merges';
  result.setAttribute('role','status');
  section.append(label,result);
  container.append(section);
  let generation=0;
  function reset() {
    generation++;
    result.replaceChildren();
  }
  task.addEventListener('change',()=>{
    reset();
    section.open=false;
  });
  section.addEventListener('toggle',async()=>{
    reset();
    if (!section.open || !current()) return;
    const token=generation, selected=task.value;
    const active=()=>current() && section.open && generation===token && selected===task.value;
    result.textContent='Reading local task history…';
    try {
      const report=await projectApi.lineage(id,selected,stamp);
      if (!active()) return;
      const latest=await projectApi.recallStamp(id);
      if (!active()) return;
      if (stamp!==latest || report.taskId!==selected || report.writeAllowed!==false) return clearBrief();
      const index=new Map(report.tasks.map((row,i)=>[row.taskId,i+1]));
      const list=document.createElement('ol'), note=document.createElement('p');
      note.textContent=report.tasks.length===1?'No recorded fork or merge.':
        'Each number refers to one task. Expand a row to compare event IDs.';
      for (const row of report.tasks) {
        const li=document.createElement('li'), details=document.createElement('details');
        const heading=document.createElement('summary'), body=document.createElement('div');
        const sources=row.parents.map(p=>'#'+index.get(p.taskId));
        const kind=['Original','Fork from ','Merge of '][sources.length];
        heading.textContent=(row.taskId===selected?'Selected · ':'')+kind+sources.join(' and ')+
          (row.parents.some(p=>!p.isLatest)?' · Newer source available':'');
        const lines=['Task · '+row.taskId,'Latest event · '+row.latestEventId];
        if (row.originEventId) lines.push('Created from sources · '+row.originEventId);
        for (const parent of row.parents) {
          const n=index.get(parent.taskId);
          lines.push('Source #'+n+' · '+parent.eventId);
          if (!parent.isLatest) lines.push('Now #'+n+' · '+report.tasks[n-1].latestEventId);
        }
        body.textContent=lines.join('\n');
        details.append(heading,body);
        li.append(details);
        list.append(li);
      }
      result.replaceChildren(note,list);
    } catch {
      if (active()) result.textContent='History unavailable. Refresh the folder and check the recorded origins.';
    }
  });
}

function mountResume(container,id,task,stamp,current) {
  const section=document.createElement('details'), label=document.createElement('summary');
  const form=document.createElement('form'), host=document.createElement('input');
  const provider=document.createElement('select'), button=document.createElement('button');
  const result=document.createElement('div');
  label.textContent='Check how to continue the selected task';
  form.id='resume-check';
  provider.setAttribute('aria-label','Target agent');
  provider.add(new Option('Codex','codex'));
  provider.add(new Option('Claude','claude'));
  host.placeholder='This device · or enter a host UUID';
  host.setAttribute('aria-label','Destination host UUID, blank for this device');
  host.autocomplete='off';
  host.spellcheck=false;
  host.maxLength=64;
  button.type='submit';
  button.className='secondary';
  button.textContent='Preview only';
  result.setAttribute('role','status');
  form.append(provider,host,button);
  section.append(label,form,result);
  container.append(section);
  let generation=0;
  function reset() {
    generation++;
    result.replaceChildren();
    button.disabled=false;
  }
  task.addEventListener('change',reset);
  provider.addEventListener('change',reset);
  host.addEventListener('input',reset);
  section.addEventListener('toggle',()=>{if (!section.open) reset();});
  form.addEventListener('submit',async event=>{
    event.preventDefault();
    reset();
    const token=generation;
    const active=()=>current() && section.open && token===generation;
    if (!active()) return;
    const target=host.value.trim();
    if (host.value && !target) {
      result.textContent='Clear the destination for this device or enter a host UUID.';
      return;
    }
    button.disabled=true;
    result.textContent='Checking this checkout…';
    try {
      const report=await projectApi.resumeCheck(id,task.value,target,provider.value,stamp);
      if (!active()) return;
      const latest=await projectApi.recallStamp(id);
      if (!active()) return;
      if (latest!==stamp || report.writeAllowed!==false) return clearBrief();
      const heading=document.createElement('strong'), steps=document.createElement('ol');
      heading.textContent=(report.local?'This device':'Other device')+' · '+
        (report.route==='original-session'?'Original session candidate':'New session');
      for (const {action} of report.resolutions) {
        const step=document.createElement('li');
        step.textContent=action;
        steps.append(step);
      }
      const note=document.createElement('p');
      note.textContent='Local snapshot · '+report.comparison+'. Recorded check · '+report.recordedCheck+
        (report.blockers.includes('reconcile-code-and-patch') ? '. Current revision unverified.' : '. No checks rerun.')+
        ' Nothing sent or started. No write permission granted.';
      result.replaceChildren(heading,note,steps);
    } catch {
      if (active()) result.textContent='Check the host UUID, task and checkout. Refresh folder history.';
    } finally { if (active()) button.disabled=false; }
  });
}

function mountRecall(container,id,entries,stamp,current) {
  const form=document.createElement('form'), task=document.createElement('select');
  const input=document.createElement('input'), submit=document.createElement('button');
  const status=document.createElement('p'), results=document.createElement('ol');
  const dismissed=new Set(), restore=document.createElement('button');
  restore.id='restore-recall';
  restore.type='button';
  restore.className='secondary';
  restore.hidden=true;
  form.id='handoff-search';
  task.setAttribute('aria-label','Reference task');
  for (const entry of entries) task.add(new Option(entry.title,entry.taskId));
  input.type='search';
  input.maxLength=256;
  input.placeholder='Keywords in local summaries';
  input.setAttribute('aria-label','Search linked project summaries');
  input.autocomplete='off';
  input.spellcheck=false;
  submit.type='submit';
  submit.textContent='Search project';
  submit.className='secondary';
  status.setAttribute('role','status');
  results.id='handoff-matches';
  const page=document.createElement('select');
  page.id='recall-page';
  page.setAttribute('aria-label','Summary candidate page');
  for (let n=1;n<=16;n++) page.add(new Option('Summaries '+((n-1)*256+1)+'–'+(n*256),String(n)));
  form.append(task,input,page,submit,restore);
  container.append(form,status,results);
  mountLineage(container,id,task,stamp,current);
  mountResume(container,id,task,stamp,current);
  let request=0;
  const reset=()=>{
    request++;
    results.replaceChildren();
    status.textContent='';
    submit.disabled=false;
  };
  const restart=()=>{
    page.value='1';
    reset();
  };
  const restoreResults=()=>{
    restart();
    dismissed.clear();
    restore.hidden=true;
    restore.textContent='';
  };
  restore.addEventListener('click',restoreResults);
  task.addEventListener('change',restoreResults);
  input.addEventListener('input',restart);
  page.addEventListener('change',reset);
  form.addEventListener('submit',async event=>{
    event.preventDefault();
    reset();
    if (!current() || !input.value.trim()) return;
    const token=request;
    submit.disabled=true;
    status.textContent='Searching local summaries…';
    try {
      const reference=task.value,query=input.value,candidatePage=Number(page.value);
      const rows=await projectApi.recall(id,reference,query,stamp,undefined,[...dismissed],candidatePage);
      if (!current() || request!==token) return;
      if (await projectApi.recallStamp(id)!==stamp) {
        if (current()) clearBrief();
        return;
      }
      if (!current() || request!==token) return;
      status.textContent=rows.length ? 'Latest summaries · keyword matches and linked tasks' :
        dismissed.size ? 'No visible matches. Restore hidden results to include them in your next search.' : 'No matches on this page. You can search a different range.';
      for (const {text,eventId,taskId,reason} of rows) {
        const item=document.createElement('li'), hide=document.createElement('button');
        item.textContent=[text,reason.linked?'Linked task':'',
          reason.matches.length?'Matched · '+reason.matches.join(', '):'',
          reason.verified?'Recorded check passed':'No passing check',
          reason.unresolvedCount?'Open items · '+reason.unresolvedCount:'',
          reason.omittedFields || reason.omittedUnresolved?'Excerpt incomplete · inspect original evidence':'',
          'Task · '+taskId,'Evidence · '+eventId].filter(Boolean).join('\n');
        hide.type='button';
        hide.textContent='Hide result';
        hide.className='secondary';
        hide.addEventListener('click',()=>{
          if (!current() || request!==token || !item.isConnected) return;
          if (dismissed.size>=256) {
            status.textContent='Restore hidden results before hiding more.';
            return;
          }
          dismissed.add(eventId);
          restart();
          restore.textContent='Restore hidden results ('+dismissed.size+')';
          restore.hidden=false;
          status.textContent='Hidden for this reference task until you close the history or switch tasks.';
        });
        const open=document.createElement('button'), detail=document.createElement('div');
        open.type='button';
        open.className='secondary';
        open.textContent='Read evidence';
        open.setAttribute('aria-expanded','false');
        detail.hidden=true;
        open.addEventListener('click',async()=>{
          const active=()=>current() && request===token && item.isConnected;
          if (!active() || open.disabled) return;
          if (!detail.hidden) {
            detail.replaceChildren();
            detail.hidden=true;
            open.textContent='Read evidence';
            open.setAttribute('aria-expanded','false');
            return;
          }
          open.disabled=true;
          try {
            const saved=await projectApi.recall(id,reference,query,stamp,{taskId,eventId},[...dismissed],candidatePage);
            if (!active()) return;
            const version=await projectApi.recallStamp(id);
            if (!active()) return;
            if (version!==stamp) return clearBrief();
            detail.textContent=['Goal · '+saved.goal,'Decision · '+saved.decision,
              'Reason · '+saved.rationale,'Status · '+saved.status,'Check · '+saved.check,
              ...saved.unresolved.map(text=>'Open · '+text)].join('\n');
            detail.hidden=false;
            open.disabled=false;
            open.textContent='Close evidence';
            open.setAttribute('aria-expanded','true');
          } catch { if (active()) clearBrief(); }
        });
        item.append(open,hide,detail);
        results.append(item);
      }
      submit.disabled=false;
    } catch {
      if (current() && request===token) clearBrief();
    }
  });
}

function clearBrief(reset=false) {
  briefGeneration++;
  clearTimeout(briefPoll);
  clearTimeout(briefDeadline);
  briefDetails.replaceChildren();
  briefDetails.hidden=true;
  briefButton.textContent='View folder history';
  briefButton.setAttribute('aria-expanded','false');
  if (reset) {
    briefPath.value='.';
    briefPath.disabled=true;
  }
  briefButton.disabled=briefPath.disabled;
}
function concealProjectViews() {
  if (!alertPanel.hidden) {
    resetAlerts();
    alertButton.disabled=false;
  }
  briefPath.value='.';
  concealDevices();
  concealSessions();
  clearBrief();
  if (!taskDetails.hidden || taskLoading) {
    resetTask();
    enableTask();
  }
}
projectApi.onConceal?.(concealProjectViews);
const projectTools=document.querySelector('#workspace');
projectTools.addEventListener('toggle',()=>{
  if (!projectTools.open) concealProjectViews();
});
briefPath.addEventListener('input',()=>clearBrief());
document.addEventListener?.('visibilitychange',()=>{if(document.hidden) clearBrief();});
window.addEventListener?.('pagehide',()=>clearBrief());
window.addEventListener?.('blur',()=>clearBrief());
document.querySelector('#folder-brief').addEventListener('submit',async event=>{
  event.preventDefault();
  if (document.hidden || briefButton.disabled || !projectSelect.value) return;
  if (!briefDetails.hidden) return clearBrief();
  const id=projectSelect.value, folder=briefPath.value, generation=++briefGeneration;
  const current=()=>!document.hidden && generation===briefGeneration && id===projectSelect.value && folder===briefPath.value;
  briefButton.disabled=true;
  briefButton.textContent='Reading folder…';
  const field=(name,text)=>{
    const key=document.createElement('dt'), value=document.createElement('dd');
    key.textContent=name;
    value.textContent=text;
    briefDetails.append(key,value);
    return value;
  };
  try {
    const result=await projectApi.brief(id,folder);
    if (!current()) return;
    for (const level of result.tree) field(level.folder,level.guides.join(' · ') || 'No local guide');
    if (!result.entries.length) field('Handoffs','No saved handoffs for this folder.');
    for (const entry of result.entries) {
      field(entry.title,[entry.decisionOmitted?'Open the handoff for the full decision.':entry.decision,
        'Recorded check · '+entry.verification,
        ...(entry.unresolvedCount?['Unresolved items · '+entry.unresolvedCount]:[]),
        ...(entry.hiddenSteps?['Open the handoff before continuing. Hidden steps · '+entry.hiddenSteps]:[]),
        ...entry.next.map(step=>'→ '+step),
        ...(entry.newer?['A newer handoff exists elsewhere in this project.']:[])].join('\n'));
      const row=field('Task / evidence',entry.taskId+' / '+entry.eventId);
      const toggle=document.createElement('button'), detail=document.createElement('div');
      toggle.type='button';
      toggle.textContent='Show handoff';
      toggle.setAttribute('aria-expanded','false');
      detail.hidden=true;
      row.append(document.createElement('br'),toggle,detail);
      toggle.addEventListener('click',async()=>{
        if (!detail.hidden) {
          detail.hidden=true;
          detail.textContent='';
          toggle.textContent='Show handoff';
          toggle.setAttribute('aria-expanded','false');
          return;
        }
        toggle.disabled=true;
        try {
          const saved=await projectApi.folderEvidence(id,folder,entry.taskId,entry.eventId,result.stamp);
          if (!current()) return;
          detail.textContent=[
            saved.newer?'A newer handoff exists elsewhere in this project.':'',
            'Goal · '+saved.goal,'Decision · '+saved.decision,'Reason · '+saved.rationale,
            'Recorded status · '+saved.status,'Recorded check · '+saved.check,'Commit · '+saved.commit,
            ...saved.files.map(file=>'File · '+file),
            ...saved.unresolved.map(item=>'Open · '+item),
            ...saved.next.map(item=>'Next · '+item)
          ].filter(Boolean).join('\n');
        } catch {
          if (!current()) return;
          detail.textContent='Handoff unavailable. Refresh folder history.';
        }
        detail.hidden=false;
        toggle.disabled=false;
        toggle.textContent='Hide handoff';
        toggle.setAttribute('aria-expanded','true');
      });
    }
    if (result.stamp) {
      if (result.entries.length) mountRecall(field('Search all project summaries',''),id,result.entries,result.historyStamp,current);
      const renew=async()=>{
        if (!current()) return;
        try {
          const stamp=await projectApi.folderStamp(id,folder);
          if (!current()) return;
          if (stamp!==result.stamp) return clearBrief();
          briefPoll=setTimeout(renew,2000);
        } catch { if (current()) clearBrief(); }
      };
      briefPoll=setTimeout(renew,2000);
      briefDeadline=setTimeout(()=>{if(current()) clearBrief();},60000);
    }
    if (result.more) field('Earlier work','Showing the ten most recent matching tasks.');
  } catch {
    if (!current()) return;
    field('Unavailable','Check the project link and folder. Use . for the root or a relative path such as src/app.');
  }
  briefDetails.hidden=false;
  briefButton.disabled=false;
  briefButton.textContent='Hide folder history';
  briefButton.setAttribute('aria-expanded','true');
});

const alertButton = document.querySelector('#view-alerts');
const alertPanel = document.querySelector('#alert-details');
let alertGeneration = 0;

function resetAlerts() {
  alertGeneration++;
  alertPanel.replaceChildren();
  alertPanel.hidden = true;
  alertButton.textContent = 'View updates';
  alertButton.setAttribute('aria-expanded','false');
  alertButton.disabled = true;
}

async function loadAlerts(ticket) {
  const id = projectSelect.value;
  if (!id) return;
  const generation = ++alertGeneration;
  const current = () => generation === alertGeneration && projectSelect.value === id;
  alertButton.textContent = 'Hide updates';
  alertButton.setAttribute('aria-expanded','true');
  alertPanel.hidden = false;
  alertPanel.textContent = 'Checking updates…';
  try {
    const opened = ticket ? await projectApi.openAlert(id,ticket) : null;
    if (!current()) return;
    const items = await projectApi.alerts(id);
    if (!current()) return;
    const unread = items.filter(item=>item.unread).length;
    const summary = document.createElement('p');
    summary.textContent = items.length ? unread+' unread of '+items.length : 'No updates for this project.';
    if (ticket && (!opened || !items.some(item=>item.ticket===ticket))) {
      summary.textContent += ' The selected update is no longer current.';
    }
    alertPanel.replaceChildren(summary);
    for (const item of items) {
      const row = document.createElement('p');
      const label = item.state.replaceAll('_',' ');
      row.textContent = label.charAt(0).toUpperCase()+label.slice(1)+' · ';
      if (item.unread) {
        const read = document.createElement('button');
        read.type = 'button';
        read.className = 'secondary';
        read.textContent = 'Mark read';
        read.addEventListener('click',()=>{ if (current()) void loadAlerts(item.ticket); });
        row.append(read);
      } else row.append('Read');
      alertPanel.append(row);
    }
  } catch {
    if (current()) alertPanel.textContent = 'Updates unavailable. Check the current project link.';
  }
}
alertButton.addEventListener('click',()=>{
  if (alertButton.disabled) return;
  if (alertPanel.hidden) void loadAlerts();
  else { resetAlerts(); alertButton.disabled=false; }
});

function concealDevices() {
  if (!viewingDevices) return;
  resetDevices();
  deviceButton.disabled=false;
}
document.addEventListener?.('visibilitychange',()=>{if (document.hidden) concealDevices();});
window.addEventListener?.('pagehide',concealDevices);
window.addEventListener?.('blur',concealDevices);

function resetDevices() {
  viewingDevices=false;
  clearTimeout(devicePoll);
  clearTimeout(deviceTimeout);
  clearTimeout(deviceDeadline);
  deviceGeneration++;
  deviceButton.disabled = true;
  deviceButton.textContent = 'View realm devices';
  devices.hidden = true;
  devices.replaceChildren();
}

deviceButton.addEventListener('click', async () => {
  const id = projectSelect.value;
  if (!id || deviceButton.disabled || document.hidden) return;
  if (viewingDevices) return concealDevices();
  const ticket = ++deviceGeneration;
  viewingDevices=true;
  const current=()=>viewingDevices && ticket===deviceGeneration && projectSelect.value===id && !document.hidden;
  deviceButton.textContent='Hide devices';
  deviceDeadline=setTimeout(()=>{if (current()) concealDevices();},60000);
  const field = (label,detail) => {
    const dt = document.createElement('dt'), dd = document.createElement('dd');
    dt.textContent = label;
    dd.textContent = detail;
    devices.append(dt,dd);
  };
  async function refresh() {
    if (!current()) return;
    deviceTimeout=setTimeout(()=>{if (current()) concealDevices();},5000);
    try {
      const snapshot=await projectApi.devices(id);
      if (!current()) return;
      clearTimeout(deviceTimeout);
      devices.replaceChildren();
      field('Controller',snapshot.controllerId);
      field('Scope',snapshot.realmId + ' · Local snapshot refreshed every 2 seconds. No execution access granted.');
      for (const device of snapshot.devices) {
        field(device.label, [device.deviceId,device.role,device.status,'generation ' + device.generation,
          device.version ?? 'Unknown version',device.lastSeen === null ? 'Never seen' : new Date(device.lastSeen).toLocaleString()].join(' · '));
        for (const key of ['tools','models','skills','permissions']) field(key,device[key].join(', ') || 'None reported');
      }
      for (const task of snapshot.tasks) {
        const source=task.deviceStatus==='previous-enrollment'
          ? 'Previous enrollment — current device cannot confirm this task'
          : 'Device: ' + task.deviceStatus;
        field('Last reported: ' + task.state,[task.parentTaskId,task.taskId,task.deviceId,
          'generation ' + task.generation,source,new Date(task.updatedAt).toLocaleString(),task.failure]
          .filter(Boolean).join(' · '));
      }
      devices.hidden=false;
      devicePoll=setTimeout(refresh,2000);
    } catch {
      if (!current()) return;
      clearTimeout(deviceTimeout);
      devices.replaceChildren();
      field('Unavailable','Choose a linked project with an available checkout.');
      devices.hidden=false;
    }
  }
  await refresh();
});

function resetTask() {
  taskLoading=false;
  taskGeneration++;
  taskDetails.replaceChildren();
  taskDetails.hidden = true;
  taskStatus.parentElement.removeAttribute('data-warning');
  viewTask.textContent = 'View local task';
  viewTask.disabled = true;
  taskStatus.textContent = 'Select a trusted project above or register one in Settings.';
}

function mountFork(detail,id,checkoutId,item,current) {
  const panel=document.createElement('details'), heading=document.createElement('summary');
  const note=document.createElement('p'), title=document.createElement('input');
  const button=document.createElement('button'), status=document.createElement('p');
  heading.textContent='Start a separate task from this record';
  note.textContent='Copies this handoff into local history. Files stay unchanged. Verify the new task separately. No agent starts.';
  title.maxLength=120;
  title.autocomplete='off';
  title.placeholder='New task title';
  title.setAttribute('aria-label','New task title');
  button.type='button';
  button.className='secondary';
  button.textContent='Create local task';
  button.disabled=true;
  status.setAttribute('role','status');
  panel.className='decision-fork';
  panel.append(heading,note,title,button,status);
  detail.append(panel);
  const requestId=crypto.randomUUID();
  let pending=false, saved=false;
  title.addEventListener('input',()=>{
    button.disabled=pending || saved || !title.value.trim();
  });
  button.addEventListener('click',async()=>{
    if (pending || saved || !panel.open || !current() || !title.value.trim()) return;
    pending=true;
    button.disabled=title.disabled=true;
    status.textContent='Saving local task…';
    try {
      const result=await projectApi.forkDecision({id,checkoutId,taskId:item.taskId,
        eventId:item.eventId,latestEventId:item.latestEventId,requestId,title:title.value.trim()});
      if (!current()) return;
      if (result.writeAllowed!==false || result.eventId!==requestId) throw new Error();
      saved=true;
      clearBrief();
      status.textContent='Saved local task · '+result.taskId+'. Reopen the task list to review it.';
    } catch {
      if (!current()) return;
      status.textContent='Save not confirmed. Check local history and review the source again if it changed.';
      title.disabled=button.disabled=false;
    } finally { pending=false; }
  });
}

function mergeSelection(id,checkoutId) {
  const selected=new Map();
  let form;
  function remove(taskId) {
    if (!selected.delete(taskId)) return;
    form?.remove();
    form=null;
  }
  function offer(detail,item,current,select) {
    const label=document.createElement('label'), box=document.createElement('input');
    const hint=document.createElement('span');
    box.type='checkbox';
    box.className='merge-source';
    label.append(box,' Use this record in a new combined task',hint);
    detail.append(label);
    box.addEventListener('change',()=>{
      hint.textContent='';
      if (!box.checked) return remove(item.taskId);
      if (!current() || selected.size>=2) {
        box.checked=false;
        hint.textContent=' · Clear an existing selection first.';
        return;
      }
      selected.set(item.taskId,{item,current,box,select});
      if (selected.size!==2) return;
      const pair=[...selected.values()];
      const [a,b]=pair.map(row=>row.item);
      const panel=document.createElement('div');
      form=panel;
      panel.className='merge-review';
      detail.append(panel);
      if (a.commit!==b.commit || a.changes!==b.changes) {
        panel.textContent='Different commits or patches. Reconcile the code and record matching revisions first.';
        return;
      }
      const reviews=pair.map(({item:{taskId,eventId,latestEventId}})=>({taskId,eventId,latestEventId}));
      const sources=document.createElement('p'), button=document.createElement('button');
      const status=document.createElement('p');
      status.setAttribute('role','status');
      sources.textContent=reviews.map((r,i)=>'Source '+(i+1)+' · '+r.taskId+' / '+r.eventId).join('\n')+
        '\nBoth originals stay in history. Files and unresolved items are listed together. No Git changes or agent launch.';
      panel.append(sources);
      const inputs=['New task title','Combined decision','Reason for combining','Next step'].map((name,i)=>{
        const input=document.createElement(i===0?'input':'textarea');
        input.maxLength=i===0?120:4096;
        input.autocomplete='off';
        input.placeholder=name;
        input.setAttribute('aria-label',name);
        panel.append(input);
        return input;
      });
      button.type='button';
      button.textContent='Save combined task';
      button.disabled=true;
      panel.append(button,status);
      const requestId=crypto.randomUUID();
      const active=()=>form===panel && pair.every(row=>row.current() && row.box.checked);
      let busy=false;
      const ready=()=>!busy && active() && inputs.every(input=>input.value.trim());
      panel.addEventListener('input',()=>{button.disabled=!ready();});
      button.addEventListener('click',async()=>{
        if (!ready()) return;
        busy=true;
        const sources=pair.flatMap(row=>[row.box,row.select]);
        const controls=[button,...inputs,...sources];
        for (const control of controls) control.disabled=true;
        const [title,decision,rationale,next]=inputs.map(input=>input.value.trim());
        status.textContent='Saving combined task…';
        try {
          const result=await projectApi.mergeDecisions({id,checkoutId,requestId,reviews,title,decision,rationale,next});
          if (!active()) return;
          if (result.writeAllowed!==false || result.eventId!==requestId) throw new Error();
          clearBrief();
          for (const control of sources) control.disabled=false;
          status.textContent='Saved combined task · '+result.taskId+'. Verify it separately.';
        } catch {
          if (!active()) return;
          busy=false;
          for (const control of controls) control.disabled=false;
          status.textContent='Save not confirmed. Check local history and review both sources again.';
        }
      });
    });
  }
  return {offer,remove};
}

function decisionHistory(entry,checkoutId,merge) {
  const groups=entry.decisions ?? [];
  if (!groups.length) return;
  const id=projectSelect.value, generation=taskGeneration;
  const label=document.createElement('dt'), panel=document.createElement('dd');
  label.textContent='Saved decisions';
  const select=document.createElement('select'), detail=document.createElement('div');
  select.setAttribute('aria-label','Decision and evidence for '+entry.taskId);
  detail.setAttribute('aria-live','polite');
  select.add(new Option('Select evidence · '+groups.length+' decisions',''));
  let request=0;
  // Populate only the current group page to avoid thousands of DOM rows.
  let page=0;
  const refs=groups.flatMap((group,index)=>group.eventIds.map((eventId,n)=>({
    eventId,label:(index+1)+'. '+group.decision.slice(0,64)+' · '+(n+1)+'/'+group.eventIds.length
  })));
  function populate() {
    select.length=1;
    if (page) select.add(new Option('Previous page','prev'));
    for (const ref of refs.slice(page,page+40)) select.add(new Option(ref.label,ref.eventId));
    if (page+40<refs.length) select.add(new Option('Next page','next'));
    select.value='';
  }
  populate();
  select.addEventListener('change',async()=>{
    merge.remove(entry.taskId);
    const token=++request, eventId=select.value;
    detail.textContent='';
    if (!eventId) return;
    if (eventId==='prev' || eventId==='next') {
      page+=eventId==='prev'?-40:40;
      populate();
      return;
    }
    const current=()=>token===request && generation===taskGeneration && id===projectSelect.value;
    detail.textContent='Reading saved evidence…';
    try {
      const item=await projectApi.decisionEvidence(id,checkoutId,entry.taskId,eventId);
      if (!current()) return;
      if (item.taskId!==entry.taskId || item.eventId!==eventId) throw new Error();
      const comparison={
        'same-commit':'Clean checkout at the saved commit.',
        'different-commit':'Current commit differs from this record.',
        'transfer-required':'Uncommitted changes need separate verification.'
      }[item.comparison] ?? 'Checkout match unknown.';
      detail.textContent=[
        item.isLatest?'Latest saved handoff':'Historical handoff · newer record available',
        item.recordedHere?'Recorded here':'Not verified in this checkout',
        comparison,
        'Event: '+eventId,'Goal: '+item.goal,'Decision: '+item.decision,'Reason: '+item.rationale,
        'Status: '+item.status,item.assignee && 'Assigned to: '+item.assignee,
        'Saved verification: '+item.verification,'Commit: '+item.commit,'Changes: '+item.changes,
        item.files.length && 'Files: '+item.files.join(', '),
        item.unresolved.length && 'Unresolved: '+item.unresolved.join(' · '),
        item.next.length && 'Next: '+item.next.join(' · ')
      ].filter(Boolean).join('\n');
      if (item.latestEventId) {
        mountFork(detail,id,checkoutId,item,current);
        merge.offer(detail,item,current,select);
      }
    } catch {
      if (current()) detail.textContent='Evidence unavailable. Refresh the task.';
    }
  });
  panel.append(select,detail);
  taskDetails.append(label,panel);
}

function showTask({ checkout, handoff, comparison, history }) {
  const field = (name, value) => {
    if (!value) return;
    const label = document.createElement('dt');
    const data = document.createElement('dd');
    label.textContent = name;
    data.textContent = value;
    taskDetails.append(label, data);
  };
  const warnings = {
    'transfer-required': 'Uncommitted changes need a separate transfer. Review both copies before continuing.',
    'different-commit': 'Commits differ. Compare the checkout and the saved task before continuing.',
    'same-commit': 'The saved commit matches this checkout.',
    unknown: 'No verified commit comparison.'
  };
  const warning = checkout.incompleteIndex
    ? 'Git cannot confirm all tracked files. Check index flags and submodules before continuing.'
    : warnings[comparison];
  taskStatus.parentElement.toggleAttribute('data-warning', Boolean(checkout.incompleteIndex) || ['different-commit', 'transfer-required'].includes(comparison));
  taskStatus.textContent = warning + ' Preview only. Saving a task changes local history. No agent started.';
  const { current, journal } = handoff;
  if (['v1', 'manual', 'legacy'].includes(current?.state)) {
    field('Task', current.taskId);
    field('Goal', current.goal);
    field('Status', current.status);
    field('Next actions', current.next);
    field('Verification', current.verification);
    field('Saved commit', current.commit);
  } else {
    const state = current?.state ?? handoff.state;
    field('Task', state === 'missing' ? 'No saved task in this checkout.' : 'Task unavailable (' + state + ').');
  }
  if (history) {
    const merge=mergeSelection(projectSelect.value,history.binding.checkoutId);
    field('Project ID', history.binding.logicalProjectId);
    field('Checkout ID', history.binding.checkoutId);
    for (const task of history.tasks) field(task.taskId, task.title);
    for (const run of history.runs ?? []) {
      field(run.state, [run.taskId,run.checkoutId,run.runId,run.attemptId].filter(Boolean).join(' · '));
    }
    for (const entry of history.memory ?? []) {
      const {latest} = entry;
      field('Handoff', entry.taskId + ' · ' + entry.comparison);
      if (entry.execution) {
        const run = entry.execution.latest;
        field('Latest execution', run.state + ' · ' + run.eventId);
        if (run.ownershipRetained) field('Execution warning', 'Confirm termination before retrying.');
      }
      field(latest.source === 'runtime' ? 'Review required' : 'Last decision', latest.decision);
      field('Reason', latest.rationale);
      field('Evidence', latest.eventId);
      decisionHistory(entry,history.binding.checkoutId,merge);
      field('Unresolved', latest.unresolved.join('\n'));
      field('Next', latest.next.join('\n'));
    }
    for (const edge of history.edges) field(edge.kind, edge.from + ' → ' + edge.to);
  }
  field('Checkout', checkout.path);
  field('Working changes', checkout.dirty ? 'Changes detected' :
    checkout.incompleteIndex || checkout.dirty !== false ? 'Not fully checked' : 'No changes reported by Git');
  field(checkout.detached ? 'Detached HEAD' : checkout.branch, checkout.commit || 'No commits');
  if (journal?.state === 'ok') field('Recent journal', journal.tail);
  taskDetails.hidden = false;
  viewTask.textContent = 'Hide task';
}

viewTask.addEventListener('click', async () => {
  const id = projectSelect.value;
  if (!id || viewTask.disabled) return;
  if (!taskDetails.hidden) {
    resetTask();
    enableTask();
    return;
  }
  const generation = ++taskGeneration;
  taskLoading=true;
  viewTask.disabled = true;
  taskStatus.textContent = 'Reading local Git status and task notes…';
  try {
    const preview = await projectApi.task(id);
    if (generation === taskGeneration && projectSelect.value === id) showTask(preview);
  } catch {
    if (generation === taskGeneration) taskStatus.textContent = 'Local preview unavailable. Check the registered Git folder and refresh in Settings.';
  } finally {
    if (generation === taskGeneration) { taskLoading=false; viewTask.disabled = false; }
  }
});

function enableTask() {
  viewTask.disabled = false;
  taskStatus.textContent = 'Check Git and read notes offline in a trusted checkout. Previewing never resumes work.';
}

async function renderProject() {
  projectSelect.dispatchEvent?.(new Event('project-selection'));
  const generation=++projectGeneration;
  clearSessions(true);
  clearBrief(true);
  resetAlerts();
  resetDevices();
  resetTask();
  projectDetails.replaceChildren();
  if (!projectSelect.value) return;
  const preview = await projectApi.preview(projectSelect.value);
  if (generation!==projectGeneration) return;
  if (preview.project.status !== 'available') taskStatus.textContent = 'Project unavailable. Check the folder and refresh in Settings.';
  else if (preview.paths.length) taskStatus.textContent = 'Preview unavailable for projects with additional path rules.';
  else { enableTask(); sessionButton.disabled=sessionInput.disabled=briefPath.disabled = briefButton.disabled = deviceButton.disabled = alertButton.disabled = false; }
  const description = document.createElement('p');
  const { sandbox, approvalMode, commandNetwork } = preview.requested;
  description.textContent = `Selected project: ${projectSelect.selectedOptions[0].textContent}. Requested: ${sandbox}, ${approvalMode} approval, command network ${commandNetwork ? 'enabled' : 'disabled'}. Effective policy unavailable. ${preview.reason}`;
  projectDetails.append(description);
  const paths = document.createElement('ul');
  for (const entry of preview.paths) {
    const item = document.createElement('li');
    item.textContent = `${entry.path} (${entry.kind}, requested ${entry.access}, ${entry.status}) `;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = 'Remove path';
    remove.addEventListener('click', () => act(async () => {
      await projectApi.removePath({ projectId: preview.project.id, pathId: entry.id });
      await renderProject();
    }));
    item.append(remove);
    paths.append(item);
  }
  projectDetails.append(paths);
}

async function refresh(selected = projectSelect.value) {
  const generation=++projectGeneration;
  clearSessions(true);
  clearBrief(true);
  resetAlerts();
  resetDevices();
  resetTask();
  const projects = await projectApi.list();
  if (generation!==projectGeneration) return;
  projectSelect.replaceChildren(new Option('Select a project', ''));
  for (const project of projects) projectSelect.add(new Option(`${project.path} (${project.status})`, project.id));
  if (projects.some(project => project.id === selected)) projectSelect.value = selected;
  await renderProject();
}

let busy = false;
async function act(action) {
  if (busy) return;
  busy = true;
  for (const control of projectActions) control.disabled = true;
  try {
    await action();
    projectStatus.textContent = 'Registry saved on this device. No agent permissions are active.';
  } catch (error) {
    projectStatus.textContent = error.message;
  } finally {
    busy = false;
    for (const control of projectActions) control.disabled = false;
    projectFile.disabled = projectFolder.disabled = projectRemove.disabled = !projectSelect.value;
  }
}

async function pick(kind) {
  clearDraft();
  draft = await projectApi.pick({ kind, projectId: projectSelect.value });
  if (!draft) return;
  draft.project = kind === 'project';
  projectAccess.value = 'read';
  projectAccess.closest('label').hidden = draft.project;
  document.querySelector('#project-picked-path').textContent = `${draft.path} (${draft.kind}). Saved until removed.`;
  projectSave.textContent = draft.project ? 'Register project' : 'Save requested access';
  projectDraft.hidden = false;
}

document.querySelector('#pick-project').addEventListener('click', () => act(() => pick('project')));
projectFile.addEventListener('click', () => act(() => pick('file')));
projectFolder.addEventListener('click', () => act(() => pick('directory')));
projectSelect.addEventListener('change', () => act(async () => { clearDraft(); await renderProject(); }));
document.querySelector('#refresh-projects').addEventListener('click', () => act(async () => { clearDraft(); await refresh(); }));
projectRemove.addEventListener('click', () => act(async () => {
  clearDraft();
  await projectApi.removeProject(projectSelect.value);
  await refresh();
}));
projectSave.addEventListener('click', () => act(async () => {
  const selection = draft;
  clearDraft();
  const saved = await projectApi.save({ token: selection.token, access: projectAccess.value });
  if (selection.project) await refresh(saved.id);
  else await renderProject();
}));
act(() => refresh());
