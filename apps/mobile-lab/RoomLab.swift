#if !targetEnvironment(simulator)
#error("Room Lab requires the iOS simulator")
#endif
import SwiftUI

enum Sample: String, Codable, CaseIterable {
    case png = "image/png"
    case binary = "application/octet-stream"
    case large = "fixture-large"
    static let small: [Sample] = [.png,.binary]
    var label: String { self == .large ? "분할 전송 · 128 KiB" : (self == .png ? "PNG 이미지" : "바이너리 파일") }
    var payload: String {
        if self == .large { return Data(repeating:42,count:131072).base64EncodedString() }
        return self == .png ? "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" : "AAECA/8="
    }
}

struct Connection: Codable, Equatable {
    static func secret(_ value: String) -> Bool {
        value.utf8.count == 64 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }
    var approvalAccount: String? = nil
    let unlink, verifyKey: String?
    var pendingRemoval: Bool { token.isEmpty }

    static let fixture = URL.documentsDirectory.appending(path:"lab.json")
    static let directory = URL.applicationSupportDirectory.appending(path:"lab-hosts")
    static func saved() throws -> [Connection] {
        let fs = FileManager.default
        guard fs.fileExists(atPath:directory.path) else { return [] }
        let urls = try fs.contentsOfDirectory(at:directory,includingPropertiesForKeys:nil)
        var hosts = [Connection]()
        for file in urls.sorted(by:{ $0.lastPathComponent < $1.lastPathComponent }) {
            let link = try JSONDecoder().decode(Self.self,from:Data(contentsOf:file))
            guard let id = link.host, UUID(uuidString:id)?.uuidString.lowercased() == id,
                  file.lastPathComponent == id + ".json",
                  UUID(uuidString:link.room)?.uuidString.lowercased() == link.room,
                  link.port > 1023, let unlink = link.unlink, secret(unlink), unlink != link.token,
                  let key = link.verifyKey, Data(base64Encoded:key)?.count == 32,
                  link.pendingRemoval || secret(link.token)
            else { throw URLError(.cannotDecodeContentData) }
            hosts.append(link)
        }
        return hosts
    }
    let host: String?
    let port: UInt16
    let token, room: String
}
struct Phase: Decodable, Equatable {
    let sequence: Int
    let state: String
}
struct ProgressRecord {
    let runId, attemptId: String
    let progress: [Phase]
}
struct PhaseRequest: Encodable {
    let action = "progress"
    let commandId, runId, attemptId: String
    let after: Int
}
struct PhasePage: Decodable {
    let commandId, runId, attemptId: String
    let through: Int
    let progress: [Phase]
}
struct RoomNotice:Decodable {
    let ticket,commandId,runId,attemptId,state:String
    let sequence:Int
    let unread:Bool?
    func matches(_ item:Entry) -> Bool {
        UUID(uuidString:ticket)?.uuidString.lowercased() == ticket &&
        commandId == item.id && runId == item.runId && attemptId == item.attemptId &&
        sequence == item.through && state == item.state &&
        ["awaiting_approval","completed","cancelled","failed","interrupted"].contains(state)
    }
}
struct Entry: Decodable, Identifiable {
    var notice:RoomNotice? = nil
    var progress: [Phase]?
    let through: Int?
    func validate(after prior: ProgressRecord?) throws -> ProgressRecord? {
        guard let runId, let attemptId else {
            guard self.runId == nil, self.attemptId == nil, prior?.runId == nil,
                  state == "acknowledged", progress == nil, through == nil else {
                throw URLError(.badServerResponse)
            }
            return nil
        }
        guard UUID(uuidString:runId) != nil, UUID(uuidString:attemptId) != nil,
              let progress, let through, through > 0 else { throw URLError(.badServerResponse) }
        guard progress.count == through else { throw URLError(.resourceUnavailable) }
        guard
              progress.first?.state == "queued", progress.last?.state == state else {
            throw URLError(.badServerResponse)
        }
        if let prior {
            guard prior.runId == runId, prior.attemptId == attemptId,
                  progress.starts(with:prior.progress) else {
                throw URLError(.badServerResponse)
            }
        }
        for (offset,phase) in progress.enumerated() {
            guard phase.sequence == offset + 1 else { throw URLError(.resourceUnavailable) }
            guard Self.labels[phase.state] != nil,
                  phase.state != "acknowledged" else { throw URLError(.badServerResponse) }
        }
        return ProgressRecord(runId:runId,attemptId:attemptId,progress:progress)
    }
    let hasAttachment: Bool
    let commandId, messageId, body, state: String
    let runId, attemptId: String?
    let ownershipRetained: Bool?
    var id: String { commandId }
    var locked: Bool { state == "interrupted" && ownershipRetained != false }
    static let labels = ["acknowledged":"전송됨", "queued":"시작 대기", "running":"진행 중",
         "awaiting_approval":"승인 대기", "cancelling":"중단 요청 중", "completed":"완료",
         "cancelled":"중단 완료", "interrupted":"실행 중단됨", "failed":"실패"]
    var label: String {
        if locked { return "종료 확인 필요" }
        return Self.labels[state] ?? "확인 필요"
    }
}
struct Receipt: Decodable {
    let commandId, messageId, roomId, state: String
}
struct Staged: Decodable {
    let commandId, messageId, roomId, packetDigest: String
}
struct Prepared: Codable {
    let commandId, messageId, roomId, packetDigest, envelope: String
}
struct UploadPosition: Decodable {
    let commandId, messageId, roomId, packetDigest: String
    let offset, total: Int?
    func matches(_ file: Prepared) -> Bool {
        commandId == file.commandId && messageId == file.messageId &&
        roomId == file.roomId && packetDigest == file.packetDigest
    }
}
struct LabMember: Decodable, Equatable {
    enum Role: String, Decodable {
        case reader, writer
        var label: String { self == .reader ? "읽기 전용" : "읽기 및 쓰기" }
    }
    let participantId: String
    let revision: Int
    let role: Role
    var next: Role { role == .reader ? .writer : .reader }
}
struct ReservedRoom: Decodable { let host, room: String }
struct ResultMismatch: Error {}
struct RoomResult: Decodable {
    let commandId, runId, attemptId: String
    let answer: String?
    func matches(_ item: Entry) -> Bool {
        item.state == "completed" && commandId == item.id && runId == item.runId && attemptId == item.attemptId
    }
}
struct Snapshot: Decodable {
    let reserved: ReservedRoom?
    let member: LabMember?
    let mentionToken: String?
    let mentioned: [String]?
    let upload: UploadPosition?
    let staged: Staged?
    let receipt: Receipt?
    var items: [Entry]
    let sample: Sample?
    let data, messageId: String?
    let result: RoomResult?
    let details:TaskDetails?
}
struct Draft: Codable {
    var mention: String?
    var id = UUID().uuidString.lowercased()
    var messageId = UUID().uuidString.lowercased()
    var sample: Sample?
    var body = ""
}
struct Outbox: Codable {
    var draft = Draft()
    var pending: Draft?
    var prepared: Prepared?
    var saved: [Draft]?
    static let limit = 25
    var valid: Bool {
        let entries = (saved ?? []) + [draft] + (pending.map { [$0] } ?? [])
        return (saved?.count ?? 0) <= Self.limit &&
            Set(entries.map { $0.id }).count == entries.count &&
            Set(entries.map { $0.messageId }).count == entries.count
    }
}
final class LocalOnly: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

@MainActor @Observable final class Room {
    let connection: Connection?
    private let session = URLSession(configuration: .ephemeral, delegate: LocalOnly(), delegateQueue: nil)
    private let file: URL
    private var outbox: Outbox
    private(set) var storageError = false
    var pending: Draft? { outbox.pending }
    var draft: Draft {
        get { outbox.draft }
        set {
            var next = outbox
            next.draft = newValue
            _ = persist(next)
        }
    }
    var saved: [Draft] { outbox.saved ?? [] }
    var hasDraft: Bool { !draft.body.isEmpty || draft.sample != nil || draft.mention != nil }
    func storeDraft() {
        guard active, !busy, hasDraft, saved.count < Outbox.limit else { return }
        var next = outbox
        next.saved = saved + [draft]
        next.draft = Draft()
        _ = persist(next)
    }
    func selectDraft(_ id:String) {
        guard active, !busy, let index = saved.firstIndex(where: { $0.id == id }) else { return }
        var next = outbox
        next.draft = saved[index]
        if hasDraft { next.saved?[index] = draft }
        else { next.saved?.remove(at:index) }
        _ = persist(next)
    }
    private func persist(_ next: Outbox) -> Bool {
        guard !storageError, next.valid else { return false }
        do {
            try JSONEncoder().encode(next).write(to:file,options:[.atomic,.completeFileProtection])
            outbox = next
            return true
        } catch {
            storageError = true
            return false
        }
    }
    private var partial: [String:ProgressRecord] = [:]
    private var seen: [String:ProgressRecord] = [:]
    var items: [Entry] = []
    private(set) var member: LabMember?
    private(set) var mentionToken: String?
    private(set) var mentioned = Set<String>()
    func display(_ entry: Entry) -> String {
        guard let mentionToken, mentioned.contains(entry.messageId) else { return entry.body }
        return entry.body.replacingOccurrences(of:mentionToken,with:"@시험 참여자")
    }
    func toggleMention() {
        draft.mention = draft.mention == nil ? mentionToken : nil
    }
    private(set) var upload: UploadPosition?
    private(set) var staged: Staged?
    var verified: [String:Sample] = [:]
    var answers: [String:String] = [:]
    var details: [String:TaskDetails] = [:]
    var busy = false
    var online = false
    static let mismatchedResult = "요청한 실행과 답변이 일치하지 않아 표시하지 않았습니다. 새로고침한 뒤 답변을 다시 열어 주세요."
    var error = ""
    private var retryAt: ContinuousClock.Instant?
    private var retryDelay = 1
    private(set) var noteFailure = false
    private var notes = WaitingNotes()
    private var notesURL:URL { file.appendingPathExtension("waiting") }
    func note(_ item:Entry) -> String? {
        guard let run = item.runId, let attempt = item.attemptId else { return nil }
        return notes.text(item.id,run,attempt,steering)
    }
    func currentState(_ item:Entry) -> String? {
        items.first { $0.id == item.id && $0.runId == item.runId && $0.attemptId == item.attemptId }?.state
    }
    func editNote(_ item:Entry,_ text:String?) -> Bool {
        guard active, !busy, !storageError, !noteFailure, let run = item.runId, let attempt = item.attemptId,
              let state = currentState(item), connection?.approvalAccount != nil,
              text == nil || ["queued","running","awaiting_approval"].contains(state)
        else { return false }
        do {
            try notes.edit(item.id,run,attempt,text,receipts:steering,file:notesURL)
            error = ""
            return true
        } catch { self.error = "기기에 초안을 저장하지 못했습니다."; return false }
    }
    private(set) var awaitingCreation = false
    private var established = false
    var noticeMessage = ""
    func openNotice(_ ticket:String) async {
        struct Reply:Decodable { let opened:RoomNotice? }
        guard active, !busy, online, !storageError, let connection,
              UUID(uuidString:ticket)?.uuidString.lowercased() == ticket else { return }
        let epoch = generation
        busy = true
        noticeMessage = ""
        let opened: RoomNotice?
        do {
            if connection.host != nil, try !Connection.saved().contains(connection) {
                throw URLError(.userAuthenticationRequired)
            }
            var req = URLRequest(url:URL(string:"http://127.0.0.1:\(connection.port)/room")!)
            req.httpMethod = "POST"
            req.timeoutInterval = 5
            req.setValue("Bearer " + connection.token,forHTTPHeaderField:"Authorization")
            req.setValue("application/json",forHTTPHeaderField:"Content-Type")
            req.httpBody = try JSONEncoder().encode(["action":"openNotice","ticket":ticket])
            let data = try await fetch(req,epoch:epoch)
            opened = try JSONDecoder().decode(Reply.self,from:data).opened
        } catch {
            busy = false
            guard active, generation == epoch else { return }
            await call("refresh")
            if active && generation == epoch { noticeMessage = "알림을 확인할 수 없습니다." }
            return
        }
        busy = false
        guard active, generation == epoch else { return }
        await call("refresh")
        guard active, generation == epoch, online else { return }
        guard let opened, opened.ticket == ticket, let current = items.first(where:{ opened.matches($0) }),
              current.notice?.ticket == ticket, current.notice?.unread == false else {
            noticeMessage = "이전 알림입니다. 최신 작업 상태를 확인하세요."
            return
        }
        noticeMessage = "알림 확인 · " + current.label
    }
    var steeringEntry: Entry?
    private(set) var steering = SteeringLog()
    private var logURL:URL { file.appendingPathExtension("steer") }
    private func canSteer(_ ticket:Steering) -> Bool {
        active && online && !storageError && !noteFailure && steering.entries[ticket.runId]?.accepted != false &&
        items.contains { $0.id == ticket.commandId && $0.runId == ticket.runId &&
                         $0.attemptId == ticket.attemptId && $0.state == "running" }
    }
    private func approvalRequest(_ values:[String:String], _ epoch:Int) async throws -> Data {
        guard let connection, active, generation == epoch, try Connection.saved().contains(connection)
        else { throw URLError(.userAuthenticationRequired) }
        var req = URLRequest(url:URL(string:"http://127.0.0.1:\(connection.port)/room")!)
        req.httpMethod = "POST"
        req.timeoutInterval = 5
        req.setValue("application/json",forHTTPHeaderField:"Content-Type")
        req.setValue("Bearer " + connection.token,forHTTPHeaderField:"Authorization")
        req.httpBody = try JSONEncoder().encode(values)
        return try await fetch(req,epoch:epoch)
    }
    func reviewSteer(_ entry:Entry,_ text:String) async -> (Steering,StartChallenge)? {
        guard !busy, let connection, let host = connection.host, connection.approvalAccount != nil,
              let run = entry.runId, let attempt = entry.attemptId else { return nil }
        let ticket = Steering(commandId:entry.id,runId:run,attemptId:attempt,steerId:UUID().uuidString.lowercased())
        guard canSteer(ticket) else { return nil }
        busy = true
        defer { busy = false }
        var values = ticket.lookup
        values["action"] = "reviewSteer"
        values["text"] = text
        do {
            let data = try await approvalRequest(values,generation)
            let grant = try JSONDecoder().decode(StartChallenge.self,from:data)
            _ = try ticket.bytes(grant,host:host,room:connection.room,text:text)
            error = ""
            return (ticket,grant)
        } catch { self.error = "실행 상태를 확인한 뒤 다시 검토하세요."; return nil }
    }
    func sendSteer(_ ticket:Steering,_ grant:StartChallenge,_ text:String) async {
        guard !busy, canSteer(ticket), let connection, let host = connection.host,
              let account = connection.approvalAccount else { return }
        let epoch = generation
        busy = true
        defer { busy = false }
        do {
            let bytes = try ticket.bytes(grant,host:host,room:connection.room,text:text)
            let signature = try await LabApproval.sign(bytes,account:account,purpose:.steer)
            guard canSteer(ticket), generation == epoch, !Task.isCancelled,
                  try Connection.saved().contains(connection),
                  try ticket.bytes(grant,host:host,room:connection.room,text:text) == bytes
            else { throw CancellationError() }
            var values = ticket.lookup
            values["action"] = "steer"
            values["text"] = text
            values["signature"] = signature
            values["nonce"] = grant.nonce
            try steering.save(ticket,to:logURL)
            // Receipt persistence fences stale drafts even if cleanup fails.
            do { try notes.purge(steering,file:notesURL) }
            catch { noteFailure = true }
            try await recordSteer(ticket,values,epoch)
        } catch {
            self.error = steering.entries[ticket.runId]?.steerId == ticket.steerId ?
                "추가 지시 접수 여부를 확인하세요." : "추가 지시를 보내지 않았습니다."
        }
    }
    private func recordSteer(_ ticket:Steering,_ values:[String:String],_ epoch:Int) async throws {
        let data = try await approvalRequest(values,epoch)
        var result = ticket
        try result.receive(data)
        if result.accepted { try steering.save(result,to:logURL) }
        error = result.accepted ? "" : "아직 접수 확인을 받지 못했습니다."
    }
    func checkSteer(_ ticket:Steering) async {
        guard !busy, !ticket.accepted, steering.entries[ticket.runId] == ticket else { return }
        busy = true
        defer { busy = false }
        do { try await recordSteer(ticket,ticket.lookup,generation) }
        catch { self.error = "추가 지시 접수 여부를 확인할 수 없습니다." }
    }
    var startReview: StartReview?
    private var active = false
    private var generation = 0
    func setActive(_ value: Bool) {
        guard active != value else { return }
        active = value
        noticeMessage = ""
        steeringEntry = nil
        startReview = nil
        generation += 1
        partial = [:]
        upload = nil
        staged = nil
        verified = [:]
        answers = [:]
        details = [:]
        items = []
        member = nil
        mentionToken = nil
        mentioned = []
        online = false
        if value { retryAt = .now }
    }
    init(_ config: Connection?) {
        connection = config
        let room = config.flatMap { UUID(uuidString:$0.room) }
        let host = config?.host.flatMap { UUID(uuidString:$0) }
        let prefix = host.map { "host-" + $0.uuidString + "-" } ?? ""
        file = URL.applicationSupportDirectory.appending(path:prefix + "room-" + (room?.uuidString ?? "offline") + ".json")
        outbox = Outbox()
        do {
            guard room != nil, config?.host == nil || host != nil else { throw URLError(.badURL) }
            try FileManager.default.createDirectory(at:URL.applicationSupportDirectory,withIntermediateDirectories:true)
            steering = try SteeringLog.load(logURL)
            do {
                notes = try WaitingNotes.load(notesURL)
                try notes.purge(steering,file:notesURL)
            } catch { noteFailure = true }
            if FileManager.default.fileExists(atPath:file.path) {
                let restored = try JSONDecoder().decode(Outbox.self,from:Data(contentsOf:file))
                guard restored.valid else { throw URLError(.cannotDecodeContentData) }
                outbox = restored
            }
        } catch {
            storageError = true
        }
    }
    private func fetch(_ req: URLRequest, epoch: Int) async throws -> Data {
        try Task.checkCancellation()
        let (data,response) = try await session.data(for:req)
        guard epoch == generation, active else { throw CancellationError() }
        if let http = response as? HTTPURLResponse, [502,503,504].contains(http.statusCode) {
            throw URLError(.resourceUnavailable)
        }
        guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
            throw URLError(.badServerResponse)
        }
        return data
    }
    // Freeze the advertised length for this poll. Append-only growth will be
    // visible on the next refresh. Never replay the original write request.
    private func history(_ entry: Entry, request: URLRequest, epoch: Int) async throws -> Entry {
        guard let total = entry.through, let run = entry.runId, let attempt = entry.attemptId,
              var phases = entry.progress else { return entry }
        guard total > 0, phases.count == min(total,100) else { throw URLError(.resourceUnavailable) }
        if let prior = partial[entry.id] ?? seen[entry.id] {
            guard prior.runId == run, prior.attemptId == attempt, prior.progress.count <= total,
                  phases.prefix(prior.progress.count).elementsEqual(prior.progress.prefix(phases.count)) else {
                throw URLError(.badServerResponse)
            }
            if prior.progress.count > phases.count { phases = prior.progress }
        }
        while phases.count < total {
            var pageRequest = request
            pageRequest.httpBody = try JSONEncoder().encode(PhaseRequest(commandId:entry.id,runId:run,
                attemptId:attempt,after:phases.count))
            let data: Data
            do {
                data = try await fetch(pageRequest,epoch:epoch)
            } catch {
                if epoch == generation && phases.count > 100 {
                    partial[entry.id] = ProgressRecord(runId:run,attemptId:attempt,progress:phases)
                }
                throw error
            }
            let page = try JSONDecoder().decode(PhasePage.self,from:data)
            guard page.commandId == entry.id, page.runId == run, page.attemptId == attempt,
                  page.through >= total else { throw URLError(.badServerResponse) }
            let needed = min(100,total - phases.count)
            guard page.progress.count == min(100,page.through - phases.count) else {
                throw URLError(.resourceUnavailable)
            }
            for phase in page.progress.prefix(needed) {
                guard phase.sequence == phases.count + 1 else { throw URLError(.resourceUnavailable) }
                guard Entry.labels[phase.state] != nil, phase.state != "acknowledged" else {
                    throw URLError(.badServerResponse)
                }
                phases.append(phase)
            }
        }
        var result = entry
        result.progress = phases
        return result
    }
    // Never called by refresh. A completed transfer still needs an explicit publish.
    private func transfer(_ request: URLRequest, prepare: Bool, epoch: Int) async throws {
        guard let pending, pending.sample == .large, let connection else { throw URLError(.badURL) }
        var req = request
        if prepare {
            let data = try await fetch(req,epoch:epoch)
            let file = try JSONDecoder().decode(Prepared.self,from:data)
            guard file.commandId == pending.id, file.messageId == pending.messageId,
                  file.roomId == connection.room, file.packetDigest.count == 64,
                  (65537...524288).contains(file.envelope.utf8.count),
                  file.envelope.utf8.allSatisfy({ $0 < 128 }),
                  persist(Outbox(draft:draft,pending:pending,prepared:file,saved:outbox.saved)) else {
                throw URLError(.badServerResponse)
            }
        }
        guard let file = outbox.prepared, file.commandId == pending.id,
              file.messageId == pending.messageId, file.roomId == connection.room,
              prepare || upload?.matches(file) == true else { throw URLError(.badServerResponse) }
        let bytes = Array(file.envelope.utf8)
        var offset = prepare ? 0 : (upload?.offset ?? -1)
        guard offset >= 0, offset < bytes.count, offset % 65536 == 0 else { throw URLError(.badServerResponse) }
        while offset < bytes.count {
            guard active, generation == epoch else { throw CancellationError() }
            let end = min(bytes.count,offset + 65536)
            let body = ["action":"part","commandId":pending.id,"messageId":pending.messageId,
                        "packetDigest":file.packetDigest,"offset":String(offset),
                        "data":String(decoding:bytes[offset..<end],as:UTF8.self)]
            req.httpBody = try JSONEncoder().encode(body)
            let response = try await fetch(req,epoch:epoch)
            let next = try JSONDecoder().decode(UploadPosition.self,from:response)
            guard next.matches(file) else { throw URLError(.badServerResponse) }
            if end == bytes.count {
                guard next.offset == nil && next.total == nil else { throw URLError(.badServerResponse) }
            } else {
                guard next.offset == end && next.total == bytes.count else { throw URLError(.badServerResponse) }
                upload = next
            }
            offset = end
        }
    }
    func call(_ action: String, _ item: Entry? = nil, reviewed: LabMember? = nil, start: StartReview? = nil) async {
        guard active, !busy, !storageError, let connection else { return }
        let epoch = generation
        busy = true
        defer { busy = false }
        var sent = draft
        var body = ["action":action]
        if awaitingCreation && !["refresh","createRoom"].contains(action) { return }
        if action == "createRoom" {
            guard awaitingCreation, online, pending == nil, let host = connection.host,
                  (try? Connection.saved().contains(connection)) == true else { return }
            body["host"] = host
            body["room"] = connection.room
        }
        if action == "role" {
            guard online, pending == nil, let reviewed, member == reviewed else { return }
            body["participantId"] = reviewed.participantId
            body["revision"] = String(reviewed.revision)
            body["role"] = reviewed.next.rawValue
        }
        if action == "send" {
            guard online, pending == nil, sent.body.utf8.count <= 16384,
                  !sent.body.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty else { return }
            if let selected = sent.mention {
                guard selected == mentionToken else { error = "멘션 대상을 다시 선택하세요."; return }
                sent.body = selected + " " + sent.body
                sent.mention = nil
                guard sent.body.utf8.count <= 16384 else { error = "멘션을 포함한 메시지가 너무 깁니다."; return }
            }
            guard persist(Outbox(pending:sent,saved:outbox.saved)) else { return }
            body["body"] = sent.body
            body["sample"] = sent.sample?.rawValue
            if sent.sample == .large { body["action"] = "prepare" }
            else { body["data"] = sent.sample?.payload }
        }
        if action == "resume" {
            guard online, let pending, pending.sample != nil, let staged,
                  staged.commandId == pending.id, staged.messageId == pending.messageId,
                  staged.roomId == connection.room else { return }
            body["packetDigest"] = staged.packetDigest
            body["body"] = pending.body
        }
        if action == "withdraw" && pending == nil { return }
        if let pending, ["send","refresh","withdraw","resume"].contains(action) {
            body["commandId"] = pending.id
            body["messageId"] = pending.messageId
        }
        if let item {
            body["commandId"] = item.id
            if action == "download" { body["messageId"] = item.messageId }
            body["runId"] = item.runId
            body["attemptId"] = item.attemptId
            if action == "stop" {
                let k = "stop." + (item.attemptId ?? item.id)
                let id = UserDefaults.standard.string(forKey:k) ?? UUID().uuidString.lowercased()
                UserDefaults.standard.set(id,forKey:k)
                body["cancelId"] = id
            }
        }
        do {
            var req = URLRequest(url:URL(string:"http://127.0.0.1:\(connection.port)/room")!)
            req.httpMethod = "POST"
            req.timeoutInterval = 5
            req.setValue("Bearer " + connection.token, forHTTPHeaderField:"Authorization")
            req.setValue("application/json", forHTTPHeaderField:"Content-Type")
            if action == "stop", let host = connection.host {
                guard let item, let run = item.runId, let attempt = item.attemptId,
                      let cancel = body["cancelId"], let account = connection.approvalAccount,
                      online, items.contains(where:{ $0.id == item.id && $0.runId == run &&
                          $0.attemptId == attempt && ["queued","running","awaiting_approval"].contains($0.state) })
                else { return }
                var review = body
                review["action"] = "reviewStop"
                let data = try await approvalRequest(review,epoch)
                let grant = try JSONDecoder().decode(StartChallenge.self,from:data)
                do {
                    func payload() throws -> Data {
                        try grant.stopBytes(host:host,room:connection.room,command:item.id,
                                            run:run,attempt:attempt,cancel:cancel)
                    }
                    let bytes = try payload()
                    let signature = try await LabApproval.sign(bytes,account:account,purpose:.stop)
                    guard active, generation == epoch, !Task.isCancelled,
                          try Connection.saved().contains(connection), try payload() == bytes else { return }
                    body["nonce"] = grant.nonce
                    body["signature"] = signature
                } catch {
                    self.error = "승인이 완료되지 않아 중단 요청을 보내지 않았습니다."
                    return
                }
            }
            if ["start","reviewStart"].contains(action), let host = connection.host {
                guard let item, let account = connection.approvalAccount,
                      online, item.runId == nil, !item.hasAttachment, pending == nil,
                      items.contains(where:{ $0.id == item.id && $0.messageId == item.messageId &&
                          $0.body.utf8.elementsEqual(item.body.utf8) && $0.runId == nil })
                else { error = "현재 메시지와 승인 키를 다시 확인하세요."; return }
                if action == "reviewStart" {
                    req.httpBody = try JSONEncoder().encode(body)
                    let data = try await fetch(req,epoch:epoch)
                    let grant = try JSONDecoder().decode(StartChallenge.self,from:data)
                    _ = try grant.bytes(host:host,room:connection.room,command:item.id,message:item.messageId,text:item.body)
                    startReview = StartReview(entry:item,grant:grant)
                    return
                }
                guard let start, start.entry.id == item.id else { return }
                do {
                    let grant = start.grant
                    let bytes = try grant.bytes(host:host,room:connection.room,command:item.id,message:item.messageId,text:item.body)
                    let signature = try await LabApproval.sign(bytes,account:account,purpose:.start)
                    guard active, generation == epoch, !Task.isCancelled,
                          try Connection.saved().contains(connection),
                          try grant.bytes(host:host,room:connection.room,command:item.id,message:item.messageId,text:item.body) == bytes
                    else { return }
                    body["nonce"] = grant.nonce
                    body["signature"] = signature
                } catch {
                    self.error = "승인이 완료되지 않아 작업을 시작하지 않았습니다."
                    return
                }
            }
            req.httpBody = try JSONEncoder().encode(body)
            if body["action"] == "prepare" || action == "parts" {
                guard online, let pending else { return }
                try await transfer(req,prepare:action == "send",epoch:epoch)
                req.httpBody = try JSONEncoder().encode(["action":"refresh","commandId":pending.id,"messageId":pending.messageId])
            }
            let data = try await fetch(req,epoch:epoch)
            var snapshot = try JSONDecoder().decode(Snapshot.self,from:data)
            guard snapshot.items.count <= 20, Set(snapshot.items.map { $0.id }).count == snapshot.items.count else {
                throw URLError(.badServerResponse)
            }
            if let reserved = snapshot.reserved {
                guard action == "refresh", !established, pending == nil, seen.isEmpty,
                      reserved.host == connection.host, reserved.room == connection.room,
                      snapshot.items.isEmpty, snapshot.member == nil, snapshot.mentionToken == nil,
                      snapshot.mentioned == nil, snapshot.upload == nil, snapshot.staged == nil,
                      snapshot.receipt == nil, snapshot.details == nil, snapshot.sample == nil,
                      snapshot.data == nil, snapshot.result == nil, snapshot.messageId == nil
                else { throw URLError(.badServerResponse) }
            } else if awaitingCreation && snapshot.member == nil {
                throw URLError(.badServerResponse)
            }
            if let participant = snapshot.member {
                guard UUID(uuidString:participant.participantId)?.uuidString.lowercased() == participant.participantId,
                      (1...9007199254740991).contains(participant.revision) else { throw URLError(.badServerResponse) }
            }
            if let reviewed {
                guard let current = snapshot.member, current.participantId == reviewed.participantId,
                      current.role == reviewed.next, current.revision == reviewed.revision + 1
                else { throw URLError(.badServerResponse) }
            }
            let mentions = snapshot.mentioned ?? []
            guard mentions.count <= 20, Set(mentions).count == mentions.count,
                  Set(mentions).isSubset(of:Set(snapshot.items.map { $0.messageId })) else { throw URLError(.badServerResponse) }
            if let token = snapshot.mentionToken {
                guard let id = UUID(uuidString:String(token.dropFirst(9).dropLast())),
                      token == "@[member:" + id.uuidString.lowercased() + "]" else { throw URLError(.badServerResponse) }
            }
            var updated = [String:ProgressRecord]()
            for index in snapshot.items.indices {
                let entry = try await history(snapshot.items[index],request:req,epoch:epoch)
                guard generation == epoch else { return }
                if let notice = entry.notice, !notice.matches(entry) || notice.unread == nil {
                    throw URLError(.badServerResponse)
                }
                snapshot.items[index] = entry
                updated[entry.id] = try entry.validate(after:seen[entry.id])
            }
            guard seen.keys.allSatisfy({ updated[$0] != nil }) else { throw URLError(.badServerResponse) }
            if action == "result" {
                guard let item, let result = snapshot.result, result.matches(item),
                      snapshot.items.contains(where:{ result.matches($0) && $0.messageId == item.messageId })
                else { throw ResultMismatch() }
            } else if snapshot.result != nil { throw ResultMismatch() }
            if let position = snapshot.upload {
                guard action == "refresh", snapshot.staged == nil, snapshot.receipt == nil,
                      let pending, let file = outbox.prepared, position.matches(file),
                      position.commandId == pending.id, position.messageId == pending.messageId,
                      position.roomId == connection.room, let offset = position.offset,
                      let total = position.total, total == file.envelope.utf8.count,
                      offset > 0, offset < total, offset % 65536 == 0 else { throw URLError(.badServerResponse) }
            }
            upload = snapshot.upload
            if let upload = snapshot.staged {
                guard (action == "refresh" || action == "parts" || body["action"] == "prepare"),
                      pending?.sample != .large || upload.packetDigest == outbox.prepared?.packetDigest, snapshot.receipt == nil, let pending, pending.sample != nil,
                      upload.commandId == pending.id, upload.messageId == pending.messageId,
                      upload.roomId == connection.room, upload.packetDigest.utf8.count == 64,
                      !snapshot.items.contains(where: { $0.id == pending.id || $0.messageId == pending.messageId })
                else { throw URLError(.badServerResponse) }
            }
            staged = snapshot.staged
            if let prior = pending, let receipt = snapshot.receipt {
                guard receipt.commandId == prior.id, receipt.messageId == prior.messageId,
                      receipt.roomId == connection.room else { throw URLError(.badServerResponse) }
                let matches = snapshot.items.filter { $0.id == prior.id }
                if receipt.state == "acknowledged" {
                    guard matches.count == 1, matches[0].messageId == prior.messageId,
                          matches[0].hasAttachment == (prior.sample != nil),
                          matches[0].body.utf8.elementsEqual(prior.body.utf8) else {
                        throw URLError(.badServerResponse)
                    }
                } else if receipt.state != "rejected" || !matches.isEmpty {
                    throw URLError(.badServerResponse)
                }
                guard persist(Outbox(draft:draft,saved:outbox.saved)) else { return }
            }
            partial = [:]
            seen = updated
            if action == "download" {
                guard let item, item.hasAttachment, snapshot.messageId == item.messageId,
                      snapshot.items.contains(where: { $0.id == item.id && $0.messageId == item.messageId && $0.hasAttachment }),
                      let sample = snapshot.sample, snapshot.data == sample.payload else {
                    throw URLError(.badServerResponse)
                }
                verified[item.id] = sample
            }
            member = snapshot.member
            mentionToken = snapshot.mentionToken
            mentioned = Set(mentions)
            noticeMessage = ""
            // Drop older projections on refresh or when a binding changes.
            details = [:]
            if action == "details" {
                guard let item, let report = snapshot.details, report.matches(item),
                      snapshot.items.contains(where:{ report.matches($0) })
                else { throw URLError(.badServerResponse) }
                details[item.id] = report
            }
            awaitingCreation = snapshot.reserved != nil
            established = !awaitingCreation
            items = snapshot.items
            if let item, action == "result" { answers[item.id] = snapshot.result?.answer ?? "저장된 답변이 없습니다." }
            retryAt = nil
            retryDelay = 1
            online = true
            error = ""
            await DeviceAlerts.shared.reconcile(connection,items)
        } catch {
            guard epoch == generation else { return }
            noticeMessage = ""
            upload = nil
            staged = nil
            verified = [:]
            answers = [:]
            details = [:]
            items = []
            member = nil
            mentionToken = nil
            mentioned = []
            online = false
            if let failure = error as? URLError,
               [.timedOut,.cannotConnectToHost,.networkConnectionLost,.notConnectedToInternet,
                .resourceUnavailable].contains(failure.code) {
                retryAt = ContinuousClock.now.advanced(by:.seconds(retryDelay))
                retryDelay = min(30,retryDelay * 2)
                self.error = "연결이 끊겼습니다. 작업 상태만 다시 확인합니다."
            } else {
                partial = [:]
                retryAt = nil
                self.error = error is ResultMismatch ? Self.mismatchedResult : "상태를 확인하지 못했습니다. 새로고침해 주세요."
            }
        }
    }
    func open() async {
        while !active {
            do { try await Task.sleep(for:.milliseconds(100)) } catch { return }
        }
        await call("refresh")
        // Explicit simulator smoke mode, restricted to an empty disposable room.
        let mode = ProcessInfo.processInfo.environment["ROOM_LAB_SMOKE"]
        if let mode, ["recoverWrong","recoverRead","recoverAgain"].contains(mode),
           online, connection?.host != nil, items.count == 1, let item = items.first,
           item.state == "completed", pending == nil, answers.isEmpty,
           let run = item.runId, let attempt = item.attemptId,
           ProcessInfo.processInfo.environment["ROOM_LAB_RESULT"] == [item.id,run,attempt].joined(separator:"/") {
            await call("result",item)
            if mode == "recoverWrong" {
                guard !online, answers.isEmpty, items.isEmpty, retryAt == nil, error == Self.mismatchedResult else { return }
            } else {
                guard online, answers[item.id] == "Verified sum through 10: 55" else { return }
            }
            try? Data().write(to:URL.documentsDirectory.appending(path:mode + ".done"))
            return
        }
        if let mode, ["alertWait","alertOld","alertCurrent","alertRead"].contains(mode),
           online, connection?.host == nil, let connection {
            let key = "notice." + connection.room
            if mode == "alertWait", items.isEmpty, pending == nil, draft.body.isEmpty {
                draft.body = "알림 상태 시험"
                await call("send")
                if let first = items.first { await call("start",first) }
                for _ in 0..<40 where items.first?.state != "awaiting_approval" {
                    try? await Task.sleep(for:.milliseconds(200))
                    await call("refresh")
                }
                guard let notice = items.first?.notice, notice.unread == true,
                      notice.state == "awaiting_approval" else { return }
                await DeviceAlerts.shared.enable(connection,quiet:true)
                await call("refresh")
                await call("refresh")
                guard await DeviceAlerts.shared.verifyPending(notice.ticket) else { return }
                UserDefaults.standard.set(notice.ticket,forKey:key)
            } else if mode == "alertOld", let first = items.first, first.state == "awaiting_approval",
                      let old = UserDefaults.standard.string(forKey:key), first.notice?.ticket == old {
                guard await DeviceAlerts.shared.verifiedDelivery(old) else { return }
                await call("stop",first)
                for _ in 0..<40 where items.first?.state != "cancelled" {
                    try? await Task.sleep(for:.milliseconds(200))
                    await call("refresh")
                }
                await openNotice(old)
                guard noticeMessage.hasPrefix("이전 알림"), let latest = items.first?.notice,
                      latest.ticket != old, latest.unread == true, latest.state == "cancelled" else { return }
                UserDefaults.standard.set(latest.ticket,forKey:key)
            } else if ["alertCurrent","alertRead"].contains(mode), let latest = items.first?.notice,
                      latest.ticket == UserDefaults.standard.string(forKey:key), latest.state == "cancelled" {
                if mode == "alertCurrent" {
                    guard latest.unread == true else { return }
                    DeviceAlerts.shared.accept("room." + latest.ticket)
                    guard let selected = DeviceAlerts.shared.take(connection),
                          selected == latest.ticket, DeviceAlerts.shared.take(connection) == nil else { return }
                    await openNotice(selected)
                    guard noticeMessage.hasPrefix("알림 확인") else { return }
                }
                guard items.first?.notice?.unread == false else { return }
                if mode == "alertRead" { DeviceAlerts.shared.disable(connection) }
            } else { return }
            try? Data().write(to:URL.documentsDirectory.appending(path:mode + ".done"))
            return
        }
        if let mode, ["qrConnect","qrCreate"].contains(mode), awaitingCreation,
           online, items.isEmpty, pending == nil, member == nil, connection?.host != nil {
            if mode == "qrConnect" {
                guard draft.body.isEmpty else { return }
                draft.body = "두 번째 기기의 초안"
            } else {
                guard draft.body == "두 번째 기기의 초안" else { return }
                await call("createRoom")
                guard !online, awaitingCreation else { return }
            }
            try? Data().write(to:URL.documentsDirectory.appending(path:mode + ".done"))
            return
        }
        if let mode, ["qrReopen","qrOther","qrBack"].contains(mode),
           online, items.isEmpty, pending == nil, member != nil, connection?.host != nil {
            guard member?.role == .reader, member?.revision == 1 else { return }
            if mode == "qrOther" && draft.body.isEmpty { draft.body = "첫 번째 기기의 초안" }
            let expected = mode == "qrOther" ? "첫 번째 기기의 초안" : "두 번째 기기의 초안"
            if draft.body == expected {
                try? Data().write(to:URL.documentsDirectory.appending(path:mode + ".done"))
            }
            return
        }
        if let mode, ["roleLost","roleRestored","roleReduced"].contains(mode),
           online, items.isEmpty, pending == nil, draft.body.isEmpty, let reviewed = member {
            if (mode == "roleLost" && reviewed.revision == 1 && reviewed.role == .reader) ||
               (mode == "roleReduced" && reviewed.revision == 2 && reviewed.role == .writer) {
                await call("role",reviewed:reviewed)
            }
            if (mode == "roleLost" && !online && member == nil) ||
               (mode == "roleRestored" && member?.revision == 2 && member?.role == .writer) ||
               (mode == "roleReduced" && member?.revision == 3 && member?.role == .reader) {
                try? Data().write(to:URL.documentsDirectory.appending(path:mode + ".done"))
            }
            return
        }
        if let mode, ["mention","mentionAgain"].contains(mode), online, let mentionToken {
            if mode == "mention", items.isEmpty, pending == nil, draft.body.isEmpty, draft.mention == nil {
                toggleMention()
                draft.body = "검토 부탁드립니다."
                await call("send")
            }
            if items.count == 1, let item = items.first, pending == nil, mentioned == [item.messageId],
               item.body == mentionToken + " 검토 부탁드립니다.", display(item) == "@시험 참여자 검토 부탁드립니다." {
                try? Data().write(to:URL.documentsDirectory.appending(path:mode + ".done"))
            }
        }
        if let mode, ["partLost","partReady","partContinue","partPublish"].contains(mode), online, items.isEmpty {
            if mode == "partLost", pending == nil, draft.body.isEmpty {
                draft.sample = .large
                draft.body = "분할 첨부 시험"
                await call("send")
                draft.body = "다음 초안"
            } else if mode == "partContinue", upload?.offset == 65536 {
                await call("parts")
            } else if mode == "partPublish", staged != nil {
                await call("resume")
                if let item = items.first { await call("download",item) }
            }
            let done = (mode == "partLost" && !online && outbox.prepared != nil) ||
                (mode == "partReady" && upload?.offset == 65536 && items.isEmpty) ||
                (mode == "partContinue" && staged != nil && items.isEmpty) ||
                (mode == "partPublish" && pending == nil && items.count == 1 && verified.values.first == .large)
            if done && draft.body == "다음 초안" {
                try? Data().write(to:URL.documentsDirectory.appending(path:mode + ".done"))
            }
        }
        if let mode, ["stageLost","stageReady","stageResume"].contains(mode), online, items.isEmpty {
            if mode == "stageLost", pending == nil, draft.body.isEmpty {
                draft.body = "보관한 첨부 초안"
                draft.sample = .png
                storeDraft()
                draft.sample = .png
                draft.body = "첨부가 있는 메시지"
                await call("send")
                draft.body = "보내지 않은 다음 초안"
            } else if mode == "stageResume", staged != nil {
                await call("resume")
                if let item = items.first { await call("download",item) }
            }
            let done = (mode == "stageLost" && !online && pending?.sample == .png) ||
                (mode == "stageReady" && staged != nil && pending?.sample == .png && items.isEmpty) ||
                (mode == "stageResume" && pending == nil && items.count == 1 && verified.values.first == .png)
            if done && draft.body == "보내지 않은 다음 초안" && saved.count == 1 &&
                saved.first?.body == "보관한 첨부 초안" && saved.first?.sample == .png {
                try? Data().write(to:URL.documentsDirectory.appending(path:mode + ".done"))
            }
        }
        if mode == "stageDrafts", online, pending == nil, items.count == 1, let entry = saved.first {
            let previous = draft
            selectDraft(entry.id)
            guard draft.id == entry.id, draft.messageId == entry.messageId,
                  draft.sample == .png, draft.body == "보관한 첨부 초안",
                  saved.first?.id == previous.id, saved.first?.body == "보내지 않은 다음 초안" else { return }
            try? Data().write(to:URL.documentsDirectory.appending(path:"stageDrafts.done"))
        }
        if mode == "samples", online, items.isEmpty, pending == nil, draft.body.isEmpty {
            for sample in Sample.small {
                draft.body = "첨부 전송 시험 · " + sample.label
                draft.sample = sample
                await call("send")
                guard online, pending == nil else { return }
            }
        } else if mode == "verifySamples", online, items.count == 2 {
            for entry in items { await call("download",entry) }
        }
        if let mode, ["samples","verifySamples"].contains(mode), online, items.count == 2,
           items.allSatisfy({ $0.hasAttachment && $0.runId == nil }),
           mode == "samples" || items.compactMap({ verified[$0.id] }) == Sample.small {
            try? Data().write(to:URL.documentsDirectory.appending(path:mode + ".done"))
        }
        if ["lost","receiptRetry"].contains(mode ?? ""), online, items.isEmpty, pending == nil, draft.body.isEmpty {
            draft.body = "연결 중단 시험"
            await call("send")
            draft.body = "별도 초안"
        } else if mode == "withdraw", online, pending != nil {
            await call("withdraw")
        } else if ["first","runRetry","pages"].contains(mode ?? ""), online, items.isEmpty, draft.body.isEmpty {
            draft.body = "최근 변경 사항과 남은 테스트를 확인해 주세요."
            await call("send")
            if let entry = items.first { await call("start",entry) }
            draft.body = "다음 작업 전 확인할 내용"
        } else if mode == "stop", let entry = items.last, entry.state == "running" {
            await call("stop",entry)
        } else if mode == "answer", let entry = items.last, entry.state == "completed" {
            await call("result",entry)
            await call("details",entry)
        }
        while !Task.isCancelled {
            if let mode, draft.body == "별도 초안" {
                let unresolved = pending?.body == "연결 중단 시험" && items.isEmpty
                let done = (mode == "lost" && !online && unresolved)
                    || (mode == "missing" && online && unresolved)
                    || (["recovered","receiptRetry"].contains(mode) && online && pending == nil && items.count == 1 && items.first?.state == "acknowledged")
                    || (mode == "withdraw" && online && pending == nil && items.isEmpty)
                if done {
                    try? Data().write(to:URL.documentsDirectory.appending(path:mode + ".done"))
                    return
                }
            }
            if let mode, ["first","resume","stop","answer","interrupted","runRetry","pages"].contains(mode),
               items.count == 1, let item = items.first, let run = item.runId,
               draft.body == "다음 작업 전 확인할 내용", let connection {
                let key = "run." + connection.room
                if ["first","runRetry","pages"].contains(mode) { UserDefaults.standard.set(run,forKey:key) }
                let done = (["first","resume"].contains(mode) && ["running","completed"].contains(item.state))
                    || (mode == "pages" && item.through == 302 && item.progress?.count == 302 && item.state == "running")
                    || (mode == "runRetry" && item.progress?.map { $0.state } == ["queued","running","completed"])
                    || (mode == "interrupted" && item.locked && item.ownershipRetained == true)
                    || (mode == "stop" && item.state == "cancelled")
                    || (mode == "answer" && answers[item.id] == "SYNTHETIC_ANSWER" &&
                        details[item.id]?.children.map({$0.title}) == ["모바일 결과 확인"] &&
                        details[item.id]?.range?.files.map({$0.path}) == ["Sample.swift"])
                if done && UserDefaults.standard.string(forKey:key) == run {
                    try? Data().write(to:URL.documentsDirectory.appending(path:mode + ".done"))
                    return
                }
            }
            do { try await Task.sleep(for:.seconds(1)) } catch { return }
            guard active, !storageError else { continue }
            if online, !busy, let connection, let ticket = DeviceAlerts.shared.take(connection) {
                await openNotice(ticket)
                continue
            }
            if let retryAt {
                if ContinuousClock.now >= retryAt { await call("refresh") }
            } else if items.contains(where:{ $0.locked || ["queued","running","cancelling","awaiting_approval"].contains($0.state) }) {
                await call("refresh")
            }
        }
    }
}

struct MemberRow: View {
    let room: Room
    let member: LabMember
    @State private var review: LabMember?
    var body: some View {
        HStack {
            Label("시험 참여자",systemImage:"person.crop.circle")
            Spacer()
            Button {
                review = member
            } label: {
                HStack(spacing:5) {
                    Text(member.role.label)
                    Image(systemName:"chevron.up.chevron.down").font(.caption2)
                }
            }.disabled(room.busy || room.pending != nil || !room.online || room.storageError)
        }
        .font(.subheadline).padding(.horizontal).padding(.vertical,10)
        .confirmationDialog("시험 참여자 권한 변경",isPresented:Binding(
            get:{ review != nil },set:{ if !$0 { review = nil } }),
            titleVisibility:.visible,presenting:review) { selected in
            Button(selected.next == .writer ? "쓰기 허용" : "읽기 전용으로 변경") {
                Task { await room.call("role",reviewed:selected) }
            }
            Button("취소",role:.cancel) {}
        } message: { selected in
            Text(selected.next == .writer ? "메시지와 첨부를 보낼 수 있습니다. 작업 실행 권한은 그대로입니다." :
                 "메시지와 첨부를 보낼 수 없게 됩니다. 게시 전인 첨부는 삭제됩니다.")
        }
    }
}

@main struct RoomLab: App {
    init() { DeviceAlerts.shared.install() }
    var body: some Scene { WindowGroup { LabRoot() } }
}

struct LabRoot: View {
    @State private var selected: Connection?
    var body: some View {
        if FileManager.default.fileExists(atPath:Connection.fixture.path) {
            WorkspaceView(config:try? JSONDecoder().decode(Connection.self,from:Data(contentsOf:Connection.fixture)))
        } else if let link = selected, !link.pendingRemoval {
            WorkspaceView(config:link) { selected = nil }.id(link.host)
        } else {
            PairLab { selected = $0 }
        }
    }
}
struct WorkspaceView: View {
    @State private var collectionLab = false
    @State private var room: Room
    let leave: (() -> Void)?
    init(config: Connection?, leave: (() -> Void)? = nil) {
        _room = State(initialValue:Room(config))
        self.leave = leave
    }
    @Environment(\.scenePhase) var phase
    var body: some View {
            NavigationStack {
                VStack(spacing:0) {
                    HStack {
                        Image(systemName:"desktopcomputer")
                        Text(room.connection?.host.map { "호스트 · " + $0.prefix(8) } ?? "로컬 시험 호스트").font(.subheadline.weight(.medium))
                        Spacer()
                        Circle().fill(room.online ? .green : .gray).frame(width:8,height:8)
                        Text(room.online ? "연결됨" : "연결 확인 필요").font(.caption)
                    }.padding()
                    Divider()
                    if room.awaitingCreation, let connection = room.connection {
                        VStack(spacing:10) {
                            Text("새 대화방 · " + connection.room.prefix(8)).font(.headline)
                            Text("시험 참여자는 메시지를 읽을 수만 있습니다. 초안은 전송되지 않습니다.")
                                .font(.subheadline).foregroundStyle(.secondary)
                            Button("대화방 만들기") { Task { await room.call("createRoom") } }
                                .buttonStyle(.borderedProminent)
                                .disabled(!room.online || room.busy || room.storageError)
                        }.padding()
                        Divider()
                    }
                    if let member = room.member {
                        MemberRow(room:room,member:member)
                        Divider()
                    }
                    if DeviceAlerts.shared.failure {
                        Text("기기 알림을 설정하지 못했습니다. 앱에서 직접 확인하세요.").font(.footnote)
                    }
                    if !room.noticeMessage.isEmpty {
                        Text(room.noticeMessage).font(.footnote).padding(6)
                    }
                    ScrollView {
                        LazyVStack(alignment:.leading,spacing:16) {
                            if let pending = room.pending {
                                VStack(alignment:.leading,spacing:10) {
                                    Label("전송 확인 대기",systemImage:"clock").font(.headline)
                                    Text(pending.body)
                                    if let position = room.upload, let offset = position.offset, let total = position.total {
                                        ProgressView(value:Double(offset),total:Double(total))
                                        Text("암호문 " + String(offset/1024) + " KiB 저장됨 · " + String(offset*100/total) + "%").font(.footnote)
                                        Button("남은 부분 이어 올리기",systemImage:"arrow.up.doc") {
                                            Task { await room.call("parts") }
                                        }.buttonStyle(.borderedProminent).disabled(!room.online || room.busy)
                                    } else if room.staged != nil, let sample = pending.sample {
                                        Label(sample.label + " 저장됨 · 메시지 미게시",systemImage:"paperclip").font(.footnote)
                                        Button("첨부를 다시 올리지 않고 전송",systemImage:"arrow.up.circle") {
                                            Task { await room.call("resume") }
                                        }.buttonStyle(.borderedProminent).disabled(!room.online || room.busy)
                                    } else {
                                        Text("수신 기록이 확인될 때까지 다시 보내지 않습니다.").font(.footnote).foregroundStyle(.secondary)
                                    }
                                    HStack {
                                        Button("수신 확인") { Task { await room.call("refresh") } }
                                        Button("전송 취소",role:.destructive) { Task { await room.call("withdraw") } }
                                            .disabled(!room.online)
                                    }.buttonStyle(.bordered).disabled(room.busy)
                                }.padding().background(.background,in:RoundedRectangle(cornerRadius:18))
                            }
                            if room.items.isEmpty && room.pending == nil && !room.error.isEmpty {
                                ContentUnavailableView("작업 확인 필요",systemImage:"exclamationmark.bubble",
                                    description:Text(room.error))
                            } else if room.items.isEmpty && room.pending == nil && room.online && !room.awaitingCreation {
                                ContentUnavailableView("새 대화",systemImage:"bubble.left.and.bubble.right",
                                    description:Text("합성 데이터만 사용하세요. 전송 후에 작업을 따로 시작합니다."))
                            }
                            ForEach(room.items) { item in
                                VStack(alignment:.leading,spacing:12) {
                                    HStack {
                                        Text("나").bold()
                                        Spacer()
                                        Text(item.label).font(.caption.bold()).foregroundStyle(.secondary)
                                    }
                                    if let notice = item.notice, notice.unread == true {
                                        Button("새 알림 확인 · " + item.label,systemImage:"bell.badge") {
                                            Task { await room.openNotice(notice.ticket) }
                                        }.disabled(!room.online)
                                    }
                                    Text(room.display(item))
                                    if let id = item.runId {
                                        Text("Codex  ·  " + id.prefix(8)).font(.caption.monospaced()).foregroundStyle(.secondary)
                                    }
                                    if let run = item.runId, room.connection?.approvalAccount != nil {
                                        if let ticket = room.steering.entries[run], !ticket.accepted {
                                            Text("추가 지시 · 접수 미확인").font(.footnote)
                                            Button("재전송 없이 접수 확인") { Task { await room.checkSteer(ticket) } }
                                        } else {
                                            if room.steering.entries[run]?.accepted == true {
                                                Text("최근 추가 지시 접수됨").font(.footnote)
                                            }
                                            if room.noteFailure {
                                                Text("초안 저장소를 확인할 수 없어 추가 지시를 중지했습니다.").font(.footnote)
                                            } else if room.note(item) != nil {
                                                Button("저장한 추가 지시 열기") { room.steeringEntry = item }
                                            } else if ["queued","running","awaiting_approval"].contains(item.state) {
                                                Button(item.state == "running" ? "추가 지시" : "추가 지시 미리 작성") {
                                                    room.steeringEntry = item
                                                }
                                            }
                                        }
                                    }
                                    if let history = item.progress {
                                        DisclosureGroup("진행 기록 · " + String(history.count)) {
                                            ForEach(history, id: \.sequence) { phase in
                                                HStack {
                                                    Text(String(phase.sequence)).monospacedDigit().foregroundStyle(.secondary)
                                                    Text(Entry.labels[phase.state] ?? "확인 필요")
                                                    Spacer()
                                                }.padding(.vertical,2)
                                            }
                                        }.font(.subheadline)
                                    }
                                    if item.hasAttachment {
                                        if let sample = room.verified[item.id] {
                                            Label(sample.label + " · 원본 일치",systemImage:"checkmark.seal")
                                                .foregroundStyle(.green)
                                        } else {
                                            Button("시험 첨부 확인",systemImage:"paperclip") {
                                                Task { await room.call("download",item) }
                                            }
                                        }
                                    } else if item.locked {
                                        Label("실행 호스트에서 작업 종료를 확인할 때까지 이 폴더의 새 작업을 보류합니다.",
                                              systemImage:"lock.fill")
                                            .font(.subheadline).foregroundStyle(.secondary)
                                    } else if item.state == "acknowledged" {
                                        if room.connection?.host != nil && room.connection?.approvalAccount == nil {
                                            Text("이 연결에는 작업 승인 키가 없습니다.").font(.footnote)
                                        } else {
                                            Button(room.connection?.host == nil ? "읽기 전용 작업 시작" : "작업 승인 검토") {
                                                Task { await room.call(room.connection?.host == nil ? "start" : "reviewStart",item) }
                                            }.disabled(room.items.contains(where: { $0.locked }) || room.pending != nil)
                                        }
                                    } else if ["queued","running","awaiting_approval"].contains(item.state) {
                                        if room.connection?.host != nil && room.connection?.approvalAccount == nil {
                                            Text("중단하려면 승인 키가 필요합니다.").font(.footnote)
                                        } else {
                                            Button(room.connection?.host == nil ? "작업 중단" : "인증 후 작업 중단",role:.destructive) {
                                                Task { await room.call("stop",item) }
                                            }
                                        }
                                    } else if item.state == "completed" {
                                        if let details = room.details[item.id] {
                                            TaskDetailsView(details:details)
                                            Button("상세 정보 닫기") { room.details[item.id] = nil }
                                        } else {
                                            Button("하위 작업과 변경 파일 보기") { Task { await room.call("details",item) } }
                                        }
                                        if let answer = room.answers[item.id] {
                                            Divider()
                                            Text(answer)
                                            Button("답변 닫기") { room.answers[item.id] = nil }
                                        } else {
                                            Button("답변 보기") { Task { await room.call("result",item) } }
                                        }
                                    }
                                }.padding().background(.background,in:RoundedRectangle(cornerRadius:18))
                                    .buttonStyle(.bordered).disabled(room.busy)
                            }
                        }.padding()
                    }.background(Color(.systemGroupedBackground))
                    if room.storageError {
                        Text("전송함을 열 수 없어 전송을 중지했습니다.").font(.footnote).padding(8)
                    }
                    if !room.error.isEmpty && (!room.items.isEmpty || room.pending != nil) { Text(room.error).font(.footnote).padding(8) }
                    if let sample = room.draft.sample {
                        Label("시험 첨부 · " + sample.label,systemImage:"paperclip").font(.footnote)
                    }
                    if room.draft.mention != nil {
                        Label("시험 참여자",systemImage:"at").font(.footnote)
                    }
                    HStack(alignment:.bottom) {
                        Button { room.toggleMention() } label: {
                            Image(systemName:room.draft.mention == nil ? "at" : "at.circle.fill")
                                .font(.title2).padding(.bottom,8)
                        }.accessibilityLabel(room.draft.mention == nil ? "시험 참여자 멘션" : "멘션 해제")
                            .disabled(room.draft.mention == nil && (!room.online || room.mentionToken == nil))
                        Menu {
                            ForEach(Sample.allCases,id: \.rawValue) { sample in
                                Button(sample.label) { room.draft.sample = sample }
                            }
                            Button("첨부 해제",role:.destructive) { room.draft.sample = nil }
                        } label: {
                            Image(systemName:room.draft.sample == nil ? "paperclip" : "paperclip.circle.fill")
                                .font(.title2).padding(.bottom,8)
                        }.accessibilityLabel("시험 첨부 선택")
                        TextField("메시지 작성",text:$room.draft.body,axis:.vertical)
                            .lineLimit(1...5).padding(11).background(Color(.secondarySystemBackground),in:RoundedRectangle(cornerRadius:14))
                        Button { Task { await room.call("send") } } label: {
                            Image(systemName:"arrow.up.circle.fill").font(.largeTitle)
                        }.accessibilityLabel("전송").disabled(room.awaitingCreation || !room.online || room.pending != nil || room.draft.body.isEmpty || room.draft.body.utf8.count > 16384)
                    }.disabled(room.busy || room.storageError).padding()
                }.navigationTitle("작업실").toolbar {
                    Menu {
                        Button("현재 초안 보관") { room.storeDraft() }
                            .disabled(!room.hasDraft || room.saved.count >= Outbox.limit)
                        ForEach(Array(room.saved.enumerated()), id:\.element.id) { index, entry in
                            Button("초안 \(index + 1)" + (entry.sample == nil ? "" : " · 첨부 있음")) {
                                room.selectDraft(entry.id)
                            }
                        }
                    } label: {
                        Label("보관한 초안 \(room.saved.count)개",systemImage:"tray.full")
                    }.disabled(room.busy || room.storageError)
                    if leave == nil && FileManager.default.fileExists(atPath:Connection.fixture.path) {
                        Button("수집 승인 시험",systemImage:"lock.shield") { collectionLab = true }
                    }
                    if let leave {
                        Button("기기 선택",systemImage:"desktopcomputer") {
                            room.setActive(false)
                            leave()
                        }.disabled(room.busy)
                    }
                    if !room.awaitingCreation { DeviceAlertButton(room:room) }
                    Button("새로고침",systemImage:"arrow.clockwise") { Task { await room.call("refresh") } }
                        .disabled(room.busy)
                }
            }.task { await room.open() }
            .sheet(isPresented:$collectionLab) { CollectionLab() }
            .sheet(item:$room.steeringEntry) { item in SteerSheet(room:room,entry:item) }
            .sheet(item:$room.startReview) { review in
                NavigationStack {
                    List {
                        Section("실행 대상") {
                            Text("호스트 · " + (room.connection?.host ?? ""))
                            Text("작업실 · " + (room.connection?.room ?? ""))
                            Text("프로젝트 · " + review.grant.projectId)
                            Text("작업 폴더 · " + review.grant.checkoutId)
                            Text("작업 · " + review.grant.taskId)
                        }.font(.footnote)
                        Section("Codex 읽기 전용 · 한 번 실행") { Text(verbatim:review.entry.body) }
                        Button("생체 인증으로 승인") {
                            room.startReview = nil
                            Task { await room.call("start",review.entry,start:review) }
                        }
                        Button("취소",role:.cancel) { room.startReview = nil }
                    }.navigationTitle("작업 승인").navigationBarTitleDisplayMode(.inline)
                }
            }
            .onChange(of:phase, initial:true) { _, next in
                room.setActive(next == .active)
            }
    }
}
