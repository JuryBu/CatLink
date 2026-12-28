package io.github.jurybu.catlink.files

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.nio.charset.Charset
import java.nio.file.Files
import java.util.Locale
import java.util.zip.CRC32
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class AttachmentFileHelpersTest {

    @Test
    fun resolveMimeTypeOverridesGatewayPlainTextForHtmlAndOffice() {
        assertEquals("text/html", AttachmentFileHelpers.resolveMimeType("demo_3d_showcase.html", "text/plain; charset=utf-8"))
        assertEquals("text/html", AttachmentFileHelpers.resolveMimeType("SCENE.HTM", "application/octet-stream"))
        assertEquals("text/markdown", AttachmentFileHelpers.resolveMimeType("notes.md", "text/plain"))
        assertEquals("application/pdf", AttachmentFileHelpers.resolveMimeType("report.pdf", "application/octet-stream"))
        assertEquals(
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            AttachmentFileHelpers.resolveMimeType("spec.docx", "application/octet-stream"),
        )
        assertEquals(
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            AttachmentFileHelpers.resolveMimeType("budget.xlsx", "application/octet-stream"),
        )
        assertEquals(
            "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            AttachmentFileHelpers.resolveMimeType("deck.pptx", "application/octet-stream"),
        )
        assertEquals("audio/wav", AttachmentFileHelpers.resolveMimeType("live_check_warm_bright_spd.wav", null))
        assertEquals("audio/webm", AttachmentFileHelpers.resolveMimeType("voice-1797095600000.webm", "audio/webm;codecs=opus"))
        assertEquals("video/webm", AttachmentFileHelpers.resolveMimeType("demo.webm", "video/webm"))
        assertEquals("application/octet-stream", AttachmentFileHelpers.resolveMimeType("archive.unknown", null))
    }

    @Test
    fun resolveViewerModeClassifiesFormatsCorrectly() {
        assertEquals(AttachmentFileHelpers.ViewerMode.HTML_WEBGL, AttachmentFileHelpers.resolveViewerMode("character_v6.html"))
        assertEquals(AttachmentFileHelpers.ViewerMode.MARKDOWN, AttachmentFileHelpers.resolveViewerMode("README.md"))
        assertEquals(AttachmentFileHelpers.ViewerMode.PDF, AttachmentFileHelpers.resolveViewerMode("paper.pdf"))
        assertEquals(AttachmentFileHelpers.ViewerMode.DOCX, AttachmentFileHelpers.resolveViewerMode("proposal.docx"))
        assertEquals(AttachmentFileHelpers.ViewerMode.XLSX, AttachmentFileHelpers.resolveViewerMode("metrics.xlsx"))
        assertEquals(AttachmentFileHelpers.ViewerMode.PPTX, AttachmentFileHelpers.resolveViewerMode("slides.pptx"))
        assertEquals(AttachmentFileHelpers.ViewerMode.TEXT_CODE, AttachmentFileHelpers.resolveViewerMode("shader.glsl"))
        assertEquals(AttachmentFileHelpers.ViewerMode.VIDEO, AttachmentFileHelpers.resolveViewerMode("demo.mp4"))
        assertEquals(AttachmentFileHelpers.ViewerMode.VIDEO, AttachmentFileHelpers.resolveViewerMode("clip.mkv"))
        assertEquals(AttachmentFileHelpers.ViewerMode.VIDEO, AttachmentFileHelpers.resolveViewerMode("unnamed", "video/mp4"))
        assertEquals(AttachmentFileHelpers.ViewerMode.AUDIO, AttachmentFileHelpers.resolveViewerMode("song.flac"))
        assertEquals(AttachmentFileHelpers.ViewerMode.AUDIO, AttachmentFileHelpers.resolveViewerMode("live_check_warm_bright_spd.wav"))
        assertEquals(AttachmentFileHelpers.ViewerMode.AUDIO, AttachmentFileHelpers.resolveViewerMode("voice-1797095600000.webm", "audio/webm;codecs=opus"))
        assertEquals(AttachmentFileHelpers.ViewerMode.AUDIO, AttachmentFileHelpers.resolveViewerMode("voice.opus"))
        assertEquals(AttachmentFileHelpers.ViewerMode.AUDIO, AttachmentFileHelpers.resolveViewerMode("unnamed", "audio/mpeg"))
        assertEquals(AttachmentFileHelpers.ViewerMode.LATEX, AttachmentFileHelpers.resolveViewerMode("paper.tex"))
        assertEquals(AttachmentFileHelpers.ViewerMode.LATEX, AttachmentFileHelpers.resolveViewerMode("refs.bib"))
        assertEquals(AttachmentFileHelpers.ViewerMode.LATEX, AttachmentFileHelpers.resolveViewerMode("ieee.cls"))
        assertEquals(AttachmentFileHelpers.ViewerMode.CSV, AttachmentFileHelpers.resolveViewerMode("metrics.csv"))
        assertEquals(AttachmentFileHelpers.ViewerMode.CSV, AttachmentFileHelpers.resolveViewerMode("scores.tsv"))
        assertEquals(AttachmentFileHelpers.ViewerMode.SVG, AttachmentFileHelpers.resolveViewerMode("diagram.svg"))
        assertEquals(AttachmentFileHelpers.ViewerMode.ARCHIVE_ZIP, AttachmentFileHelpers.resolveViewerMode("bundle.zip"))
        assertEquals(AttachmentFileHelpers.ViewerMode.ARCHIVE_ZIP, AttachmentFileHelpers.resolveViewerMode("lib.jar"))
        assertEquals(AttachmentFileHelpers.ViewerMode.ARCHIVE_ZIP, AttachmentFileHelpers.resolveViewerMode("pkg.whl"))
        assertEquals(AttachmentFileHelpers.ViewerMode.ARCHIVE_ZIP, AttachmentFileHelpers.resolveViewerMode("book.epub"))
        assertEquals(AttachmentFileHelpers.ViewerMode.UNSUPPORTED, AttachmentFileHelpers.resolveViewerMode("mesh.fbx"))
        assertEquals(AttachmentFileHelpers.ViewerMode.UNSUPPORTED, AttachmentFileHelpers.resolveViewerMode("design.psd"))
        assertEquals(AttachmentFileHelpers.ViewerMode.UNSUPPORTED, AttachmentFileHelpers.resolveViewerMode("archive.7z"))
    }

    @Test
    fun sanitizeAttachmentFileNameBlocksTraversalAndReservedNames() {
        assertEquals("scene_v6.html", AttachmentFileHelpers.sanitizeAttachmentFileName("../../evil/scene_v6.html"))
        assertEquals("中文展台_测试.html", AttachmentFileHelpers.sanitizeAttachmentFileName("中文展台_测试.html"))
        assertEquals("catlink_file.bin", AttachmentFileHelpers.sanitizeAttachmentFileName("CON.txt"))
        assertEquals("catlink_file.bin", AttachmentFileHelpers.sanitizeAttachmentFileName("   "))
        val longName = "a".repeat(160) + ".html"
        val sanitizedLong = AttachmentFileHelpers.sanitizeAttachmentFileName(longName)
        assertTrue(sanitizedLong.length <= 120)
        assertTrue(sanitizedLong.endsWith(".html"))
    }

    @Test
    fun viewerNavigationSecurityBlocksLoopbackAndAllowsOnlyViewerHost() {
        assertTrue(AttachmentFileHelpers.isViewerNavigationAllowed("https", AttachmentFileHelpers.VIEWER_HOST, "/file/index.html"))
        assertFalse(AttachmentFileHelpers.isViewerNavigationAllowed("blob", "", ""))
        assertFalse(AttachmentFileHelpers.isViewerNavigationAllowed("data", "", ""))
        assertFalse(AttachmentFileHelpers.isViewerNavigationAllowed("about", "", "blank"))
        assertFalse(AttachmentFileHelpers.isViewerNavigationAllowed("file", "", "/etc/passwd"))
        assertFalse(AttachmentFileHelpers.isViewerNavigationAllowed("http", "127.0.0.1", "/api/v1/status"))
        assertFalse(AttachmentFileHelpers.isViewerNavigationAllowed("https", AttachmentFileHelpers.VIEWER_HOST, "/file/../secret"))
        assertTrue(AttachmentFileHelpers.isBlockedInternalHost("127.0.0.1"))
        assertTrue(AttachmentFileHelpers.isBlockedInternalHost("127.0.0.2"))
        assertTrue(AttachmentFileHelpers.isBlockedInternalHost("127.1"))
        assertTrue(AttachmentFileHelpers.isBlockedInternalHost("0x7f000001"))
        assertTrue(AttachmentFileHelpers.isBlockedInternalHost("2130706433"))
        assertTrue(AttachmentFileHelpers.isBlockedInternalHost("localhost"))
        assertTrue(AttachmentFileHelpers.isBlockedInternalHost("localhost."))
        assertTrue(AttachmentFileHelpers.isBlockedInternalHost("evil.localhost"))
        assertTrue(AttachmentFileHelpers.isBlockedInternalHost("[::1]"))
        assertTrue(AttachmentFileHelpers.isBlockedInternalHost("[::ffff:127.0.0.1]"))
        assertTrue(AttachmentFileHelpers.isBlockedInternalHost("169.254.169.254"))
        assertTrue(AttachmentFileHelpers.isBlockedInternalHost("appassets.androidplatform.net"))
        assertFalse(AttachmentFileHelpers.isBlockedInternalHost("example.com"))
    }

    @Test
    fun markdownRendererEscapesRawHtmlScriptsAndPreservesInlineCode() {
        val md = "# 标题\n\n<script>alert(1)</script>\n\n- **加粗** 与 `a**b**c~~d~~`"
        val html = AttachmentFileHelpers.renderMarkdownToHtmlDocument("doc.md", md, darkTheme = true)
        assertTrue(html.contains("<h1>标题</h1>"))
        assertFalse(html.contains("<script>alert(1)</script>"))
        assertTrue(html.contains("&lt;script&gt;alert(1)&lt;/script&gt;"))
        assertTrue(html.contains("<strong>加粗</strong>"))
        assertTrue(html.contains("<code>a**b**c~~d~~</code>"))
    }

    @Test
    fun readBoundedUtf8TextDoesNotSplitMultibyteCjkCharacter() {
        val sample = "猫猫连线测试内容"
        val rawBytes = sample.toByteArray(Charsets.UTF_8)
        // Truncate right in the middle of the 3rd CJK character (bytes 0..7 = 2 full chars + 1 incomplete byte)
        val (decoded, truncated) = AttachmentFileHelpers.readBoundedUtf8Text(ByteArrayInputStream(rawBytes), maxBytes = 7)
        assertTrue(truncated)
        assertEquals("猫猫", decoded)
        assertFalse(decoded.contains('\uFFFD'))
    }

    @Test
    fun parseOfficeToHtmlHandlesDocxXlsxAndPptxSafely() {
        val tempDir = Files.createTempDirectory("catlink-office-test").toFile()
        try {
            // Minimal valid .docx
            val docxFile = File(tempDir, "sample.docx")
            writeZip(
                docxFile,
                mapOf(
                    "word/document.xml" to """
                        <?xml version="1.0" encoding="UTF-8"?>
                        <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
                          <w:body>
                            <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>项目总览</w:t></w:r></w:p>
                            <w:p><w:r><w:t>Hello &lt;CatLink&gt;</w:t></w:r></w:p>
                          </w:body>
                        </w:document>
                    """.trimIndent(),
                ),
            )
            val docxRes = AttachmentFileHelpers.parseOfficeToHtml(docxFile, AttachmentFileHelpers.ViewerMode.DOCX, darkTheme = false)
            assertTrue(docxRes.ok)
            assertTrue(docxRes.htmlDocument.contains("<h1>项目总览</h1>"))
            assertTrue(docxRes.htmlDocument.contains("Hello &lt;CatLink&gt;"))

            // Minimal valid .xlsx
            val xlsxFile = File(tempDir, "sheet.xlsx")
            writeZip(
                xlsxFile,
                mapOf(
                    "xl/workbook.xml" to """
                        <?xml version="1.0" encoding="UTF-8"?>
                        <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
                          <sheets><sheet name="指标汇总" sheetId="1"/></sheets>
                        </workbook>
                    """.trimIndent(),
                    "xl/sharedStrings.xml" to """
                        <?xml version="1.0" encoding="UTF-8"?>
                        <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
                          <si><t>项目</t></si>
                          <si><t>耗时</t></si>
                          <si><t>3D展台</t></si>
                        </sst>
                    """.trimIndent(),
                    "xl/worksheets/sheet1.xml" to """
                        <?xml version="1.0" encoding="UTF-8"?>
                        <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
                          <sheetData>
                            <row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>
                            <row r="2"><c r="A2" t="s"><v>2</v></c><c r="C2"><v>120</v></c></row>
                          </sheetData>
                        </worksheet>
                    """.trimIndent(),
                ),
            )
            val xlsxRes = AttachmentFileHelpers.parseOfficeToHtml(xlsxFile, AttachmentFileHelpers.ViewerMode.XLSX, darkTheme = true)
            assertTrue(xlsxRes.ok)
            assertTrue(xlsxRes.htmlDocument.contains("指标汇总"))
            assertTrue(xlsxRes.htmlDocument.contains("<th>项目</th><th></th><th>耗时</th>"))
            assertTrue(xlsxRes.htmlDocument.contains("<td>3D展台</td><td></td><td>120</td>"))

            // Minimal valid .pptx
            val pptxFile = File(tempDir, "deck.pptx")
            writeZip(
                pptxFile,
                mapOf(
                    "ppt/slides/slide1.xml" to """
                        <?xml version="1.0" encoding="UTF-8"?>
                        <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
                               xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
                          <p:cSld><p:spTree><p:sp><p:txBody>
                            <a:p><a:r><a:t>首页标题</a:t></a:r></a:p>
                            <a:p><a:r><a:t>核心要点说明</a:t></a:r></a:p>
                          </p:txBody></p:sp></p:spTree></p:cSld>
                        </p:sld>
                    """.trimIndent(),
                ),
            )
            val pptxRes = AttachmentFileHelpers.parseOfficeToHtml(pptxFile, AttachmentFileHelpers.ViewerMode.PPTX, darkTheme = false)
            assertTrue(pptxRes.ok)
            assertTrue(pptxRes.htmlDocument.contains("首页标题"))
            assertTrue(pptxRes.htmlDocument.contains("核心要点说明"))
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun readBoundedUtf8TextEnforcesLimit() {
        val data = "A".repeat(200).toByteArray(Charsets.UTF_8)
        val (text, truncated) = AttachmentFileHelpers.readBoundedUtf8Text(ByteArrayInputStream(data), maxBytes = 100)
        assertEquals(100, text.length)
        assertTrue(truncated)
    }

    @Test
    fun readerVirtualHostInterceptionAllowsOnlyReaderEntryAssetAndInlineImages() {
        assertEquals(
            AttachmentFileHelpers.ReaderRequestAction.SERVE_HTML,
            AttachmentFileHelpers.classifyReaderRequest(
                rawUrl = AttachmentFileHelpers.READER_ENTRY_URL,
                scheme = "https",
                host = AttachmentFileHelpers.VIEWER_HOST,
                path = AttachmentFileHelpers.READER_ENTRY_PATH,
            ),
        )
        assertEquals(
            AttachmentFileHelpers.ReaderRequestAction.SERVE_EXTRA_ASSET,
            AttachmentFileHelpers.classifyReaderRequest(
                rawUrl = AttachmentFileHelpers.READER_SVG_ASSET_URL,
                scheme = "https",
                host = AttachmentFileHelpers.VIEWER_HOST,
                path = AttachmentFileHelpers.READER_SVG_ASSET_PATH,
                allowedExtraAssetPath = AttachmentFileHelpers.READER_SVG_ASSET_PATH,
            ),
        )
        // Extra asset path must be rejected when not explicitly registered for current viewer session
        assertEquals(
            AttachmentFileHelpers.ReaderRequestAction.FORBID,
            AttachmentFileHelpers.classifyReaderRequest(
                rawUrl = AttachmentFileHelpers.READER_SVG_ASSET_URL,
                scheme = "https",
                host = AttachmentFileHelpers.VIEWER_HOST,
                path = AttachmentFileHelpers.READER_SVG_ASSET_PATH,
                allowedExtraAssetPath = null,
            ),
        )
        assertEquals(
            AttachmentFileHelpers.ReaderRequestAction.ALLOW_INLINE_IMAGE,
            AttachmentFileHelpers.classifyReaderRequest(
                rawUrl = "data:image/png;base64,iVBORw0KGgo=",
                scheme = "data",
                host = null,
                path = null,
            ),
        )
        assertEquals(
            AttachmentFileHelpers.ReaderRequestAction.FORBID,
            AttachmentFileHelpers.classifyReaderRequest(
                rawUrl = "data:text/html;charset=utf-8;base64,PGh0bWw+",
                scheme = "data",
                host = null,
                path = null,
            ),
        )
        assertEquals(
            AttachmentFileHelpers.ReaderRequestAction.FORBID,
            AttachmentFileHelpers.classifyReaderRequest(
                rawUrl = "https://tracker.example.com/pixel.gif",
                scheme = "https",
                host = "tracker.example.com",
                path = "/pixel.gif",
            ),
        )
        assertEquals(
            AttachmentFileHelpers.ReaderRequestAction.FORBID,
            AttachmentFileHelpers.classifyReaderRequest(
                rawUrl = "file:///etc/hosts",
                scheme = "file",
                host = "",
                path = "/etc/hosts",
            ),
        )
        assertTrue(
            AttachmentFileHelpers.isReaderEntryUrl(
                "https",
                AttachmentFileHelpers.VIEWER_HOST,
                AttachmentFileHelpers.READER_ENTRY_PATH,
            )
        )
        assertFalse(
            AttachmentFileHelpers.isReaderEntryUrl(
                "https",
                AttachmentFileHelpers.VIEWER_HOST,
                "/reader/other.html",
            )
        )
    }

    @Test
    fun markdownRichReaderRequestGateEnforcesStrictStaticAssetAndPayloadAllowlist() {
        // Payload and allowlisted JS/CSS/WOFF2 assets are forbidden unless Markdown reader mode is enabled
        assertEquals(
            AttachmentFileHelpers.ReaderRequestAction.FORBID,
            AttachmentFileHelpers.classifyReaderRequest(
                rawUrl = "https://${AttachmentFileHelpers.VIEWER_HOST}${AttachmentFileHelpers.READER_MD_PAYLOAD_PATH}",
                scheme = "https",
                host = AttachmentFileHelpers.VIEWER_HOST,
                path = AttachmentFileHelpers.READER_MD_PAYLOAD_PATH,
                allowMarkdownReaderAssets = false,
            ),
        )
        assertEquals(
            AttachmentFileHelpers.ReaderRequestAction.FORBID,
            AttachmentFileHelpers.classifyReaderRequest(
                rawUrl = "https://${AttachmentFileHelpers.VIEWER_HOST}/reader/assets/vendor-katex-abc123.js",
                scheme = "https",
                host = AttachmentFileHelpers.VIEWER_HOST,
                path = "/reader/assets/vendor-katex-abc123.js",
                allowMarkdownReaderAssets = false,
            ),
        )

        // When enabled, payload.json and flat JS/CSS/WOFF2 assets are served strictly
        assertEquals(
            AttachmentFileHelpers.ReaderRequestAction.SERVE_PAYLOAD_JSON,
            AttachmentFileHelpers.classifyReaderRequest(
                rawUrl = "https://${AttachmentFileHelpers.VIEWER_HOST}${AttachmentFileHelpers.READER_MD_PAYLOAD_PATH}",
                scheme = "https",
                host = AttachmentFileHelpers.VIEWER_HOST,
                path = AttachmentFileHelpers.READER_MD_PAYLOAD_PATH,
                allowMarkdownReaderAssets = true,
            ),
        )
        assertEquals(
            AttachmentFileHelpers.ReaderRequestAction.SERVE_READER_STATIC_ASSET,
            AttachmentFileHelpers.classifyReaderRequest(
                rawUrl = "https://${AttachmentFileHelpers.VIEWER_HOST}/reader/assets/markdown-reader-C5g9VD6u.js",
                scheme = "https",
                host = AttachmentFileHelpers.VIEWER_HOST,
                path = "/reader/assets/markdown-reader-C5g9VD6u.js",
                allowMarkdownReaderAssets = true,
            ),
        )
        assertEquals(
            AttachmentFileHelpers.ReaderRequestAction.SERVE_READER_STATIC_ASSET,
            AttachmentFileHelpers.classifyReaderRequest(
                rawUrl = "https://${AttachmentFileHelpers.VIEWER_HOST}/reader/assets/vendor-katex-BYD9Ilf7.css",
                scheme = "https",
                host = AttachmentFileHelpers.VIEWER_HOST,
                path = "/reader/assets/vendor-katex-BYD9Ilf7.css",
                allowMarkdownReaderAssets = true,
            ),
        )
        assertEquals(
            AttachmentFileHelpers.ReaderRequestAction.SERVE_READER_STATIC_ASSET,
            AttachmentFileHelpers.classifyReaderRequest(
                rawUrl = "https://${AttachmentFileHelpers.VIEWER_HOST}/reader/assets/KaTeX_Main-Regular-B22Nviop.woff2",
                scheme = "https",
                host = AttachmentFileHelpers.VIEWER_HOST,
                path = "/reader/assets/KaTeX_Main-Regular-B22Nviop.woff2",
                allowMarkdownReaderAssets = true,
            ),
        )

        // Strict rejections: traversal, subdirectories, disallowed extensions, external HTTPS, loopback
        val forbiddenPaths = listOf(
            "/reader/assets/../index.html",
            "/reader/assets/sub/vendor-katex.js",
            "/reader/assets/.hidden.js",
            "/reader/assets/ a.js ",
            "/reader/assets/a.js\u0000",
            "/reader/assets/index.html",
            "/reader/assets/secrets.json",
            "/reader/assets/pic.png",
            "/file/index.html",
        )
        for (badPath in forbiddenPaths) {
            assertEquals(
                AttachmentFileHelpers.ReaderRequestAction.FORBID,
                AttachmentFileHelpers.classifyReaderRequest(
                    rawUrl = "https://${AttachmentFileHelpers.VIEWER_HOST}$badPath",
                    scheme = "https",
                    host = AttachmentFileHelpers.VIEWER_HOST,
                    path = badPath,
                    allowMarkdownReaderAssets = true,
                ),
            )
        }
        assertEquals(
            AttachmentFileHelpers.ReaderRequestAction.FORBID,
            AttachmentFileHelpers.classifyReaderRequest(
                rawUrl = "https://cdn.example.com/katex.min.js",
                scheme = "https",
                host = "cdn.example.com",
                path = "/katex.min.js",
                allowMarkdownReaderAssets = true,
            ),
        )
        assertEquals("text/javascript" to "utf-8", AttachmentFileHelpers.resolveReaderStaticAssetMime("a.js"))
        assertEquals("text/css" to "utf-8", AttachmentFileHelpers.resolveReaderStaticAssetMime("a.css"))
        assertEquals("font/woff2" to null, AttachmentFileHelpers.resolveReaderStaticAssetMime("KaTeX_Main.woff2"))
    }

    @Test
    fun readBoundedTextWithFallbackDecodesGb18030WithoutMojibake() {
        val sample = "中文Windows报告：实验数据,准确率98.5%\n第二行公式测试"
        val gbBytes = sample.toByteArray(Charset.forName("GB18030"))
        val res = AttachmentFileHelpers.readBoundedTextWithFallback(ByteArrayInputStream(gbBytes))
        assertFalse(res.truncated)
        assertEquals(sample, res.text)
        assertFalse(res.text.contains('\uFFFD'))
        assertTrue(res.charsetName.uppercase(Locale.ROOT).contains("GB"))

        // Truncating right in the middle of a 2-byte GBK Chinese character must not emit replacement char
        val gbTrunc = AttachmentFileHelpers.readBoundedTextWithFallback(
            ByteArrayInputStream("中文测试".toByteArray(Charset.forName("GB18030"))),
            maxBytes = 5,
        )
        assertTrue(gbTrunc.truncated)
        assertEquals("中文", gbTrunc.text)
        assertFalse(gbTrunc.text.contains('\uFFFD'))
    }

    @Test
    fun latexRendererFormatsHeadingsMathBlocksCommentsAndBibtexSafely() {
        val tex = """
            \documentclass{article}
            \title{Neural Rendering Survey}
            \author{Alice \textbf{Smith}}
            \begin{document}
            % Leading comment line
            \section{Introduction}
            Accuracy reached 99\% on test set. % inline note
            \subsection{Core Equation}
            ${'$'}${'$'}E = mc^2${'$'}${'$'}
            \begin{equation}
            \mathcal{L} = \sum_i (y_i - \hat{y}_i)^2
            \end{equation}
            <script>alert(1)</script>
            \end{document}
        """.trimIndent()
        val html = AttachmentExtraRenderers.renderLatexToHtmlDocument("paper.tex", tex, darkTheme = true)
        assertTrue(html.contains("支持源码阅读，完整排版请打开编译后的 PDF 或用外部编辑器"))
        assertTrue(html.contains("Neural Rendering Survey"))
        assertTrue(html.contains("<h2 class=\"tex-heading\">Introduction</h2>"))
        assertTrue(html.contains("<h3 class=\"tex-heading\">Core Equation</h3>"))
        assertTrue(html.contains("tex-math-block"))
        assertTrue(html.contains("E = mc^2"))
        assertTrue(html.contains("tex-comment"))
        assertTrue(html.contains("99\\% on test set."))
        assertFalse(html.contains("<script>alert(1)</script>"))
        assertTrue(html.contains("&lt;script&gt;alert(1)&lt;/script&gt;"))

        val bib = """
            @article{vaswani2017attention,
              title = {{Attention Is All You Need}},
              author = {Ashish Vaswani and Noam Shazeer},
              year = {2017},
              booktitle = {NeurIPS}
            }
        """.trimIndent()
        val bibHtml = AttachmentExtraRenderers.renderLatexToHtmlDocument("refs.bib", bib, darkTheme = false)
        assertTrue(bibHtml.contains("bib-card"))
        assertTrue(bibHtml.contains("@ARTICLE"))
        assertTrue(bibHtml.contains("vaswani2017attention"))
        assertTrue(bibHtml.contains("Attention Is All You Need"))
        assertTrue(bibHtml.contains("NeurIPS"))
    }

    @Test
    fun csvParserHandlesRfc4180QuotesNewlinesAndRowColBounds() {
        val csv = "Name,Notes,Score\r\n\"Smith, \"\"Al\"\"\",\"line1\nline2\",98.5\r\nBob,,80\r\n"
        val parsed = AttachmentExtraRenderers.parseDelimitedTable(csv, delimiter = ',')
        assertFalse(parsed.rowsTruncated)
        assertFalse(parsed.colsTruncated)
        assertEquals(3, parsed.rows.size)
        assertEquals(3, parsed.columnCount)
        assertEquals("Smith, \"Al\"", parsed.rows[1][0])
        assertEquals("line1\nline2", parsed.rows[1][1])
        assertEquals("", parsed.rows[2][1])

        // Bound enforcement: 210 rows x 45 cols -> capped at 200 x 40
        val wideRow = (1..45).joinToString(",") { "c$it" }
        val bigCsv = (1..210).joinToString("\n") { wideRow }
        val capped = AttachmentExtraRenderers.parseDelimitedTable(bigCsv, delimiter = ',')
        assertEquals(AttachmentExtraRenderers.MAX_CSV_ROWS, capped.rows.size)
        assertEquals(AttachmentExtraRenderers.MAX_CSV_COLS, capped.columnCount)
        assertTrue(capped.rowsTruncated)
        assertTrue(capped.colsTruncated)

        val tsvHtml = AttachmentExtraRenderers.renderCsvToHtmlDocument(
            title = "data.tsv",
            content = "Key\tVal\n<tag>\t123",
            isTsv = true,
            darkTheme = true,
        )
        assertTrue(tsvHtml.contains("<th>Key</th><th>Val</th>"))
        assertTrue(tsvHtml.contains("<td>&lt;tag&gt;</td><td>123</td>"))
    }

    @Test
    fun jsonFormatterPrettyPrintsValidJsonAndFallsBackOnInvalid() {
        val compact = """{"name":"catlink","items":[1,true,null,{"k":"v"}],"empty":{}}"""
        val (pretty, ok) = AttachmentExtraRenderers.formatJsonBounded(compact)
        assertTrue(ok)
        assertTrue(pretty.contains("\n  \"name\": \"catlink\","))
        assertTrue(pretty.contains("\n  \"empty\": {}"))

        val broken = """{"name": "catlink",}"""
        val (fallback, brokenOk) = AttachmentExtraRenderers.formatJsonBounded(broken)
        assertFalse(brokenOk)
        assertEquals(broken, fallback)

        // Deep nesting past maxDepth falls back cleanly without StackOverflowError
        val deep = "[".repeat(80) + "]".repeat(80)
        val (deepFallback, deepOk) = AttachmentExtraRenderers.formatJsonBounded(deep)
        assertFalse(deepOk)
        assertEquals(deep, deepFallback)
    }

    @Test
    fun svgPreviewInjectsXmlnsStripsScriptsAndSupportsVirtualAsset() {
        val rawSvg = """<svg viewBox="0 0 100 100"><script>alert(1)</script><circle cx="50" cy="50" r="40"/></svg>"""
        val res = AttachmentExtraRenderers.prepareSvgPreview(
            title = "logo.svg",
            rawBytes = rawSvg.toByteArray(Charsets.UTF_8),
            darkTheme = true,
            assetUrl = AttachmentFileHelpers.READER_SVG_ASSET_URL,
        )
        assertTrue(res.ok)
        val normalizedStr = String(res.normalizedSvgBytes, Charsets.UTF_8)
        assertTrue(normalizedStr.contains("xmlns=\"http://www.w3.org/2000/svg\""))
        assertFalse(normalizedStr.contains("<script"))
        assertTrue(res.htmlDocument.contains(AttachmentFileHelpers.READER_SVG_ASSET_URL))

        val invalid = AttachmentExtraRenderers.prepareSvgPreview(
            title = "not_svg.svg",
            rawBytes = "plain text".toByteArray(Charsets.UTF_8),
            darkTheme = false,
        )
        assertFalse(invalid.ok)
    }

    @Test
    fun zipManifestListingEnforces500EntryCapWithoutExtractingContent() {
        val bos = ByteArrayOutputStream()
        ZipOutputStream(bos).use { zos ->
            zos.putNextEntry(ZipEntry("docs/"))
            zos.closeEntry()
            for (i in 1..520) {
                val payload = "entry-$i".toByteArray(Charsets.UTF_8)
                val entry = ZipEntry(String.format(Locale.ROOT, "docs/file_%03d.txt", i)).apply {
                    method = ZipEntry.STORED
                    size = payload.size.toLong()
                    compressedSize = payload.size.toLong()
                    crc = CRC32().apply { update(payload) }.value
                }
                zos.putNextEntry(entry)
                zos.write(payload)
                zos.closeEntry()
            }
        }

        val zipBytes = bos.toByteArray()
        val result = AttachmentExtraRenderers.renderZipStreamToHtml(
            title = "archive.zip",
            input = ByteArrayInputStream(zipBytes),
            darkTheme = true,
        )
        assertTrue(result.ok)
        assertTrue(result.truncated)
        assertEquals(521, result.totalEntryCount)
        assertEquals(520, result.totalFileCount)
        assertEquals(1, result.totalDirCount)
        assertEquals(AttachmentExtraRenderers.MAX_ZIP_LIST_ENTRIES, result.entries.size)
        assertTrue(result.htmlDocument.contains("外部解压应用"))
        assertTrue(result.htmlDocument.contains("docs/file_001.txt"))

        val tempDir = Files.createTempDirectory("catlink-zip-manifest-test").toFile()
        try {
            val zipFile = File(tempDir, "bundle.zip")
            zipFile.writeBytes(zipBytes)
            val fileRes = AttachmentExtraRenderers.renderZipArchiveToHtml(zipFile, darkTheme = false)
            assertTrue(fileRes.ok)
            assertTrue(fileRes.truncated)
            assertEquals(521, fileRes.totalEntryCount)
            assertEquals(AttachmentExtraRenderers.MAX_ZIP_LIST_ENTRIES, fileRes.entries.size)
        } finally {
            tempDir.deleteRecursively()
        }

        val corrupt = AttachmentExtraRenderers.renderZipStreamToHtml(
            title = "bad.zip",
            input = ByteArrayInputStream("not a zip".toByteArray(Charsets.UTF_8)),
            darkTheme = false,
        )
        assertFalse(corrupt.ok)
    }

    @Test
    fun externalAppHintsAndMediaDurationFormattingMatchFormats() {
        assertEquals("系统播放器 / 相册等", AttachmentFileHelpers.resolveExternalAppHint("movie.mp4"))
        assertEquals("播放器 / 相册", AttachmentFileHelpers.resolveExternalAppShortHint("movie.mkv"))
        assertEquals("音乐 / 系统播放器等", AttachmentFileHelpers.resolveExternalAppHint("track.flac"))
        assertEquals("解压 / 文件管理等", AttachmentFileHelpers.resolveExternalAppHint("backup.7z"))
        assertEquals("解压 / 文件管理", AttachmentFileHelpers.resolveExternalAppShortHint("bundle.rar"))
        assertEquals("WPS / 浏览器等", AttachmentFileHelpers.resolveExternalAppHint("report.docx"))
        assertEquals("系统默认应用", AttachmentFileHelpers.resolveExternalAppHint("scene.blend"))
        assertEquals("系统默认应用", AttachmentFileHelpers.resolveExternalAppShortHint("design.psd"))

        assertEquals("00:00", AttachmentFileHelpers.formatMediaDurationMs(0L))
        assertEquals("01:05", AttachmentFileHelpers.formatMediaDurationMs(65_000L))
        assertEquals("1:01:01", AttachmentFileHelpers.formatMediaDurationMs(3_661_000L))
    }

    @Test
    fun canonicalizeCacheUrlAndScopedBucketSurvivePortHostAndQueryChanges() {
        val urlPortA = "http://127.0.0.1:41234/api/v1/files/f_abc12345?token=secretA&source_machine=development"
        val urlPortB = "http://127.0.0.1:58901/api/v1/files/f_abc12345?source_machine=training&token=secretB"
        val urlLan = "https://198.51.100.88:19843/api/v1/files/f_abc12345"

        assertEquals("/api/v1/files/f_abc12345", AttachmentFileHelpers.canonicalizeCacheUrl(urlPortA))
        assertEquals("/api/v1/files/f_abc12345", AttachmentFileHelpers.canonicalizeCacheUrl(urlPortB))
        assertEquals("/api/v1/files/f_abc12345", AttachmentFileHelpers.canonicalizeCacheUrl(urlLan))
        assertEquals(
            "/api/v1/files/f_abc12345?variant=thumb",
            AttachmentFileHelpers.canonicalizeCacheUrl("http://127.0.0.1:41234/api/v1/files/f_abc12345?variant=THUMB&token=t1"),
        )
        assertEquals(
            "/api/v1/bundles/bnd_123456/entries/%E6%80%BB%E7%BA%B2.md",
            AttachmentFileHelpers.canonicalizeCacheUrl("http://127.0.0.1:41234/api/v1/bundles/bnd_123456/entries/%E6%80%BB%E7%BA%B2.md?token=abc"),
        )
        assertEquals(
            "/social-media/bnd_99887766",
            AttachmentFileHelpers.canonicalizeCacheUrl("https://appassets.androidplatform.net/social-media/bnd_99887766"),
        )

        // Reject arbitrary remote paths and traversal attempts
        assertEquals(null, AttachmentFileHelpers.canonicalizeCacheUrl("https://evil.example.com/static/a.md"))
        assertEquals(null, AttachmentFileHelpers.canonicalizeCacheUrl("http://127.0.0.1:41234/api/v1/files/../secret"))
        assertEquals(null, AttachmentFileHelpers.canonicalizeCacheUrl("http://127.0.0.1:41234/api/v1/files/%2e%2e/secret"))

        // Same scope + different ports/hosts/query params -> identical bucket id
        val b1 = AttachmentFileHelpers.computeScopedCacheBucketId(urlPortA, "总纲.md", "sc_domain1")
        val b2 = AttachmentFileHelpers.computeScopedCacheBucketId(urlPortB, "总纲.md", "sc_domain1")
        val b3 = AttachmentFileHelpers.computeScopedCacheBucketId(urlLan, "总纲.md", "sc_domain1")
        assertEquals(b1, b2)
        assertEquals(b1, b3)

        // Different account/domain scopes -> strictly isolated bucket ids
        val bOther = AttachmentFileHelpers.computeScopedCacheBucketId(urlPortA, "总纲.md", "sc_domain2")
        assertTrue(b1 != bOther)

        // Offline lookup URL safety gate blocks arbitrary hosts while allowing loopback bridge, relative bridge paths & social media asset origin
        assertTrue(AttachmentFileHelpers.isSafeOfflineCacheLookupUrl(urlPortA))
        assertTrue(AttachmentFileHelpers.isSafeOfflineCacheLookupUrl("/api/v1/files/f_abc12345"))
        assertTrue(AttachmentFileHelpers.isSafeOfflineCacheLookupUrl("/api/v1/bundles/bnd_123456/entries/notes.md"))
        assertTrue(AttachmentFileHelpers.isSafeOfflineCacheLookupUrl("https://appassets.androidplatform.net/social-media/bnd_99887766"))
        assertFalse(AttachmentFileHelpers.isSafeOfflineCacheLookupUrl("/social-media/bnd_99887766"))
        assertFalse(AttachmentFileHelpers.isSafeOfflineCacheLookupUrl("https://evil.example.com/api/v1/files/f_abc12345"))
        assertFalse(AttachmentFileHelpers.isSafeOfflineCacheLookupUrl("http://198.51.100.88:19843/api/v1/files/f_abc12345"))
    }

    @Test
    fun formatDownloadHttpErrorProducesFriendlyOfflineAndExpiryMessages() {
        val devOffline = AttachmentFileHelpers.formatDownloadHttpError(
            503,
            """{"error":"SOURCE_MACHINE_OFFLINE","source_machine":"development"}""",
        )
        assertTrue(devOffline.contains("开发机"))
        assertTrue(devOffline.contains("离线"))

        val trainOffline = AttachmentFileHelpers.formatDownloadHttpError(
            503,
            """{"error":"TARGET_MACHINE_OFFLINE","source_machine":"training"}""",
        )
        assertTrue(trainOffline.contains("训练机"))
        assertTrue(trainOffline.contains("离线"))

        val generic503 = AttachmentFileHelpers.formatDownloadHttpError(503, "")
        assertTrue(generic503.contains("离线"))

        val evicted = AttachmentFileHelpers.formatDownloadHttpError(410, """{"error":"ORIGINAL_EVICTED"}""")
        assertTrue(evicted.contains("原件"))

        val notFound = AttachmentFileHelpers.formatDownloadHttpError(404, "")
        assertTrue(notFound.contains("不存在"))
    }

    @Test
    fun isEligibleAutoPrefetchAttachmentFiltersDocsAndRejectsLargeOrVideoFiles() {
        assertTrue(AttachmentFileHelpers.isEligibleAutoPrefetchAttachment("差分理论总纲.md", "text/markdown", 165_700L))
        assertTrue(AttachmentFileHelpers.isEligibleAutoPrefetchAttachment("paper.pdf", "application/pdf", 3_500_000L))
        assertTrue(AttachmentFileHelpers.isEligibleAutoPrefetchAttachment("demo.html", "text/html", 512_000L))
        assertTrue(AttachmentFileHelpers.isEligibleAutoPrefetchAttachment("report.docx", "application/octet-stream", 1_200_000L))
        assertTrue(AttachmentFileHelpers.isEligibleAutoPrefetchAttachment("voice.webm", "audio/webm;codecs=opus", 80_000L))
        assertTrue(AttachmentFileHelpers.isEligibleAutoPrefetchAttachment("offlineMediaCache.ts", "text/plain", 18_000L))
        assertTrue(AttachmentFileHelpers.isEligibleAutoPrefetchAttachment("unknown_len.md", "text/markdown", 0L))

        // Over 4 MiB threshold rejected
        assertFalse(AttachmentFileHelpers.isEligibleAutoPrefetchAttachment("huge.pdf", "application/pdf", 5L * 1024L * 1024L))
        // Images handled by dedicated original-image disk cache
        assertFalse(AttachmentFileHelpers.isEligibleAutoPrefetchAttachment("photo.jpg", "image/jpeg", 400_000L))
        // Videos, installers, and binary archives excluded
        assertFalse(AttachmentFileHelpers.isEligibleAutoPrefetchAttachment("clip.mp4", "video/mp4", 1_000_000L))
        assertFalse(AttachmentFileHelpers.isEligibleAutoPrefetchAttachment("video.webm", "video/webm", 500_000L))
        assertFalse(AttachmentFileHelpers.isEligibleAutoPrefetchAttachment("stream.ts", "video/mp2t", 500_000L))
        assertFalse(AttachmentFileHelpers.isEligibleAutoPrefetchAttachment("app.apk", "application/vnd.android.package-archive", 2_000_000L))
        assertFalse(AttachmentFileHelpers.isEligibleAutoPrefetchAttachment("pack.zip", "application/zip", 200_000L))
    }

    @Test
    fun v0922MonotonicDownloadProgressTrackerEliminatesDualThreadRollbackAndBarMismatch() {
        val total = 40_946_892L // ~39.05 MB real video size from user report
        val tracker = AttachmentFileHelpers.MonotonicDownloadProgressTracker(total)

        // 1. Preparing emits 2% before bytes arrive
        val prep = tracker.onNativeBusEvent(0L, total, "preparing", nowMs = 1_000L)
        assertNotNull(prep)
        assertEquals(2, prep!!.percent)
        assertEquals(20, prep.permille)

        // 2. 5G chunked download thread advances into slice #3 (~31.90 MB)
        val bus1 = tracker.onNativeBusEvent(33_449_574L, total, "downloading", nowMs = 2_000L)
        assertNotNull(bus1)
        assertEquals(33_449_574L, bus1!!.downloadedBytes)
        // Visual permille and integer percentage strictly agree (~80.8% -> 808 permille / 80%)
        assertEquals(bus1.permille / 10, bus1.percent)
        assertTrue(bus1.percent in 79..82)

        // 3. Lagging HTTP stream thread reads boundary of slice #2 (24.01 MB < 31.90 MB)
        // Must be ignored completely — never emit mismatched "80% · 24.01 MB / 39.05 MB" or roll bar back to 61%
        val laggingHttp = tracker.onHttpStreamBytes(25_176_309L, total, nowMs = 2_200L)
        assertNull(laggingHttp)

        // 4. Slice retry on 5G bus resets sliceGot downward (e.g. 24 MB) — must also be ignored
        val retryDrop = tracker.onNativeBusEvent(25_165_824L, total, "downloading", nowMs = 2_600L)
        assertNull(retryDrop)

        // 5. Late preparing event after bytes arrived must be ignored
        assertNull(tracker.onNativeBusEvent(0L, total, "preparing", nowMs = 2_800L))

        // 6. Advancing past high-water mark resumes smoothly and monotonically
        val bus2 = tracker.onNativeBusEvent(37_000_000L, total, "downloading", nowMs = 3_000L)
        assertNotNull(bus2)
        assertTrue(bus2!!.percent > bus1.percent)
        assertTrue(bus2.permille > bus1.permille)
        assertEquals(37_000_000L, bus2.downloadedBytes)

        // 7. Decrypting pushes cleanly to >=95% without losing high-water bytes
        val dec = tracker.onNativeBusEvent(0L, total, "decrypting", nowMs = 3_300L)
        assertNotNull(dec)
        assertEquals(95, dec!!.percent)
        assertEquals(950, dec.permille)
        assertEquals(37_000_000L, dec.downloadedBytes)

        // 8. Pure LAN HTTP stream (no native bus events) advances smoothly on its own
        val lanTracker = AttachmentFileHelpers.MonotonicDownloadProgressTracker(10_000_000L)
        val lan1 = lanTracker.onHttpStreamBytes(3_000_000L, 10_000_000L, nowMs = 1_000L)
        assertNotNull(lan1)
        assertEquals(29, lan1!!.percent)
        val lan2 = lanTracker.onHttpStreamBytes(7_000_000L, 10_000_000L, nowMs = 1_300L)
        assertNotNull(lan2)
        assertTrue(lan2!!.percent > lan1.percent)
        assertNull(lanTracker.onHttpStreamBytes(6_500_000L, 10_000_000L, nowMs = 1_600L))

        // 9. Viewer permille helper matches percentage & hits 1000 on ready
        assertEquals(1000, AttachmentFileHelpers.computeViewerProgressPermille(100, total, total, "ready"))
        val p80 = AttachmentFileHelpers.computeViewerProgressPermille(80, 33_449_574L, total, "downloading")
        assertTrue(p80 in 800..820)
    }

    @Test
    fun v0923PersistentCacheIntegrityAndCanonicalLookup() {
        // 1. Integrity check catches truncated remnants and honors verified server length
        assertFalse(AttachmentFileHelpers.isCachedFileSizeIntact(0L, 100L))
        assertFalse(AttachmentFileHelpers.isCachedFileSizeIntact(4_000_000L, 9_997_484L))
        assertTrue(AttachmentFileHelpers.isCachedFileSizeIntact(9_997_484L, 9_997_484L))
        assertTrue(AttachmentFileHelpers.isCachedFileSizeIntact(10_240L, 10_000L))
        assertTrue(AttachmentFileHelpers.isCachedFileSizeIntact(9_800L, 10_000L, verifiedBytes = 9_800L))
        assertFalse(AttachmentFileHelpers.isCachedFileSizeIntact(9_700L, 10_000L, verifiedBytes = 9_800L))

        // 2. Loopback URL rewriter updates cold-start relative or stale-port URLs safely
        assertEquals(
            "http://127.0.0.1:52110/api/v1/files/f_demo_1234?source_machine=development",
            AttachmentFileHelpers.rewriteLoopbackBridgeFileUrl(
                "http://127.0.0.1:41443/api/v1/files/f_demo_1234?token=secret&source_machine=development",
                52110,
            ),
        )
        assertEquals(
            "http://127.0.0.1:52110/api/v1/files/f_demo_1234",
            AttachmentFileHelpers.rewriteLoopbackBridgeFileUrl("/api/v1/files/f_demo_1234?token=secret", 52110),
        )
        assertNull(AttachmentFileHelpers.rewriteLoopbackBridgeFileUrl("https://appassets.androidplatform.net/social-media/b_1234", 52110))
        assertNull(AttachmentFileHelpers.rewriteLoopbackBridgeFileUrl("https://evil.example/api/v1/files/f_demo_1234", 52110))

        // 3. Canonical lookup locates cached files by scoped SHA-256 bucket without needing filename up front
        val tempRoot = Files.createTempDirectory("catlink_cache_lookup_test").toFile()
        try {
            val scopeA = "sc_owner_a1"
            val scopeB = "sc_owner_b2"
            val canonical = "/api/v1/files/f_my5f6moo_630dc0db9aeceaf8"
            val safeName = AttachmentFileHelpers.sanitizeAttachmentFileName("demo_audio_track_v6.mp3")
            val bucketA = AttachmentFileHelpers.computeScopedCacheBucketId(canonical, safeName, scopeA)
            val dirA = File(tempRoot, bucketA).apply { mkdirs() }
            val cachedMp3 = File(dirA, safeName).apply { writeBytes(ByteArray(2048) { (it and 0xFF).toByte() }) }

            val hit = AttachmentFileHelpers.findPersistentCachedFileByCanonicalPath(
                persistentRoot = tempRoot,
                rawCanonicalPath = "$canonical?source_machine=development&token=tok",
                cacheScope = scopeA,
                expectedBytes = 2048L,
            )
            assertNotNull(hit)
            assertEquals(cachedMp3.canonicalPath, hit!!.canonicalPath)

            // Reject truncated cached file when expectedBytes exceeds file length
            assertNull(
                AttachmentFileHelpers.findPersistentCachedFileByCanonicalPath(
                    persistentRoot = tempRoot,
                    rawCanonicalPath = canonical,
                    cacheScope = scopeA,
                    expectedBytes = 9_997_484L,
                )
            )
            // Strict account/domain isolation: scopeB must never see scopeA's files
            assertNull(
                AttachmentFileHelpers.findPersistentCachedFileByCanonicalPath(
                    persistentRoot = tempRoot,
                    rawCanonicalPath = canonical,
                    cacheScope = scopeB,
                )
            )
            // Must never serve original audio/file for ?variant=thumb or friend social media
            assertNull(
                AttachmentFileHelpers.findPersistentCachedFileByCanonicalPath(
                    persistentRoot = tempRoot,
                    rawCanonicalPath = "$canonical?variant=thumb",
                    cacheScope = scopeA,
                )
            )
            assertNull(
                AttachmentFileHelpers.findPersistentCachedFileByCanonicalPath(
                    persistentRoot = tempRoot,
                    rawCanonicalPath = "/social-media/b_12345678",
                    cacheScope = scopeA,
                )
            )
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun v0926BackgroundDownloadNotificationFormattingAndKeyTransitions() {
        // 1. Preparation stage (0 bytes received, percent <= 2) must show honest preparing title
        //    instead of a misleading frozen "(1%)" alongside an indeterminate progress bar.
        val prepSingle = AttachmentFileHelpers.formatBackgroundDownloadNotification(
            activeCount = 1,
            primaryFileName = "demo_video.mp4",
            percent = 1,
            downloadedBytes = 0L,
            totalBytes = 40_890_015L,
            speedBps = 0L,
            message = "正在通过加密通道拉取文件...",
        )
        assertTrue(prepSingle.indeterminate)
        assertEquals(0, prepSingle.progressPercent)
        assertEquals("正在后台准备下载...", prepSingle.title)
        assertFalse(prepSingle.title.contains("1%"))
        assertTrue(prepSingle.contentText.contains("demo_video.mp4"))
        assertTrue(prepSingle.contentText.contains("正在通过加密通道拉取文件..."))

        val prepMulti = AttachmentFileHelpers.formatBackgroundDownloadNotification(
            activeCount = 2,
            primaryFileName = "track.flac",
            percent = 2,
            downloadedBytes = 0L,
            totalBytes = 35_329_893L,
            speedBps = 0L,
            message = "正在从电脑打包加密...",
        )
        assertTrue(prepMulti.indeterminate)
        assertEquals("正在后台下载 2 个文件", prepMulti.title)

        // 2. First payload bytes immediately switch to determinate mode and surface real percent & speed
        val firstChunk = AttachmentFileHelpers.formatBackgroundDownloadNotification(
            activeCount = 1,
            primaryFileName = "demo_video.mp4",
            percent = 1,
            downloadedBytes = 512L * 1024L,
            totalBytes = 40_890_015L,
            speedBps = 3L * 1024L * 1024L,
            message = "正在下载",
        )
        assertFalse(firstChunk.indeterminate)
        assertEquals(1, firstChunk.progressPercent)
        assertEquals("正在后台下载（1%）", firstChunk.title)
        assertTrue(firstChunk.contentText.contains("512 KB/39.0 MB"))
        assertTrue(firstChunk.contentText.contains("/s"))

        // 3. Notification percentage never lags behind actual downloaded bytes
        val mid = AttachmentFileHelpers.formatBackgroundDownloadNotification(
            activeCount = 1,
            primaryFileName = "demo_video.mp4",
            percent = 12,
            downloadedBytes = 20_445_008L,
            totalBytes = 40_890_015L,
            speedBps = 4_200_000L,
            message = "正在下载",
        )
        assertFalse(mid.indeterminate)
        assertTrue(mid.progressPercent >= 49)
        assertEquals("正在后台下载（${mid.progressPercent}%）", mid.title)

        // 4. Key distinguishes indeterminate -> determinate transition even at 1%
        val kPrep = AttachmentFileHelpers.computeDownloadNotificationKey(
            activeCount = 1,
            primaryBucketId = "b_1",
            primaryFileName = "demo_video.mp4",
            progressPercent = prepSingle.progressPercent,
            indeterminate = prepSingle.indeterminate,
            message = "正在通过加密通道拉取文件...",
        )
        val kFlow = AttachmentFileHelpers.computeDownloadNotificationKey(
            activeCount = 1,
            primaryBucketId = "b_1",
            primaryFileName = "demo_video.mp4",
            progressPercent = firstChunk.progressPercent,
            indeterminate = firstChunk.indeterminate,
            message = "正在下载",
        )
        assertNotEquals(kPrep, kFlow)
    }

    @Test
    fun v0927OriginRehydrationDownloadErrorsAndPrecedence() {
        val modifiedJson = """{"ok":false,"error_code":"ORIGIN_FILE_MODIFIED","source_machine":"development"}"""
        val missingJson = """{"ok":false,"error_code":"ORIGIN_FILE_MISSING","source_machine":"training"}"""
        val forbiddenJson = """{"ok":false,"error_code":"ORIGIN_FILE_FORBIDDEN","source_machine":"development"}"""
        val generic403Json = """{"ok":false,"error_code":"FORBIDDEN"}"""
        val generic404Json = """{"ok":false,"error_code":"FILE_NOT_FOUND"}"""

        assertEquals("ORIGIN_FILE_MODIFIED", AttachmentFileHelpers.extractJsonErrorCode(modifiedJson))
        assertEquals("ORIGIN_FILE_MISSING", AttachmentFileHelpers.extractJsonErrorCode(missingJson))
        assertEquals("ORIGIN_FILE_FORBIDDEN", AttachmentFileHelpers.extractJsonErrorCode(forbiddenJson))

        assertTrue(AttachmentFileHelpers.isAuthoritativeOriginDownloadError(409, modifiedJson))
        assertTrue(AttachmentFileHelpers.isAuthoritativeOriginDownloadError(404, missingJson))
        assertTrue(AttachmentFileHelpers.isAuthoritativeOriginDownloadError(403, forbiddenJson))
        assertFalse(AttachmentFileHelpers.isAuthoritativeOriginDownloadError(403, generic403Json))
        assertFalse(AttachmentFileHelpers.isAuthoritativeOriginDownloadError(404, generic404Json))

        assertTrue(AttachmentFileHelpers.isTerminalOriginDownloadError(409, modifiedJson))
        assertTrue(AttachmentFileHelpers.isTerminalOriginDownloadError(403, forbiddenJson))
        assertFalse(AttachmentFileHelpers.isTerminalOriginDownloadError(404, missingJson))
        assertFalse(AttachmentFileHelpers.isTerminalOriginDownloadError(403, generic403Json))

        assertTrue(AttachmentFileHelpers.isPermanentAttachmentPrefetchError(409, modifiedJson))
        assertTrue(AttachmentFileHelpers.isPermanentAttachmentPrefetchError(403, forbiddenJson))
        assertTrue(AttachmentFileHelpers.isPermanentAttachmentPrefetchError(404, missingJson))
        assertTrue(AttachmentFileHelpers.isPermanentAttachmentPrefetchError(410, ""))
        assertFalse(AttachmentFileHelpers.isPermanentAttachmentPrefetchError(403, generic403Json))
        assertFalse(AttachmentFileHelpers.isPermanentAttachmentPrefetchError(503, ""))

        // 409 ORIGIN_FILE_MODIFIED
        assertEquals(
            "开发机 上的原文件已被修改，为保障安全已拒绝重新拉取",
            AttachmentFileHelpers.formatDownloadHttpError(409, modifiedJson),
        )
        assertEquals(
            "电脑上的原文件已被修改，为保障安全已拒绝重新拉取",
            AttachmentFileHelpers.formatDownloadHttpError(409, """{"error_code":"ORIGIN_FILE_MODIFIED"}"""),
        )
        // 404 ORIGIN_FILE_MISSING
        assertEquals(
            "训练机 上的原始文件已被删除或移动，无法重新下载",
            AttachmentFileHelpers.formatDownloadHttpError(404, missingJson),
        )
        // 403 ORIGIN_FILE_FORBIDDEN must win over generic 401/403 token-changed copy
        assertEquals(
            "开发机 上的原文件受安全策略保护，无法重新拉取",
            AttachmentFileHelpers.formatDownloadHttpError(403, forbiddenJson),
        )
        // Explicit `error_code` must win even when a preceding ASCII `"error"` field appears earlier in JSON
        val mixedAsciiErrorJson = """{"ok":false,"error":"forbidden","error_code":"ORIGIN_FILE_FORBIDDEN","source_machine":"development"}"""
        val mixedCjkErrorJson = """{"ok":false,"error":"原文件已被改动","error_code":"ORIGIN_FILE_MODIFIED"}"""
        assertEquals("ORIGIN_FILE_FORBIDDEN", AttachmentFileHelpers.extractJsonErrorCode(mixedAsciiErrorJson))
        assertEquals(
            "开发机 上的原文件受安全策略保护，无法重新拉取",
            AttachmentFileHelpers.formatDownloadHttpError(403, mixedAsciiErrorJson),
        )
        assertEquals("ORIGIN_FILE_MODIFIED", AttachmentFileHelpers.extractJsonErrorCode(mixedCjkErrorJson))
        assertEquals(
            "电脑上的原文件已被修改，为保障安全已拒绝重新拉取",
            AttachmentFileHelpers.formatDownloadHttpError(409, mixedCjkErrorJson),
        )
        assertEquals(
            "设备连接凭证已变化，请返回检查连接后重试",
            AttachmentFileHelpers.formatDownloadHttpError(403, generic403Json),
        )
        // Legacy errors remain intact
        assertEquals(
            "该文件的电脑端原件已自动滚动清理",
            AttachmentFileHelpers.formatDownloadHttpError(410, """{"error_code":"ORIGINAL_EVICTED"}"""),
        )
        assertEquals(
            "文件已不存在或已被清理",
            AttachmentFileHelpers.formatDownloadHttpError(404, generic404Json),
        )
    }

    private fun writeZip(target: File, entries: Map<String, String>) {
        ZipOutputStream(FileOutputStream(target)).use { zos ->
            for ((name, content) in entries) {
                zos.putNextEntry(ZipEntry(name))
                zos.write(content.toByteArray(Charsets.UTF_8))
                zos.closeEntry()
            }
        }
    }
}
