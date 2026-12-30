import SwiftUI

struct TaskDetails:Decodable {
    struct Child:Decodable { let taskId,title:String }
    struct Change:Decodable { let path,kind:String }
    struct Comparison:Decodable { let base,head:String; let files:[Change] }
    let commandId,runId,attemptId:String
    let children:[Child]
    let range:Comparison?
    static let labels = ["A":"추가", "D":"삭제", "M":"수정", "T":"유형 변경"]
    func matches(_ entry:Entry) -> Bool {
        func safe(_ text:String,_ limit:Int) -> Bool {
            !text.isEmpty && text.utf8.count <= limit && text == text.trimmingCharacters(in:.whitespacesAndNewlines) &&
            !text.unicodeScalars.contains { [.control,.format,.lineSeparator,.paragraphSeparator].contains($0.properties.generalCategory) }
        }
        func commit(_ value:String) -> Bool {
            [40,64].contains(value.utf8.count) && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
        }
        guard entry.state == "completed", entry.id == commandId, entry.runId == runId,
              entry.attemptId == attemptId, children.count <= 32,
              Set(children.map { $0.taskId }).count == children.count,
              children.allSatisfy({ UUID(uuidString:$0.taskId)?.uuidString.lowercased() == $0.taskId && safe($0.title,256) })
        else { return false }
        guard let range else { return true }
        guard commit(range.base), commit(range.head), range.base.count == range.head.count,
              range.base != range.head, range.files.count <= 100,
              Set(range.files.map { $0.path }).count == range.files.count else { return false }
        return range.files.allSatisfy { file in
            Self.labels[file.kind] != nil && safe(file.path,512) &&
            !file.path.contains(":") && !file.path.contains("\\") &&
            file.path.components(separatedBy:"/").allSatisfy { safe($0,512) && ![".","..",".git"].contains($0.lowercased()) }
        }
    }
}
struct TaskDetailsView:View {
    let details:TaskDetails
    var body:some View {
        VStack(alignment:.leading,spacing:8) {
            Text("공유된 하위 작업 · " + String(details.children.count)).font(.headline)
            ForEach(details.children,id:\.taskId) { child in
                HStack { Image(systemName:"arrow.turn.down.right"); Text(verbatim:child.title) }
            }
            if let range = details.range {
                Text("변경 파일 · " + String(range.files.count)).font(.headline)
                Text(String(range.base.prefix(10)) + " → " + String(range.head.prefix(10))).font(.caption.monospaced())
                Text("호스트에서 공유한 두 커밋의 비교입니다. 이 실행에서 직접 수정했다는 의미는 아닙니다.")
                    .font(.caption).foregroundStyle(.secondary)
                ForEach(range.files,id:\.path) { file in
                    HStack(alignment:.top) {
                        Text(TaskDetails.labels[file.kind] ?? "").foregroundStyle(.secondary)
                        Text(verbatim:file.path).font(.subheadline.monospaced())
                    }
                }
            } else { Text("공유된 커밋 비교가 없습니다.").font(.footnote) }
        }
    }
}
