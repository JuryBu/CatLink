package io.github.jurybu.catlink.files

import org.w3c.dom.Document
import org.w3c.dom.Element
import org.w3c.dom.Node
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.security.MessageDigest
import java.util.Locale
import java.util.zip.ZipInputStream
import javax.xml.parsers.DocumentBuilderFactory

/**
 * Pure Kotlin helpers for CatLink rich file attachments (zero Android Framework dependencies
 * except standard JDK / XMLPull APIs where available, fully testable on JVM).
 */
object AttachmentFileHelpers {

    const val MAX_OFFICE_ENTRY_BYTES = 16 * 1024 * 1024
    const val MAX_OFFICE_TOTAL_BYTES = 32 * 1024 * 1024
    const val MAX_TEXT_PREVIEW_BYTES = 4 * 1024 * 1024
    const val MAX_HTML_CACHE_BYTES = 128L * 1024L * 1024L
    const val VIEWER_HOST = "viewer.catlink.local"
    const val VIEWER_PATH_PREFIX = "/file/"

    enum class ViewerMode {
        HTML_WEBGL,
        MARKDOWN,
        PDF,
        DOCX,
        XLSX,
        PPTX,
        TEXT_CODE,
        UNSUPPORTED,
    }

    data class OfficeSheet(
        val name: String,
        val rows: List<List<String>>,
        val truncated: Boolean = false,
    )

    data class OfficePreviewResult(
        val ok: Boolean,
        val title: String,
        val htmlDocument: String,
        val summary: String,
    )

    private val RESERVED_WIN_NAMES = Regex(
        "^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\\..*|$)",
        RegexOption.IGNORE_CASE,
    )

    private val EXT_TO_MIME: Map<String, String> = mapOf(
        "html" to "text/html",
        "htm" to "text/html",
        "xhtml" to "application/xhtml+xml",
        "md" to "text/markdown",
        "markdown" to "text/markdown",
        "pdf" to "application/pdf",
        "doc" to "application/msword",
        "docx" to "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" to "application/vnd.ms-excel",
        "xlsx" to "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "ppt" to "application/vnd.ms-powerpoint",
        "pptx" to "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "csv" to "text/csv",
        "txt" to "text/plain",
        "log" to "text/plain",
        "json" to "application/json",
        "xml" to "application/xml",
        "yaml" to "text/plain",
        "yml" to "text/plain",
        "toml" to "text/plain",
        "ini" to "text/plain",
        "js" to "text/javascript",
        "mjs" to "text/javascript",
        "ts" to "text/plain",
        "tsx" to "text/plain",
        "jsx" to "text/plain",
        "css" to "text/css",
        "py" to "text/plain",
        "kt" to "text/plain",
        "java" to "text/plain",
        "rs" to "text/plain",
        "c" to "text/plain",
        "cpp" to "text/plain",
        "h" to "text/plain",
        "glsl" to "text/plain",
        "shader" to "text/plain",
        "sh" to "text/plain",
        "ps1" to "text/plain",
        "zip" to "application/zip",
        "7z" to "application/x-7z-compressed",
        "rar" to "application/vnd.rar",
        "tar" to "application/x-tar",
        "gz" to "application/gzip",
        "png" to "image/png",
        "jpg" to "image/jpeg",
        "jpeg" to "image/jpeg",
        "webp" to "image/webp",
        "gif" to "image/gif",
        "svg" to "image/svg+xml",
        "mp4" to "video/mp4",
        "webm" to "video/webm",
        "mp3" to "audio/mpeg",
        "wav" to "audio/wav",
        "ogg" to "audio/ogg",
        "m4a" to "audio/mp4",
        "glb" to "model/gltf-binary",
        "gltf" to "model/gltf+json",
        "wasm" to "application/wasm",
        "obj" to "text/plain",
        "apk" to "application/vnd.android.package-archive",
    )

    private val MD_HEADING_RE = Regex("^(#{1,6})\\s+(.+)$")
    private val MD_LIST_RE = Regex("^(?:[-*+]|\\d+\\.)\\s+(.+)$")
    private val MD_INLINE_CODE_RE = Regex("`([^`]+)`")
    private val MD_BOLD_RE = Regex("\\*\\*([^*]+)\\*\\*")
    private val MD_STRIKE_RE = Regex("~~([^~]+)~~")
    private val NUMERIC_IPV4_LIKE_RE = Regex("^(?:\\d+|0x[0-9a-f]+)(?:\\.(?:\\d+|0x[0-9a-f]+)){0,3}$")
    private val XLSX_CELL_COL_RE = Regex("^([A-Za-z]+)\\d+$")

    private val TEXT_CODE_EXTS: Set<String> = setOf(
        "txt", "log", "json", "xml", "yaml", "yml", "toml", "ini", "cfg", "conf",
        "csv", "js", "mjs", "cjs", "ts", "tsx", "jsx", "css", "scss", "less",
        "py", "kt", "kts", "java", "rs", "go", "c", "cc", "cpp", "h", "hpp",
        "cs", "glsl", "hlsl", "wgsl", "shader", "sh", "bash", "ps1", "bat", "sql",
        "gradle", "properties", "gitignore", "env",
    )

    fun extractExtension(fileName: String?): String {
        val clean = fileName?.trim().orEmpty()
        if (clean.isEmpty()) return ""
        val base = clean.substringAfterLast('/').substringAfterLast('\\')
        val dot = base.lastIndexOf('.')
        if (dot <= 0 || dot >= base.length - 1) return ""
        return base.substring(dot + 1).trim().lowercase(Locale.ROOT)
    }

    /**
     * Resolve authoritative MIME type prioritizing file extension over generic server fallbacks
     * (e.g. gateway sends text/plain for .html or application/octet-stream for .docx to prevent XSS,
     * while Android ACTION_VIEW requires text/html or OOXML MIME to show Chrome / WPS in the chooser).
     */
    fun resolveMimeType(fileName: String?, serverMimeHint: String? = null): String {
        val ext = extractExtension(fileName)
        if (ext.isNotEmpty()) {
            EXT_TO_MIME[ext]?.let { return it }
        }
        val cleanHint = serverMimeHint?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT).orEmpty()
        if (cleanHint.isNotEmpty() && cleanHint != "application/octet-stream") {
            return cleanHint
        }
        return "application/octet-stream"
    }

    fun resolveViewerMode(fileName: String?, mimeHint: String? = null): ViewerMode {
        val ext = extractExtension(fileName)
        if (ext.isNotEmpty()) {
            return when (ext) {
                "html", "htm", "xhtml" -> ViewerMode.HTML_WEBGL
                "md", "markdown" -> ViewerMode.MARKDOWN
                "pdf" -> ViewerMode.PDF
                "docx" -> ViewerMode.DOCX
                "xlsx" -> ViewerMode.XLSX
                "pptx" -> ViewerMode.PPTX
                in TEXT_CODE_EXTS -> ViewerMode.TEXT_CODE
                else -> ViewerMode.UNSUPPORTED
            }
        }
        val cleanMime = mimeHint?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT).orEmpty()
        return when {
            cleanMime == "text/html" -> ViewerMode.HTML_WEBGL
            cleanMime == "text/markdown" -> ViewerMode.MARKDOWN
            cleanMime == "application/pdf" -> ViewerMode.PDF
            cleanMime.contains("wordprocessingml") -> ViewerMode.DOCX
            cleanMime.contains("spreadsheetml") -> ViewerMode.XLSX
            cleanMime.contains("presentationml") -> ViewerMode.PPTX
            cleanMime.startsWith("text/") || cleanMime == "application/json" -> ViewerMode.TEXT_CODE
            else -> ViewerMode.UNSUPPORTED
        }
    }

    fun sanitizeAttachmentFileName(rawName: String?, fallback: String = "catlink_file.bin"): String {
        val raw = rawName?.trim().orEmpty()
        val base = raw.substringAfterLast('/').substringAfterLast('\\')
        var cleaned = base
            .replace("..", "_")
            .replace(Regex("[\\u0000-\\u001F\\u007F<>:\"/\\\\|?*]"), "_")
            .trim()
            .trimEnd('.', ' ')
        if (cleaned.isEmpty() || cleaned == "." || cleaned == ".." || RESERVED_WIN_NAMES.matches(cleaned)) {
            cleaned = fallback
        }
        if (cleaned.length > 120) {
            val dot = cleaned.lastIndexOf('.')
            cleaned = if (dot > 0 && cleaned.length - dot <= 16) {
                val ext = cleaned.substring(dot)
                cleaned.substring(0, (120 - ext.length).coerceAtLeast(1)) + ext
            } else {
                cleaned.take(120)
            }
        }
        return cleaned
    }

    /**
     * Deterministic cache bucket id derived from canonical (token-stripped) URL + sanitized filename.
     */
    fun computeCacheBucketId(cleanUrl: String, fileName: String): String {
        val norm = "${cleanUrl.trim()}|${sanitizeAttachmentFileName(fileName)}"
        val digest = MessageDigest.getInstance("SHA-256").digest(norm.toByteArray(Charsets.UTF_8))
        val sb = StringBuilder(20)
        sb.append("att_")
        for (i in 0 until 8) {
            sb.append(String.format(Locale.ROOT, "%02x", digest[i]))
        }
        return sb.toString()
    }

    /**
     * Security gate for top-level navigation inside the isolated HTML viewer WebView:
     * only allows https://viewer.catlink.local/file/... (blocks loopback, file:, content:, data:, blob: top-level nav).
     */
    fun isViewerNavigationAllowed(scheme: String?, host: String?, path: String?): Boolean {
        val s = scheme?.trim()?.lowercase(Locale.ROOT).orEmpty()
        val h = host?.trim()?.lowercase(Locale.ROOT)?.trimEnd('.').orEmpty()
        val p = path.orEmpty()
        return s == "https" && h == VIEWER_HOST && p.startsWith(VIEWER_PATH_PREFIX) && !p.contains("..")
    }

    /**
     * Strict zero-DNS internal/loopback/private host blocker defending against localhost subdomains,
     * trailing dots, abbreviated/numeric/hex IPv4, RFC1918/link-local/CGNAT, IPv6 ULA & IPv4-mapped IPv6.
     */
    fun isBlockedInternalHost(host: String?): Boolean {
        val raw = host?.trim()?.lowercase(Locale.ROOT)?.trimEnd('.').orEmpty()
        if (raw.isEmpty()) return false
        val bare = if (raw.startsWith("[") && raw.endsWith("]")) {
            raw.substring(1, raw.length - 1)
        } else {
            raw
        }
        if (bare.isEmpty()) return false
        if (bare == "localhost" || bare.endsWith(".localhost") || bare == "appassets.androidplatform.net") {
            return true
        }
        if (bare.contains(':')) {
            return isInternalIpv6Literal(bare)
        }
        if (NUMERIC_IPV4_LIKE_RE.matches(bare)) {
            val ipv4 = parseIpv4NumericHost(bare) ?: return true
            return isInternalIpv4Octets(ipv4[0], ipv4[1], ipv4[2], ipv4[3])
        }
        return false
    }

    private fun parseIpv4NumericHost(host: String): IntArray? {
        val parts = host.split('.')
        if (parts.isEmpty() || parts.size > 4) return null
        val nums = LongArray(parts.size)
        for (i in parts.indices) {
            val token = parts[i]
            val parsed = when {
                token.startsWith("0x") -> token.substring(2).toLongOrNull(16)
                token.length > 1 && token.startsWith("0") -> token.toLongOrNull(8)
                else -> token.toLongOrNull(10)
            } ?: return null
            if (parsed < 0L) return null
            nums[i] = parsed
        }
        val combined: Long = when (parts.size) {
            1 -> if (nums[0] <= 0xFFFF_FFFFL) nums[0] else return null
            2 -> if (nums[0] <= 0xFFL && nums[1] <= 0xFF_FFFFL) (nums[0] shl 24) or nums[1] else return null
            3 -> if (nums[0] <= 0xFFL && nums[1] <= 0xFFL && nums[2] <= 0xFFFFL) {
                (nums[0] shl 24) or (nums[1] shl 16) or nums[2]
            } else return null
            4 -> if (nums.all { it <= 0xFFL }) {
                (nums[0] shl 24) or (nums[1] shl 16) or (nums[2] shl 8) or nums[3]
            } else return null
            else -> return null
        }
        return intArrayOf(
            ((combined ushr 24) and 0xFFL).toInt(),
            ((combined ushr 16) and 0xFFL).toInt(),
            ((combined ushr 8) and 0xFFL).toInt(),
            (combined and 0xFFL).toInt(),
        )
    }

    private fun isInternalIpv4Octets(a: Int, b: Int, c: Int, d: Int): Boolean {
        if (a == 0 || a == 10 || a == 127) return true
        if (a == 169 && b == 254) return true
        if (a == 192 && b == 168) return true
        if (a == 172 && b in 16..31) return true
        if (a == 100 && b in 64..127) return true
        if (a == 255 && b == 255 && c == 255 && d == 255) return true
        return false
    }

    private fun isInternalIpv6Literal(bare: String): Boolean {
        val clean = bare.substringBefore('%')
        if (clean == "::1" || clean == "::" || clean == "0:0:0:0:0:0:0:1" || clean == "0:0:0:0:0:0:0:0") {
            return true
        }
        // IPv4-mapped IPv6 e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1 or 0:0:0:0:0:ffff:127.0.0.1
        val lower = clean.lowercase(Locale.ROOT)
        if (lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) {
            return true
        }
        if (lower.startsWith("fc") || lower.startsWith("fd")) return true
        val mappedIdx = lower.lastIndexOf(":ffff:")
        if (mappedIdx >= 0) {
            val tail = lower.substring(mappedIdx + 6)
            if (tail.contains('.')) {
                val octets = parseIpv4NumericHost(tail) ?: return true
                return isInternalIpv4Octets(octets[0], octets[1], octets[2], octets[3])
            }
            val hexParts = tail.split(':')
            if (hexParts.size == 2) {
                val hi = hexParts[0].toIntOrNull(16)
                val lo = hexParts[1].toIntOrNull(16)
                if (hi != null && lo != null) {
                    return isInternalIpv4Octets((hi ushr 8) and 0xFF, hi and 0xFF, (lo ushr 8) and 0xFF, lo and 0xFF)
                }
            }
            return true
        }
        // Check expanded all-zero + 1 loopback variants
        val groups = lower.split(':').filter { it.isNotEmpty() }
        if (groups.isNotEmpty() && groups.dropLast(1).all { it.all { ch -> ch == '0' } }) {
            val last = groups.last()
            if (last.all { it == '0' } || (last.trimStart('0') == "1")) return true
        }
        return false
    }

    fun escapeHtml(text: String): String {
        val sb = StringBuilder(text.length + 16)
        for (ch in text) {
            when (ch) {
                '&' -> sb.append("&amp;")
                '<' -> sb.append("&lt;")
                '>' -> sb.append("&gt;")
                '"' -> sb.append("&quot;")
                '\'' -> sb.append("&#39;")
                else -> sb.append(ch)
            }
        }
        return sb.toString()
    }

    fun formatBytesReadable(bytes: Long): String {
        if (bytes <= 0L) return "0 B"
        val kb = 1024.0
        val mb = kb * 1024.0
        val gb = mb * 1024.0
        return when {
            bytes >= gb -> String.format(Locale.ROOT, "%.2f GB", bytes / gb)
            bytes >= mb -> String.format(Locale.ROOT, "%.2f MB", bytes / mb)
            bytes >= kb -> String.format(Locale.ROOT, "%.1f KB", bytes / kb)
            else -> "$bytes B"
        }
    }

    /**
     * Build a clean, zero-external-dependency responsive HTML page for Markdown documents.
     */
    fun renderMarkdownToHtmlDocument(title: String, markdown: String, darkTheme: Boolean): String {
        val bodyHtml = convertMarkdownToSafeHtml(markdown)
        return wrapReaderHtml(
            title = title,
            subtitle = "Markdown 文档 · 应用内排版预览",
            bodyHtml = bodyHtml,
            darkTheme = darkTheme,
            bannerText = null,
        )
    }

    /**
     * Build a clean code / plain-text reader HTML page with line numbers and word-wrap toggle.
     */
    fun renderPlainTextToHtmlDocument(
        title: String,
        content: String,
        darkTheme: Boolean,
        truncated: Boolean = false,
    ): String {
        val lines = content.split('\n')
        val sb = StringBuilder(content.length + lines.size * 32)
        sb.append("<pre class=\"code-block\">")
        for (i in lines.indices) {
            val cleanLine = lines[i].trimEnd('\r')
            sb.append("<span class=\"ln\">").append(i + 1).append("</span>")
            sb.append("<span class=\"lc\">").append(escapeHtml(cleanLine)).append("</span>\n")
        }
        sb.append("</pre>")
        val banner = if (truncated) "文件较大，当前展示前 ${formatBytesReadable(MAX_TEXT_PREVIEW_BYTES.toLong())} 内容；可点击右上角使用外部应用查看全文。" else null
        return wrapReaderHtml(
            title = title,
            subtitle = "文本 / 代码 · 共 ${lines.size} 行",
            bodyHtml = sb.toString(),
            darkTheme = darkTheme,
            bannerText = banner,
        )
    }

    /**
     * Lightweight, bounded OOXML (.docx / .xlsx / .pptx) parser producing instant in-app readable HTML
     * with strict zip-bomb guards (never loads unbounded streams into RAM).
     */
    fun parseOfficeToHtml(file: File, mode: ViewerMode, darkTheme: Boolean): OfficePreviewResult {
        val entries = readBoundedZipEntries(file)
            ?: return OfficePreviewResult(
                ok = false,
                title = file.name,
                htmlDocument = wrapReaderHtml(
                    title = file.name,
                    subtitle = "Office 文档",
                    bodyHtml = "<p class=\"muted\">该文档格式较复杂或已加密，建议点击右上角「其他应用打开」使用 WPS Office 等专业应用查看完整排版。</p>",
                    darkTheme = darkTheme,
                    bannerText = "点击右上角 ··· 可一键使用 WPS / Office 打开完整原版文档",
                ),
                summary = "解析受限",
            )

        return when (mode) {
            ViewerMode.DOCX -> renderDocxHtml(file.name, entries, darkTheme)
            ViewerMode.XLSX -> renderXlsxHtml(file.name, entries, darkTheme)
            ViewerMode.PPTX -> renderPptxHtml(file.name, entries, darkTheme)
            else -> OfficePreviewResult(
                ok = false,
                title = file.name,
                htmlDocument = wrapReaderHtml(
                    title = file.name,
                    subtitle = "文档",
                    bodyHtml = "<p class=\"muted\">请点击右上角使用外部应用打开。</p>",
                    darkTheme = darkTheme,
                    bannerText = null,
                ),
                summary = "不支持",
            )
        }
    }

    private fun readBoundedZipEntries(file: File): Map<String, ByteArray>? {
        val result = LinkedHashMap<String, ByteArray>()
        var totalBytes = 0L
        return try {
            file.inputStream().buffered().use { rawIn ->
                ZipInputStream(rawIn).use { zis ->
                    val buf = ByteArray(16_384)
                    var scannedEntries = 0
                    var extractedEntries = 0
                    while (true) {
                        val entry = zis.nextEntry ?: break
                        scannedEntries++
                        if (scannedEntries > 4096) break
                        if (entry.isDirectory) {
                            zis.closeEntry()
                            continue
                        }
                        val name = entry.name.replace('\\', '/').trimStart('/')
                        if (name.contains("..")) {
                            zis.closeEntry()
                            continue
                        }
                        val interesting = name == "word/document.xml" ||
                            name == "xl/sharedStrings.xml" ||
                            name == "xl/workbook.xml" ||
                            (name.startsWith("xl/worksheets/sheet") && name.endsWith(".xml")) ||
                            (name.startsWith("ppt/slides/slide") && name.endsWith(".xml"))
                        if (!interesting) {
                            zis.closeEntry()
                            continue
                        }
                        extractedEntries++
                        if (extractedEntries > 256) {
                            zis.closeEntry()
                            continue
                        }
                        val out = ByteArrayOutputStream()
                        var entryBytes = 0
                        while (true) {
                            val n = zis.read(buf)
                            if (n <= 0) break
                            entryBytes += n
                            totalBytes += n.toLong()
                            if (entryBytes > MAX_OFFICE_ENTRY_BYTES || totalBytes > MAX_OFFICE_TOTAL_BYTES) {
                                return null
                            }
                            out.write(buf, 0, n)
                        }
                        result[name] = out.toByteArray()
                        zis.closeEntry()
                    }
                }
            }
            result
        } catch (_: Throwable) {
            null
        }
    }

    private fun parseSafeXml(bytes: ByteArray): Document {
        val factory = DocumentBuilderFactory.newInstance()
        factory.isNamespaceAware = true
        factory.isValidating = false
        try {
            factory.isXIncludeAware = false
        } catch (_: Throwable) {
        }
        try {
            factory.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true)
        } catch (_: Throwable) {
        }
        try {
            factory.setFeature("http://xml.org/sax/features/external-general-entities", false)
            factory.setFeature("http://xml.org/sax/features/external-parameter-entities", false)
        } catch (_: Throwable) {
        }
        factory.isExpandEntityReferences = false
        val builder = factory.newDocumentBuilder()
        return builder.parse(ByteArrayInputStream(bytes))
    }

    private fun parseXlsxColumnIndex(cellRef: String): Int? {
        if (cellRef.isEmpty()) return null
        val m = XLSX_CELL_COL_RE.matchEntire(cellRef.trim()) ?: return null
        val letters = m.groupValues[1].uppercase(Locale.ROOT)
        var col = 0
        for (ch in letters) {
            col = col * 26 + (ch - 'A' + 1)
            if (col > 256) return null
        }
        return col - 1
    }

    private fun localNameOf(node: Node): String =
        node.localName ?: node.nodeName.substringAfter(':')

    private fun findAttrValue(el: Element, localName: String): String {
        val attrs = el.attributes ?: return ""
        for (i in 0 until attrs.length) {
            val a = attrs.item(i) ?: continue
            val name = a.localName ?: a.nodeName.substringAfter(':')
            if (name == localName) return a.nodeValue.orEmpty()
        }
        return ""
    }

    private fun collectWordParagraphText(pEl: Element): String {
        val sb = StringBuilder()
        fun walk(n: Node) {
            if (n.nodeType == Node.ELEMENT_NODE) {
                when (localNameOf(n)) {
                    "t" -> sb.append(n.textContent.orEmpty())
                    "tab" -> sb.append("    ")
                    "br", "cr" -> sb.append('\n')
                    else -> {
                        val children = n.childNodes
                        for (i in 0 until children.length) {
                            walk(children.item(i))
                        }
                    }
                }
            }
        }
        walk(pEl)
        return sb.toString().trim()
    }

    private fun detectWordHeadingLevel(pEl: Element): Int {
        val children = pEl.childNodes
        for (i in 0 until children.length) {
            val c = children.item(i)
            if (c.nodeType == Node.ELEMENT_NODE && localNameOf(c) == "pPr") {
                val pPrChildren = c.childNodes
                for (j in 0 until pPrChildren.length) {
                    val sc = pPrChildren.item(j)
                    if (sc.nodeType == Node.ELEMENT_NODE && localNameOf(sc) == "pStyle") {
                        val lower = findAttrValue(sc as Element, "val").lowercase(Locale.ROOT)
                        return when {
                            lower.contains("heading1") || lower == "1" || lower == "title" -> 1
                            lower.contains("heading2") || lower == "2" -> 2
                            lower.contains("heading3") || lower == "3" -> 3
                            else -> 0
                        }
                    }
                }
            }
        }
        return 0
    }

    private fun renderDocxHtml(fileName: String, entries: Map<String, ByteArray>, darkTheme: Boolean): OfficePreviewResult {
        val docBytes = entries["word/document.xml"]
            ?: return OfficePreviewResult(
                ok = false,
                title = fileName,
                htmlDocument = wrapReaderHtml(
                    fileName,
                    "Word 文档 (.docx)",
                    "<p class=\"muted\">未找到文档正文内容，建议点击右上角使用 WPS Office 打开。</p>",
                    darkTheme,
                    "应用内极速预览 · 完整排版与图片请点击右上角用 WPS 打开",
                ),
                summary = "无正文",
            )

        val sb = StringBuilder()
        var paragraphCount = 0
        try {
            val doc = parseSafeXml(docBytes)
            val bodyList = doc.getElementsByTagNameNS("*", "body")
            val bodyNode = if (bodyList.length > 0) bodyList.item(0) else doc.documentElement

            fun renderBlockChildren(parent: Node, insideCell: Boolean) {
                val children = parent.childNodes
                for (i in 0 until children.length) {
                    val child = children.item(i)
                    if (child.nodeType != Node.ELEMENT_NODE) continue
                    val el = child as Element
                    when (localNameOf(el)) {
                        "p" -> {
                            val text = collectWordParagraphText(el)
                            if (text.isNotEmpty()) {
                                paragraphCount++
                                val escaped = escapeHtml(text).replace("\n", "<br/>")
                                if (insideCell) {
                                    sb.append("<div>").append(escaped).append("</div>")
                                } else {
                                    when (detectWordHeadingLevel(el)) {
                                        1 -> sb.append("<h1>").append(escaped).append("</h1>")
                                        2 -> sb.append("<h2>").append(escaped).append("</h2>")
                                        3 -> sb.append("<h3>").append(escaped).append("</h3>")
                                        else -> sb.append("<p>").append(escaped).append("</p>")
                                    }
                                }
                            }
                        }
                        "tbl" -> {
                            sb.append("<div class=\"table-wrap\"><table>")
                            val rows = el.childNodes
                            for (r in 0 until rows.length) {
                                val rNode = rows.item(r)
                                if (rNode.nodeType == Node.ELEMENT_NODE && localNameOf(rNode) == "tr") {
                                    sb.append("<tr>")
                                    val cells = rNode.childNodes
                                    for (c in 0 until cells.length) {
                                        val cNode = cells.item(c)
                                        if (cNode.nodeType == Node.ELEMENT_NODE && localNameOf(cNode) == "tc") {
                                            sb.append("<td>")
                                            renderBlockChildren(cNode, insideCell = true)
                                            sb.append("</td>")
                                        }
                                    }
                                    sb.append("</tr>")
                                }
                            }
                            sb.append("</table></div>")
                        }
                        "sdt", "sdtContent" -> renderBlockChildren(el, insideCell)
                    }
                }
            }

            if (bodyNode != null) {
                renderBlockChildren(bodyNode, insideCell = false)
            }
        } catch (_: Throwable) {
            return OfficePreviewResult(
                ok = false,
                title = fileName,
                htmlDocument = wrapReaderHtml(
                    fileName,
                    "Word 文档 (.docx)",
                    "<p class=\"muted\">文档解析遇到不兼容结构，请点击右上角使用 WPS Office 打开查看。</p>",
                    darkTheme,
                    "点击右上角 ··· 一键用 WPS / 其他应用打开",
                ),
                summary = "解析异常",
            )
        }

        val finalBody = if (sb.isEmpty()) "<p class=\"muted\">文档正文为空或仅包含图片，建议使用 WPS Office 打开。</p>" else sb.toString()
        return OfficePreviewResult(
            ok = true,
            title = fileName,
            htmlDocument = wrapReaderHtml(
                title = fileName,
                subtitle = "Word 文档 (.docx) · 已提取 $paragraphCount 段",
                bodyHtml = finalBody,
                darkTheme = darkTheme,
                bannerText = "当前为应用内极速预览（文字与表格）· 如需完整排版请点右上角「其他应用打开」切 WPS",
            ),
            summary = "$paragraphCount 段",
        )
    }

    private fun renderXlsxHtml(fileName: String, entries: Map<String, ByteArray>, darkTheme: Boolean): OfficePreviewResult {
        val sharedStrings = mutableListOf<String>()
        entries["xl/sharedStrings.xml"]?.let { ssBytes ->
            try {
                val doc = parseSafeXml(ssBytes)
                val siList = doc.getElementsByTagNameNS("*", "si")
                for (i in 0 until siList.length) {
                    val si = siList.item(i) as? Element ?: continue
                    val tNodes = si.getElementsByTagNameNS("*", "t")
                    val cur = StringBuilder()
                    for (j in 0 until tNodes.length) {
                        cur.append(tNodes.item(j).textContent.orEmpty())
                    }
                    sharedStrings.add(cur.toString())
                }
            } catch (_: Throwable) {
            }
        }

        val sheetNames = mutableListOf<String>()
        entries["xl/workbook.xml"]?.let { wbBytes ->
            try {
                val doc = parseSafeXml(wbBytes)
                val nodes = doc.getElementsByTagNameNS("*", "sheet")
                for (i in 0 until nodes.length) {
                    val el = nodes.item(i) as? Element ?: continue
                    val nm = findAttrValue(el, "name")
                    if (nm.isNotBlank()) sheetNames.add(nm)
                }
            } catch (_: Throwable) {
            }
        }

        val sheetEntryKeys = entries.keys
            .filter { it.startsWith("xl/worksheets/sheet") && it.endsWith(".xml") }
            .sortedBy {
                Regex("sheet(\\d+)\\.xml$").find(it)?.groupValues?.get(1)?.toIntOrNull() ?: Int.MAX_VALUE
            }

        val sheets = mutableListOf<OfficeSheet>()
        for ((idx, key) in sheetEntryKeys.withIndex()) {
            val bytes = entries[key] ?: continue
            val rows = mutableListOf<List<String>>()
            var truncated = false
            try {
                val doc = parseSafeXml(bytes)
                val rowNodes = doc.getElementsByTagNameNS("*", "row")
                for (r in 0 until rowNodes.length) {
                    val rowEl = rowNodes.item(r) as? Element ?: continue
                    val currentRow = mutableListOf<String>()
                    val cellNodes = rowEl.childNodes
                    for (c in 0 until cellNodes.length) {
                        val cNode = cellNodes.item(c)
                        if (cNode.nodeType != Node.ELEMENT_NODE || localNameOf(cNode) != "c") continue
                        val cEl = cNode as Element
                        val explicitCol = parseXlsxColumnIndex(findAttrValue(cEl, "r"))
                        val targetCol = explicitCol ?: currentRow.size
                        if (targetCol >= 40) continue
                        while (currentRow.size < targetCol) {
                            currentRow.add("")
                        }
                        val cellType = findAttrValue(cEl, "t")
                        val rawVal = if (cellType == "inlineStr") {
                            val ts = cEl.getElementsByTagNameNS("*", "t")
                            buildString {
                                for (k in 0 until ts.length) append(ts.item(k).textContent.orEmpty())
                            }
                        } else {
                            val vs = cEl.getElementsByTagNameNS("*", "v")
                            if (vs.length > 0) vs.item(0).textContent.orEmpty() else ""
                        }
                        val resolved = if (cellType == "s") {
                            val si = rawVal.trim().toIntOrNull()
                            if (si != null && si in sharedStrings.indices) sharedStrings[si] else rawVal
                        } else {
                            rawVal
                        }
                        if (targetCol == currentRow.size) {
                            currentRow.add(resolved)
                        } else {
                            currentRow[targetCol] = resolved
                        }
                    }
                    if (currentRow.any { it.isNotBlank() }) {
                        if (rows.size < 200) {
                            rows.add(currentRow)
                        } else {
                            truncated = true
                            break
                        }
                    }
                }
            } catch (_: Throwable) {
            }
            val label = sheetNames.getOrNull(idx) ?: "Sheet ${idx + 1}"
            sheets.add(OfficeSheet(label, rows, truncated))
        }

        val sb = StringBuilder()
        if (sheets.isEmpty()) {
            sb.append("<p class=\"muted\">未提取到表格工作表，建议点击右上角使用 WPS Office 打开。</p>")
        } else {
            for ((idx, sheet) in sheets.withIndex()) {
                sb.append("<h2>").append(escapeHtml(sheet.name)).append("</h2>")
                if (sheet.rows.isEmpty()) {
                    sb.append("<p class=\"muted\">（空白工作表）</p>")
                } else {
                    sb.append("<div class=\"table-wrap\"><table>")
                    for ((rIdx, row) in sheet.rows.withIndex()) {
                        sb.append("<tr>")
                        val tag = if (rIdx == 0) "th" else "td"
                        for (cell in row) {
                            sb.append('<').append(tag).append('>').append(escapeHtml(cell)).append("</").append(tag).append('>')
                        }
                        sb.append("</tr>")
                    }
                    sb.append("</table></div>")
                    if (sheet.truncated) {
                        sb.append("<p class=\"muted\">（工作表 ${idx + 1} 行数较多，仅展示前 200 行，完整查看请切换 WPS Office）</p>")
                    }
                }
            }
        }

        return OfficePreviewResult(
            ok = sheets.isNotEmpty(),
            title = fileName,
            htmlDocument = wrapReaderHtml(
                title = fileName,
                subtitle = "Excel 表格 (.xlsx) · 共 ${sheets.size} 个工作表",
                bodyHtml = sb.toString(),
                darkTheme = darkTheme,
                bannerText = "当前为应用内极速表格预览 · 公式与完整样式请点右上角「其他应用打开」切 WPS",
            ),
            summary = "${sheets.size} 个工作表",
        )
    }

    private fun renderPptxHtml(fileName: String, entries: Map<String, ByteArray>, darkTheme: Boolean): OfficePreviewResult {
        val slideKeys = entries.keys
            .filter { it.startsWith("ppt/slides/slide") && it.endsWith(".xml") }
            .sortedBy {
                Regex("slide(\\d+)\\.xml$").find(it)?.groupValues?.get(1)?.toIntOrNull() ?: Int.MAX_VALUE
            }

        val sb = StringBuilder()
        for ((idx, key) in slideKeys.withIndex()) {
            val bytes = entries[key] ?: continue
            val lines = mutableListOf<String>()
            try {
                val doc = parseSafeXml(bytes)
                val pNodes = doc.getElementsByTagNameNS("*", "p")
                for (i in 0 until pNodes.length) {
                    val pEl = pNodes.item(i) as? Element ?: continue
                    val tNodes = pEl.getElementsByTagNameNS("*", "t")
                    val para = StringBuilder()
                    for (j in 0 until tNodes.length) {
                        para.append(tNodes.item(j).textContent.orEmpty())
                    }
                    val txt = para.toString().trim()
                    if (txt.isNotEmpty()) lines.add(txt)
                }
            } catch (_: Throwable) {
            }
            sb.append("<section class=\"slide-card\">")
            sb.append("<div class=\"slide-badge\">第 ").append(idx + 1).append(" 页 / 共 ").append(slideKeys.size).append(" 页</div>")
            if (lines.isEmpty()) {
                sb.append("<p class=\"muted\">（该页主要包含图片或图表）</p>")
            } else {
                lines.forEachIndexed { li, line ->
                    if (li == 0) {
                        sb.append("<h3>").append(escapeHtml(line)).append("</h3>")
                    } else {
                        sb.append("<p>").append(escapeHtml(line)).append("</p>")
                    }
                }
            }
            sb.append("</section>")
        }

        val finalBody = if (sb.isEmpty()) "<p class=\"muted\">未提取到幻灯片文字，建议点击右上角使用 WPS Office 打开。</p>" else sb.toString()
        return OfficePreviewResult(
            ok = slideKeys.isNotEmpty(),
            title = fileName,
            htmlDocument = wrapReaderHtml(
                title = fileName,
                subtitle = "演示文稿 (.pptx) · 共 ${slideKeys.size} 页",
                bodyHtml = finalBody,
                darkTheme = darkTheme,
                bannerText = "当前为应用内文字提纲预览 · 完整排版与动画请点右上角「其他应用打开」切 WPS",
            ),
            summary = "${slideKeys.size} 页幻灯片",
        )
    }

    internal fun convertMarkdownToSafeHtml(markdown: String): String {
        val lines = markdown.replace("\r\n", "\n").split('\n')
        val sb = StringBuilder(markdown.length + 256)
        var inFence = false
        var inList = false
        var inQuote = false

        fun closeOpenBlocks() {
            if (inList) {
                sb.append("</ul>")
                inList = false
            }
            if (inQuote) {
                sb.append("</blockquote>")
                inQuote = false
            }
        }

        for (rawLine in lines) {
            val trimmed = rawLine.trim()
            if (trimmed.startsWith("```")) {
                closeOpenBlocks()
                if (!inFence) {
                    inFence = true
                    sb.append("<pre class=\"md-code\"><code>")
                } else {
                    inFence = false
                    sb.append("</code></pre>")
                }
                continue
            }
            if (inFence) {
                sb.append(escapeHtml(rawLine)).append('\n')
                continue
            }
            if (trimmed.isEmpty()) {
                closeOpenBlocks()
                continue
            }
            val headingMatch = MD_HEADING_RE.matchEntire(trimmed)
            if (headingMatch != null) {
                closeOpenBlocks()
                val lvl = headingMatch.groupValues[1].length
                sb.append("<h").append(lvl).append('>').append(renderInlineMd(headingMatch.groupValues[2])).append("</h").append(lvl).append('>')
                continue
            }
            if (trimmed == "---" || trimmed == "***" || trimmed == "___") {
                closeOpenBlocks()
                sb.append("<hr/>")
                continue
            }
            if (trimmed.startsWith(">")) {
                if (inList) {
                    sb.append("</ul>")
                    inList = false
                }
                if (!inQuote) {
                    sb.append("<blockquote>")
                    inQuote = true
                }
                sb.append("<p>").append(renderInlineMd(trimmed.removePrefix(">").trim())).append("</p>")
                continue
            }
            val listMatch = MD_LIST_RE.matchEntire(trimmed)
            if (listMatch != null) {
                if (inQuote) {
                    sb.append("</blockquote>")
                    inQuote = false
                }
                if (!inList) {
                    sb.append("<ul>")
                    inList = true
                }
                sb.append("<li>").append(renderInlineMd(listMatch.groupValues[1])).append("</li>")
                continue
            }
            closeOpenBlocks()
            sb.append("<p>").append(renderInlineMd(trimmed)).append("</p>")
        }
        if (inFence) sb.append("</code></pre>")
        closeOpenBlocks()
        return sb.toString()
    }

    private fun renderInlineMd(raw: String): String {
        val escaped = escapeHtml(raw)
        val codeHolders = mutableListOf<String>()
        var s = MD_INLINE_CODE_RE.replace(escaped) {
            val token = "\u0000CLCODE${codeHolders.size}\u0000"
            codeHolders.add("<code>${it.groupValues[1]}</code>")
            token
        }
        s = MD_BOLD_RE.replace(s) { "<strong>${it.groupValues[1]}</strong>" }
        s = MD_STRIKE_RE.replace(s) { "<del>${it.groupValues[1]}</del>" }
        for (i in codeHolders.indices) {
            s = s.replace("\u0000CLCODE$i\u0000", codeHolders[i])
        }
        return s
    }

    private fun wrapReaderHtml(
        title: String,
        subtitle: String,
        bodyHtml: String,
        darkTheme: Boolean,
        bannerText: String?,
    ): String {
        val bg = if (darkTheme) "#14171f" else "#f7f9fc"
        val fg = if (darkTheme) "#e6ecf5" else "#1b2430"
        val muted = if (darkTheme) "#9aa6ba" else "#5c6b80"
        val card = if (darkTheme) "#1e2430" else "#ffffff"
        val border = if (darkTheme) "rgba(255,255,255,0.10)" else "rgba(15,23,42,0.10)"
        val codeBg = if (darkTheme) "#0f131a" else "#eef2f7"
        val accent = if (darkTheme) "#38bdf8" else "#0284c7"

        val bannerHtml = if (!bannerText.isNullOrBlank()) {
            "<div class=\"banner\">${escapeHtml(bannerText)}</div>"
        } else {
            ""
        }

        return """
            <!doctype html>
            <html lang="zh-CN">
            <head>
            <meta charset="utf-8" />
            <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=5.0" />
            <title>${escapeHtml(title)}</title>
            <style>
              * { box-sizing: border-box; }
              body {
                margin: 0;
                padding: 16px 16px 48px;
                background: $bg;
                color: $fg;
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans SC", sans-serif;
                font-size: 15px;
                line-height: 1.7;
                word-break: break-word;
              }
              .doc-head { margin-bottom: 14px; padding-bottom: 10px; border-bottom: 1px solid $border; }
              .doc-title { font-size: 18px; font-weight: 700; margin: 0 0 4px; }
              .doc-sub { font-size: 12px; color: $muted; }
              .banner {
                margin: 0 0 14px;
                padding: 10px 12px;
                border-radius: 12px;
                background: rgba(14,165,233,0.13);
                border: 1px solid rgba(14,165,233,0.32);
                color: $accent;
                font-size: 12.5px;
                line-height: 1.5;
              }
              h1 { font-size: 20px; margin: 18px 0 8px; }
              h2 { font-size: 17px; margin: 16px 0 8px; }
              h3 { font-size: 15.5px; margin: 14px 0 6px; }
              p { margin: 8px 0; }
              ul { padding-left: 20px; margin: 8px 0; }
              li { margin: 4px 0; }
              blockquote {
                margin: 10px 0;
                padding: 6px 12px;
                border-left: 3px solid $accent;
                background: $card;
                border-radius: 0 10px 10px 0;
              }
              code {
                font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
                font-size: 13px;
                background: $codeBg;
                padding: 1px 5px;
                border-radius: 5px;
              }
              pre.md-code, pre.code-block {
                margin: 10px 0;
                padding: 12px;
                border-radius: 12px;
                background: $codeBg;
                border: 1px solid $border;
                overflow-x: auto;
                font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
                font-size: 12.5px;
                line-height: 1.55;
              }
              pre.code-block .ln {
                display: inline-block;
                min-width: 34px;
                padding-right: 10px;
                color: $muted;
                user-select: none;
                text-align: right;
              }
              .table-wrap {
                overflow-x: auto;
                margin: 12px 0;
                border-radius: 12px;
                border: 1px solid $border;
                background: $card;
              }
              table { border-collapse: collapse; width: 100%; font-size: 13px; }
              th, td {
                border: 1px solid $border;
                padding: 6px 9px;
                text-align: left;
                vertical-align: top;
                white-space: pre-wrap;
              }
              th { background: $codeBg; font-weight: 600; }
              .slide-card {
                background: $card;
                border: 1px solid $border;
                border-radius: 14px;
                padding: 14px;
                margin: 12px 0;
              }
              .slide-badge {
                display: inline-block;
                font-size: 11px;
                font-weight: 600;
                color: $accent;
                background: rgba(14,165,233,0.14);
                padding: 2px 8px;
                border-radius: 999px;
                margin-bottom: 6px;
              }
              .muted { color: $muted; font-size: 13.5px; }
              hr { border: none; border-top: 1px solid $border; margin: 16px 0; }
            </style>
            </head>
            <body>
              <div class="doc-head">
                <div class="doc-title">${escapeHtml(title)}</div>
                <div class="doc-sub">${escapeHtml(subtitle)}</div>
              </div>
              $bannerHtml
              <main>$bodyHtml</main>
            </body>
            </html>
        """.trimIndent()
    }

    fun readBoundedUtf8Text(input: InputStream, maxBytes: Int = MAX_TEXT_PREVIEW_BYTES): Pair<String, Boolean> {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(16_384)
        var total = 0
        var truncated = false
        while (true) {
            val remaining = maxBytes - total
            if (remaining <= 0) {
                if (input.read() >= 0) truncated = true
                break
            }
            val n = input.read(buf, 0, minOf(buf.size, remaining))
            if (n < 0) break
            if (n > 0) {
                out.write(buf, 0, n)
                total += n
            }
        }
        val bytes = out.toByteArray()
        var validLen = bytes.size
        if (truncated && validLen > 0) {
            // Trim incomplete trailing multi-byte UTF-8 sequence so CJK boundaries never render U+FFFD
            var back = 0
            while (back < 3 && validLen - 1 - back >= 0 && (bytes[validLen - 1 - back].toInt() and 0xC0) == 0x80) {
                back++
            }
            val leadIdx = validLen - 1 - back
            if (leadIdx >= 0) {
                val lead = bytes[leadIdx].toInt() and 0xFF
                val expectedSeqLen = when {
                    lead < 0x80 -> 1
                    (lead and 0xE0) == 0xC0 -> 2
                    (lead and 0xF0) == 0xE0 -> 3
                    (lead and 0xF8) == 0xF0 -> 4
                    else -> 1
                }
                val actualSeqLen = validLen - leadIdx
                if (actualSeqLen < expectedSeqLen) {
                    validLen = leadIdx
                }
            }
        }
        return Pair(String(bytes, 0, validLen, Charsets.UTF_8), truncated)
    }
}
