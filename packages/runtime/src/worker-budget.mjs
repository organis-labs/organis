// One local authority per realm. Trusted controller owns the snapshot, policy,
// measurements and stop evidence. This module never launches or stops a worker.
// Capacity vectors are integer MiB, millicores, GPU MiB and execution slots.
// Observed load includes CI. Double-counting observed reservations is conservative.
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

export function workerBudget(db,{now=Date.now,authorize}) {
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
    CREATE TABLE IF NOT EXISTS worker_decision (
      seq INTEGER PRIMARY KEY, task TEXT NOT NULL, device TEXT NOT NULL,
      at INTEGER NOT NULL, reason TEXT NOT NULL, lease TEXT
    ) STRICT;
  `);
  const add = db.prepare('INSERT INTO worker_peaks(profile,peak) VALUES (?,?)');
  const history = db.prepare('SELECT peak FROM worker_peaks WHERE profile=? ORDER BY sample DESC LIMIT 100');
  const busy = "state IN ('held','active','orphan')";
  const find = db.prepare('SELECT * FROM worker_reservation WHERE lease=?');
  const decisions = db.prepare('INSERT INTO worker_decision(task,device,at,reason,lease) VALUES (?,?,?,?,?)');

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

  function record(job,{parentMiB,childrenMiB}) {
    // Simultaneous parent and aggregate child memory at peak, not cumulative samples.
    add.run(profile(job),amount(amount(parentMiB,1)+amount(childrenMiB)));
  }
  function predict(job) {
    const samples=history.all(profile(job)).map(row=>row.peak);
    const latest=samples[0] ?? 0;
    samples.sort((a,b)=>a-b);
    const p95=samples[Math.ceil(samples.length*0.95)-1] ?? 0;
    // Require at least one twenty-sample window. A recent overshoot affects
    // the next admission immediately, even when it falls above P95.
    return {samples:samples.length,confident:samples.length>=20,p95,ram:Math.max(p95,latest)};
  }

  // A single device is proposed by the host. Automatic mode needs an explicit
  // grant for this exact account/model/device. Alternatives are display-only.
  // Quota.used is external usage only. Local settlements are added separately.
  function evaluate(job,device,quota,time,held=null) {
    const task=id(job.task), target=id(device.id), account=id(job.account), model=id(job.model);
    const mode=job.mode ?? 'manual';
    check(mode==='manual' || mode==='automatic');
    const spec=JSON.stringify([task,target,account,model,mode,id(job.kind),amount(job.inputBytes),
      amount(job.contextTokens),amount(job.cpu,1),amount(job.gpu),amount(job.units,1),amount(job.micros)]);
    const estimate=predict(job);
    const decision=(reason,lease=null,extra={})=>{
      decisions.run(task,target,time,reason,lease);
      return {reason,lease,estimate,...extra};
    };
    if (held) {
      const input=db.prepare('SELECT * FROM worker_start_input WHERE lease=?').get(held.lease);
      if (!input || input.spec!==spec || quota.resetAt!==held.resetAt) return decision('lease-scope');
      if (device.at<input.observed || quota.at<input.quoted) return decision('stale');
    }
    const policy=authorize(Object.freeze({task,account,model,device:target,mode}));
    if (policy?.allowed!==true || (mode==='automatic' && policy.automatic!==true)) return decision('permission');
    if (!estimate.confident) return decision('uncertain');
    if (device.paused!==false) return decision('paused');
    const validUntil=device.pressureExpires===undefined ? Number.MAX_SAFE_INTEGER : amount(device.pressureExpires);
    if (validUntil<=time) return decision('stale');
    if (quota.account!==account || quota.model!==model) return decision('quota-scope');
    if ([device,quota].some(s=>amount(s.at)>time || time-s.at>30_000) ||
        amount(quota.resetAt)<=time) return decision('stale');
    // A shifted reset boundary must not hide settled debits from this window.
    if (db.prepare(`SELECT 1 FROM worker_reservation WHERE account=? AND model=?
        AND state IN ('settled','held','active','orphan') AND resetAt>? AND resetAt<>?`)
      .get(account,model,time,quota.resetAt)) return decision('quota-window');
    if (db.prepare(`SELECT 1 FROM worker_reservation WHERE task=? AND lease<>? AND ${busy}`).get(task,held?.lease ?? '')) return decision('busy');
    const reserved=db.prepare(`SELECT coalesce(sum(ram),0) ram,coalesce(sum(cpu),0) cpu,
      coalesce(sum(gpu),0) gpu,coalesce(sum(slots),0) slots
      FROM worker_reservation WHERE device=? AND lease<>? AND ${busy}`).get(target,held?.lease ?? '');
    const need={ram:Math.max(estimate.ram,held?.ram ?? 0),cpu:amount(job.cpu,1),gpu:amount(job.gpu),slots:1};
    for (const key of resources) {
      const free=amount(device.total[key])-amount(device.used[key])-amount(device.safety[key])-reserved[key];
      if (free<need[key]) return decision(key);
    }
    const spent=db.prepare(`SELECT coalesce(sum(units),0) units,coalesce(sum(micros),0) micros
      FROM worker_reservation WHERE account=? AND model=? AND lease<>? AND
      (${busy} OR (state='settled' AND resetAt=?))`).get(account,model,held?.lease ?? '',quota.resetAt);
    const units=amount(job.units,1), micros=amount(job.micros);
    if (micros>0 && policy.paid!==true) return decision('paid-approval');
    const remaining=amount(quota.limit)-amount(quota.used)-spent.units-units;
    const funds=amount(quota.limitMicros)-amount(quota.usedMicros)-spent.micros-micros;
    const warning={resetAt:quota.resetAt,options:['wait','review-alternatives']};
    if (remaining<0 || funds<0) return decision(remaining<0?'quota':'cost',null,warning);
    if (held) {
      const checked=amount(now());
      if (checked<time || checked>=held.expires || checked>=validUntil) return decision('stale');
      db.prepare("UPDATE worker_reservation SET state='active',ram=? WHERE lease=?")
        .run(need.ram,held.lease);
      return decision('started',held.lease);
    }
    const lease=randomUUID();
    const expires=Math.min(amount(time+30_000),validUntil,quota.resetAt,device.at+30_000,quota.at+30_000);
    if (expires<=time) return decision('stale');
    db.prepare(`INSERT INTO worker_reservation VALUES (?,?,?,?,?,?,?,?,'held',?,?,?,?,?,?)`)
      .run(lease,task,target,profile(job),account,model,quota.resetAt,expires,
        need.ram,need.cpu,need.gpu,need.slots,units,micros);
    const near=remaining<=quota.limit/10 || (micros>0 && funds<=quota.limitMicros/10);
    db.prepare('INSERT INTO worker_start_input VALUES (?,?,?,?)').run(lease,spec,device.at,quota.at);
    return decision('reserved',lease,{expires,...(near?warning:{})});
  }

  function reserve(job,device,quota) {
    return write(time=>evaluate(job,device,quota,time));
  }

  // A reservation alone never permits a start. The trusted supervisor must
  // hold the execution claim and supply current measurements and quota.
  function start(lease,job,device,quota) {
    return write(time=>{
      const held=find.get(id(lease));
      if (held?.state!=='held') return false;
      if (!job || !device || !quota) {
        decisions.run(held.task,held.device,time,'missing-observation',lease);
        return false;
      }
      return evaluate(job,device,quota,time,held).reason==='started';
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
        const resetAt=amount(receipt.resetAt,1);
        check(resetAt>=row.resetAt && resetAt>time && (time>=row.resetAt || resetAt===row.resetAt));
        const peak=amount(amount(receipt.parentMiB,1)+amount(receipt.childrenMiB));
        db.prepare("UPDATE worker_reservation SET state='settled',units=?,micros=?,resetAt=? WHERE lease=?")
          .run(amount(receipt.units),amount(receipt.micros),resetAt,lease);
        add.run(row.profile,peak);
      }
      return true;
    });
  }
  const audit=task=>db.prepare('SELECT device,at,reason,lease FROM worker_decision WHERE task=? ORDER BY seq').all(id(task));
  return Object.freeze({record,predict,reserve,start,release,audit});
}
