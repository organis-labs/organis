import Foundation
import CryptoKit

@main struct CheckApproval {
    static func main() throws {
        let ids = (1...8).map { "00000000-0000-4000-8000-00000000000" + String($0) }
        let expires = Int64(Date().timeIntervalSince1970 * 1000) + 30000
        let grant = StartChallenge(projectId:ids[4],checkoutId:ids[5],taskId:ids[6],nonce:ids[7],expires:expires)
        let bytes = try grant.bytes(host:ids[0],room:ids[1],command:ids[2],message:ids[3],text:"Review · 합성")
        let file = URL(fileURLWithPath:CommandLine.arguments[1])
        let ticket = Steering(commandId:ids[2],runId:ids[3],attemptId:ids[4],steerId:ids[5])
        var log = try SteeringLog.load(file)
        let local = file.appendingPathExtension("waiting")
        var drafts = try WaitingNotes.load(local)
        let queued = "대기 중 합성 지시"
        if CommandLine.arguments.count == 3 {
            let empty = SteeringLog()
            precondition(drafts.text(ids[2],ids[3],ids[4],empty) == queued)
            precondition(drafts.text(ids[2],ids[3],ids[7],empty) == nil)
            precondition(drafts.text(ids[7],ids[3],ids[4],empty) == nil)
            precondition(drafts.text(ids[2],ids[3],ids[4],log) == nil)
            precondition((try? drafts.edit(ids[2],ids[3],ids[4],queued,receipts:log,file:local)) == nil)
            try drafts.purge(log,file:local)
            let purged = try WaitingNotes.load(local)
            precondition(purged.text(ids[2],ids[3],ids[4],empty) == nil)
            var restored = log.entries[ticket.runId]!
            precondition(restored == ticket)
            precondition(Set(restored.lookup.keys) == Set(["action","commandId","runId","attemptId","steerId"]))
            precondition(restored.lookup["action"] == "steerStatus")
            func response(_ status:String, _ attempt:String) throws -> Data {
                try JSONEncoder().encode(["runId":ticket.runId,"attemptId":attempt,
                    "steerId":ticket.steerId,"status":status])
            }
            for status in ["unknown","unseen"] {
                try restored.receive(response(status,ticket.attemptId))
                precondition(!restored.accepted)
            }
            precondition((try? restored.receive(response("accepted",ids[0]))) == nil)
            let different = Steering(commandId:ids[2],runId:ids[3],attemptId:ids[4],steerId:ids[6])
            precondition((try? log.save(different,to:file)) == nil)
            try restored.receive(response("accepted",ticket.attemptId))
            try log.save(restored,to:file)
            let stable = try SteeringLog.load(file)
            precondition(stable.entries[ticket.runId]?.accepted == true)
            precondition((try? log.save(ticket,to:file)) == nil)
            try drafts.edit(ids[2],ids[3],ids[4],queued,receipts:log,file:local)
            precondition(drafts.text(ids[2],ids[3],ids[4],log) == queued)
            try drafts.edit(ids[2],ids[3],ids[4],nil,receipts:log,file:local)
            precondition(drafts.text(ids[2],ids[3],ids[4],log) == nil)
            try log.save(different,to:file)
            print("Steering receipt restored without resubmission")
            return
        }
        precondition(!WaitingNotes.valid(String(repeating:"가",count:5462)))
        precondition(!WaitingNotes.valid(" "))
        try drafts.edit(ids[2],ids[3],ids[4],queued,receipts:log,file:local)
        try log.save(ticket,to:file)
        let steer = try ticket.bytes(grant,host:ids[0],room:ids[1],text:"Review · 합성")
        let stop = try grant.stopBytes(host:ids[0],room:ids[1],command:ids[2],run:ids[3],attempt:ids[4],cancel:ids[5])
        precondition((try? grant.stopBytes(host:ids[0],room:ids[1],command:ids[2],run:ids[3],attempt:ids[4],cancel:"")) == nil)
        let key = Curve25519.Signing.PrivateKey()
        print(key.publicKey.rawRepresentation.base64EncodedString(),try key.signature(for:bytes).base64EncodedString(),expires,try key.signature(for:steer).base64EncodedString(),try key.signature(for:stop).base64EncodedString())
    }
}
