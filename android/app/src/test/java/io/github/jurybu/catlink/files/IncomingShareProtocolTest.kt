package io.github.jurybu.catlink.files

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class IncomingShareProtocolTest {

    @Test
    fun isAllowedShareUriSchemeAllowsOnlyContentUris() {
        assertTrue(IncomingShareProtocol.isAllowedShareUriScheme("content"))
        assertTrue(IncomingShareProtocol.isAllowedShareUriScheme("CONTENT"))
        assertFalse(IncomingShareProtocol.isAllowedShareUriScheme("file"))
        assertFalse(IncomingShareProtocol.isAllowedShareUriScheme("http"))
        assertFalse(IncomingShareProtocol.isAllowedShareUriScheme("https"))
        assertFalse(IncomingShareProtocol.isAllowedShareUriScheme("javascript"))
        assertFalse(IncomingShareProtocol.isAllowedShareUriScheme(null))
        assertFalse(IncomingShareProtocol.isAllowedShareUriScheme(""))
    }

    @Test
    fun isOwnPackageAuthorityBlocksSelfProvidersAndAllowsExternalApps() {
        val ownPkg = "io.github.jurybu.catlink"
        assertTrue(IncomingShareProtocol.isOwnPackageAuthority("io.github.jurybu.catlink.fileprovider", ownPkg))
        assertTrue(IncomingShareProtocol.isOwnPackageAuthority("IO.GITHUB.JURYBU.CATLINK.FILEPROVIDER", ownPkg))
        assertTrue(IncomingShareProtocol.isOwnPackageAuthority("io.github.jurybu.catlink", ownPkg))
        assertTrue(IncomingShareProtocol.isOwnPackageAuthority("custom.alias.provider", ownPkg, ownPkg))
        assertTrue(IncomingShareProtocol.isOwnPackageAuthority("", ownPkg))
        assertTrue(IncomingShareProtocol.isOwnPackageAuthority(null, ownPkg))

        assertFalse(
            IncomingShareProtocol.isOwnPackageAuthority(
                "io.github.jurybu.catcloud.fileprovider",
                ownPkg,
                "io.github.jurybu.catcloud"
            )
        )
        assertFalse(
            IncomingShareProtocol.isOwnPackageAuthority(
                "com.android.providers.media.documents",
                ownPkg,
                "com.android.providers.media"
            )
        )
    }

    @Test
    fun normalizeMimeTypeStripsParametersAndRejectsWildcards() {
        assertEquals("text/plain", IncomingShareProtocol.normalizeMimeType("text/plain; charset=utf-8"))
        assertEquals("image/png", IncomingShareProtocol.normalizeMimeType("*/*", "IMAGE/PNG; foo=bar"))
        assertEquals("application/octet-stream", IncomingShareProtocol.normalizeMimeType("image/*", "*/*"))
        assertEquals("application/octet-stream", IncomingShareProtocol.normalizeMimeType(null, null))
    }

    @Test
    fun parseSharedAssetPathValidatesStrictTwoSegmentIds() {
        assertEquals(
            "sh_abc123" to "f_1_deadbeef",
            IncomingShareProtocol.parseSharedAssetPath("sh_abc123/f_1_deadbeef")
        )
        assertEquals(
            "sh_abc123" to "f_1_deadbeef",
            IncomingShareProtocol.parseSharedAssetPath("/sh_abc123/f_1_deadbeef")
        )
        assertNull(IncomingShareProtocol.parseSharedAssetPath("../secret/token"))
        assertNull(IncomingShareProtocol.parseSharedAssetPath("sh_abc123/../../etc"))
        assertNull(IncomingShareProtocol.parseSharedAssetPath("sh_abc123/f_1_deadbeef/extra"))
        assertNull(IncomingShareProtocol.parseSharedAssetPath("sh_abc123"))
        assertNull(IncomingShareProtocol.parseSharedAssetPath("sh_abc123/a"))
        assertNull(IncomingShareProtocol.parseSharedAssetPath("sh_abc123\\f_1_deadbeef"))
    }

    @Test
    fun sanitizeSharedFileNameCleansTraversalAndInfersExtension() {
        assertEquals(
            "catcloud-diag-20261212.txt",
            IncomingShareProtocol.sanitizeSharedFileName("catcloud-diag-20261212.txt", "text/plain", 1)
        )
        assertEquals(
            "secret.txt",
            IncomingShareProtocol.sanitizeSharedFileName("../../etc/secret", "text/plain", 1)
        )
        assertEquals(
            "诊断日志.txt",
            IncomingShareProtocol.sanitizeSharedFileName("诊断日志", "text/plain", 1)
        )
        assertEquals(
            "shared_image_2.png",
            IncomingShareProtocol.sanitizeSharedFileName(null, "image/png", 2)
        )
        assertEquals(
            "shared_text_1.txt",
            IncomingShareProtocol.sanitizeSharedFileName("   ", "text/plain; charset=utf-8", 1)
        )
        val longName = "a".repeat(200) + ".log"
        val cleaned = IncomingShareProtocol.sanitizeSharedFileName(longName, "text/plain", 1)
        assertTrue(cleaned.length <= 120)
        assertTrue(cleaned.endsWith(".log"))
    }

    @Test
    fun buildSharePayloadJsonProducesSameOriginAssetUrls() {
        val batch = IncomingShareProtocol.StagedShareBatch(
            batchId = "sh_test1234",
            createdAtMs = 1797031000000L,
            text = "诊断日志",
            subject = "CatCloud",
            files = listOf(
                IncomingShareProtocol.StagedShareFile(
                    id = "f_1_aabbccdd",
                    name = "diag.txt",
                    mimeType = "text/plain",
                    sizeBytes = 2048L,
                    isImage = false,
                    diskFile = File("diag.bin"),
                )
            ),
            skippedReasons = listOf("超过上限"),
            batchDir = null,
        )
        val parsed = JSONObject(IncomingShareProtocol.buildSharePayloadJson(batch))
        assertEquals("sh_test1234", parsed.getString("batch_id"))
        assertEquals("诊断日志", parsed.getString("text"))
        assertEquals("CatCloud", parsed.getString("subject"))
        val files = parsed.getJSONArray("files")
        assertEquals(1, files.length())
        val f0 = files.getJSONObject(0)
        assertEquals(
            "https://appassets.androidplatform.net/shared-inbox/sh_test1234/f_1_aabbccdd",
            f0.getString("url")
        )
        assertEquals(2048L, f0.getLong("size_bytes"))
        assertFalse(f0.getBoolean("is_image"))
        assertEquals(1, parsed.getJSONArray("skipped_reasons").length())
        assertEquals("share", parsed.getString("mode"))
        assertTrue(IncomingShareProtocol.MAX_BATCH_TOTAL_BYTES >= IncomingShareProtocol.MAX_SINGLE_FILE_BYTES)
    }

    @Test
    fun extractSafeGatewayRelativePathAndFileIdStripTokensAndBlockTraversal() {
        assertEquals(
            "/api/v1/files/f_mxk8jgln_accbc65a9b94d1a7",
            IncomingShareProtocol.extractSafeGatewayRelativePath(
                "http://127.0.0.1:45678/api/v1/files/f_mxk8jgln_accbc65a9b94d1a7?token=secret123"
            )
        )
        assertEquals(
            "f_mxk8jgln_accbc65a9b94d1a7",
            IncomingShareProtocol.extractGatewayFileId(
                "http://127.0.0.1:45678/api/v1/files/f_mxk8jgln_accbc65a9b94d1a7?token=secret123"
            )
        )
        assertEquals(
            "/api/v1/bundles/b_123/entries/sandbox.md",
            IncomingShareProtocol.extractSafeGatewayRelativePath(
                "http://127.0.0.1:45678/api/v1/bundles/b_123/entries/sandbox.md?token=abc"
            )
        )
        assertNull(IncomingShareProtocol.extractSafeGatewayRelativePath("http://127.0.0.1:45678/api/v1/files/../../etc/passwd"))
        assertNull(IncomingShareProtocol.extractSafeGatewayRelativePath("https://evil.example/other/path"))

        val fwBatch = IncomingShareProtocol.StagedShareBatch(
            batchId = "fw_test9999",
            createdAtMs = 1797031000000L,
            mode = "forward",
            text = "",
            subject = "",
            files = listOf(
                IncomingShareProtocol.StagedShareFile(
                    id = "f_1_11223344",
                    name = "sandbox.md",
                    mimeType = "text/markdown",
                    sizeBytes = 4400L,
                    isImage = false,
                    diskFile = null,
                    fileId = "f_mxk8jgln_accbc65a9b94d1a7",
                    sourceUrl = "/api/v1/files/f_mxk8jgln_accbc65a9b94d1a7",
                )
            ),
            skippedReasons = emptyList(),
            batchDir = null,
        )
        val fwJson = JSONObject(IncomingShareProtocol.buildSharePayloadJson(fwBatch))
        assertEquals("forward", fwJson.getString("mode"))
        val fwFile0 = fwJson.getJSONArray("files").getJSONObject(0)
        assertEquals("f_mxk8jgln_accbc65a9b94d1a7", fwFile0.getString("file_id"))
        assertEquals("/api/v1/files/f_mxk8jgln_accbc65a9b94d1a7", fwFile0.getString("url"))
    }
}
