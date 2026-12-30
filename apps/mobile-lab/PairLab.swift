#if !targetEnvironment(simulator)
#error("Simulator only")
#endif
import SwiftUI
import CoreImage
import CryptoKit

struct Invitation: Decodable {
    let kind, host, room, invite: String
    let port: UInt16
    let expires: Int64
    var valid: Bool {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        return kind == "organis-simulator-v1" && port > 1023 &&
            UUID(uuidString:host)?.uuidString.lowercased() == host &&
            UUID(uuidString:room)?.uuidString.lowercased() == room &&
            invite.utf8.count == 64 && invite.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) } &&
            expires > now && expires <= now + 120000
    }
    static func read(_ url: URL) throws -> Self {
        let data = try Data(contentsOf:url)
        guard data.count <= 512000, let image = UIImage(data:data)?.cgImage,
              image.width <= 1600, image.height <= 1600 else { throw URLError(.cannotDecodeContentData) }
        // A software context also works on simulators without a Vision accelerator.
        let context = CIContext(options:[.useSoftwareRenderer:true])
        let detector = CIDetector(ofType:CIDetectorTypeQRCode,context:context,
                                  options:[CIDetectorAccuracy:CIDetectorAccuracyHigh])
        guard let results = detector?.features(in:CIImage(cgImage:image)), results.count == 1,
              let value = (results.first as? CIQRCodeFeature)?.messageString, value.utf8.count < 1024 else {
            throw URLError(.cannotParseResponse)
        }
        let ticket = try JSONDecoder().decode(Self.self,from:Data(value.utf8))
        guard ticket.valid else { throw URLError(.badURL) }
        return ticket
    }
}

struct PairLab: View {
    @Environment(\.scenePhase) private var phase
    @State private var choices = [Invitation]()
    @State private var saved = [Connection]()
    @State private var ticket: Invitation?
    @State private var busy = false
    @State private var failed = false
    @State private var generation = 0
    @State private var removing: Connection?
    @State private var removalError = false
    @State private var enrollApproval = false
    @State private var enrollmentError = false
    let connected: (Connection) -> Void

    private func exchange(_ choice: Invitation) async {
        guard !busy, phase == .active, ticket?.invite == choice.invite else { return }
        guard choice.valid else { failed = true; ticket = nil; return }
        busy = true
        let epoch = generation
        let session = URLSession(configuration:.ephemeral,delegate:LocalOnly(),delegateQueue:nil)
        defer { busy = false; session.invalidateAndCancel() }
        var stagedKey: String?
        defer { if let stagedKey { try? LabApproval.remove(stagedKey) } }
        enrollmentError = false
        do {
            var request = URLRequest(url:URL(string:"http://127.0.0.1:\(choice.port)/pair")!)
            request.httpMethod = "POST"
            request.timeoutInterval = 5
            request.setValue("Bearer " + choice.invite,forHTTPHeaderField:"Authorization")
            request.setValue("application/json",forHTTPHeaderField:"Content-Type")
            var payload = ["host":choice.host,"room":choice.room]
            if enrollApproval {
                guard let enrollment = try? LabApproval.enroll() else { enrollmentError = true; return }
                stagedKey = enrollment.account
                payload["approval"] = enrollment.publicKey
            }
            request.httpBody = try JSONEncoder().encode(payload)
            let (data,response) = try await session.data(for:request)
            guard generation == epoch, phase == .active, !Task.isCancelled, choice.valid,
                  (response as? HTTPURLResponse)?.statusCode == 200, data.count <= 512,
                  let fields = try JSONSerialization.jsonObject(with:data) as? [String:Any],
                  fields["host"] as? String == choice.host else { throw URLError(.badServerResponse) }
            var link = try JSONDecoder().decode(Connection.self,from:data)
            link.approvalAccount = stagedKey
            guard link.host == choice.host, link.room == choice.room, link.port == choice.port, link.token != choice.invite,
                  Connection.secret(link.token), let unlink = link.unlink, Connection.secret(unlink),
                  let key = link.verifyKey, Data(base64Encoded:key)?.count == 32,
                  unlink != link.token, unlink != choice.invite
            else { throw URLError(.badServerResponse) }
            try FileManager.default.createDirectory(at:Connection.directory,withIntermediateDirectories:true)
            try JSONEncoder().encode(link).write(to:Connection.directory.appending(path:choice.host + ".json"),options:[.withoutOverwriting,.completeFileProtection])
            stagedKey = nil
            connected(link)
        } catch { failed = true; ticket = nil }
    }

    private func disconnect(_ link: Connection, contactHost: Bool = false) async {
        guard !busy, phase == .active, let host = link.host, let unlink = link.unlink,
              let index = saved.firstIndex(of:link) else { return }
        busy = true
        removalError = false
        ticket = nil
        defer { busy = false }
        let path = Connection.directory.appending(path:host + ".json")
        let epoch = generation
        do {
            guard try JSONDecoder().decode(Connection.self,from:Data(contentsOf:path)) == link
            else { throw URLError(.badURL) }
            let pending = Connection(approvalAccount:link.approvalAccount,unlink:unlink,verifyKey:link.verifyKey,host:host,port:link.port,token:"",room:link.room)
            // Persist the local access fence before sending. Only the unlink
            // credential survives a crash or a lost acknowledgement.
            if !link.pendingRemoval {
                try JSONEncoder().encode(pending).write(to:path,options:[.atomic,.completeFileProtection])
                saved[index] = pending
            }
            DeviceAlerts.shared.disable(link)
            if let account = link.approvalAccount { try? LabApproval.remove(account) }
            let file = URL.documentsDirectory.appending(path:"revoked-" + host + ".json")
            let offline = link.pendingRemoval && !contactHost
            let data: Data
            if offline {
                let handle = try FileHandle(forReadingFrom:file)
                defer { try? handle.close() }
                data = try handle.read(upToCount:257) ?? Data()
            } else {
                let session = URLSession(configuration:.ephemeral,delegate:LocalOnly(),delegateQueue:nil)
                defer { session.invalidateAndCancel() }
                var request = URLRequest(url:URL(string:"http://127.0.0.1:\(link.port)/unlink")!)
                request.httpMethod = "POST"
                request.timeoutInterval = 5
                request.setValue("Bearer " + unlink,forHTTPHeaderField:"Authorization")
                request.setValue("application/json",forHTTPHeaderField:"Content-Type")
                request.httpBody = try JSONEncoder().encode(["host":host,"room":link.room])
                let (body,response) = try await session.data(for:request)
                guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
                data = body
            }
            struct Receipt: Decodable { let host, room, signature:String; let revoked:Bool }
            guard generation == epoch, phase == .active, !Task.isCancelled, data.count <= 256,
                  let key = link.verifyKey, let raw = Data(base64Encoded:key)
            else { throw URLError(.badServerResponse) }
            let verifier = try Curve25519.Signing.PublicKey(rawRepresentation:raw)
            let message = Data(("organis-lab-unlink-v1/" + host + "/" + link.room).utf8)
            let receipt = try JSONDecoder().decode(Receipt.self,from:data)
            guard receipt.revoked, receipt.host == host, receipt.room == link.room,
                  let signature = Data(base64Encoded:receipt.signature), signature.count == 64,
                  verifier.isValidSignature(signature,for:message),
                  try JSONDecoder().decode(Connection.self,from:Data(contentsOf:path)) == pending
            else { throw URLError(.badServerResponse) }
            if let account = link.approvalAccount { try LabApproval.remove(account) }
            try FileManager.default.removeItem(at:path)
            saved.removeAll { $0 == pending }
        } catch {
            removalError = true
            saved = (try? Connection.saved()) ?? []
        }
    }

    var body: some View {
        NavigationStack {
            List {
                if !saved.isEmpty {
                    Section("연결한 기기") {
                        ForEach(saved,id:\.host) { link in
                            if link.pendingRemoval {
                                VStack(alignment:.leading,spacing:8) {
                                    row(link.host ?? "",link.room,icon:"arrow.clockwise")
                                    Text("해제 대기 중").font(.footnote)
                                    if let host = link.host, FileManager.default.fileExists(atPath:
                                        URL.documentsDirectory.appending(path:"revoked-" + host + ".json").path) {
                                        Button("저장된 확인 파일 검증") {
                                            Task { await disconnect(link) }
                                        }.buttonStyle(.borderless)
                                    }
                                    Button("호스트에 해제 다시 요청") {
                                        Task { await disconnect(link,contactHost:true) }
                                    }.buttonStyle(.borderless)
                                }
                            } else {
                                HStack {
                                    Button { connected(link) } label: {
                                        row(link.host ?? "",link.room,icon:"chevron.right")
                                    }.buttonStyle(.borderless)
                                    Divider()
                                    Button("해제",role:.destructive) { removing = link }
                                        .buttonStyle(.borderless)
                                }
                            }
                        }
                    }
                }
                if !choices.isEmpty {
                    Section {
                        ForEach(choices,id:\.host) { choice in
                            Button { ticket = choice; enrollApproval = false; enrollmentError = false } label: {
                                row(choice.host,choice.room,icon:ticket?.host == choice.host ? "checkmark.circle.fill" : "circle")
                            }
                        }
                    } header: { Text("새 QR 초대") } footer: {
                        Text("초대를 만든 기기와 작업실 번호를 확인하세요. 초대는 2분 동안 한 번만 사용할 수 있습니다.")
                    }
                }
                if ticket != nil {
                    Section {
                        Toggle("생체 인증으로 작업 승인",isOn:$enrollApproval)
                        if enrollmentError { Text("키를 등록하지 못했습니다. 생체 인증 설정을 확인하거나 승인 기능을 끄세요.") }
                    } footer: {
                        Text("작업을 시작하거나 추가 지시를 보내거나 실행을 중단할 때마다 인증합니다.")
                    }
                }
                if removalError {
                    Text("해제를 확인하지 못했습니다. 확인 파일을 교체하거나 호스트 연결 후 해제를 다시 요청하세요.").font(.footnote)
                }
                if failed {
                    Text("일부 초대를 확인할 수 없습니다. 새 QR 이미지를 준비해 주세요.").foregroundStyle(.secondary)
                } else if choices.isEmpty && saved.isEmpty {
                    Text("시험 호스트에서 만든 QR 이미지를 준비해 주세요.")
                }
                Button("QR 이미지 다시 읽기",systemImage:"qrcode.viewfinder") { readInvite() }
            }
            .disabled(busy)
            .navigationTitle("기기 선택")
            .confirmationDialog("기기 연결 해제",isPresented:Binding(
                get:{ removing != nil },set:{ if !$0 { removing = nil } }),
                titleVisibility:.visible,presenting:removing) { link in
                Button("연결 해제",role:.destructive) { Task { await disconnect(link) } }
                Button("취소",role:.cancel) {}
            } message: { link in
                Text("호스트 " + (link.host ?? "").prefix(8) + "에 대한 접근을 차단합니다. 기존 초안은 남고 실행 중인 작업은 중단되지 않습니다.")
            }
            .safeAreaInset(edge:.bottom) {
                if let ticket {
                    Button { Task { await exchange(ticket) } } label: {
                        Text("선택한 작업실에 연결").fontWeight(.semibold).frame(maxWidth:.infinity).padding(.vertical,6)
                    }.buttonStyle(.borderedProminent).padding().disabled(busy)
                }
            }
        }
        .onChange(of:phase,initial:true) { _, value in
            generation += 1
            ticket = nil
            removing = nil
            if value == .active && !busy { readInvite() }
        }
    }

    private func row(_ host: String, _ room: String, icon: String) -> some View {
        HStack(spacing:14) {
            Image(systemName:"desktopcomputer").font(.title2)
            VStack(alignment:.leading,spacing:4) {
                Text("호스트 · " + host.prefix(8)).font(.headline)
                Text("작업실 · " + room.prefix(8)).font(.subheadline).foregroundStyle(.secondary)
            }.foregroundStyle(.primary)
            Spacer()
            Image(systemName:icon)
        }.padding(.vertical,6)
    }

    private func readInvite() {
        choices = []
        saved = []
        ticket = nil
        failed = false
        do { saved = try Connection.saved() } catch { failed = true; return }
        var labels = Set(saved.compactMap { $0.host?.prefix(8) })
        guard labels.count == saved.count else { saved = []; failed = true; return }
        for slot in 1...6 {
            let name = slot == 1 ? "invite.png" : "invite-\(slot).png"
            let url = URL.documentsDirectory.appending(path:name)
            guard FileManager.default.fileExists(atPath:url.path) else { continue }
            do {
                let candidate = try Invitation.read(url)
                if saved.contains(where:{ $0.host == candidate.host }) { continue }
                guard labels.insert(candidate.host.prefix(8)).inserted else {
                    choices = []; failed = true; return
                }
                choices.append(candidate)
            } catch { failed = true }
        }
        guard let mode = ProcessInfo.processInfo.environment["ROOM_LAB_SMOKE"] else { return }
        if ["qrLost","qrInvalid","qrRetry","qrOnline"].contains(mode), saved.count == 2,
           let host = ProcessInfo.processInfo.environment["ROOM_LAB_CHOICE"],
           let target = saved.first(where:{ $0.host == host }), target.pendingRemoval == (mode != "qrLost") {
            Task {
                await disconnect(target,contactHost:mode == "qrOnline")
                guard let disk = try? Connection.saved(), disk == saved else { return }
                let final = mode == "qrRetry" || mode == "qrOnline"
                if (!final && removalError && disk.count == 2 && disk.contains(where:{ $0.host == host && $0.pendingRemoval })) ||
                   (final && !removalError && disk.count == 1 && disk.first?.host != host && disk.first?.pendingRemoval == false) {
                    try? Data().write(to:URL.documentsDirectory.appending(path:mode + ".done"))
                }
            }
        } else if mode == "recoverWrong", saved.isEmpty, choices.count == 1, let selected = choices.first {
            ticket = selected
            Task { await exchange(selected) }
        } else if (mode == "qrPreview" || mode == "qrConnect") && choices.count == 2 && saved.isEmpty {
            let selected = choices[1]
            ticket = selected
            if mode == "qrPreview" {
                try? Data().write(to:URL.documentsDirectory.appending(path:"qrPreview.done"))
            } else { Task { await exchange(selected) } }
        } else if ["qrReopen","qrCreate","recoverRead","recoverAgain"].contains(mode), saved.count == 1, let first = saved.first {
            connected(first)
        } else if mode == "qrOther", choices.count == 1, saved.count == 1, let other = choices.first {
            ticket = other
            Task { await exchange(other) }
        } else if mode == "qrBack", saved.count == 2,
                  let host = ProcessInfo.processInfo.environment["ROOM_LAB_CHOICE"],
                  let target = saved.first(where:{ $0.host == host }) {
            connected(target)
        }
    }
}
