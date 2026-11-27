// pdf-text — 本地 PDF 文本抽取（PDFKit，macOS 自带，无第三方依赖）。
// 用法：pdf-text <file.pdf> [--max-chars N]
// 输出：{"ok":true,"chars":N,"pages":N,"text":"..."} 或 {"ok":false,"error":"..."}
import Foundation
import PDFKit

func emit(_ object: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: object),
          let text = String(data: data, encoding: .utf8) else {
        print("{\"ok\":false,\"error\":\"json-encode\"}")
        return
    }
    print(text)
}

let args = CommandLine.arguments
guard args.count >= 2 else {
    emit(["ok": false, "error": "usage: pdf-text <file.pdf> [--max-chars N]"])
    exit(2)
}

var path = args[1]
var maxChars = 200_000
var i = 2
while i < args.count {
    if args[i] == "--max-chars", i + 1 < args.count, let n = Int(args[i + 1]), n > 0 {
        maxChars = n
        i += 2
    } else {
        i += 1
    }
}

let expanded = NSString(string: path).expandingTildeInPath
let url = URL(fileURLWithPath: expanded)
guard let document = PDFDocument(url: url) else {
    emit(["ok": false, "error": "open-failed"])
    exit(1)
}

var pieces: [String] = []
var total = 0
for pageIndex in 0..<document.pageCount {
    guard let page = document.page(at: pageIndex) else { continue }
    let text = page.string ?? ""
    if text.isEmpty { continue }
    pieces.append(text)
    total += text.count
    if total >= maxChars { break }
}

var joined = pieces.joined(separator: "\n")
if joined.isEmpty {
    emit(["ok": false, "error": "no-text"])
    exit(1)
}
if joined.count > maxChars {
    joined = String(joined.prefix(maxChars))
}
emit(["ok": true, "chars": joined.count, "pages": document.pageCount, "text": joined])
