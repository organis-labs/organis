import {resumeCutover} from './cutover.mjs';
import {mobileScope,uuid} from './mobile-packet.mjs';
import {RuntimeError} from './contracts.mjs';

function check(ok) {
  if (!ok) throw new RuntimeError('SCOPE_DENIED','Mobile recovery scope or receipt unavailable.');
}

// Trusted host wiring only. Never accept an outcome or a receipt from the UI.
// This journal describes delivery to the room, not execution of an agent task.
export function mobileDelivery(db,session,client,room,witness) {
  const scope=mobileScope(session);
  const gate=resumeCutover(db,{...scope,feature:'control'},witness);
  function matches(item) {
    check(Object.entries(scope).every(([field,value])=>item?.[field]===value));
  }
  function begin(packet,{writer,epoch,decision}) {
    matches(packet);
    const command=uuid(packet.commandId);
    check(decision==='approved' && client.verifyAttempt(packet)===true);
    return gate.begin({command,writer,epoch,decision,inputDigest:packet.digest});
  }
  function recover(command) {
    const local=client.status(uuid(command));
    const pending=gate.unresolved().find(row=>row.command===command);
    if (!pending) return {state:'no-pending-attempt'};
    const receipt=room.lookup(command);
    if (!receipt) return {state:'uncertain'};
    matches(receipt);
    check(receipt.commandId===command && receipt.messageId===local.messageId);
    // Persist the phone result first. A crash between commits leaves the
    // writer blocked. Re-reading the same receipt is safe on either side.
    const restored=client.reconcile(receipt);
    check(restored.state==='acknowledged' || restored.state==='rejected');
    const outcome=restored.state==='acknowledged'?'applied':'not-applied';
    gate.reconcile({...pending,inputDigest:receipt.digest,outcome});
    return {state:restored.state,outcome};
  }
  return Object.freeze({begin,recover});
}
