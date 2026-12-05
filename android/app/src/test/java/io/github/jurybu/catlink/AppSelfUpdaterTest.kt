package io.github.jurybu.catlink

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class AppSelfUpdaterTest {

    private val validShaLower = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    private val validShaUpper = "0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF"

    @Test
    fun validateUpdateRequestAcceptsValidHttpsAndSha256() {
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "https://github.com/jurybu/catlink/releases/download/v0.3.0/catlink-android-arm64-v8a-release.apk",
                validShaLower,
            ).isSuccess,
        )
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "https://example.com/releases/catlink.apk?sig=ok&v=3",
                validShaUpper,
            ).isSuccess,
        )
    }

    @Test
    fun validateUpdateRequestRejectsNonHttpsAndMissingHost() {
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "http://example.com/catlink.apk",
                validShaLower,
            ).isFailure,
        )
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "http://127.0.0.1:8080/catlink.apk",
                validShaLower,
            ).isFailure,
        )
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "file:///data/local/tmp/catlink.apk",
                validShaLower,
            ).isFailure,
        )
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "javascript:alert(1)",
                validShaLower,
            ).isFailure,
        )
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "https:///missing-host.apk",
                validShaLower,
            ).isFailure,
        )
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "https://:443/missing-host.apk",
                validShaLower,
            ).isFailure,
        )
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "https:example.com/catlink.apk",
                validShaLower,
            ).isFailure,
        )
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "https://\\example.com/catlink.apk",
                validShaLower,
            ).isFailure,
        )
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "https://user:pass@example.com/catlink.apk",
                validShaLower,
            ).isFailure,
        )
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "   ",
                validShaLower,
            ).isFailure,
        )
    }

    @Test
    fun validateUpdateRequestRejectsMissingOrMalformedSha256() {
        val url = "https://example.com/catlink.apk"
        assertTrue(AppSelfUpdater.validateUpdateRequest(url, "").isFailure)
        assertTrue(AppSelfUpdater.validateUpdateRequest(url, "   ").isFailure)
        assertTrue(AppSelfUpdater.validateUpdateRequest(url, "abcd").isFailure)
        assertTrue(AppSelfUpdater.validateUpdateRequest(url, "a".repeat(63)).isFailure)
        assertTrue(AppSelfUpdater.validateUpdateRequest(url, "a".repeat(65)).isFailure)
        assertTrue(AppSelfUpdater.validateUpdateRequest(url, "g".repeat(64)).isFailure)
        assertTrue(AppSelfUpdater.validateUpdateRequest(url, "$validShaLower\n").isFailure)
    }

    @Test
    fun validateUpdateRequestRejectsControlCharsAndNewlineInjection() {
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "https://example.com/catlink.apk\r\nX-Injected: 1",
                validShaLower,
            ).isFailure,
        )
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "https://example.com/catlink.apk\n",
                validShaLower,
            ).isFailure,
        )
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "https://example.com/catlink\u0000.apk",
                validShaLower,
            ).isFailure,
        )
        assertTrue(
            AppSelfUpdater.validateUpdateRequest(
                "https://example.com/cat link.apk",
                validShaLower,
            ).isFailure,
        )
    }

    @Test
    fun isValidApkHeaderRecognizesZipMagicAndRejectsTruncatedOrInvalid() {
        assertTrue(AppSelfUpdater.isValidApkHeader(byteArrayOf(0x50, 0x4B, 0x03, 0x04)))
        assertTrue(AppSelfUpdater.isValidApkHeader(byteArrayOf(0x50, 0x4B, 0x03, 0x04, 0x14, 0x00)))
        assertFalse(AppSelfUpdater.isValidApkHeader(byteArrayOf()))
        assertFalse(AppSelfUpdater.isValidApkHeader(byteArrayOf(0x50, 0x4B)))
        assertFalse(AppSelfUpdater.isValidApkHeader(byteArrayOf(0x50, 0x4B, 0x03)))
        assertFalse(AppSelfUpdater.isValidApkHeader(byteArrayOf(0x50, 0x4B, 0x05, 0x06)))
        assertFalse(AppSelfUpdater.isValidApkHeader("<!DOCTYPE html>".toByteArray(Charsets.UTF_8)))
    }

    @Test
    fun isValidApkFileEnforcesMagicAndMinimumSize() {
        val tempDir = Files.createTempDirectory("catlink-apk-header-test").toFile()
        try {
            val truncatedApk = File(tempDir, "truncated.apk")
            truncatedApk.writeBytes(byteArrayOf(0x50, 0x4B, 0x03, 0x04, 0x00, 0x01))
            assertFalse(AppSelfUpdater.isValidApkFile(truncatedApk))

            val validSizedApk = File(tempDir, "valid.apk")
            val payload = ByteArray(AppSelfUpdater.MIN_APK_BYTES.toInt())
            payload[0] = 0x50
            payload[1] = 0x4B
            payload[2] = 0x03
            payload[3] = 0x04
            validSizedApk.writeBytes(payload)
            assertTrue(AppSelfUpdater.isValidApkFile(validSizedApk))

            val fakeHtml = File(tempDir, "fake.apk")
            val htmlBytes = ByteArray(AppSelfUpdater.MIN_APK_BYTES.toInt()) { 'A'.code.toByte() }
            fakeHtml.writeBytes(htmlBytes)
            assertFalse(AppSelfUpdater.isValidApkFile(fakeHtml))
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun cleanupOldUpdateFilesRemovesOnlyApkAndTmpInsideUpdatesDir() {
        val tempCacheDir = Files.createTempDirectory("catlink-cleanup-test").toFile()
        try {
            assertEquals(0, AppSelfUpdater.cleanupOldUpdateFiles(tempCacheDir))

            val updatesDir = File(tempCacheDir, AppSelfUpdater.UPDATES_DIR_NAME).apply { mkdirs() }
            val oldApk = File(updatesDir, AppSelfUpdater.APK_FILE_NAME).apply { writeBytes(byteArrayOf(1, 2, 3)) }
            val oldUpperApk = File(updatesDir, "legacy-v0.2.0.APK").apply { writeBytes(byteArrayOf(4, 5, 6)) }
            val oldTmp = File(updatesDir, AppSelfUpdater.APK_TEMP_FILE_NAME).apply { writeBytes(byteArrayOf(7, 8)) }
            val unrelatedInUpdates = File(updatesDir, "keep.txt").apply { writeText("keep") }
            val outsideApk = File(tempCacheDir, "outside.apk").apply { writeBytes(byteArrayOf(9, 9)) }

            val deleted = AppSelfUpdater.cleanupOldUpdateFiles(tempCacheDir)
            assertEquals(3, deleted)
            assertFalse(oldApk.exists())
            assertFalse(oldUpperApk.exists())
            assertFalse(oldTmp.exists())
            assertTrue(unrelatedInUpdates.exists())
            assertTrue(outsideApk.exists())
        } finally {
            tempCacheDir.deleteRecursively()
        }
    }

    @Test
    fun parseHttpsUrlListDeduplicatesValidatesFiltersAndCapsAtSix() {
        val mixedJson = """
            [
              "https://mirror1.example.com/catlink.apk",
              "http://insecure.example.com/catlink.apk",
              "https://mirror1.example.com/catlink.apk",
              "https://user:pass@evil.example.com/catlink.apk",
              "https://bad.example.com/catlink.apk\nX-Inject: 1",
              "https://bad.example.com/catlink\u0000.apk",
              "file:///data/local/tmp/catlink.apk",
              "javascript:alert(1)",
              "https://\\slash.example.com/catlink.apk",
              null,
              123,
              "https://mirror2.example.com/catlink.apk",
              "https://mirror3.example.com/catlink.apk",
              "https://mirror4.example.com/catlink.apk",
              "https://mirror5.example.com/catlink.apk",
              "https://mirror6.example.com/catlink.apk",
              "https://mirror7.example.com/catlink.apk"
            ]
        """.trimIndent()

        val parsed = AppSelfUpdater.parseHttpsUrlList(mixedJson)
        assertEquals(
            listOf(
                "https://mirror1.example.com/catlink.apk",
                "https://mirror2.example.com/catlink.apk",
                "https://mirror3.example.com/catlink.apk",
                "https://mirror4.example.com/catlink.apk",
                "https://mirror5.example.com/catlink.apk",
                "https://mirror6.example.com/catlink.apk",
            ),
            parsed,
        )

        // Single bare HTTPS URL compatibility
        assertEquals(
            listOf("https://github.com/JuryBu/CatLink/releases/download/v0.3.2/catlink-web-bundle.zip"),
            AppSelfUpdater.parseHttpsUrlList(
                "https://github.com/JuryBu/CatLink/releases/download/v0.3.2/catlink-web-bundle.zip",
            ),
        )

        // Single JSON-quoted HTTPS URL compatibility
        assertEquals(
            listOf("https://example.com/bundle.zip"),
            AppSelfUpdater.parseHttpsUrlList("\"https://example.com/bundle.zip\""),
        )

        // Single invalid / newline / non-HTTPS strings rejected
        assertTrue(AppSelfUpdater.parseHttpsUrlList("").isEmpty())
        assertTrue(AppSelfUpdater.parseHttpsUrlList("   ").isEmpty())
        assertTrue(AppSelfUpdater.parseHttpsUrlList("http://example.com/bundle.zip").isEmpty())
        assertTrue(AppSelfUpdater.parseHttpsUrlList("https://user:secret@example.com/bundle.zip").isEmpty())
        assertTrue(AppSelfUpdater.parseHttpsUrlList("https://example.com/bundle.zip\n").isEmpty())
        assertTrue(AppSelfUpdater.parseHttpsUrlList("[invalid json").isEmpty())

        // fetchHttpsText returns ok=false cleanly when no valid HTTPS URL is supplied
        val emptyFetch = AppSelfUpdater.fetchHttpsText(listOf("http://example.com/a.txt", "https://user:pass@example.com/b.txt"))
        assertFalse(emptyFetch.getBoolean("ok"))
        assertTrue(emptyFetch.getString("error").isNotBlank())
    }
}
