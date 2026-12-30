import { GeneralEncrypt, generalDecrypt, CompactSign, compactVerify, calculateJwkThumbprint, exportJWK, base64url } from 'jose';

const encode = value => new TextEncoder().encode(JSON.stringify(value));
const decode = bytes => JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes));
const typ = 'organis-vault-v1';
const alg = 'RSA-OAEP-256';
const enc = 'A256GCM';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const limit = 8 * 1024 * 1024;

function check(value) {
  if (!value) throw new Error('Invalid vault input or policy');
}

function id(value) {
  check(typeof value === 'string' && value.length <= 256 && value.trim() === value && value.length);
  return value;
}

async function fingerprint(key) {
  check(key instanceof CryptoKey && key.type === 'public');
  return calculateJwkThumbprint(await exportJWK(key));
}

// The caller supplies the current trusted local policy, never one from the relay.
// Snapshot everything before the first await, including the recipient ordering.
async function snapshot(policy, ref) {
  const {realmId, logicalProjectId, epoch, writer, devices, recovery} = policy;
  const {recordId, kind} = ref;
  check(Number.isSafeInteger(epoch) && epoch > 0 && epoch === ref.epoch);
  check(kind === 'record' || kind === 'attachment' || (policy.syncSpace && kind === 'tombstone'));
  check(Array.isArray(devices) && devices.length > 0 && devices.length <= 32);
  const recipients = [...devices, recovery];
  const context = [typ, id(realmId), id(logicalProjectId), epoch, id(recordId), kind];
  check(writer?.algorithm?.name === 'Ed25519');
  for (const key of recipients) {
    check(key?.algorithm?.name === 'RSA-OAEP' && key.algorithm.hash.name === 'SHA-256'
      && key.algorithm.modulusLength >= 2048 && key.usages.includes('encrypt'));
  }
  const ids = await Promise.all(recipients.map(fingerprint));
  check(new Set(ids).size === ids.length);
  context.push(await fingerprint(writer), ids.pop(), ids.sort());
  return {recipients, writer, context: JSON.stringify(context)};
}

async function seal(policy, ref, bytes, signingKey) {
  check(bytes instanceof Uint8Array && bytes.length <= limit);
  const header = {alg:'EdDSA', typ};
  if (policy.syncSpace !== undefined) {
    check(typeof ref.recordId === 'string' && uuid.test(ref.recordId));
    Object.assign(header, {space:policy.syncSpace,epoch:ref.epoch,recordId:ref.recordId,kind:ref.kind});
  }
  const body = base64url.encode(bytes);
  const {recipients, writer, context} = await snapshot(policy, ref);
  const builder = new GeneralEncrypt(encode({context, body})).setProtectedHeader({alg, enc, typ});
  for (const recipient of recipients) builder.addRecipient(recipient);
  const encrypted = await builder.encrypt();
  const envelope = await new CompactSign(encode(encrypted))
    .setProtectedHeader(header).sign(signingKey);
  await compactVerify(envelope, writer, {algorithms:['EdDSA'], typ});
  return envelope;
}

export async function open(policy, ref, envelope, privateKey) {
  check(typeof envelope === 'string' && envelope.length <= 3 * limit);
  const {writer, context, recipients} = await snapshot(policy, ref);
  const {payload, protectedHeader:outer} = await compactVerify(envelope, writer, {algorithms:['EdDSA'], typ});
  check(outer.space === policy.syncSpace);
  if (outer.space !== undefined) check(outer.recordId === ref.recordId && outer.kind === ref.kind && outer.epoch === ref.epoch);
  const encrypted = decode(payload);
  check(encrypted.recipients.length === recipients.length);
  const {plaintext, protectedHeader} = await generalDecrypt(encrypted, privateKey, {
    keyManagementAlgorithms:[alg], contentEncryptionAlgorithms:[enc],
  });
  check(protectedHeader.typ === typ);
  const decoded = decode(plaintext);
  check(decoded.context === context && typeof decoded.body === 'string');
  const bytes = base64url.decode(decoded.body);
  check(bytes.length <= limit);
  return bytes;
}

// One instance per trusted local project. Persist the latest authorized epoch
// externally before resuming after restart. No key discovery from envelopes.
export async function createVault(initial, {authorizeHistory} = {}) {
  async function pin(policy) {
    const copy = Object.freeze({...policy, devices:Object.freeze([...policy.devices])});
    if (copy.syncSpace !== undefined) check(typeof copy.syncSpace === 'string' && uuid.test(copy.syncSpace));
    await snapshot(copy, {epoch:copy.epoch, kind:'record', recordId:'validation'});
    return copy;
  }
  let active = await pin(initial);
  let rotating = false;
  let generation = Symbol();
  const listeners = new Set();
  async function openCurrent(started, policy, ref, envelope, privateKey) {
    check(!rotating && started === generation);
    const bytes = await open(policy, ref, envelope, privateKey);
    if (started !== generation) {
      bytes.fill(0);
      throw new Error('Vault policy changed; retry');
    }
    return bytes;
  }
  return Object.freeze({
    syncSpace: active.syncSpace,
    realmId: active.realmId,
    logicalProjectId: active.logicalProjectId,
    guardGeneration() {
      check(!rotating);
      const started = generation;
      return () => {
        if (started !== generation) throw new Error('Vault policy changed; retry');
      };
    },
    onRotation(listener) {
      check(!rotating && typeof listener === 'function');
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async rotate(policy) {
      check(!rotating);
      rotating = true;
      generation = Symbol();
      try {
        for (const listener of [...listeners]) {
          try { listener(); } catch { /* One view must not prevent other views from locking. */ }
        }
        const next = await pin(policy);
        check(next.syncSpace === active.syncSpace && next.realmId === active.realmId && next.logicalProjectId === active.logicalProjectId
          && next.epoch === active.epoch + 1);
        active = next;
      } finally {
        rotating = false;
      }
    },
    async seal(ref, bytes, signingKey) {
      check(!rotating);
      const started = generation;
      const encrypted = await seal(active, ref, bytes, signingKey);
      check(started === generation);
      return encrypted;
    },
    // Explicitly authorized recovery only. Normal open() always uses the active epoch.
    async readRecord(ref, envelope, privateKey, purpose) {
      check(!rotating && ['search','export','upload','pull'].includes(purpose));
      const started = generation;
      let policy = active;
      if (ref.epoch !== active.epoch) {
        check(Number.isSafeInteger(ref.epoch) && ref.epoch > 0 && ref.epoch < active.epoch);
        const grant = await authorizeHistory?.(Object.freeze({
          syncSpace:active.syncSpace, realmId:active.realmId, logicalProjectId:active.logicalProjectId,
          epoch:ref.epoch, currentEpoch:active.epoch, purpose
        }));
        if (!grant?.policy || !grant.privateKey) {
          throw new Error(`Unavailable epoch ${ref.epoch} for ${purpose}; restore trusted policy and access, then retry`);
        }
        policy = await pin(grant.policy);
        check(policy.syncSpace === active.syncSpace && policy.realmId === active.realmId &&
          policy.logicalProjectId === active.logicalProjectId && policy.epoch === ref.epoch);
        privateKey = grant.privateKey;
      }
      return openCurrent(started, policy, ref, envelope, privateKey);
    },
    open(ref, envelope, privateKey) {
      return openCurrent(generation, active, ref, envelope, privateKey);
    },
  });
}


// Explicit opt-in exports. Importing these never opens storage or a transport.
export {recoveryAuthority,recoveryClient,witnessedRecoveryClient} from './recovery-authority.mjs';
export {syncStore,backupReader} from './sync.mjs';
export {collectionPolicy} from './collection-policy.mjs';
