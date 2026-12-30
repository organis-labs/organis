import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { groupWorktrees, indexCoverage } from './worktrees.mjs';
import { RuntimeError } from './contracts.mjs';

const limit = 256 * 1024;
const marker = '<!-- local-handoff-v1 -->';

const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function unchanged(original, current) {
  return original.dev === current.dev && original.ino === current.ino && original.mode === current.mode &&
    original.ctimeNs === current.ctimeNs && original.mtimeNs === current.mtimeNs &&
    original.size === current.size && original.nlink === current.nlink;
}

// Only two fixed filenames in a trusted local checkout. Never follow references,
// interpret Markdown as instructions, or create the context directory.
async function readNote(context, directory, name) {
  const file = path.join(context, name);
  try {
    const entry = await fs.lstat(file, { bigint: true });
    if (!entry.isFile() || !entry.ino || entry.nlink !== 1n) return { state: 'unsafe' };
    if (entry.size > BigInt(limit)) return { state: 'oversize' };
    // O_NOFOLLOW only protects the final component and isn't available everywhere.
    // Check both the open descriptor and its parent before reading any bytes.
    if (!unchanged(directory, await fs.lstat(context, { bigint: true }))) return { state: 'unsafe' };
    const handle = await fs.open(file, readFlags);
    try {
      const stable = async () => {
        const opened = await handle.stat({ bigint: true });
        return opened.isFile() && unchanged(entry, opened) &&
          unchanged(entry, await fs.lstat(file, { bigint: true })) &&
          unchanged(directory, await fs.lstat(context, { bigint: true }));
      };
      if (!await stable()) return { state: 'unsafe' };
      const bytes = Buffer.alloc(limit + 1);
      let used = 0;
      while (used < bytes.length) {
        const { bytesRead } = await handle.read(bytes, used, bytes.length - used);
        if (!bytesRead) break;
        used += bytesRead;
      }
      if (used > limit) return { state: 'oversize' };
      if (BigInt(used) !== entry.size || !await stable()) return { state: 'unsafe' };
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used));
      if (text.includes('\0')) return { state: 'invalid' };
      return { state: 'ok', text: text.replaceAll('\r\n', '\n') };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error.code === 'ELOOP' || error.code === 'ENXIO') return { state: 'unsafe' };
    if (error.code === 'ENOENT') return { state: 'missing' };
    return { state: error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA' ? 'invalid' : 'unreadable' };
  }
}

function parseCurrent(text) {
  const sections = new Map();
  let section;
  let duplicate = false;
  for (const line of text.split('\n')) {
    const heading = /^##\s+(.+)$/.exec(line);
    if (heading) {
      section = heading[1].trim();
      if (sections.has(section)) duplicate = true;
      sections.set(section, []);
    } else if (section && line.trim()) {
      sections.get(section).push(line.trim().replace(/^[-*]\s+/, ''));
    }
  }
  const value = key => sections.get(key)?.join('\n') || null;
  const context = sections.get('Context') ?? [];
  const field = name => {
    const matches = context.filter(line => line.startsWith(name + ': '));
    return matches.length === 1 ? matches[0].slice(name.length + 2).trim() : null;
  };
  const current = {
    goal: value('Current Goal'), status: value('Status'), next: value('Next Actions'),
    taskId: field('Task'), commit: field('Commit'), changes: field('Changes'),
    verification: value('Verification')
  };
  const marked = text.startsWith('<!-- local-handoff-');
  const valid = current.goal && current.status && !duplicate;
  const versioned = text.startsWith(marker + '\n') && current.taskId && current.next &&
    /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(current.commit) &&
    /^(clean|sha256:[a-f0-9]{64})$/.test(current.changes) &&
    / \((pass|fail|not-run)\)$/.test(current.verification);
  const state = !valid ? 'invalid' : marked ? (versioned ? 'v1' : 'invalid')
    : current.taskId ? 'manual' : 'legacy';
  return { state, ...current };
}

export async function readHandoff(checkout) {
  if (!path.isAbsolute(checkout)) throw new RuntimeError('INVALID_ARGUMENT', 'Use an absolute checkout path.');
  const context = path.join(checkout, '.ai-context');
  let directory;
  try {
    directory = await fs.lstat(context, { bigint: true });
    if (!directory.isDirectory() || !directory.ino) return { state: 'unsafe' };
  } catch (error) {
    return { state: error.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
  const [note, journal] = await Promise.all(['current.md', 'journal.md'].map(name => readNote(context, directory, name)));
  const current = note.state === 'ok' ? parseCurrent(note.text) : note;
  const recent = journal.state === 'ok'
    ? { state: 'ok', tail: journal.text.trim().slice(-2048) }
    : journal;
  return { state: 'available', current, journal: recent };
}

export async function inspectCheckout(directory,patchPaths) {
  const { groups } = await groupWorktrees([directory]);
  if (!groups.length) throw new RuntimeError('INVALID_ARGUMENT', 'Cannot inspect the selected Git checkout.');
  const [checkout] = groups[0].checkouts;
  if (checkout.dirty && patchPaths!==undefined) {
    // Explicit, locally approved paths only. Keep contents out of the preview.
    const {capturePatch}=await import('./transfer-patch.mjs');
    const patch=await capturePatch(checkout.path,patchPaths);
    if (patch.commit!==checkout.commit) throw new RuntimeError('INVALID_ARGUMENT','Checkout changed.');
    checkout.changes=patch.changes;
  } else if (!checkout.dirty) {
    const coverage = await indexCoverage(checkout.path);
    if (coverage !== 'complete') checkout.incompleteIndex = true;
  }
  return checkout;
}

export async function previewTask(directory,patchPaths) {
  const checkout = await inspectCheckout(directory,patchPaths);
  const handoff = await readHandoff(checkout.path);
  const record = handoff.current;
  let comparison = 'unknown';
  if (checkout.incompleteIndex || checkout.dirty || (record?.state === 'v1' && record.changes !== 'clean')) {
    comparison = 'transfer-required';
  } else if (record?.state === 'v1' && checkout.commit) {
    comparison = checkout.commit === record.commit ? 'same-commit' : 'different-commit';
  }
  return { checkout, handoff, comparison };
}
