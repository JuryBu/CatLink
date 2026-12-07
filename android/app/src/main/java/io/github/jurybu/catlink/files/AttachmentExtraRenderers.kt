package io.github.jurybu.catlink.files

import java.io.File
import java.io.FileInputStream
import java.io.InputStream
import java.util.Base64
import java.util.Locale
import java.util.zip.ZipFile
import java.util.zip.ZipInputStream

/**
 * Modular offline renderers for academic, engineering, vector, and archive attachment formats:
 * - LaTeX / BibTeX structured reader (.tex, .bib, .sty, .cls, .ltx)
 * - RFC4180 bounded CSV / TSV table renderer (.csv, .tsv)
 * - Bounded RFC8259 JSON pretty-printer with graceful fallback (.json)
 * - Sandboxed offline SVG preview builder (.svg)
 * - Bounded zero-extraction ZIP archive manifest viewer (.zip, .jar, .whl, .epub)
 *
 * Pure Kotlin (zero Android Framework dependencies) so every renderer is fully JVM-testable.
 */
object AttachmentExtraRenderers {

    const val MAX_CSV_ROWS = 200
    const val MAX_CSV_COLS = 40
    const val MAX_JSON_FORMAT_CHARS = 512 * 1024
    const val MAX_JSON_DEPTH = 64
    const val MAX_ZIP_LIST_ENTRIES = 500
    const val MAX_ZIP_SCAN_ENTRIES = 5000

    private const val LATEX_TOP_HINT = "支持源码阅读，完整排版请打开编译后的 PDF 或用外部编辑器"

    private val MATH_ENVS: Set<String> = setOf(
        "equation", "equation*",
        "align", "align*",
        "gather", "gather*",
        "multline", "multline*",
        "eqnarray", "eqnarray*",
        "flalign", "flalign*",
        "alignat", "alignat*",
        "math", "displaymath",
    )

    private val CODE_ENVS: Set<String> = setOf(
        "verbatim", "verbatim*", "lstlisting", "minted", "alltt",
    )

    private val LATEX_SECTION_RE = Regex(
        "^\\\\(chapter|section|subsection|subsubsection|paragraph)(\\*)?\\s*(?:\\[[^\\]]*])?\\s*\\{"
    )
    private val LATEX_BEGIN_ENV_RE = Regex("^\\\\begin\\{([A-Za-z*]+)\\}")
    private val SVG_SCRIPT_BLOCK_RE = Regex("<script\\b[^>]*>[\\s\\S]*?</script\\s*>|<script\\b[^>]*/\\s*>", RegexOption.IGNORE_CASE)
    private val SVG_OPEN_TAG_RE = Regex("<svg\\b([^>]*)>", RegexOption.IGNORE_CASE)
    private val SVG_VIEWBOX_RE = Regex("""\bviewBox\s*=\s*["']([^"']+)["']""", RegexOption.IGNORE_CASE)
    private val SVG_WIDTH_RE = Regex("""\bwidth\s*=\s*["']([^"']+)["']""", RegexOption.IGNORE_CASE)
    private val SVG_HEIGHT_RE = Regex("""\bheight\s*=\s*["']([^"']+)["']""", RegexOption.IGNORE_CASE)
    private val LATEX_INLINE_CMD_RE = Regex("""(\\[A-Za-z@]+\*?)""")

    data class CsvTableResult(
        val rows: List<List<String>>,
        val columnCount: Int,
        val rowsTruncated: Boolean,
        val colsTruncated: Boolean,
    )

    data class SvgPreviewResult(
        val ok: Boolean,
        val normalizedSvgBytes: ByteArray,
        val htmlDocument: String,
        val summary: String,
    )

    data class ZipListingEntry(
        val path: String,
        val isDirectory: Boolean,
        val uncompressedBytes: Long,
        val compressedBytes: Long,
    )

    data class ZipListingResult(
        val ok: Boolean,
        val entries: List<ZipListingEntry>,
        val totalEntryCount: Int,
        val totalFileCount: Int,
        val totalDirCount: Int,
        val totalUncompressedBytes: Long,
        val totalCompressedBytes: Long,
        val truncated: Boolean,
        val scanCapped: Boolean,
        val htmlDocument: String,
        val summary: String,
    )

    data class BibEntry(
        val entryType: String,
        val citeKey: String,
        val fields: Map<String, String>,
    )

    // =========================================================================
    // 1. Bounded RFC8259 JSON Formatter
    // =========================================================================

    /**
     * Validate and pretty-print JSON with strict size and nesting bounds.
     * Returns (formattedJson, true) on valid JSON within bounds; otherwise returns (raw, false).
     */
    fun formatJsonBounded(
        raw: String,
        maxInputChars: Int = MAX_JSON_FORMAT_CHARS,
        maxDepth: Int = MAX_JSON_DEPTH,
    ): Pair<String, Boolean> {
        if (raw.isBlank() || raw.length > maxInputChars) {
            return Pair(raw, false)
        }
        val parser = StrictJsonPrettyPrinter(raw, maxDepth)
        val formatted = parser.formatOrNull() ?: return Pair(raw, false)
        return Pair(formatted, true)
    }

    private class StrictJsonPrettyPrinter(
        private val src: String,
        private val maxDepth: Int,
    ) {
        private val len = src.length
        private var pos = 0
        private val out = StringBuilder((src.length * 1.25).toInt().coerceAtMost(1024 * 1024))

        fun formatOrNull(): String? {
            skipWhitespace()
            if (pos >= len) return null
            if (!parseValue(0)) return null
            skipWhitespace()
            return if (pos == len) out.toString() else null
        }

        private fun skipWhitespace() {
            while (pos < len) {
                when (src[pos]) {
                    ' ', '\t', '\r', '\n' -> pos++
                    else -> return
                }
            }
        }

        private fun appendIndent(depth: Int) {
            for (i in 0 until depth) {
                out.append("  ")
            }
        }

        private fun parseValue(depth: Int): Boolean {
            if (depth > maxDepth || pos >= len) return false
            return when (src[pos]) {
                '{' -> parseObject(depth)
                '[' -> parseArray(depth)
                '"' -> parseString()
                't' -> parseLiteral("true")
                'f' -> parseLiteral("false")
                'n' -> parseLiteral("null")
                '-', in '0'..'9' -> parseNumber()
                else -> false
            }
        }

        private fun parseObject(depth: Int): Boolean {
            if (depth >= maxDepth) return false
            pos++ // '{'
            skipWhitespace()
            if (pos < len && src[pos] == '}') {
                pos++
                out.append("{}")
                return true
            }
            out.append("{\n")
            var first = true
            while (pos < len) {
                if (!first) {
                    out.append(",\n")
                }
                first = false
                skipWhitespace()
                if (pos >= len || src[pos] != '"') return false
                appendIndent(depth + 1)
                if (!parseString()) return false
                skipWhitespace()
                if (pos >= len || src[pos] != ':') return false
                pos++
                out.append(": ")
                skipWhitespace()
                if (!parseValue(depth + 1)) return false
                skipWhitespace()
                if (pos >= len) return false
                when (src[pos]) {
                    ',' -> pos++
                    '}' -> {
                        pos++
                        out.append('\n')
                        appendIndent(depth)
                        out.append('}')
                        return true
                    }
                    else -> return false
                }
            }
            return false
        }

        private fun parseArray(depth: Int): Boolean {
            if (depth >= maxDepth) return false
            pos++ // '['
            skipWhitespace()
            if (pos < len && src[pos] == ']') {
                pos++
                out.append("[]")
                return true
            }
            out.append("[\n")
            var first = true
            while (pos < len) {
                if (!first) {
                    out.append(",\n")
                }
                first = false
                skipWhitespace()
                appendIndent(depth + 1)
                if (!parseValue(depth + 1)) return false
                skipWhitespace()
                if (pos >= len) return false
                when (src[pos]) {
                    ',' -> pos++
                    ']' -> {
                        pos++
                        out.append('\n')
                        appendIndent(depth)
                        out.append(']')
                        return true
                    }
                    else -> return false
                }
            }
            return false
        }

        private fun parseString(): Boolean {
            val start = pos
            if (pos >= len || src[pos] != '"') return false
            pos++
            while (pos < len) {
                val ch = src[pos++]
                when {
                    ch == '"' -> {
                        out.append(src, start, pos)
                        return true
                    }
                    ch == '\\' -> {
                        if (pos >= len) return false
                        val esc = src[pos++]
                        when (esc) {
                            '"', '\\', '/', 'b', 'f', 'n', 'r', 't' -> Unit
                            'u' -> {
                                if (pos + 4 > len) return false
                                for (k in 0 until 4) {
                                    val h = src[pos++]
                                    val isHex = h in '0'..'9' || h in 'a'..'f' || h in 'A'..'F'
                                    if (!isHex) return false
                                }
                            }
                            else -> return false
                        }
                    }
                    ch.code < 0x20 -> return false
                }
            }
            return false
        }

        private fun parseNumber(): Boolean {
            val start = pos
            if (pos < len && src[pos] == '-') pos++
            if (pos >= len) return false
            if (src[pos] == '0') {
                pos++
            } else if (src[pos] in '1'..'9') {
                while (pos < len && src[pos] in '0'..'9') pos++
            } else {
                return false
            }
            if (pos < len && src[pos] == '.') {
                pos++
                if (pos >= len || src[pos] !in '0'..'9') return false
                while (pos < len && src[pos] in '0'..'9') pos++
            }
            if (pos < len && (src[pos] == 'e' || src[pos] == 'E')) {
                pos++
                if (pos < len && (src[pos] == '+' || src[pos] == '-')) pos++
                if (pos >= len || src[pos] !in '0'..'9') return false
                while (pos < len && src[pos] in '0'..'9') pos++
            }
            out.append(src, start, pos)
            return true
        }

        private fun parseLiteral(lit: String): Boolean {
            if (!src.startsWith(lit, pos)) return false
            pos += lit.length
            out.append(lit)
            return true
        }
    }

    // =========================================================================
    // 2. RFC4180 Bounded CSV / TSV Parser & Renderer
    // =========================================================================

    /**
     * Parse delimited text (CSV / TSV) per RFC4180 with quote escaping, embedded newlines,
     * and strict row/column caps to prevent unbounded RAM allocation.
     */
    fun parseDelimitedTable(
        content: String,
        delimiter: Char = ',',
        maxRows: Int = MAX_CSV_ROWS,
        maxCols: Int = MAX_CSV_COLS,
    ): CsvTableResult {
        if (content.isEmpty()) {
            return CsvTableResult(emptyList(), 0, rowsTruncated = false, colsTruncated = false)
        }
        val rows = mutableListOf<List<String>>()
        var maxObservedCols = 0
        var rowsTruncated = false
        var colsTruncated = false
        val len = content.length
        var i = 0

        while (i < len) {
            if (rows.size >= maxRows) {
                // Only flag truncation when non-empty content remains
                var remain = i
                while (remain < len && (content[remain] == '\r' || content[remain] == '\n')) {
                    remain++
                }
                if (remain < len) {
                    rowsTruncated = true
                }
                break
            }

            val currentRow = mutableListOf<String>()
            while (true) {
                val cell = StringBuilder()
                if (i < len && content[i] == '"') {
                    // RFC4180 quoted field
                    i++
                    while (i < len) {
                        val ch = content[i]
                        if (ch == '"') {
                            if (i + 1 < len && content[i + 1] == '"') {
                                cell.append('"')
                                i += 2
                            } else {
                                i++
                                break
                            }
                        } else if (ch == '\r') {
                            cell.append('\n')
                            if (i + 1 < len && content[i + 1] == '\n') i += 2 else i++
                        } else {
                            cell.append(ch)
                            i++
                        }
                    }
                    // Skip any trailing chars after closing quote until delimiter or newline
                    while (i < len && content[i] != delimiter && content[i] != '\r' && content[i] != '\n') {
                        i++
                    }
                } else {
                    while (i < len && content[i] != delimiter && content[i] != '\r' && content[i] != '\n') {
                        cell.append(content[i])
                        i++
                    }
                }

                if (currentRow.size < maxCols) {
                    currentRow.add(cell.toString())
                } else {
                    colsTruncated = true
                }

                if (i < len && content[i] == delimiter) {
                    i++
                    if (i == len) {
                        // Trailing delimiter at EOF represents a final empty cell
                        if (currentRow.size < maxCols) {
                            currentRow.add("")
                        } else {
                            colsTruncated = true
                        }
                        break
                    }
                } else if (i < len && content[i] == '\r') {
                    if (i + 1 < len && content[i + 1] == '\n') i += 2 else i++
                    break
                } else if (i < len && content[i] == '\n') {
                    i++
                    break
                } else {
                    break
                }
            }

            if (currentRow.size > maxObservedCols) {
                maxObservedCols = currentRow.size
            }
            rows.add(currentRow)
        }

        return CsvTableResult(
            rows = rows,
            columnCount = maxObservedCols,
            rowsTruncated = rowsTruncated,
            colsTruncated = colsTruncated,
        )
    }

    fun renderCsvToHtmlDocument(
        title: String,
        content: String,
        isTsv: Boolean,
        darkTheme: Boolean,
        sourceTruncated: Boolean = false,
        encodingLabel: String? = null,
    ): String {
        val delimiter = if (isTsv) '\t' else ','
        val formatLabel = if (isTsv) "TSV 制表符表格" else "CSV 逗号表格"
        val parsed = parseDelimitedTable(content, delimiter = delimiter)

        val sb = StringBuilder()
        if (parsed.rows.isEmpty() || parsed.columnCount == 0) {
            sb.append("<p class=\"muted\">表格内容为空。</p>")
        } else {
            val cols = parsed.columnCount
            sb.append("<div class=\"table-wrap\"><table class=\"csv-table\">")
            for ((rIdx, row) in parsed.rows.withIndex()) {
                if (rIdx == 0) sb.append("<thead>")
                if (rIdx == 1) sb.append("<tbody>")
                sb.append("<tr>")
                val tag = if (rIdx == 0) "th" else "td"
                for (c in 0 until cols) {
                    val value = row.getOrElse(c) { "" }
                    sb.append('<').append(tag).append('>')
                        .append(AttachmentFileHelpers.escapeHtml(value))
                        .append("</").append(tag).append('>')
                }
                sb.append("</tr>")
                if (rIdx == 0) sb.append("</thead>")
            }
            if (parsed.rows.size > 1) sb.append("</tbody>")
            sb.append("</table></div>")
        }

        val notices = mutableListOf<String>()
        if (parsed.rowsTruncated || sourceTruncated) {
            notices.add("行数较多，仅展示前 $MAX_CSV_ROWS 行")
        }
        if (parsed.colsTruncated) {
            notices.add("列数较多，仅展示前 $MAX_CSV_COLS 列")
        }
        val banner = if (notices.isNotEmpty()) {
            "${notices.joinToString("，")}；查看完整数据请点击右上角使用外部表格应用打开。"
        } else {
            null
        }

        val encSuffix = if (!encodingLabel.isNullOrBlank() && encodingLabel != "UTF-8") " · $encodingLabel" else ""
        val subtitle = "$formatLabel$encSuffix · ${parsed.rows.size} 行 × ${parsed.columnCount} 列"
        val stripeBg = if (darkTheme) "rgba(255,255,255,0.025)" else "rgba(15,23,42,0.025)"
        val extraCss = """
            .csv-table th { white-space: nowrap; }
            .csv-table td { max-width: 320px; }
            .csv-table tbody tr:nth-child(even) { background: $stripeBg; }
        """.trimIndent()

        return AttachmentFileHelpers.wrapReaderHtml(
            title = title,
            subtitle = subtitle,
            bodyHtml = sb.toString(),
            darkTheme = darkTheme,
            bannerText = banner,
            extraCss = extraCss,
        )
    }

    // =========================================================================
    // 3. LaTeX & BibTeX Structured Reader
    // =========================================================================

    /**
     * Structured offline reader for .tex / .bib / .sty / .cls / .ltx files.
     * Renders headings, highlighted math blocks, dimmed % comments, and BibTeX entry cards
     * while preserving source readability and strictly escaping all raw HTML.
     */
    fun renderLatexToHtmlDocument(
        title: String,
        content: String,
        darkTheme: Boolean,
        truncated: Boolean = false,
        encodingLabel: String? = null,
    ): String {
        val ext = AttachmentFileHelpers.extractExtension(title)
        val normalized = content.replace("\r\n", "\n").replace('\r', '\n')
        val encSuffix = if (!encodingLabel.isNullOrBlank() && encodingLabel != "UTF-8") " · $encodingLabel" else ""
        val banner = if (truncated) {
            "$LATEX_TOP_HINT（文件较大，仅展示前 ${AttachmentFileHelpers.formatBytesReadable(AttachmentFileHelpers.MAX_TEXT_PREVIEW_BYTES.toLong())}）"
        } else {
            LATEX_TOP_HINT
        }

        val extraCss = buildLatexCss(darkTheme)

        if (ext == "bib") {
            val entries = parseBibtexEntries(normalized)
            val body = renderBibtexBodyHtml(entries, normalized)
            val sub = if (entries.isNotEmpty()) {
                "BibTeX 参考文献$encSuffix · 共 ${entries.size} 条文献"
            } else {
                "BibTeX 源码$encSuffix · 共 ${normalized.split('\n').size} 行"
            }
            return AttachmentFileHelpers.wrapReaderHtml(
                title = title,
                subtitle = sub,
                bodyHtml = body,
                darkTheme = darkTheme,
                bannerText = banner,
                extraCss = extraCss,
            )
        }

        if (ext == "sty" || ext == "cls") {
            val lines = normalized.split('\n')
            val body = renderHighlightedLatexSourceBlock(lines)
            val label = if (ext == "cls") "LaTeX 文档类 (.cls)" else "LaTeX 宏包样式 (.sty)"
            return AttachmentFileHelpers.wrapReaderHtml(
                title = title,
                subtitle = "$label$encSuffix · 共 ${lines.size} 行",
                bodyHtml = body,
                darkTheme = darkTheme,
                bannerText = banner,
                extraCss = extraCss,
            )
        }

        val (bodyHtml, sectionCount, mathBlockCount) = renderTexBodyHtml(normalized)
        val stats = buildList {
            if (sectionCount > 0) add("$sectionCount 个章节")
            if (mathBlockCount > 0) add("$mathBlockCount 个公式块")
            add("共 ${normalized.split('\n').size} 行")
        }.joinToString(" · ")

        return AttachmentFileHelpers.wrapReaderHtml(
            title = title,
            subtitle = "LaTeX 文档$encSuffix · $stats",
            bodyHtml = bodyHtml,
            darkTheme = darkTheme,
            bannerText = banner,
            extraCss = extraCss,
        )
    }

    internal fun parseBibtexEntries(source: String): List<BibEntry> {
        val entries = mutableListOf<BibEntry>()
        val len = source.length
        var i = 0
        while (i < len) {
            val at = source.indexOf('@', i)
            if (at < 0) break
            // Ignore @ inside a % comment line
            val lineStart = source.lastIndexOf('\n', at).let { if (it < 0) 0 else it + 1 }
            val prefix = source.substring(lineStart, at)
            if (findUnescapedPercent(prefix) >= 0) {
                i = at + 1
                continue
            }
            var p = at + 1
            while (p < len && source[p].isLetter()) p++
            val entryType = source.substring(at + 1, p).trim().lowercase(Locale.ROOT)
            if (entryType.isEmpty() || entryType == "comment" || entryType == "preamble" || entryType == "string") {
                i = p.coerceAtLeast(at + 1)
                continue
            }
            while (p < len && source[p].isWhitespace()) p++
            if (p >= len || (source[p] != '{' && source[p] != '(')) {
                i = p.coerceAtLeast(at + 1)
                continue
            }
            val openChar = source[p]
            val closeChar = if (openChar == '{') '}' else ')'
            val bodyEnd = findMatchingDelimiter(source, p, openChar, closeChar)
            if (bodyEnd <= p) {
                i = p + 1
                continue
            }
            val inner = source.substring(p + 1, bodyEnd)
            val commaIdx = inner.indexOf(',')
            if (commaIdx > 0) {
                val citeKey = inner.substring(0, commaIdx).trim()
                val fieldsRaw = inner.substring(commaIdx + 1)
                val fields = parseBibtexFields(fieldsRaw)
                if (citeKey.isNotEmpty()) {
                    entries.add(BibEntry(entryType, citeKey, fields))
                }
            }
            i = bodyEnd + 1
        }
        return entries
    }

    private fun parseBibtexFields(raw: String): Map<String, String> {
        val map = LinkedHashMap<String, String>()
        val len = raw.length
        var i = 0
        while (i < len) {
            while (i < len && (raw[i].isWhitespace() || raw[i] == ',')) i++
            if (i >= len) break
            val keyStart = i
            while (i < len && (raw[i].isLetterOrDigit() || raw[i] == '_' || raw[i] == '-')) i++
            val key = raw.substring(keyStart, i).trim().lowercase(Locale.ROOT)
            while (i < len && raw[i].isWhitespace()) i++
            if (key.isEmpty() || i >= len || raw[i] != '=') {
                while (i < len && raw[i] != ',' && raw[i] != '\n') i++
                continue
            }
            i++ // '='
            while (i < len && raw[i].isWhitespace()) i++
            if (i >= len) break
            val value: String
            when (raw[i]) {
                '{' -> {
                    val end = findMatchingDelimiter(raw, i, '{', '}')
                    if (end > i) {
                        value = raw.substring(i + 1, end)
                        i = end + 1
                    } else {
                        value = raw.substring(i + 1)
                        i = len
                    }
                }
                '"' -> {
                    i++
                    val sb = StringBuilder()
                    var braceDepth = 0
                    while (i < len) {
                        val ch = raw[i]
                        if (ch == '\\' && i + 1 < len) {
                            sb.append(ch).append(raw[i + 1])
                            i += 2
                        } else if (ch == '{') {
                            braceDepth++
                            sb.append(ch)
                            i++
                        } else if (ch == '}') {
                            if (braceDepth > 0) braceDepth--
                            sb.append(ch)
                            i++
                        } else if (ch == '"' && braceDepth == 0) {
                            i++
                            break
                        } else {
                            sb.append(ch)
                            i++
                        }
                    }
                    value = sb.toString()
                }
                else -> {
                    val valStart = i
                    while (i < len && raw[i] != ',' && raw[i] != '\n' && raw[i] != '}') i++
                    value = raw.substring(valStart, i)
                }
            }
            val cleaned = cleanLatexBraces(value).replace(Regex("\\s+"), " ").trim()
            if (cleaned.isNotEmpty()) {
                map[key] = cleaned
            }
        }
        return map
    }

    private fun renderBibtexBodyHtml(entries: List<BibEntry>, source: String): String {
        val sb = StringBuilder()
        if (entries.isNotEmpty()) {
            for (entry in entries) {
                sb.append("<article class=\"bib-card\">")
                sb.append("<div class=\"bib-head\">")
                sb.append("<span class=\"bib-type\">@")
                    .append(AttachmentFileHelpers.escapeHtml(entry.entryType.uppercase(Locale.ROOT)))
                    .append("</span>")
                sb.append("<span class=\"bib-key\">")
                    .append(AttachmentFileHelpers.escapeHtml(entry.citeKey))
                    .append("</span>")
                entry.fields["year"]?.let { y ->
                    sb.append("<span class=\"bib-year\">").append(AttachmentFileHelpers.escapeHtml(y)).append("</span>")
                }
                sb.append("</div>")

                val entryTitle = entry.fields["title"] ?: entry.citeKey
                sb.append("<div class=\"bib-title\">").append(AttachmentFileHelpers.escapeHtml(entryTitle)).append("</div>")

                entry.fields["author"]?.let { author ->
                    sb.append("<div class=\"bib-meta\"><strong>Author:</strong> ")
                        .append(AttachmentFileHelpers.escapeHtml(author)).append("</div>")
                }
                val venue = entry.fields["journal"] ?: entry.fields["booktitle"] ?: entry.fields["publisher"]
                if (!venue.isNullOrBlank()) {
                    sb.append("<div class=\"bib-meta\"><strong>Venue:</strong> ")
                        .append(AttachmentFileHelpers.escapeHtml(venue)).append("</div>")
                }
                val extraFields = entry.fields.filterKeys {
                    it !in setOf("title", "author", "year", "journal", "booktitle", "publisher")
                }
                if (extraFields.isNotEmpty()) {
                    sb.append("<div class=\"bib-extra\">")
                    for ((k, v) in extraFields.entries.take(6)) {
                        sb.append("<span class=\"bib-kv\"><code>")
                            .append(AttachmentFileHelpers.escapeHtml(k))
                            .append("</code> ")
                            .append(AttachmentFileHelpers.escapeHtml(v))
                            .append("</span>")
                    }
                    sb.append("</div>")
                }
                sb.append("</article>")
            }
            sb.append("<details class=\"tex-preamble\"><summary>查看原始 BibTeX 源码</summary>")
            sb.append(renderHighlightedLatexSourceBlock(source.split('\n')))
            sb.append("</details>")
        } else {
            sb.append(renderHighlightedLatexSourceBlock(source.split('\n')))
        }
        return sb.toString()
    }

    private fun renderTexBodyHtml(normalized: String): Triple<String, Int, Int> {
        val lines = normalized.split('\n')
        val docTitle = extractLatexTopCommandArg(lines, "title")
        val docAuthor = extractLatexTopCommandArg(lines, "author")
        val docDate = extractLatexTopCommandArg(lines, "date")

        val sb = StringBuilder(normalized.length + 1024)
        if (!docTitle.isNullOrBlank() || !docAuthor.isNullOrBlank() || !docDate.isNullOrBlank()) {
            sb.append("<section class=\"tex-meta-card\">")
            if (!docTitle.isNullOrBlank()) {
                sb.append("<div class=\"tex-doc-title\">").append(renderLatexInlineText(docTitle)).append("</div>")
            }
            if (!docAuthor.isNullOrBlank()) {
                sb.append("<div class=\"tex-doc-author\">").append(renderLatexInlineText(docAuthor)).append("</div>")
            }
            if (!docDate.isNullOrBlank()) {
                sb.append("<div class=\"tex-doc-date\">").append(renderLatexInlineText(docDate)).append("</div>")
            }
            sb.append("</section>")
        }

        val beginDocIdx = lines.indexOfFirst { splitLatexComment(it).first.trim().startsWith("\\begin{document}") }
        val startBodyIdx: Int
        if (beginDocIdx > 0) {
            val preambleLines = lines.subList(0, beginDocIdx)
            sb.append("<details class=\"tex-preamble\"><summary>导言区配置（共 ${preambleLines.size} 行）</summary>")
            sb.append(renderHighlightedLatexSourceBlock(preambleLines))
            sb.append("</details>")
            startBodyIdx = beginDocIdx + 1
        } else {
            startBodyIdx = 0
        }

        var sectionCount = 0
        var mathBlockCount = 0
        var activeMathEnv: String? = null
        var activeMathDelimiter: String? = null // "$$" or "\\]"
        var activeCodeEnv: String? = null
        var inAbstract = false
        val mathBuf = StringBuilder()
        val codeBuf = StringBuilder()
        val paraBuf = mutableListOf<String>()

        fun flushParagraph() {
            if (paraBuf.isEmpty()) return
            sb.append("<p class=\"tex-para\">")
            for ((idx, lineHtml) in paraBuf.withIndex()) {
                if (idx > 0) sb.append("<br/>")
                sb.append(lineHtml)
            }
            sb.append("</p>")
            paraBuf.clear()
        }

        fun emitMathBlock(tag: String, content: String) {
            mathBlockCount++
            sb.append("<div class=\"tex-math-block\">")
            sb.append("<div class=\"tex-math-tag\">").append(AttachmentFileHelpers.escapeHtml(tag)).append("</div>")
            sb.append("<pre class=\"tex-math-code\">").append(AttachmentFileHelpers.escapeHtml(content.trim())).append("</pre>")
            sb.append("</div>")
        }

        var idx = startBodyIdx
        while (idx < lines.size) {
            val rawLine = lines[idx]
            idx++

            // Inside verbatim / listing block
            val curCodeEnv = activeCodeEnv
            if (curCodeEnv != null) {
                val endMarker = "\\end{$curCodeEnv}"
                val endPos = rawLine.indexOf(endMarker)
                if (endPos >= 0) {
                    if (endPos > 0) codeBuf.append(rawLine.substring(0, endPos))
                    sb.append("<pre class=\"code-block\">")
                        .append(AttachmentFileHelpers.escapeHtml(codeBuf.toString().trimEnd('\n')))
                        .append("</pre>")
                    codeBuf.setLength(0)
                    activeCodeEnv = null
                } else {
                    codeBuf.append(rawLine).append('\n')
                }
                continue
            }

            // Inside multi-line math environment (\begin{equation}...\end{equation})
            val curMathEnv = activeMathEnv
            if (curMathEnv != null) {
                val endMarker = "\\end{$curMathEnv}"
                val endPos = rawLine.indexOf(endMarker)
                if (endPos >= 0) {
                    if (endPos > 0) mathBuf.append(rawLine.substring(0, endPos))
                    emitMathBlock(curMathEnv, mathBuf.toString())
                    mathBuf.setLength(0)
                    activeMathEnv = null
                } else {
                    mathBuf.append(rawLine).append('\n')
                }
                continue
            }

            // Inside multi-line $$...$$ or \[...\]
            val curMathDelim = activeMathDelimiter
            if (curMathDelim != null) {
                val endPos = rawLine.indexOf(curMathDelim)
                if (endPos >= 0) {
                    if (endPos > 0) mathBuf.append(rawLine.substring(0, endPos))
                    val tag = if (curMathDelim == "$$") "Display Math ($$)" else "Display Math (\\[ \\])"
                    emitMathBlock(tag, mathBuf.toString())
                    mathBuf.setLength(0)
                    activeMathDelimiter = null
                } else {
                    mathBuf.append(rawLine).append('\n')
                }
                continue
            }

            val (codePart, commentPart) = splitLatexComment(rawLine)
            val trimmedCode = codePart.trim()

            // Blank line closes paragraph
            if (trimmedCode.isEmpty() && commentPart == null) {
                flushParagraph()
                continue
            }

            // Full-line comment
            if (trimmedCode.isEmpty() && commentPart != null) {
                flushParagraph()
                sb.append("<div class=\"tex-comment\">")
                    .append(AttachmentFileHelpers.escapeHtml(commentPart))
                    .append("</div>")
                continue
            }

            // Skip structural markers already surfaced in metadata card
            if (trimmedCode == "\\maketitle" ||
                trimmedCode == "\\end{document}" ||
                isStandaloneMetaCommand(trimmedCode)
            ) {
                flushParagraph()
                continue
            }

            // Abstract environment
            if (trimmedCode.startsWith("\\begin{abstract}")) {
                flushParagraph()
                inAbstract = true
                sb.append("<div class=\"tex-abstract\"><div class=\"tex-abstract-label\">Abstract</div>")
                val rest = trimmedCode.removePrefix("\\begin{abstract}").trim()
                if (rest.isNotEmpty()) {
                    paraBuf.add(renderLatexLineWithComment(rest, commentPart))
                }
                continue
            }
            if (trimmedCode.startsWith("\\end{abstract}") && inAbstract) {
                flushParagraph()
                inAbstract = false
                sb.append("</div>")
                continue
            }

            // Section headings
            val secMatch = LATEX_SECTION_RE.find(trimmedCode)
            if (secMatch != null) {
                flushParagraph()
                val cmd = secMatch.groupValues[1]
                val openBracePos = secMatch.range.last
                val closeBracePos = findMatchingDelimiter(trimmedCode, openBracePos, '{', '}')
                val headingRaw = if (closeBracePos > openBracePos) {
                    trimmedCode.substring(openBracePos + 1, closeBracePos)
                } else {
                    trimmedCode.substring(openBracePos + 1)
                }
                sectionCount++
                val tag = when (cmd) {
                    "chapter" -> "h1"
                    "section" -> "h2"
                    "subsection" -> "h3"
                    else -> "h4"
                }
                sb.append('<').append(tag).append(" class=\"tex-heading\">")
                    .append(renderLatexInlineText(headingRaw))
                    .append("</").append(tag).append('>')
                if (commentPart != null) {
                    sb.append("<div class=\"tex-comment\">")
                        .append(AttachmentFileHelpers.escapeHtml(commentPart))
                        .append("</div>")
                }
                continue
            }

            // \begin{...} environments
            val envMatch = LATEX_BEGIN_ENV_RE.find(trimmedCode)
            if (envMatch != null) {
                val envName = envMatch.groupValues[1]
                val afterBegin = trimmedCode.substring(envMatch.range.last + 1)
                if (envName in MATH_ENVS) {
                    flushParagraph()
                    val endMarker = "\\end{$envName}"
                    val sameLineEnd = afterBegin.indexOf(endMarker)
                    if (sameLineEnd >= 0) {
                        emitMathBlock(envName, afterBegin.substring(0, sameLineEnd))
                    } else {
                        activeMathEnv = envName
                        mathBuf.setLength(0)
                        if (afterBegin.isNotBlank()) mathBuf.append(afterBegin).append('\n')
                    }
                    continue
                }
                if (envName in CODE_ENVS) {
                    flushParagraph()
                    val endMarker = "\\end{$envName}"
                    val sameLineEnd = afterBegin.indexOf(endMarker)
                    if (sameLineEnd >= 0) {
                        sb.append("<pre class=\"code-block\">")
                            .append(AttachmentFileHelpers.escapeHtml(afterBegin.substring(0, sameLineEnd)))
                            .append("</pre>")
                    } else {
                        activeCodeEnv = envName
                        codeBuf.setLength(0)
                        if (afterBegin.isNotBlank()) codeBuf.append(afterBegin).append('\n')
                    }
                    continue
                }
            }

            // $$...$$ display math
            if (trimmedCode.startsWith("$$")) {
                flushParagraph()
                val rest = trimmedCode.substring(2)
                val closeIdx = rest.indexOf("$$")
                if (closeIdx >= 0) {
                    emitMathBlock("Display Math ($$)", rest.substring(0, closeIdx))
                } else {
                    activeMathDelimiter = "$$"
                    mathBuf.setLength(0)
                    if (rest.isNotBlank()) mathBuf.append(rest).append('\n')
                }
                continue
            }

            // \[...\] display math
            if (trimmedCode.startsWith("\\[")) {
                flushParagraph()
                val rest = trimmedCode.substring(2)
                val closeIdx = rest.indexOf("\\]")
                if (closeIdx >= 0) {
                    emitMathBlock("Display Math (\\[ \\])", rest.substring(0, closeIdx))
                } else {
                    activeMathDelimiter = "\\]"
                    mathBuf.setLength(0)
                    if (rest.isNotBlank()) mathBuf.append(rest).append('\n')
                }
                continue
            }

            // List items
            if (trimmedCode.startsWith("\\item")) {
                flushParagraph()
                val itemBody = trimmedCode.removePrefix("\\item").trim()
                sb.append("<div class=\"tex-item\"><span class=\"tex-bullet\">•</span><span>")
                    .append(renderLatexLineWithComment(itemBody, commentPart))
                    .append("</span></div>")
                continue
            }

            // Regular line
            paraBuf.add(renderLatexLineWithComment(trimmedCode, commentPart))
        }

        // Flush any unclosed blocks safely
        val unclosedMathEnv = activeMathEnv
        if (unclosedMathEnv != null && mathBuf.isNotEmpty()) {
            emitMathBlock(unclosedMathEnv, mathBuf.toString())
        }
        if (activeMathDelimiter != null && mathBuf.isNotEmpty()) {
            emitMathBlock("Display Math", mathBuf.toString())
        }
        if (activeCodeEnv != null && codeBuf.isNotEmpty()) {
            sb.append("<pre class=\"code-block\">")
                .append(AttachmentFileHelpers.escapeHtml(codeBuf.toString()))
                .append("</pre>")
        }
        flushParagraph()
        if (inAbstract) sb.append("</div>")

        return Triple(sb.toString(), sectionCount, mathBlockCount)
    }

    private fun renderHighlightedLatexSourceBlock(lines: List<String>): String {
        val sb = StringBuilder(lines.size * 48)
        sb.append("<pre class=\"code-block tex-source\">")
        for (i in lines.indices) {
            val (codePart, commentPart) = splitLatexComment(lines[i])
            sb.append("<span class=\"ln\">").append(i + 1).append("</span>")
            val highlightedCode = LATEX_INLINE_CMD_RE.replace(AttachmentFileHelpers.escapeHtml(codePart)) { m ->
                "<span class=\"tex-cmd\">${m.groupValues[1]}</span>"
            }
            sb.append("<span class=\"lc\">").append(highlightedCode)
            if (commentPart != null) {
                sb.append("<span class=\"tex-comment\">")
                    .append(AttachmentFileHelpers.escapeHtml(commentPart))
                    .append("</span>")
            }
            sb.append("</span>\n")
        }
        sb.append("</pre>")
        return sb.toString()
    }

    private fun renderLatexLineWithComment(code: String, comment: String?): String {
        val codeHtml = renderLatexInlineText(code)
        return if (comment != null) {
            "$codeHtml <span class=\"tex-comment\">${AttachmentFileHelpers.escapeHtml(comment)}</span>"
        } else {
            codeHtml
        }
    }

    private fun renderLatexInlineText(raw: String): String {
        val sb = StringBuilder(raw.length + 32)
        val len = raw.length
        var i = 0
        while (i < len) {
            val ch = raw[i]
            // Inline math $...$ (ignoring escaped \$)
            if (ch == '$' && !isEscaped(raw, i) && !(i + 1 < len && raw[i + 1] == '$')) {
                var end = i + 1
                while (end < len) {
                    if (raw[end] == '$' && !isEscaped(raw, end)) break
                    end++
                }
                if (end < len && end > i + 1) {
                    val mathContent = raw.substring(i, end + 1)
                    sb.append("<span class=\"tex-inline-math\">")
                        .append(AttachmentFileHelpers.escapeHtml(mathContent))
                        .append("</span>")
                    i = end + 1
                    continue
                }
            }
            // Lightweight formatting commands: \textbf, \textit, \emph, \texttt
            if (ch == '\\') {
                val matchedCmd = matchInlineFormatCommand(raw, i)
                if (matchedCmd != null) {
                    val (tag, openBrace) = matchedCmd
                    val closeBrace = findMatchingDelimiter(raw, openBrace, '{', '}')
                    if (closeBrace > openBrace) {
                        val inner = raw.substring(openBrace + 1, closeBrace)
                        sb.append('<').append(tag).append('>')
                            .append(renderLatexInlineText(inner))
                            .append("</").append(tag).append('>')
                        i = closeBrace + 1
                        continue
                    }
                }
                // Generic \command highlight
                var end = i + 1
                if (end < len && raw[end].isLetter()) {
                    while (end < len && (raw[end].isLetter() || raw[end] == '@')) end++
                    if (end < len && raw[end] == '*') end++
                    val cmdText = raw.substring(i, end)
                    sb.append("<span class=\"tex-cmd\">")
                        .append(AttachmentFileHelpers.escapeHtml(cmdText))
                        .append("</span>")
                    i = end
                    continue
                }
            }
            sb.append(escapeSingleHtmlChar(ch))
            i++
        }
        return sb.toString()
    }

    private fun matchInlineFormatCommand(raw: String, start: Int): Pair<String, Int>? {
        val candidates = listOf(
            "\\textbf{" to "strong",
            "\\textit{" to "em",
            "\\emph{" to "em",
            "\\texttt{" to "code",
        )
        for ((prefix, tag) in candidates) {
            if (raw.startsWith(prefix, start)) {
                return Pair(tag, start + prefix.length - 1)
            }
        }
        return null
    }

    private fun isStandaloneMetaCommand(trimmedCode: String): Boolean {
        for (prefix in listOf("\\title{", "\\author{", "\\date{")) {
            if (trimmedCode.startsWith(prefix)) {
                val close = findMatchingDelimiter(trimmedCode, prefix.length - 1, '{', '}')
                if (close == trimmedCode.length - 1) return true
            }
        }
        return false
    }

    private fun extractLatexTopCommandArg(lines: List<String>, commandName: String): String? {
        val prefix = "\\$commandName{"
        for (line in lines) {
            val (code, _) = splitLatexComment(line)
            val idx = code.indexOf(prefix)
            if (idx >= 0) {
                val open = idx + prefix.length - 1
                val close = findMatchingDelimiter(code, open, '{', '}')
                if (close > open) {
                    return code.substring(open + 1, close).trim()
                }
            }
        }
        return null
    }

    internal fun splitLatexComment(line: String): Pair<String, String?> {
        val idx = findUnescapedPercent(line)
        return if (idx < 0) {
            Pair(line, null)
        } else {
            Pair(line.substring(0, idx), line.substring(idx))
        }
    }

    private fun findUnescapedPercent(text: String): Int {
        for (i in text.indices) {
            if (text[i] == '%' && !isEscaped(text, i)) {
                return i
            }
        }
        return -1
    }

    private fun isEscaped(text: String, index: Int): Boolean {
        var backslashes = 0
        var j = index - 1
        while (j >= 0 && text[j] == '\\') {
            backslashes++
            j--
        }
        return (backslashes % 2) == 1
    }

    private fun findMatchingDelimiter(text: String, openIndex: Int, open: Char, close: Char): Int {
        if (openIndex !in text.indices || text[openIndex] != open) return -1
        var depth = 0
        var i = openIndex
        while (i < text.length) {
            val ch = text[i]
            if (ch == '\\') {
                i += 2
                continue
            }
            if (ch == open) {
                depth++
            } else if (ch == close) {
                depth--
                if (depth == 0) return i
            }
            i++
        }
        return -1
    }

    private fun cleanLatexBraces(value: String): String {
        val sb = StringBuilder(value.length)
        var i = 0
        while (i < value.length) {
            val ch = value[i]
            if (ch == '\\' && i + 1 < value.length && (value[i + 1] == '{' || value[i + 1] == '}')) {
                sb.append(value[i + 1])
                i += 2
            } else if (ch == '{' || ch == '}') {
                i++
            } else {
                sb.append(ch)
                i++
            }
        }
        return sb.toString()
    }

    private fun escapeSingleHtmlChar(ch: Char): String = when (ch) {
        '&' -> "&amp;"
        '<' -> "&lt;"
        '>' -> "&gt;"
        '"' -> "&quot;"
        '\'' -> "&#39;"
        else -> ch.toString()
    }

    private fun buildLatexCss(darkTheme: Boolean): String {
        val card = if (darkTheme) "#1e2430" else "#ffffff"
        val border = if (darkTheme) "rgba(255,255,255,0.10)" else "rgba(15,23,42,0.10)"
        val muted = if (darkTheme) "#7d8aa0" else "#7b8799"
        val mathBg = if (darkTheme) "rgba(56,189,248,0.09)" else "rgba(2,132,199,0.07)"
        val mathBorder = if (darkTheme) "rgba(56,189,248,0.34)" else "rgba(2,132,199,0.28)"
        val inlineMathBg = if (darkTheme) "rgba(129,140,248,0.16)" else "rgba(79,70,229,0.10)"
        val inlineMathFg = if (darkTheme) "#c7d2fe" else "#3730a3"
        val cmdColor = if (darkTheme) "#7dd3fc" else "#0369a1"
        val accent = if (darkTheme) "#38bdf8" else "#0284c7"

        return """
            .tex-meta-card {
              background: $card;
              border: 1px solid $border;
              border-radius: 14px;
              padding: 14px 16px;
              margin: 0 0 14px;
              text-align: center;
            }
            .tex-doc-title { font-size: 18px; font-weight: 700; margin-bottom: 6px; }
            .tex-doc-author { font-size: 13.5px; opacity: 0.9; margin-bottom: 2px; }
            .tex-doc-date { font-size: 12px; color: $muted; }
            .tex-preamble {
              margin: 10px 0 14px;
              border: 1px solid $border;
              border-radius: 12px;
              padding: 8px 12px;
              background: $card;
            }
            .tex-preamble summary {
              cursor: pointer;
              font-size: 12.5px;
              font-weight: 600;
              color: $muted;
            }
            .tex-abstract {
              background: $card;
              border-left: 3px solid $accent;
              border-radius: 0 12px 12px 0;
              padding: 10px 14px;
              margin: 12px 0;
            }
            .tex-abstract-label {
              font-size: 11.5px;
              font-weight: 700;
              text-transform: uppercase;
              color: $accent;
              margin-bottom: 4px;
            }
            .tex-math-block {
              margin: 12px 0;
              padding: 10px 12px;
              border-radius: 12px;
              background: $mathBg;
              border: 1px solid $mathBorder;
              overflow-x: auto;
            }
            .tex-math-tag {
              font-size: 10.5px;
              font-weight: 700;
              color: $accent;
              margin-bottom: 4px;
              letter-spacing: 0.3px;
            }
            .tex-math-code {
              margin: 0;
              font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
              font-size: 13px;
              line-height: 1.55;
              white-space: pre-wrap;
            }
            .tex-inline-math {
              font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
              font-size: 13px;
              background: $inlineMathBg;
              color: $inlineMathFg;
              padding: 1px 5px;
              border-radius: 5px;
            }
            .tex-cmd {
              font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
              font-size: 12.5px;
              color: $cmdColor;
            }
            .tex-comment {
              color: $muted;
              font-style: italic;
              font-size: 12.5px;
              opacity: 0.82;
            }
            .tex-item {
              display: flex;
              gap: 8px;
              margin: 5px 0 5px 8px;
            }
            .tex-bullet { color: $accent; font-weight: 700; }
            .bib-card {
              background: $card;
              border: 1px solid $border;
              border-radius: 14px;
              padding: 12px 14px;
              margin: 10px 0;
            }
            .bib-head {
              display: flex;
              align-items: center;
              flex-wrap: wrap;
              gap: 8px;
              margin-bottom: 6px;
            }
            .bib-type {
              font-size: 10.5px;
              font-weight: 700;
              color: $accent;
              background: $mathBg;
              padding: 2px 7px;
              border-radius: 999px;
            }
            .bib-key {
              font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
              font-size: 12px;
              font-weight: 600;
            }
            .bib-year {
              margin-left: auto;
              font-size: 11.5px;
              color: $muted;
            }
            .bib-title { font-size: 15px; font-weight: 700; margin-bottom: 4px; }
            .bib-meta { font-size: 13px; color: $muted; margin: 2px 0; }
            .bib-extra {
              display: flex;
              flex-wrap: wrap;
              gap: 6px;
              margin-top: 8px;
            }
            .bib-kv {
              font-size: 11.5px;
              color: $muted;
            }
        """.trimIndent()
    }

    // =========================================================================
    // 4. Sandboxed Offline SVG Vector Preview
    // =========================================================================

    /**
     * Prepare a sanitized offline SVG preview HTML page.
     * Renders inside an <img> tag (which disables scripts and external fetches by spec),
     * paired with WebView javaScriptEnabled=false and strict virtual-host interception.
     */
    fun prepareSvgPreview(
        title: String,
        rawBytes: ByteArray,
        darkTheme: Boolean,
        assetUrl: String? = null,
    ): SvgPreviewResult {
        if (rawBytes.isEmpty()) {
            return SvgPreviewResult(false, ByteArray(0), "", "SVG 文件为空")
        }
        var text = String(rawBytes, Charsets.UTF_8)
        if (text.startsWith("\uFEFF")) {
            text = text.substring(1)
        }
        val openMatch = SVG_OPEN_TAG_RE.find(text)
            ?: return SvgPreviewResult(false, ByteArray(0), "", "未检测到有效的 SVG 矢量根节点")

        // Strip any embedded <script> blocks as defense-in-depth alongside <img> + JS-disabled WebView
        var sanitized = SVG_SCRIPT_BLOCK_RE.replace(text, "")

        // Ensure standard SVG XML namespace so <img> renders cleanly even for minimal exports
        val attrs = openMatch.groupValues[1]
        if (!attrs.contains("xmlns=", ignoreCase = true)) {
            val m = SVG_OPEN_TAG_RE.find(sanitized)
            if (m != null) {
                sanitized = sanitized.substring(0, m.range.first) +
                    "<svg xmlns=\"http://www.w3.org/2000/svg\"${m.groupValues[1]}>" +
                    sanitized.substring(m.range.last + 1)
            }
        }

        val normalizedBytes = sanitized.toByteArray(Charsets.UTF_8)
        val viewBox = SVG_VIEWBOX_RE.find(attrs)?.groupValues?.get(1)?.trim()
        val widthAttr = SVG_WIDTH_RE.find(attrs)?.groupValues?.get(1)?.trim()
        val heightAttr = SVG_HEIGHT_RE.find(attrs)?.groupValues?.get(1)?.trim()
        val dimSummary = when {
            !widthAttr.isNullOrBlank() && !heightAttr.isNullOrBlank() -> "$widthAttr × $heightAttr"
            !viewBox.isNullOrBlank() -> "viewBox $viewBox"
            else -> AttachmentFileHelpers.formatBytesReadable(rawBytes.size.toLong())
        }

        val imgSrc = if (!assetUrl.isNullOrBlank()) {
            assetUrl
        } else {
            "data:image/svg+xml;base64," + Base64.getEncoder().encodeToString(normalizedBytes)
        }

        val checkerA = if (darkTheme) "#1b2230" else "#eef2f7"
        val checkerB = if (darkTheme) "#242d3e" else "#ffffff"
        val border = if (darkTheme) "rgba(255,255,255,0.12)" else "rgba(15,23,42,0.12)"
        val extraCss = """
            .svg-stage {
              display: flex;
              align-items: center;
              justify-content: center;
              min-height: 260px;
              padding: 20px;
              border-radius: 16px;
              border: 1px solid $border;
              background-color: $checkerA;
              background-image:
                linear-gradient(45deg, $checkerB 25%, transparent 25%),
                linear-gradient(-45deg, $checkerB 25%, transparent 25%),
                linear-gradient(45deg, transparent 75%, $checkerB 75%),
                linear-gradient(-45deg, transparent 75%, $checkerB 75%);
              background-size: 20px 20px;
              background-position: 0 0, 0 10px, 10px -10px, -10px 0;
              overflow: auto;
            }
            .svg-preview-img {
              display: block;
              max-width: 100%;
              height: auto;
              margin: 0 auto;
            }
        """.trimIndent()

        val bodyHtml = """
            <div class="svg-stage">
              <img class="svg-preview-img" src="${AttachmentFileHelpers.escapeHtml(imgSrc)}" alt="${AttachmentFileHelpers.escapeHtml(title)}" />
            </div>
        """.trimIndent()

        val html = AttachmentFileHelpers.wrapReaderHtml(
            title = title,
            subtitle = "SVG 矢量图 · $dimSummary",
            bodyHtml = bodyHtml,
            darkTheme = darkTheme,
            bannerText = "离线安全矢量预览 · 支持双指缩放查看细节",
            extraCss = extraCss,
            maxScale = 8,
        )

        return SvgPreviewResult(
            ok = true,
            normalizedSvgBytes = normalizedBytes,
            htmlDocument = html,
            summary = "SVG 矢量图",
        )
    }

    // =========================================================================
    // 5. Bounded Zero-Extraction ZIP Archive Manifest Viewer
    // =========================================================================

    /**
     * Read local archive manifest via ZipFile Central Directory first (zero payload inflation,
     * immune to zip bombs and reports exact deflated sizes), with bounded ZipInputStream fallback.
     */
    fun renderZipArchiveToHtml(
        file: File,
        darkTheme: Boolean,
        maxEntries: Int = MAX_ZIP_LIST_ENTRIES,
    ): ZipListingResult {
        val fromCentralDir = readZipFileCentralDirectory(file, darkTheme, maxEntries)
        if (fromCentralDir != null) return fromCentralDir

        return try {
            FileInputStream(file).buffered().use { input ->
                renderZipStreamToHtml(file.name, input, darkTheme, maxEntries)
            }
        } catch (_: Throwable) {
            emptyZipError("无法读取压缩包")
        }
    }

    private fun readZipFileCentralDirectory(
        file: File,
        darkTheme: Boolean,
        maxEntries: Int,
    ): ZipListingResult? {
        return try {
            val entries = mutableListOf<ZipListingEntry>()
            var totalEntryCount = 0
            var totalFileCount = 0
            var totalDirCount = 0
            var totalUncompressed = 0L
            var totalCompressed = 0L
            var truncated = false
            var scanCapped = false

            ZipFile(file).use { zf ->
                val enumEntries = zf.entries()
                while (enumEntries.hasMoreElements()) {
                    val entry = enumEntries.nextElement()
                    totalEntryCount++
                    val rawPath = entry.name.replace('\\', '/').trimStart('/')
                    val isDir = entry.isDirectory || rawPath.endsWith("/")
                    val size = entry.size
                    val compSize = entry.compressedSize
                    if (isDir) {
                        totalDirCount++
                    } else {
                        totalFileCount++
                        if (size > 0L) totalUncompressed += size
                        if (compSize > 0L) totalCompressed += compSize
                    }
                    if (entries.size < maxEntries) {
                        val cleanPath = rawPath.trimEnd('/')
                        if (cleanPath.isNotEmpty()) {
                            entries.add(ZipListingEntry(cleanPath, isDir, size, compSize))
                        }
                    } else {
                        truncated = true
                    }
                    if (totalEntryCount >= MAX_ZIP_SCAN_ENTRIES) {
                        scanCapped = true
                        truncated = true
                        break
                    }
                }
            }
            if (totalEntryCount == 0) return emptyZipError("空压缩包或非标准格式")
            buildZipListingResult(
                title = file.name,
                entries = entries,
                totalEntryCount = totalEntryCount,
                totalFileCount = totalFileCount,
                totalDirCount = totalDirCount,
                totalUncompressed = totalUncompressed,
                totalCompressed = totalCompressed,
                truncated = truncated,
                scanCapped = scanCapped,
                maxEntries = maxEntries,
                darkTheme = darkTheme,
            )
        } catch (_: Throwable) {
            null
        }
    }

    /**
     * Traverse ZipInputStream headers only (never extracts entry payloads into RAM),
     * bounded to maxEntries items for rendering and MAX_ZIP_SCAN_ENTRIES for total counting.
     */
    fun renderZipStreamToHtml(
        title: String,
        input: InputStream,
        darkTheme: Boolean,
        maxEntries: Int = MAX_ZIP_LIST_ENTRIES,
    ): ZipListingResult {
        val entries = mutableListOf<ZipListingEntry>()
        var totalEntryCount = 0
        var totalFileCount = 0
        var totalDirCount = 0
        var totalUncompressed = 0L
        var totalCompressed = 0L
        var truncated = false
        var scanCapped = false

        try {
            ZipInputStream(input).use { zis ->
                while (true) {
                    val entry = zis.nextEntry ?: break
                    totalEntryCount++
                    val rawPath = entry.name.replace('\\', '/').trimStart('/')
                    val isDir = entry.isDirectory || rawPath.endsWith("/")
                    val size = entry.size
                    val compSize = entry.compressedSize
                    if (isDir) {
                        totalDirCount++
                    } else {
                        totalFileCount++
                        if (size > 0L) totalUncompressed += size
                        if (compSize > 0L) totalCompressed += compSize
                    }
                    if (entries.size < maxEntries) {
                        val cleanPath = rawPath.trimEnd('/')
                        if (cleanPath.isNotEmpty()) {
                            entries.add(
                                ZipListingEntry(
                                    path = cleanPath,
                                    isDirectory = isDir,
                                    uncompressedBytes = size,
                                    compressedBytes = compSize,
                                )
                            )
                        }
                    } else {
                        truncated = true
                    }
                    zis.closeEntry()
                    if (totalEntryCount >= MAX_ZIP_SCAN_ENTRIES) {
                        scanCapped = true
                        truncated = true
                        break
                    }
                }
            }
        } catch (_: Throwable) {
            return emptyZipError("压缩包读取受限")
        }

        if (totalEntryCount == 0) {
            return emptyZipError("空压缩包或非标准格式")
        }

        return buildZipListingResult(
            title = title,
            entries = entries,
            totalEntryCount = totalEntryCount,
            totalFileCount = totalFileCount,
            totalDirCount = totalDirCount,
            totalUncompressed = totalUncompressed,
            totalCompressed = totalCompressed,
            truncated = truncated,
            scanCapped = scanCapped,
            maxEntries = maxEntries,
            darkTheme = darkTheme,
        )
    }

    private fun emptyZipError(summary: String): ZipListingResult = ZipListingResult(
        ok = false,
        entries = emptyList(),
        totalEntryCount = 0,
        totalFileCount = 0,
        totalDirCount = 0,
        totalUncompressedBytes = 0L,
        totalCompressedBytes = 0L,
        truncated = false,
        scanCapped = false,
        htmlDocument = "",
        summary = summary,
    )

    private fun buildZipListingResult(
        title: String,
        entries: List<ZipListingEntry>,
        totalEntryCount: Int,
        totalFileCount: Int,
        totalDirCount: Int,
        totalUncompressed: Long,
        totalCompressed: Long,
        truncated: Boolean,
        scanCapped: Boolean,
        maxEntries: Int,
        darkTheme: Boolean,
    ): ZipListingResult {
        val sorted = entries.sortedWith(
            compareBy<ZipListingEntry> { it.path.lowercase(Locale.ROOT) }
                .thenBy { !it.isDirectory }
        )

        val countLabel = if (scanCapped) "$MAX_ZIP_SCAN_ENTRIES+" else "$totalEntryCount"
        val sb = StringBuilder(sorted.size * 96 + 512)
        sb.append("<div class=\"zip-stats\">")
        sb.append("<div class=\"zip-stat\"><span>总条目</span><strong>").append(countLabel).append("</strong></div>")
        sb.append("<div class=\"zip-stat\"><span>文件 / 目录</span><strong>")
            .append(totalFileCount).append(" / ").append(totalDirCount).append("</strong></div>")
        sb.append("<div class=\"zip-stat\"><span>原始体积</span><strong>")
            .append(if (totalUncompressed > 0L) AttachmentFileHelpers.formatBytesReadable(totalUncompressed) else "—")
            .append("</strong></div>")
        sb.append("<div class=\"zip-stat\"><span>压缩体积</span><strong>")
            .append(if (totalCompressed > 0L) AttachmentFileHelpers.formatBytesReadable(totalCompressed) else "—")
            .append("</strong></div>")
        sb.append("</div>")

        sb.append("<div class=\"table-wrap\"><table class=\"zip-table\">")
        sb.append("<thead><tr><th>包内文件路径</th><th>原始大小</th><th>压缩大小</th></tr></thead><tbody>")
        for (item in sorted) {
            val depth = item.path.count { it == '/' }.coerceAtMost(8)
            val indentPx = depth * 14
            val tagText = if (item.isDirectory) {
                "DIR"
            } else {
                AttachmentFileHelpers.extractExtension(item.path).uppercase(Locale.ROOT).take(5).ifEmpty { "FILE" }
            }
            val tagClass = if (item.isDirectory) "zip-tag zip-tag-dir" else "zip-tag"
            val rawSizeText = when {
                item.isDirectory -> "—"
                item.uncompressedBytes >= 0L -> AttachmentFileHelpers.formatBytesReadable(item.uncompressedBytes)
                else -> "—"
            }
            val compSizeText = when {
                item.isDirectory -> "—"
                item.compressedBytes >= 0L -> AttachmentFileHelpers.formatBytesReadable(item.compressedBytes)
                else -> "—"
            }
            sb.append("<tr>")
            sb.append("<td><div class=\"zip-path\" style=\"padding-left:${indentPx}px;\">")
            sb.append("<span class=\"").append(tagClass).append("\">")
                .append(AttachmentFileHelpers.escapeHtml(tagText)).append("</span>")
            sb.append("<span class=\"zip-name\">")
                .append(AttachmentFileHelpers.escapeHtml(item.path))
                .append(if (item.isDirectory) "/" else "")
                .append("</span></div></td>")
            sb.append("<td class=\"zip-num\">").append(rawSizeText).append("</td>")
            sb.append("<td class=\"zip-num\">").append(compSizeText).append("</td>")
            sb.append("</tr>")
        }
        sb.append("</tbody></table></div>")

        if (truncated) {
            sb.append("<p class=\"muted\">压缩包条目较多，仅展示前 $maxEntries 项（已扫描共 $countLabel 项），完整浏览或解压请使用外部解压应用。</p>")
        }

        val card = if (darkTheme) "#1e2430" else "#ffffff"
        val border = if (darkTheme) "rgba(255,255,255,0.10)" else "rgba(15,23,42,0.10)"
        val muted = if (darkTheme) "#9aa6ba" else "#5c6b80"
        val accent = if (darkTheme) "#38bdf8" else "#0284c7"
        val dirBg = if (darkTheme) "rgba(245,158,11,0.18)" else "rgba(217,119,6,0.12)"
        val dirFg = if (darkTheme) "#fbbf24" else "#b45309"
        val fileBg = if (darkTheme) "rgba(56,189,248,0.16)" else "rgba(2,132,199,0.10)"

        val extraCss = """
            .zip-stats {
              display: grid;
              grid-template-columns: repeat(2, minmax(0, 1fr));
              gap: 8px;
              margin: 0 0 12px;
            }
            .zip-stat {
              background: $card;
              border: 1px solid $border;
              border-radius: 12px;
              padding: 9px 12px;
            }
            .zip-stat span { display: block; font-size: 11px; color: $muted; }
            .zip-stat strong { font-size: 14.5px; }
            .zip-path { display: flex; align-items: center; gap: 6px; }
            .zip-tag {
              flex-shrink: 0;
              font-size: 10px;
              font-weight: 700;
              padding: 1px 6px;
              border-radius: 5px;
              background: $fileBg;
              color: $accent;
            }
            .zip-tag-dir { background: $dirBg; color: $dirFg; }
            .zip-name {
              font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
              font-size: 12.5px;
              word-break: break-all;
            }
            .zip-num { white-space: nowrap; text-align: right; font-variant-numeric: tabular-nums; }
        """.trimIndent()

        val extUpper = AttachmentFileHelpers.extractExtension(title).uppercase(Locale.ROOT).ifEmpty { "ZIP" }
        val html = AttachmentFileHelpers.wrapReaderHtml(
            title = title,
            subtitle = "$extUpper 压缩包清单 · 共 $countLabel 项",
            bodyHtml = sb.toString(),
            darkTheme = darkTheme,
            bannerText = "压缩包只读清单预览（不解压条目内容）· 如需解压或打开包内文件，请点击右上角用外部解压应用打开",
            extraCss = extraCss,
        )

        return ZipListingResult(
            ok = true,
            entries = sorted,
            totalEntryCount = totalEntryCount,
            totalFileCount = totalFileCount,
            totalDirCount = totalDirCount,
            totalUncompressedBytes = totalUncompressed,
            totalCompressedBytes = totalCompressed,
            truncated = truncated,
            scanCapped = scanCapped,
            htmlDocument = html,
            summary = "压缩包 · $countLabel 项",
        )
    }
}
