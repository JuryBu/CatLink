package io.github.jurybu.catlink.files

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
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
        assertEquals(AttachmentFileHelpers.ViewerMode.UNSUPPORTED, AttachmentFileHelpers.resolveViewerMode("mesh.fbx"))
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
