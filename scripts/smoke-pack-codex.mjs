// Manual integration test. Only synthetic templates in a fresh profile.
// Supply the native binary, not a wrapper that loads a user's shell profile.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import {cpSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {isAbsolute,join} from 'node:path';
import {createInterface} from 'node:readline';
import {packCommand} from '../apps/cli/src/pack.mjs';
import {skillTemplates} from '../packages/runtime/src/skill-pack.mjs';

const exe=process.argv[2];
if (process.platform!=='darwin' || !exe || !isAbsolute(exe)) {
  throw Error('Supply an absolute native Codex CLI path on macOS.');
}
const home=realpathSync(mkdtempSync(join(tmpdir(),'organis-discovery-')));
const profile=join(home,'profile'),codex=join(home,'.codex'),work=join(home,'work');
const skills=join(codex,'skills'),slot=join(skills,'organis');
const {publicKey,privateKey}=generateKeyPairSync('ed25519');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const catalog=Object.keys(skillTemplates);
const common=[profile,'codex','2'];

async function prepare(version,names) {
  const manifest={schema:'organis-pack-v1',id:'review-basics',source:'organis-fixtures',
    license:'CC0-1.0',redistributable:true,version,os:['darwin'],tool:'codex',minToolApi:2,
    permissions:['workspace.read'],items:names.map(id=>({
      id,content:skillTemplates[id],sha256:hash(skillTemplates[id])
    }))};
  const signature=sign(null,Buffer.from(JSON.stringify(manifest)),privateKey).toString('base64');
  const bytes=Buffer.from(JSON.stringify({manifest,signature}));
  const file=join(home,'bundle-'+version);
  writeFileSync(file,bytes,{flag:'wx'});
  await packCommand(['apply',...common,file],review=>review.digest===hash(bytes));
  const result=await packCommand(['export',...common]);
  assert.ok(result.valid);
  assert.deepEqual(result.applied,names);
  return join(profile,result.directory);
}

async function discover(expected,disabled=null) {
  const child=spawn(exe,['app-server','--listen','stdio://','-c','analytics.enabled=false',
    '-c','cli_auth_credentials_store="file"'],{cwd:work,stdio:['pipe','pipe','ignore'],
    env:{HOME:home,CODEX_HOME:codex,PATH:'/usr/bin:/bin',TMPDIR:home,LANG:'en_US.UTF-8'}});
  const closed=new Promise(resolve=>child.once('close',resolve));
  child.on('error',()=>child.stdout.destroy());
  child.stdin.on('error',()=>child.stdout.destroy());
  const timer=setTimeout(()=>child.kill('SIGKILL'),15000);
  const lines=createInterface({input:child.stdout});
  const send=value=>child.stdin.write(JSON.stringify(value)+'\n');
  try {
    send({id:1,method:'initialize',params:{clientInfo:{name:'organis_test',title:null,version:'1.0.0'},capabilities:null}});
    for await (const line of lines) {
      const message=JSON.parse(line);
      if (message.error) throw Error('Codex discovery request rejected.');
      if (message.id===1) {
        send({method:'initialized',params:{}});
        send({method:'skills/list',id:2,params:{cwds:[work],forceReload:true}});
      } else if (message.id===2) {
        const [entry]=message.result.data;
        assert.ok(entry.cwd===work,'Wrong discovery scope');
        assert.equal(entry.errors.length,0);
        const actual=entry.skills.filter(item=>catalog.includes(item.name));
        assert.deepEqual(actual.map(s=>s.name).sort(),[...expected].sort());
        for (const item of actual) {
          assert.equal(item.enabled,item.name!==disabled);
          assert.equal(item.scope,'user');
          assert.ok(item.description===skillTemplates[item.name],'Unexpected template description');
          assert.ok(item.path===join(slot,item.name,'SKILL.md'),'Unexpected skill origin');
        }
        console.log('Detected',actual.length,'fixture skills, enabled',actual.filter(item=>item.enabled).length);
        return;
      }
    }
    throw Error('No discovery response.');
  } finally {
    lines.close();
    child.stdin.end();
    try { await closed; } finally { clearTimeout(timer); }
  }
}

try {
  mkdirSync(work);
  mkdirSync(skills,{recursive:true});
  await packCommand(['init',profile,publicKey.export({format:'der',type:'spki'}).toString('base64')]);
  const first=catalog.slice(0,2),second=catalog.slice(1);
  const v1=await prepare(1,first);
  await discover([]);
  cpSync(v1,slot,{recursive:true,errorOnExist:true,force:false});
  await discover(first);
  // A device-only opt-out must survive replacement of a shared template.
  const config=join(codex,'config.toml');
  const disabled=first[1];
  const override='[[skills.config]]\npath = '+JSON.stringify(join(slot,disabled,'SKILL.md'))+'\nenabled = false\n';
  writeFileSync(config,override,{flag:'wx'});
  await discover(first,disabled);
  const v2=await prepare(2,second);
  const backup=join(home,'backup');
  renameSync(slot,backup);
  cpSync(v2,slot,{recursive:true,errorOnExist:true,force:false});
  await discover(second,disabled);
  renameSync(slot,join(home,'retired'));
  renameSync(backup,slot);
  for (const name of first) assert.deepEqual(readFileSync(join(slot,name,'SKILL.md')),readFileSync(join(v1,name,'SKILL.md')));
  await discover(first,disabled);
  assert.ok(readFileSync(config,'utf8')===override,'Local override changed');
} finally {
  rmSync(home,{force:true,recursive:true,maxRetries:4});
}
