// Ephemeral loopback identities for the status integration tests only.
import {execFileSync} from 'node:child_process';
import {X509Certificate,createHash} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

export function statusCertificates() {
  const cwd=mkdtempSync(join(tmpdir(),'status-certs-'));
  const read=name=>readFileSync(join(cwd,name));
  const run=(...args)=>execFileSync('openssl',args,{cwd,stdio:'ignore',timeout:10000});
  try {
    writeFileSync(join(cwd,'test.cnf'),[
      '[req]','prompt=no','distinguished_name=dn','[dn]','CN=Fixture',
      '[root]','basicConstraints=critical,CA:TRUE','keyUsage=critical,keyCertSign',
      '[server]','subjectAltName=IP:127.0.0.1','extendedKeyUsage=serverAuth',
      '[client]','extendedKeyUsage=clientAuth'
    ].join('\n'));
    const generate=['-config','test.cnf','-new','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1','-nodes'];
    run('req',...generate,'-x509','-days','1','-extensions','root','-keyout','ca.key','-out','ca.crt');
    function leaf(name,role,serial) {
      run('req',...generate,'-subj','/CN='+name,'-keyout','key','-out','leaf.csr');
      run('x509','-req','-in','leaf.csr','-CA','ca.crt','-CAkey','ca.key','-set_serial',String(serial),
        '-days','1','-extfile','test.cnf','-extensions',role,'-out','leaf.crt');
      const cert=read('leaf.crt');
      return {ca:read('ca.crt'),key:read('key'),cert,
        fingerprint:createHash('sha256').update(new X509Certificate(cert).raw).digest('hex')};
    }
    return {server:leaf('server','server',1),client:leaf('client','client',2),other:leaf('other','client',3)};
  } finally {rmSync(cwd,{recursive:true,force:true});}
}
