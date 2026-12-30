import Foundation
import CryptoKit

struct Steering: Codable, Equatable {
    let commandId, runId, attemptId, steerId: String
    private(set) var accepted = false
    var lookup: [String:String] {
        ["action":"steerStatus","commandId":commandId,"runId":runId,"attemptId":attemptId,"steerId":steerId]
    }
    func bytes(_ grant: StartChallenge, host:String, room:String, text:String) throws -> Data {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        let ids = [host,room,commandId,runId,attemptId,steerId,grant.projectId,grant.checkoutId,grant.taskId,grant.nonce]
        guard ids.allSatisfy({ UUID(uuidString:$0)?.uuidString.lowercased() == $0 }),
              !text.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty, !text.utf8.contains(0),
              text.utf8.count <= 16384, grant.expires > now, grant.expires <= now + 60000 else {
            throw URLError(.badServerResponse)
        }
        let digest = SHA256.hash(data:Data(text.utf8)).map { String(format:"%02x",$0) }.joined()
        return Data(["organis-lab-codex-steer-v1",host,room,commandId,runId,attemptId,steerId,
                     digest,grant.projectId,grant.checkoutId,grant.taskId,grant.nonce,String(grant.expires)]
                    .joined(separator:"/").utf8)
    }
    mutating func receive(_ data:Data) throws {
        struct Answer:Decodable { let runId, attemptId, steerId, status:String }
        let answer = try JSONDecoder().decode(Answer.self,from:data)
        guard answer.runId == runId, answer.attemptId == attemptId, answer.steerId == steerId,
              ["accepted","unknown","unseen"].contains(answer.status) else { throw URLError(.badServerResponse) }
        if answer.status == "accepted" { accepted = true }
    }
}

// One protected file per host and room. Never persist input, signatures or tokens.
struct SteeringLog: Codable {
    private(set) var entries: [String:Steering] = [:]
    static func load(_ url:URL) throws -> Self {
        guard FileManager.default.fileExists(atPath:url.path) else { return Self() }
        let log = try JSONDecoder().decode(Self.self,from:Data(contentsOf:url))
        guard log.entries.allSatisfy({ $0.key == $0.value.runId }) else { throw URLError(.cannotDecodeContentData) }
        return log
    }
    mutating func save(_ ticket:Steering, to url:URL) throws {
        var next = self
        if let prior = entries[ticket.runId] {
            guard prior.commandId == ticket.commandId, prior.attemptId == ticket.attemptId,
                  (prior.accepted && !ticket.accepted && prior.steerId != ticket.steerId) ||
                  (!prior.accepted && prior.steerId == ticket.steerId)
            else { throw URLError(.badServerResponse) }
        } else if ticket.accepted { throw URLError(.badServerResponse) }
        guard try Self.load(url).entries == entries else { throw URLError(.cannotWriteToFile) }
        next.entries[ticket.runId] = ticket
        try JSONEncoder().encode(next).write(to:url,options:[.atomic,.completeFileProtection])
        self = next
    }
}

struct WaitingNotes: Codable {
    struct Note: Codable, Equatable {
        let command, run, attempt, text:String
        let prior:String?
        func matches(_ receipts:SteeringLog) -> Bool {
            let last = receipts.entries[run]
            return prior == last?.steerId && last?.accepted != false &&
                (last == nil || (last?.commandId == command && last?.attemptId == attempt))
        }
    }
    private var notes: [String:Note] = [:]
    static func load(_ url:URL) throws -> Self {
        guard FileManager.default.fileExists(atPath:url.path) else { return Self() }
        let result = try JSONDecoder().decode(Self.self,from:Data(contentsOf:url))
        guard result.notes.allSatisfy({ $0.key == $0.value.run && valid($0.value.text) })
        else { throw URLError(.cannotDecodeContentData) }
        return result
    }
    static func valid(_ text:String) -> Bool {
        !text.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty &&
        !text.utf8.contains(0) && text.utf8.count <= 16384
    }
    func text(_ command:String, _ run:String, _ attempt:String, _ receipts:SteeringLog) -> String? {
        guard let note = notes[run], note.command == command, note.attempt == attempt,
              note.matches(receipts) else { return nil }
        return note.text
    }
    mutating func edit(_ command:String, _ run:String, _ attempt:String, _ text:String?,
                       receipts:SteeringLog, file:URL) throws {
        var next = self
        if let prior = notes[run], prior.command != command || prior.attempt != attempt {
            throw URLError(.badServerResponse)
        }
        if let text {
            let note = Note(command:command,run:run,attempt:attempt,text:text,prior:receipts.entries[run]?.steerId)
            guard Self.valid(text), note.matches(receipts) else { throw URLError(.badServerResponse) }
            next.notes[run] = note
        } else { next.notes.removeValue(forKey:run) }
        try replace(next,file)
    }
    // A crash between writing the receipt and deleting the draft must never
    // surface an already submitted instruction as a fresh draft.
    mutating func purge(_ receipts:SteeringLog, file:URL) throws {
        var next = self
        next.notes = notes.filter { $0.value.matches(receipts) }
        if next.notes.count != notes.count { try replace(next,file) }
    }
    private mutating func replace(_ next:Self,_ file:URL) throws {
        guard try Self.load(file).notes == notes else { throw URLError(.cannotWriteToFile) }
        try JSONEncoder().encode(next).write(to:file,options:[.atomic,.completeFileProtection])
        self = next
    }
}

#if targetEnvironment(simulator)
import SwiftUI
struct SteerSheet:View {
    let room:Room
    let entry:Entry
    @State private var text = ""
    @State private var review: (Steering,StartChallenge)?
    @Environment(\.dismiss) private var dismiss
    init(room:Room,entry:Entry) {
        self.room = room
        self.entry = entry
        _text = State(initialValue:room.note(entry) ?? "")
    }
    var body: some View {
        let state = room.currentState(entry) ?? ""
        let editable = ["queued","awaiting_approval","running"].contains(state)
        NavigationStack {
            Form {
                Section("작업 · " + (Entry.labels[state] ?? "상태 확인 중")) {
                    Text(verbatim:entry.body)
                    Text("호스트 · " + (room.connection?.host ?? ""))
                    Text("방 · " + (room.connection?.room ?? ""))
                    Text("실행 · " + (entry.runId ?? ""))
                    Text("시도 · " + (entry.attemptId ?? ""))
                }.font(.footnote)
                if let (ticket,grant) = review, state == "running" {
                    Section("읽기 전용 작업에 전달할 지시") {
                        Text(verbatim:text)
                        Text("프로젝트 · " + grant.projectId).font(.footnote)
                        Text("작업 폴더 · " + grant.checkoutId).font(.footnote)
                        Text("작업 · " + grant.taskId).font(.footnote)
                        Button("생체 인증 후 한 번 전달") {
                            Task {
                                await room.sendSteer(ticket,grant,text)
                                dismiss()
                            }
                        }
                        Button("수정") { review = nil }
                    }
                } else {
                    Section("추가 지시") {
                        if editable {
                            TextEditor(text:$text).frame(minHeight:100)
                            Button("이 기기에 초안 저장") {
                                if room.editNote(entry,text) { dismiss() }
                            }.disabled(!WaitingNotes.valid(text))
                        } else { Text(verbatim:text) }
                        if room.note(entry) != nil {
                            Button("저장한 초안 삭제",role:.destructive) {
                                if room.editNote(entry,nil) { dismiss() }
                            }
                        }
                        if state == "running" {
                            Text("검토를 누르면 연결된 시험 호스트로 내용이 전송됩니다. 실행에는 별도 승인이 필요합니다.")
                                .font(.footnote)
                            Button("전달할 지시 검토") {
                                let frozen = text
                                Task {
                                    let result = await room.reviewSteer(entry,frozen)
                                    if text.utf8.elementsEqual(frozen.utf8) { review = result }
                                }
                            }.disabled(!WaitingNotes.valid(text) || !room.online)
                        } else {
                            Text(editable ? "실행이 시작되면 직접 검토하고 승인하세요. 초안은 자동 전송되지 않습니다." :
                                "이 실행에는 지시를 보낼 수 없습니다.").font(.footnote)
                        }
                    }
                }
                if !room.error.isEmpty { Text(room.error) }
            }.disabled(room.busy)
             .navigationTitle("추가 지시")
             .toolbar { Button("닫기") { dismiss() }.disabled(room.busy) }
        }.interactiveDismissDisabled(room.busy)
    }
}
#endif
