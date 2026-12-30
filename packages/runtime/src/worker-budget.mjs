import {ownsWorkerHold} from './local-claim.mjs';
// One local authority per realm. Trusted controller owns the snapshot, policy,
// measurements and stop evidence. This module never launches or stops a worker.
// Capacity vectors are integer MiB, millicores, GPU MiB and execution slots.
// Observed load includes CI. Double-counting observed reservations is conservative.
import {workerExclusive} from './worker-exclusive.mjs';
import {summaryConsent} from './local-summary.mjs';
import {workerPlan} from './worker-plan.mjs';
import {randomUUID} from 'node:crypto';

const resources = ['ram','cpu','gpu','slots'];
function check(condition) {
  if (!condition) throw new Error('Invalid worker budget input');
}
function id(value) {
  check(typeof value === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(value));
  return value;
}
function amount(value,min=0) {
  check(Number.isSafeInteger(value) && value>=min);
  return value;
}
function profile(job) {
  const bucket = n=>Math.ceil(Math.log2(1+amount(n)));
  return JSON.stringify([id(job.model),id(job.kind),bucket(job.inputBytes),bucket(job.contextTokens)]);
}

export function workerBudget(db,{now=Date.now,authorize,readPlan,readExclusive}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS worker_peaks (
      sample INTEGER PRIMARY KEY, profile TEXT NOT NULL, peak INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS peaks_profile ON worker_peaks(profile,sample);
    CREATE TABLE IF NOT EXISTS worker_reservation (
      lease TEXT PRIMARY KEY, task TEXT NOT NULL, device TEXT NOT NULL, profile TEXT NOT NULL,
      account TEXT NOT NULL, model TEXT NOT NULL, resetAt INTEGER NOT NULL,
      expires INTEGER NOT NULL, state TEXT NOT NULL, ram INTEGER NOT NULL,
      cpu INTEGER NOT NULL, gpu INTEGER NOT NULL, slots INTEGER NOT NULL,
      units INTEGER NOT NULL, micros INTEGER NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS one_busy_task ON worker_reservation(task)
      WHERE state IN ('held','active','orphan');
    CREATE TABLE IF NOT EXISTS worker_start_input (
      lease TEXT PRIMARY KEY REFERENCES worker_reservation(lease), spec TEXT NOT NULL,
      observed INTEGER NOT NULL, quoted INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS worker_observation_time (
      scope TEXT PRIMARY KEY, at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS worker_reading (
      scope TEXT PRIMARY KEY, at INTEGER NOT NULL, reading TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS worker_memory_window (
      lease TEXT PRIMARY KEY REFERENCES worker_reservation(lease),
      activated INTEGER NOT NULL, capacity INTEGER NOT NULL, peak INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS worker_memory_gap (
      seq INTEGER PRIMARY KEY, lease TEXT UNIQUE NOT NULL REFERENCES worker_reservation(lease),
      profile TEXT NOT NULL, afterSample INTEGER NOT NULL, peak INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS gaps_profile ON worker_memory_gap(profile,afterSample,seq);
    CREATE TABLE IF NOT EXISTS worker_activation_times (
      lease TEXT PRIMARY KEY REFERENCES worker_reservation(lease),
      memory INTEGER NOT NULL, load INTEGER NOT NULL, ci INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS worker_activation_pressure (
      lease TEXT PRIMARY KEY REFERENCES worker_reservation(lease), at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS worker_assignment (
      lease TEXT PRIMARY KEY REFERENCES worker_reservation(lease), attempt TEXT UNIQUE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS worker_assignment_control (
      lease TEXT PRIMARY KEY REFERENCES worker_assignment(lease),
      controller TEXT, generation INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS worker_decision (
      seq INTEGER PRIMARY KEY, task TEXT NOT NULL, device TEXT NOT NULL,
      at INTEGER NOT NULL, reason TEXT NOT NULL, lease TEXT
    ) STRICT;
  `);
  const exclusive=workerExclusive(db,readExclusive);
  const planner=workerPlan(db,readPlan);
  const add = db.prepare('INSERT INTO worker_peaks(profile,peak) VALUES (?,?)');
  // Keep a repaired observation at the original settlement position. The
  // sequence breaks ties between missing readings after the same sample.
  const history=db.prepare(`WITH measured AS (
      SELECT sample AS position,0 AS tie,peak FROM worker_peaks
      WHERE profile=:key ORDER BY sample DESC LIMIT 100
    ), gaps AS (
      SELECT afterSample AS position,seq AS tie,peak FROM worker_memory_gap
      WHERE profile=:key ORDER BY afterSample DESC,seq DESC LIMIT 100
    )
    SELECT * FROM measured UNION ALL SELECT * FROM gaps
    ORDER BY position DESC,tie DESC LIMIT 100`);
  const busy = "state IN ('held','active','orphan')";
  const find = db.prepare('SELECT * FROM worker_reservation WHERE lease=?');
  const decisions = db.prepare('INSERT INTO worker_decision(task,device,at,reason,lease) VALUES (?,?,?,?,?)');

  const usage=db.prepare(`SELECT coalesce(sum(units),0) units,coalesce(sum(micros),0) micros
      FROM worker_reservation WHERE account=? AND model=? AND lease<>? AND
      (${busy} OR (state='settled' AND resetAt=?))`);
  const shifted=db.prepare(`SELECT 1 FROM worker_reservation WHERE account=? AND model=?
        AND state IN ('settled','held','active','orphan') AND resetAt>? AND resetAt<>?`);
  // Device pressure and shared account usage advance independently. Keep
  // both timestamps even if only one reading is newer and admission fails.
  const advance=db.prepare(`INSERT INTO worker_observation_time(scope,at) VALUES (?,?)
    ON CONFLICT(scope) DO UPDATE SET at=max(at,excluded.at)`);
  const latest=db.prepare('SELECT at FROM worker_observation_time WHERE scope=?');
  const deviceKey=device=>'device:'+device;
  const quotaKey=(account,model)=>'quota:'+account+':'+model;
  const sources=['memory','load','ci'];
  const activated=db.prepare('SELECT memory,load,ci FROM worker_activation_times WHERE lease=?');
  // NULL is a durable conflict. Neither replay can clear it at the same time.
  const remember=db.prepare(`INSERT INTO worker_reading VALUES (?,?,?)
    ON CONFLICT(scope) DO UPDATE SET at=excluded.at, reading=CASE
      WHEN excluded.at>at OR reading=excluded.reading THEN excluded.reading END
    WHERE excluded.at>=at`);
  const conflict=db.prepare('SELECT 1 FROM worker_reading WHERE scope=? AND reading IS NULL');
  function observe(scope,at,values) {
    advance.run(scope,at);
    remember.run(scope,at,JSON.stringify(values));
  }
  function matches(key,at) {
    return (latest.get(key)?.at ?? -1)<=at && !conflict.get(key);
  }
  const pressureKey=device=>'pressure:'+id(device);
  function notePressure(device,time) {
    const key=pressureKey(device.id);
    if (device.pressureAt===undefined) return !latest.get(key);
    const at=amount(device.pressureAt);
    if (at>time) return false;
    const expires=device.paused===false ? amount(device.pressureExpires) : null;
    observe(key,at,[expires]);
    return matches(key,at) && (expires===null || expires>time);
  }
  // Called on each pressure poll, even when no assignment is being made.
  function recordPressure(device) {
    check(device.pressureAt!==undefined && typeof device.paused==='boolean');
    return write(time=>notePressure(device,time) && !device.paused);
  }
  function current(device,account,model,observed,quoted,times) {
    return sources.every(source=>matches(source+':'+device,times?.[source] ?? -1)) &&
      matches(deviceKey(device),observed) && matches(quotaKey(account,model),quoted);
  }

  function write(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const time=amount(now());
      // Expired starts can be reclaimed. A running or disconnected job retains
      // its full reservation until the supervisor confirms its process tree exited.
      db.prepare(`UPDATE worker_reservation SET state=CASE state WHEN 'held' THEN 'expired'
        ELSE 'orphan' END WHERE expires<=? AND state IN ('held','active')`).run(time);
      const result=fn(time);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  // Only the trusted controller publishes a rate. A newer reading fences
  // existing leases, including leases that predate the first rate.
  const rateKey=(account,model)=>'price:'+id(account)+':'+id(model);
  const rateRow=db.prepare('SELECT at,reading FROM worker_reading WHERE scope=?');
  // Account windows are vetoes across models, never a substitute for the
  // model quote. Only a trusted caller can bind a provider reading to an ID.
  const usageKey=account=>'account-usage:'+id(account);
  function normalizeUsage(snapshot) {
    const {observedAt,blocked,windows}=structuredClone(snapshot);
    amount(observedAt);
    check(typeof blocked==='boolean' && Array.isArray(windows) && windows.length<=2);
    const names=new Set();
    const readings=Array.from(windows,w=>{
      const {name,usedPercent,resetAt}=w;
      check(['primary','secondary'].includes(name) && !names.has(name));
      names.add(name);
      check(Number.isFinite(usedPercent) && usedPercent>=0 && usedPercent<=100);
      check(resetAt===null || amount(resetAt)>observedAt);
      return [name,usedPercent,resetAt];
    }).sort(([a],[b])=>a<b?-1:1);
    check(blocked || readings.length);
    return {observedAt,blocked,readings};
  }

  function recordAccountUsage(account,snapshot) {
    return publishUsage(account,normalizeUsage(snapshot));
  }

  function publishUsage(account,{observedAt,blocked,readings}) {
    const key=usageKey(account);
    return write(time=>{
      check(amount(observedAt)<=time);
      observe(key,observedAt,[blocked,readings]);
      return matches(key,observedAt);
    });
  }

  // The controller supplies a checker pinned to this account's trusted
  // profile. Order observations by request start, not by response arrival.
  async function refreshCodexUsage(account,checker) {
    id(account);
    check(typeof checker==='function');
    const observedAt=amount(now());
    let snapshot;
    try {
      const result=await checker({includeUsage:true});
      if (result?.agent==='codex' && result.ok===true &&
          result.authentication?.kind==='chatgpt' && result.authentication.status==='signed-in' &&
          Number.isSafeInteger(result.usage?.observedAt) && result.usage.observedAt>=observedAt &&
          result.usage.observedAt<=amount(now())) snapshot=normalizeUsage(result.usage);
    } catch { /* A failed poll must fence earlier positive readings. */ }
    const reading=snapshot ? {...snapshot,observedAt} : {observedAt,blocked:true,readings:[]};
    const current=publishUsage(account,reading);
    const checked=amount(now());
    const available=current && !!snapshot && checked>=snapshot.observedAt && checked<observedAt+30000 &&
      snapshot.readings.every(w=>w[2]===null || checked<w[2]);
    return {current,available};
  }

  function accountLimit(account,time,policy) {
    const key=usageKey(account);
    const row=rateRow.get(key);
    if (!row) return policy?.requireAccountUsage===true || latest.get(key)
      ? {blocked:'account-usage-missing'} : {};
    if (row.reading===null) return {blocked:'account-usage-conflict'};
    const [blocked,windows]=JSON.parse(row.reading);
    const expires=Math.min(amount(row.at+30000),...windows.map(w=>w[2] ?? Infinity));
    if (row.at>time || time>=expires || !matches(key,row.at)) return {blocked:'account-usage-stale'};
    const near=windows.filter(w=>w[1]>=90);
    const stopped=blocked || near.some(w=>w[1]>=100);
    const advisory=stopped || near.length ? {
      accountWindows:near.map(([name,usedPercent,resetAt])=>({name,usedPercent,resetAt})),
      accountOptions:stopped ? ['wait','refresh-usage'] : ['wait','review-usage']
    } : {};
    return {expires,advisory,...(stopped?{blocked:'account-blocked'}:{})};
  }

  function recordRate({account,model,at,expires,microsPerMillion,inputMicrosPerMillion,outputMicrosPerMillion}) {
    const key=rateKey(account,model);
    return write(time=>{
      check(amount(at)<=time && amount(expires)>time);
      const split=inputMicrosPerMillion!==undefined || outputMicrosPerMillion!==undefined;
      check(!split || microsPerMillion===undefined);
      const rates=split ? [amount(inputMicrosPerMillion),amount(outputMicrosPerMillion)] : [amount(microsPerMillion)];
      observe(key,at,[expires,...rates]);
      const row=rateRow.get(key);
      return row.at===at && row.reading!==null;
    });
  }
  function price(account,model,units,supplied,time,inputUnits) {
    const row=rateRow.get(rateKey(account,model));
    if (!row) return supplied===undefined ? {blocked:'price-missing'} : {micros:amount(supplied)};
    if (row.reading===null) return {blocked:'price-conflict'};
    const [expires,rate,outputRate]=JSON.parse(row.reading);
    if (time<row.at || time>=amount(expires)) return {blocked:'price-stale'};
    // Round up once after exact multiplication. A nonzero price cannot
    // silently become free for small requests.
    let total;
    if (outputRate===undefined) total=BigInt(units)*BigInt(amount(rate));
    else {
      if (!Number.isSafeInteger(inputUnits) || inputUnits<0 || inputUnits>units) return {blocked:'price-units'};
      total=BigInt(inputUnits)*BigInt(amount(rate))+BigInt(units-inputUnits)*BigInt(amount(outputRate));
    }
    const micros=Number((total+999999n)/1000000n);
    if (!Number.isSafeInteger(micros)) return {blocked:'price-overflow'};
    if (supplied!==undefined && micros!==amount(supplied)) return {blocked:'price-mismatch'};
    return {at:row.at,expires,micros,inputUnits:outputRate===undefined ? undefined : inputUnits};
  }

  function record(job,{parentMiB,childrenMiB}) {
    // Simultaneous parent and aggregate child memory at peak, not cumulative samples.
    add.run(profile(job),amount(amount(parentMiB,1)+amount(childrenMiB)));
  }
  function predict(job) {
    return predictProfile(profile(job));
  }
  function predictProfile(key) {
    const window=history.all({key});
    const samples=window.filter(row=>row.peak!==null).map(row=>row.peak);
    const confident=window.length>=20 && window.slice(0,20).every(row=>row.peak!==null);
    const latest=samples[0] ?? 0;
    samples.sort((a,b)=>a-b);
    const p95=samples[Math.ceil(samples.length*0.95)-1] ?? 0;
    // Require at least one twenty-sample window. A recent overshoot affects
    // the next admission immediately, even when it falls above P95.
    return {samples:samples.length,confident,p95,ram:Math.max(p95,latest)};
  }

  // A single device is proposed by the host. Automatic mode needs an explicit
  // grant for this exact account/model/device. Alternatives are display-only.
  // Quota.used is external usage only. Local settlements are added separately.
  function evaluate(job,device,quota,time,held=null,grant,preview=false) {
    const task=id(job.task), target=id(device.id), account=id(job.account), model=id(job.model);
    const mode=job.mode ?? 'manual';
    check(mode==='manual' || mode==='automatic');
    const units=amount(job.units,1);
    const charge=price(account,model,units,job.micros,time,job.inputUnits);
    const {micros}=charge;
    const changed=job.rateAt!==undefined && amount(job.rateAt)!==charge.at;
    const fields=[task,target,account,model,mode,id(job.kind),amount(job.inputBytes),
      amount(job.contextTokens),amount(job.cpu,1),amount(job.gpu),units,micros];
    if (charge.at!==undefined) fields.push(charge.at);
    if (charge.inputUnits!==undefined) fields.push(charge.inputUnits);
    const spec=JSON.stringify(fields);
    const estimate=predict(job);
    const decision=(reason,lease=null,extra={})=>{
      decisions.run(task,target,time,reason,lease);
      return {reason,lease,estimate,...(preview && reason!=='permission' ? {micros,rateAt:charge.at,inputUnits:charge.inputUnits} : {}),...extra};
    };
    let input;
    if (held) {
      if (charge.blocked) return decision(charge.blocked);
      input=db.prepare('SELECT * FROM worker_start_input WHERE lease=?').get(held.lease);
      if (!input || input.spec!==spec || quota.resetAt!==held.resetAt) return decision('lease-scope');
    }
    const policy=authorize(Object.freeze({task,account,model,device:target,mode,grant}));
    if (grant && policy?.scope!==grant.digest) return decision('permission');
    if (policy?.allowed!==true || (mode==='automatic' && policy.automatic!==true)) return decision('permission');
    if (quota.account!==account || quota.model!==model) return decision('quota-scope');
    const accountState=accountLimit(account,time,policy);
    const observed=amount(device.at), quoted=amount(quota.at);
    const pressureCurrent=notePressure(device,time);
    if (quoted<=time && amount(quota.resetAt)>time) observe(quotaKey(account,model),quoted,
      [quota.resetAt,quota.limit,quota.used,quota.limitMicros,quota.usedMicros].map(n=>amount(n)));
    // The minimum timestamp bounds lifetime but cannot order independently
    // sampled inputs. A device that has supplied the breakdown must keep it.
    const times=device.sampleTimes;
    const vector=value=>resources.map(key=>amount(value[key]));
    const limits=[device.paused===false, ...vector(device.total), ...vector(device.safety)];
    if (times!==undefined) {
      check(times && sources.every(key=>amount(times[key])>=observed));
      if (sources.some(key=>times[key]>time)) return decision('stale');
      const ci=vector(device.ciUsed);
      const [ram,...load]=vector(device.used).map((n,i)=>amount(n-ci[i]));
      observe('memory:'+target,times.memory,[ram,...limits]);
      observe('load:'+target,times.load,load);
      observe('ci:'+target,times.ci,ci);
      // Switching from a scalar snapshot needs a later reading to clear
      // a prior scalar conflict. The aggregate itself is only an expiry bound.
      observe(deviceKey(target),observed,['components']);
    } else if (latest.get('memory:'+target)) return decision('stale');
    else if (observed<=time) observe(deviceKey(target),observed,[...limits,...vector(device.used)]);
    if (!pressureCurrent || (input && (observed<input.observed || quoted<input.quoted)) ||
        !current(target,account,model,observed,quoted,times)) return decision('stale');
    if (charge.blocked) return decision(charge.blocked);
    if (accountState.blocked) return decision(accountState.blocked,null,{
      ...accountState.advisory,...(preview && accountState.expires!==undefined?{expires:accountState.expires}:{})
    });
    if (changed) return decision('price-changed');
    if (!estimate.confident) return decision('uncertain');
    if (device.paused!==false) return decision('paused');
    const lock=exclusive.inspect(task,target,time,held?.lease);
    if (lock.blocked) return decision(lock.blocked);
    const validUntil=Math.min(lock.until,accountState.expires ?? Infinity,grant?.planExpires ?? Infinity,
      device.pressureExpires===undefined ? Infinity : amount(device.pressureExpires));
    if (validUntil<=time) return decision('stale');
    if ([device,quota].some(s=>amount(s.at)>time || time-s.at>30_000) ||
        amount(quota.resetAt)<=time) return decision('stale');
    // A shifted reset boundary must not hide settled debits from this window.
    if (shifted.get(account,model,time,quota.resetAt)) return decision('quota-window');
    if (db.prepare(`SELECT 1 FROM worker_reservation WHERE task=? AND lease<>? AND ${busy}`).get(task,held?.lease ?? '')) return decision('busy');
    const reserved=db.prepare(`SELECT coalesce(sum(ram),0) ram,coalesce(sum(cpu),0) cpu,
      coalesce(sum(gpu),0) gpu,coalesce(sum(slots),0) slots
      FROM worker_reservation WHERE device=? AND lease<>? AND ${busy}`).get(target,held?.lease ?? '');
    const need={ram:Math.max(estimate.ram,held?.ram ?? 0),cpu:amount(job.cpu,1),gpu:amount(job.gpu),slots:1};
    for (const key of resources) {
      const free=amount(device.total[key])-amount(device.used[key])-amount(device.safety[key])-reserved[key];
      if (free<need[key]) return decision(key);
    }
    const spent=usage.get(account,model,held?.lease ?? '',quota.resetAt);
    if (micros>0 && policy.paid!==true) return decision('paid-approval');
    const remaining=amount(quota.limit)-amount(quota.used)-spent.units-units;
    const funds=amount(quota.limitMicros)-amount(quota.usedMicros)-spent.micros-micros;
    const warning={resetAt:quota.resetAt,options:['wait','review-alternatives'],...accountState.advisory};
    const expires=Math.min(amount(time+30_000),charge.expires ?? Infinity,validUntil,quota.resetAt,device.at+30_000,quota.at+30_000);
    if (remaining<0 || funds<0) {
      const details=preview ? {...warning,expires} : warning;
      // An overdrawn quote may exceed safe integer precision. Keep the
      // refusal but do not display an approximate deficit as an exact one.
      if (preview && Number.isSafeInteger(remaining) && Number.isSafeInteger(funds)) {
        details.shortfall={units:Math.max(0,-remaining),micros:Math.max(0,-funds)};
      }
      return decision(remaining<0?'quota':'cost',null,details);
    }
    if (held) {
      const checked=amount(now());
      if (checked<time || checked>=held.expires || checked>=validUntil || !planner.valid(grant)) return decision('stale');
      db.prepare("UPDATE worker_reservation SET state='active',ram=?,expires=? WHERE lease=?")
        .run(need.ram,Math.min(held.expires,validUntil),held.lease);
      db.prepare('UPDATE worker_start_input SET observed=?,quoted=? WHERE lease=?')
        .run(device.at,quota.at,held.lease);
      const capacity=amount(device.total.ram-device.used.ram-device.safety.ram);
      db.prepare('INSERT INTO worker_memory_window VALUES (?,?,?,0)').run(held.lease,checked,capacity);
      if (times) db.prepare('INSERT INTO worker_activation_times VALUES (?,?,?,?)')
        .run(held.lease,times.memory,times.load,times.ci);
      if (device.pressureAt!==undefined) db.prepare('INSERT INTO worker_activation_pressure VALUES (?,?)')
        .run(held.lease,device.pressureAt);
      return decision('started',held.lease);
    }
    const checked=amount(now());
    if (checked<time || expires<=checked || !planner.valid(grant)) return decision('stale');
    const nearLimits=[];
    if (remaining<=quota.limit/10) nearLimits.push('usage');
    if (micros>0 && funds<=quota.limitMicros/10) nearLimits.push('cost');
    const near=nearLimits.length>0;
    if (preview && near) warning.nearLimits=nearLimits;
    if (preview) {
      preview.scope=lock.scope;
      return decision('available',null,{expires,remaining,funds,...accountState.advisory,...(near?warning:{})});
    }
    const lease=randomUUID();
    db.prepare(`INSERT INTO worker_reservation VALUES (?,?,?,?,?,?,?,?,'held',?,?,?,?,?,?)`)
      .run(lease,task,target,profile(job),account,model,quota.resetAt,expires,
        need.ram,need.cpu,need.gpu,need.slots,units,micros);
    exclusive.bind(lease,lock.scope);
    db.prepare('INSERT INTO worker_start_input VALUES (?,?,?,?)').run(lease,spec,device.at,quota.at);
    return decision('reserved',lease,{expires,...accountState.advisory,...(near?warning:{})});
  }

  // Compare one host before assignment. Keep fresh observations and audit
  // entries, but never acquire a lease or change an approved plan.
  function reviewModels(job,device,quota,alternatives=[]) {
    check(Array.isArray(alternatives) && alternatives.length<=16);
    const [request,host,primary,others]=structuredClone([job,device,quota,alternatives]);
    const choices=[{units:request.units,inputUnits:request.inputUnits,micros:request.micros,rateAt:request.rateAt,quota:primary},...others];
    check(id(primary.model)===id(request.model));
    const seen=new Set();
    for (const quote of choices) {
      const model=id(quote.quota.model);
      check(!seen.has(model) && quote.quota.account===id(request.account));
      seen.add(model);
      amount(quote.units,1);
      if (quote.micros!==undefined) amount(quote.micros);
    }
    return write(time=>{
      const task=id(request.task), target=id(host.id);
      const checks=new Map();
      const models=choices.map(({units,inputUnits,micros,rateAt,quota})=>{
        const model=quota.model;
        const {grant,blocked}=planner.inspect(task,request.account,model);
        if (blocked) {
          decisions.run(task,target,time,blocked,null);
          return {model,reason:blocked};
        }
        const preview={grant};
        const result=evaluate({...request,model,units,inputUnits,micros,rateAt},host,quota,time,null,grant,preview);
        if (result.reason==='available') checks.set(model,preview);
        const {lease,...details}=result;
        return {model,units,...details};
      });
      // Later candidates may take time or cause external policy and device
      // observations to change. Never refresh a quote past its original bound.
      for (const row of models) {
        if (!checks.has(row.model)) continue;
        const {grant,scope}=checks.get(row.model);
        const {account,mode='manual'}=request;
        const refreshed=planner.inspect(task,account,row.model);
        const at=amount(now());
        if (at<time || at>=row.expires || refreshed.blocked ||
            refreshed.grant?.digest!==grant?.digest || !planner.valid(grant)) {
          row.expires=0;
          continue;
        }
        const lock=exclusive.inspect(task,target,at);
        if (lock.blocked || lock.scope!==scope) {
          row.expires=0;
          continue;
        }
        const policy=authorize(Object.freeze({task,account,model:row.model,device:target,mode,grant}));
        if (policy?.allowed!==true || (grant && policy.scope!==grant.digest) ||
            (mode==='automatic' && policy.automatic!==true) || (row.micros>0 && policy.paid!==true) ||
            accountLimit(account,at,policy).blocked) {
          row.expires=0;
          continue;
        }
        row.expires=Math.min(row.expires,lock.until,refreshed.grant?.planExpires ?? Infinity);
      }
      // The plan's monotonic deadline can pass even if the wall clock stalls.
      for (const row of models) {
        if (checks.has(row.model) && !planner.valid(checks.get(row.model).grant)) row.expires=0;
      }
      // Evaluating later models can take the first quote past its deadline.
      const checked=amount(now());
      for (const [index,row] of models.entries()) {
        if (row.expires!==undefined && (checked<time || checked>=row.expires)) {
          decisions.run(task,target,checked,'stale',null);
          models[index]={model:row.model,reason:'stale'};
        }
      }
      return {task,device:target,account:request.account,reviewedAt:checked,models};
    });
  }

  function reserve(job,device,quota) {
    return write(time=>{
      check(!planner.required() && !exclusive.required() && !/^gh-[a-f0-9]{64}$/.test(id(job.task)));
      return evaluate(job,device,quota,time);
    });
  }

  // Candidates are in the user's preference order. One job, one account,
  // one model and one quote for the whole transaction. No model fallback.
  function assign(job,devices,quota) {
    check(Array.isArray(devices) && devices.length>0 && devices.length<=64);
    check(job.mode==='automatic' || devices.length===1);
    const candidates=structuredClone(devices);
    check(new Set(Array.from(candidates,d=>id(d.id))).size===candidates.length);
    const request=structuredClone(job), quote=structuredClone(quota);
    return write(time=>{
      const {grant,blocked}=planner.inspect(id(request.task),request.account,request.model);
      const considered=[];
      if (blocked) {
        decisions.run(request.task,candidates[0].id,time,blocked,null);
        return {reason:blocked,lease:null,device:null,considered};
      }
      let last;
      for (const device of candidates) {
        last=evaluate(request,device,quote,time,null,grant);
        considered.push({device:device.id,reason:last.reason});
        if (last.lease) {
          db.prepare('INSERT INTO worker_assignment(lease) VALUES (?)').run(last.lease);
          // Assignment can precede initial enrollment, never a replacement.
          const control=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_control'").get()
            ? db.prepare('SELECT controller,generation FROM local_control WHERE target=?').get(device.id)
            : undefined;
          db.prepare('INSERT INTO worker_assignment_control VALUES (?,?,?)')
            .run(last.lease,control?.controller ?? null,control?.generation ?? 1);
          if (grant) planner.bind(last.lease,grant);
          return {...last,device:device.id,considered};
        }
        // Only device-specific failures can be addressed by switching host.
        if (!['permission','paused','paid-approval','stale','exclusive-busy','exclusive-unavailable',...resources].includes(last.reason)) break;
      }
      return {...last,device:null,considered};
    });
  }

  // A reservation alone never permits a start. The trusted supervisor must
  // hold the execution claim and supply current measurements and quota.
  const assigned=db.prepare('SELECT attempt FROM worker_assignment WHERE lease=?');
  function claimState(row,attempt) {
    return db.prepare(`SELECT c.state FROM local_claim c JOIN local_claim_scope s USING(command)
      WHERE c.attempt=? AND c.task=? AND s.target=?`).get(id(attempt),row.task,row.device)?.state;
  }
  function ownsHold(row,attempt) {
    return ownsWorkerHold(db,row.lease,row.device,row.task,attempt);
  }
  function start(lease,job,device,quota,attempt) {
    return write(time=>{
      const held=find.get(id(lease));
      if (held?.state!=='held') return false;
      if (!job || !device || !quota) {
        decisions.run(held.task,held.device,time,'missing-observation',lease);
        return false;
      }
      const linked=assigned.get(lease);
      if (linked && (!attempt || !ownsHold(held,attempt))) {
        decisions.run(held.task,held.device,time,'claim-required',lease);
        return false;
      }
      const {grant,blocked}=planner.inspect(held.task,held.account,held.model,lease);
      if (blocked) {
        decisions.run(held.task,held.device,time,blocked,lease);
        return false;
      }
      if (evaluate(job,device,quota,time,held,grant).reason!=='started') return false;
      if (linked) db.prepare('UPDATE worker_assignment SET attempt=? WHERE lease=?').run(attempt,lease);
      return true;
    });
  }
  // Activate in a committed transaction BEFORE launch. Even if the child
  // starts and the callback throws, rollback cannot free its reservation.
  function launchAssigned(lease,claims,request,attempt,spawn) {
    check(typeof spawn==='function');
    return launchPreparedAssigned(lease,claims,request,attempt,
      (approved,owned,grant)=>()=>spawn(approved,owned,grant));
  }
  function launchPreparedAssigned(lease,claims,request,attempt,prepare) {
    return launchChecked(lease,claims,request,attempt,prepare,false);
  }
  function launchSummaryAssigned(lease,claims,request,attempt,selection,options) {
    return launchChecked(lease,claims,request,attempt,(approved,owned,grant)=>{
      check(!approved.checkout && approved.args.length===0);
      const confirm=summaryConsent(grant,selection,options);
      const accept=candidate=>write(time=>{
        const row=find.get(lease);
        check(row?.state==='active' && time<approved.expires && ownsHold(row,owned) &&
          assigned.get(lease)?.attempt===owned && planner.valid(grant));
        const {spec}=db.prepare('SELECT spec FROM worker_start_input WHERE lease=?').get(lease);
        const [task,device,account,model,mode]=JSON.parse(spec);
        const current=planner.inspect(task,account,model,lease).grant;
        check(current?.digest===grant.digest);
        const policy=authorize(Object.freeze({task,device,account,model,mode,grant:current}));
        const end=amount(now());
        check(policy?.allowed===true && policy.scope===grant.digest && planner.valid(grant) &&
          end>=time && end<Math.min(row.expires,approved.expires) && !options.signal.aborted);
        return candidate;
      });
      return ()=>{
        const infer=confirm();
        return ()=>Object.freeze({candidate:infer().then(accept)});
      };
    },true);
  }
  function launchChecked(lease,claims,request,attempt,prepare,summary) {
    check(typeof prepare==='function');
    return claims.launchPrepared(request,attempt,(approved,owned)=>{
      const row=find.get(id(lease));
      check(db.isTransaction && row?.state==='active' && row.device===approved.target &&
        row.task===approved.task && assigned.get(lease)?.attempt===owned &&
        ownsHold(row,owned));
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='checkpoint_assignment'").get()) {
        // A reconciled or consumed ticket is never a plain launch artifact.
        check(!db.prepare(`SELECT 1 FROM checkpoint_assignment JOIN local_checkpoint USING(ticket)
          WHERE ticket=? AND state<>'saved'`).get(approved.artifact));
        const pending=db.prepare(`SELECT ticket,destinationAttempt FROM checkpoint_assignment
          JOIN local_checkpoint USING(ticket) WHERE task=? AND state='saved'`).all(row.task);
        check(pending.every(entry=>entry.ticket===approved.artifact && entry.destinationAttempt===owned));
      }
      const input=db.prepare('SELECT * FROM worker_start_input WHERE lease=?').get(lease);
      const fields=JSON.parse(input.spec);
      const [task,device,account,model,mode]=fields;
      const {grant,blocked}=planner.inspect(task,account,model,lease);
      check(!blocked && (!grant || approved.artifact===grant.artifact));
      check((grant?.tool==='local-ai')===summary);
      const scope=Object.freeze({task,account,model,device,mode,grant});
      function permission() {
        const policy=authorize(scope);
        check(policy?.allowed===true && (!grant || policy.scope===grant.digest) &&
          (mode!=='automatic' || policy.automatic===true) && (!row.micros || policy.paid===true));
        return policy;
      }
      const policy=permission();
      const observed=amount(now());
      const lock=exclusive.inspect(task,device,observed,lease);
      const time=amount(now());
      check(!lock.blocked && time>=observed && time<lock.until);
      const accountState=accountLimit(account,time,policy);
      check(!accountState.blocked);
      const charge=price(account,model,row.units,row.micros,time,fields[13]);
      check(!charge.blocked && fields[12]===charge.at);
      check(time>=Math.max(input.observed,input.quoted) &&
        time<row.expires && time<approved.expires);
      check(current(device,account,model,input.observed,input.quoted,activated.get(lease)));
      const pressure=db.prepare('SELECT at FROM worker_activation_pressure WHERE lease=?').get(lease);
      check(matches(pressureKey(device),pressure?.at ?? -1));
      // Another host can settle above its reservation without a newer quota
      // observation. Recount under the claim lock, including this active lease.
      const quote=db.prepare('SELECT reading FROM worker_reading WHERE scope=? AND at=?')
        .get(quotaKey(account,model),input.quoted);
      check(quote?.reading);
      const values=JSON.parse(quote.reading);
      check(Array.isArray(values) && values.length===5);
      const [resetAt,limit,used,limitMicros,usedMicros]=values.map(n=>amount(n));
      check(resetAt===row.resetAt && time<resetAt && !shifted.get(account,model,time,resetAt));
      const spent=usage.get(account,model,'',resetAt);
      check(limit-used>=spent.units && limitMicros-usedMicros>=spent.micros);
      // A peer can grow while this lease is waiting for its launch grant.
      const window=memoryWindow.get(lease);
      const reserved=db.prepare(`SELECT sum(ram) AS ram FROM worker_reservation
        WHERE device=? AND ${busy}`).get(device);
      check(window && time>=window.activated && amount(reserved.ram,1)<=amount(window.capacity));
      // A peer can report a higher peak between activation and spawn.
      // Keep the committed reservation intact until a verified stop.
      const estimate=predictProfile(row.profile);
      check(estimate.confident && estimate.ram<=row.ram);
      // Restoring a checkpoint can consume the rest of the execution grant.
      // Complete that work before both the budget and claim clock checks.
      check(planner.valid(grant));
      const prepared=prepare(approved,owned,grant);
      // SQLite fences competing reservations, but not external consent or
      // device availability. Re-read both without extending the original grant.
      // Local plan options can change during restore without a new remote revision.
      const refreshed=planner.inspect(task,account,model,lease);
      check(!refreshed.blocked && refreshed.grant?.digest===grant?.digest);
      const preparedAt=amount(now());
      check(preparedAt>=time);
      const finalLock=exclusive.inspect(task,device,preparedAt,lease);
      check(!finalLock.blocked);
      const finalPolicy=permission();
      // A last excerpt approval can be withdrawn while policy is checked.
      // Charge its cost to both clocks and honor any intervening plan stop.
      const launch=summary ? prepared() : prepared;
      if (summary) {
        const reviewed=planner.inspect(task,account,model,lease);
        check(!reviewed.blocked && reviewed.grant?.digest===grant.digest);
      }
      const finalTime=amount(now());
      check(finalTime>=preparedAt && finalTime<Math.min(row.expires,approved.expires,
        resetAt,lock.until,finalLock.until,accountState.expires ?? Infinity));
      check(!accountLimit(account,finalTime,finalPolicy).blocked);
      check(typeof launch==='function');
      return ()=>{
        check(planner.valid(grant));
        return launch();
      };
    });
  }
  const memoryWindow=db.prepare('SELECT * FROM worker_memory_window WHERE lease=?');
  // The trusted supervisor reports a single observation of the whole tree.
  // A late sample from this execution can only increase its high-water mark.
  function observeTree(lease,{attempt,device,at,parentMiB,childrenMiB}) {
    return write(time=>{
      const row=find.get(id(lease));
      const window=memoryWindow.get(lease);
      check(window && ['active','orphan'].includes(row?.state) && row.device===id(device) &&
        amount(at)>=window.activated && at<=time);
      const linked=assigned.get(lease);
      if (linked) check(linked.attempt===id(attempt) &&
        ['claimed','cancelling'].includes(claimState(row,attempt)));
      else check(attempt===undefined);
      const peak=amount(amount(parentMiB,1)+amount(childrenMiB));
      if (peak>window.peak) {
        db.prepare('UPDATE worker_memory_window SET peak=? WHERE lease=?').run(peak,lease);
        if (peak>row.ram) {
          db.prepare('UPDATE worker_reservation SET ram=? WHERE lease=?').run(peak,lease);
          decisions.run(row.task,row.device,time,'ram-overrun',lease);
        }
      }
      return {peakMiB:Math.max(peak,window.peak),reservedMiB:Math.max(peak,row.ram)};
    });
  }
  // Poll from the controller's existing cadence. The asynchronous OS read
  // must never hold the budget writer lock or accept another claim's result.
  function boundRun(lease,attempt,runtime,runId) {
    const row=find.get(id(lease));
    check(['active','orphan'].includes(row?.state) && assigned.get(lease)?.attempt===id(attempt));
    const claim=db.prepare(`SELECT c.command FROM local_claim c JOIN local_claim_scope s USING(command)
      WHERE c.attempt=? AND c.task=? AND s.target=? AND c.state='claimed'`).get(attempt,row.task,row.device);
    const run=runtime.getRun(id(runId));
    check(claim && run?.id===runId && run.taskId===row.task && run.commandId===claim.command);
    return {row,claim,run};
  }
  async function sampleRun(lease,attempt,runtime,runId,signal) {
    const {row,claim,run}=boundRun(lease,attempt,runtime,runId);
    check(!signal?.aborted && run.state==='running');
    const at=amount(now());
    const sample=await runtime.sampleRunMemory(runId);
    check(!signal?.aborted && sample.runId===runId && sample.task===row.task && sample.command===claim.command);
    const result=observeTree(lease,{attempt,device:row.device,at,
      parentMiB:sample.parentMiB,childrenMiB:sample.childrenMiB});
    return Object.freeze({...result,descendants:sample.descendants});
  }
  const watched=new Set();
  function watchRun(lease,attempt,runtime,runId,intervalMs=1000) {
    check(amount(intervalMs,250)<=60000 && !watched.has(id(lease)) &&
      typeof runtime?.sampleRunMemory==='function');
    check(['queued','running'].includes(boundRun(lease,attempt,runtime,runId).run.state));
    const controller=new AbortController();
    let timer,latest=null,samples=0,missed=0;
    const status=()=>Object.freeze({samples,missed,latest,stopped:controller.signal.aborted});
    function stop() {
      if (controller.signal.aborted) return;
      controller.abort();
      clearTimeout(timer);
      watched.delete(lease);
    }
    async function poll() {
      try {
        const {row,run}=boundRun(lease,attempt,runtime,runId);
        if (claimState(row,attempt)!=='claimed' || !['queued','running'].includes(run.state)) return stop();
        if (run.state==='running') {
          try {
            const reading=await sampleRun(lease,attempt,runtime,runId,controller.signal);
            if (controller.signal.aborted) return;
            latest=reading;
            samples++;
          } catch {
            if (controller.signal.aborted) return;
            missed++;
          }
        }
        timer=setTimeout(poll,intervalMs).unref();
      } catch { stop(); }
    }
    watched.add(lease);
    void poll();
    return Object.freeze({status,stop});
  }
  function finalPeak(lease,receipt) {
    const recorded=amount(memoryWindow.get(lease)?.peak ?? 0);
    if (receipt.memory===undefined) {
      return Math.max(recorded,amount(amount(receipt.parentMiB,1)+amount(receipt.childrenMiB)));
    }
    check(receipt.parentMiB===undefined && receipt.childrenMiB===undefined);
    if (receipt.memory==='observed') return amount(recorded,1);
    check(receipt.memory==='unavailable');
    return null;
  }
  function recoverPeak(lease,receipt) {
    return write(time=>{
      const row=find.get(id(lease));
      if (row?.state!=='settled' || !db.prepare(
        'SELECT 1 FROM worker_memory_gap WHERE lease=? AND profile=? AND peak IS NULL'
      ).get(lease,row.profile)) return false;
      const linked=assigned.get(lease);
      check(receipt?.memory===undefined && (linked ? linked.attempt===id(receipt.attempt)
        : receipt.attempt===undefined));
      const peak=finalPeak(lease,receipt);
      check(db.prepare('UPDATE worker_memory_gap SET peak=? WHERE lease=? AND peak IS NULL')
        .run(peak,lease).changes===1);
      decisions.run(row.task,row.device,time,'memory-recovered',lease);
      return true;
    });
  }
  function release(lease,receipt) {
    return write(time=>{
      const row=find.get(id(lease));
      if (!row || !['held','active','orphan'].includes(row.state)) return false;
      if (row.state==='held') {
        db.prepare("UPDATE worker_reservation SET state='cancelled' WHERE lease=?").run(lease);
      } else {
        check(receipt?.stopped===true);
        const linked=assigned.get(lease);
        if (linked) check(linked.attempt && receipt.attempt===linked.attempt &&
          ['finished','cancelled'].includes(claimState(row,linked.attempt)));
        const resetAt=amount(receipt.resetAt,1);
        check(resetAt>=row.resetAt && resetAt>time && (time>=row.resetAt || resetAt===row.resetAt));
        const peak=finalPeak(lease,receipt);
        db.prepare("UPDATE worker_reservation SET state='settled',units=?,micros=?,resetAt=? WHERE lease=?")
          .run(amount(receipt.units),amount(receipt.micros),resetAt,lease);
        if (peak===null) {
          db.prepare(`INSERT INTO worker_memory_gap(lease,profile,afterSample)
            SELECT ?,?,coalesce(max(sample),0) FROM worker_peaks WHERE profile=?`)
            .run(lease,row.profile,row.profile);
          decisions.run(row.task,row.device,time,'memory-unavailable',lease);
        } else add.run(row.profile,peak);
      }
      decisions.run(row.task,row.device,time,row.state==='held'?'cancelled':'settled',lease);
      return true;
    });
  }
  const audit=task=>db.prepare('SELECT device,at,reason,lease FROM worker_decision WHERE task=? ORDER BY seq').all(id(task));
  return Object.freeze({record,observeTree,sampleRun,watchRun,recoverPeak,recordRate,recordAccountUsage,refreshCodexUsage,recordPressure,predict,reviewModels,reserve,assign,start,launchAssigned,launchPreparedAssigned,launchSummaryAssigned,release,audit});
}
