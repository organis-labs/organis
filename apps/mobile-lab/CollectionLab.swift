#if targetEnvironment(simulator)
import SwiftUI
import CryptoKit
import LocalAuthentication

// Simulator-only transport. The fixture harness separately provisions a
// trusted expected scope. The incoming request cannot select that scope.
struct CollectionLab: View {
    @Environment(\.scenePhase) private var phase
    @Environment(\.dismiss) private var dismiss
    @State private var key: P256.Signing.PrivateKey?
    @State private var review: CollectionReview?
    @State private var context: LAContext?
    @State private var status = "시험 요청을 준비해 주세요."
    @State private var session = UUID()
    private let root = URL.documentsDirectory
    private var expected: URL { root.appending(path:"collection-scope.json") }
    private var request: URL { root.appending(path:"collection-request.json") }
    private var response: URL { root.appending(path:"collection-response.bin") }
    private var publicKey: URL { root.appending(path:"collection-public.der") }

    private func clear() {
        session = UUID()
        context?.invalidate()
        context = nil
        review = nil
        key = nil
    }

    private func prepare() {
        clear()
        do {
            guard phase == .active else { throw URLError(.cancelled) }
            let candidate = P256.Signing.PrivateKey()
            for file in [publicKey,expected,request,response] where FileManager.default.fileExists(atPath:file.path) {
                try FileManager.default.removeItem(at:file)
            }
            try candidate.publicKey.derRepresentation.write(to:publicKey,options:.withoutOverwriting)
            key = candidate
            status = "시험 키가 준비됐습니다. 요청을 받은 뒤 내용을 확인하세요."
        } catch { status = "시험 키를 준비하지 못했습니다." }
    }

    private func load() {
        do {
            guard phase == .active, key != nil else { throw URLError(.cancelled) }
            let scope = try JSONDecoder().decode(CollectionScope.self,from:Data(contentsOf:expected))
            review = try CollectionReview(Data(contentsOf:request),expected:scope)
            status = "승인하면 아래 요청 한 건에만 서명합니다."
        } catch { review = nil; status = "요청이 없거나 등록 정보와 일치하지 않습니다." }
    }

    @MainActor
    private func approve() async {
        guard let key, let review, phase == .active, context == nil else { return }
        let id = session
        guard review.matches(expected:try? Data(contentsOf:expected),request:try? Data(contentsOf:request)) else {
            clear()
            status = "요청이 변경됐거나 만료됐습니다. 새 요청을 확인하세요."
            return
        }
        let auth = LAContext()
        context = auth
        auth.localizedFallbackTitle = ""
        defer {
            auth.invalidate()
            if id == session { clear() }
        }
        do {
            guard try await auth.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics,
                localizedReason:"화면에서 확인한 수집 요청 한 건에 서명합니다.") else { throw URLError(.cancelled) }
            let signature = try review.sign(using:key) {
                id == session && phase == .active && !Task.isCancelled &&
                    review.matches(expected:try? Data(contentsOf:expected),request:try? Data(contentsOf:request))
            }
            try signature.write(to:response,options:.withoutOverwriting)
            status = "서명을 저장했습니다. 처리 결과는 요청한 PC에서 확인하세요."
        } catch {
            if id == session { status = "승인하지 않았습니다. 새 요청으로 다시 시도하세요." }
        }
    }

    var body: some View {
        NavigationStack {
            List {
                Section("시뮬레이터 전용") {
                    Text(status).accessibilityIdentifier("collection.status")
                    Button("임시 키 준비",action:prepare).disabled(context != nil)
                    Button("요청 확인",action:load).disabled(key == nil || context != nil)
                }
                if let review {
                    let s = review.scope
                    Section(s.operation == "read-record" ? "대화 읽기" : "서명 키 등록") {
                        Text(s.operation == "read-record" ? "메시지별로 별도 승인이 필요합니다. 전송 권한은 포함되지 않습니다." : "서명 키를 등록합니다. 대화는 읽지 않습니다.")
                        Text("만료 시각 · " + Date(timeIntervalSince1970:Double(review.expiresAt)/1000).formatted(date:.abbreviated,time:.standard))
                        LabeledContent("제공자",value:s.provider ?? "해당 없음")
                        LabeledContent("기기 등록 세대",value:String(s.generation))
                        LabeledContent("키 세대",value:String(s.epoch))
                        identifiers(s)
                    }
                    Button("생체 인증 후 한 번 승인") { Task { await approve() } }
                        .disabled(context != nil)
                    Button("요청 거절",role:.destructive) { clear(); status = "요청을 거절했습니다." }
                }
            }
            .navigationTitle("수집 승인 시험")
            .toolbar { Button("닫기") { clear(); dismiss() } }
        }
        .onDisappear { clear() }
        .onChange(of:phase) { _,value in
            if value == .background { clear(); status = "화면을 나가 취소했습니다." }
        }
        .privacySensitive()
    }

    @ViewBuilder private func identifiers(_ s:CollectionScope) -> some View {
        let fields = [("영역",s.realmId),("프로젝트",s.logicalProjectId),("작업 폴더",s.checkoutId),
                      ("등록",s.registrationId),("호스트",s.hostId),("기기",s.deviceId),
                      ("동기화 공간",s.syncSpace),("스트림",s.stream ?? "해당 없음"),
                      ("수신자 지문",s.recipients),("작성자 공개 키",s.writer ?? "새로 등록")]
        ForEach(fields,id:\.0) { field in
            VStack(alignment:.leading) {
                Text(field.0).font(.caption).foregroundStyle(.secondary)
                Text(field.1).font(.footnote.monospaced()).fixedSize(horizontal:false,vertical:true)
            }
        }
    }
}
#endif
