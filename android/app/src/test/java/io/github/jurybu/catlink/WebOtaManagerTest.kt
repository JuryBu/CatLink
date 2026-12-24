package io.github.jurybu.catlink

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.file.Files
import java.util.Random
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class WebOtaManagerTest {

    @Test
    fun isSafeZipEntryPathAllowsNormalBundleEntriesAndBlocksTraversal() {
        assertTrue(WebOtaManager.isSafeZipEntryPath("index.html"))
        assertTrue(WebOtaManager.isSafeZipEntryPath("assets/"))
        assertTrue(WebOtaManager.isSafeZipEntryPath("assets/index-abc123.js"))
        assertTrue(WebOtaManager.isSafeZipEntryPath("assets/vendor-react-XYZ.js"))
        assertTrue(WebOtaManager.isSafeZipEntryPath("assets/sub/icon.svg"))
        assertTrue(WebOtaManager.isSafeZipEntryPath("favicon.ico"))

        assertFalse(WebOtaManager.isSafeZipEntryPath(""))
        assertFalse(WebOtaManager.isSafeZipEntryPath("   "))
        assertFalse(WebOtaManager.isSafeZipEntryPath("/"))
        assertFalse(WebOtaManager.isSafeZipEntryPath("../evil"))
        assertFalse(WebOtaManager.isSafeZipEntryPath("../evil.html"))
        assertFalse(WebOtaManager.isSafeZipEntryPath("assets/../../evil.js"))
        assertFalse(WebOtaManager.isSafeZipEntryPath("/etc/passwd"))
        assertFalse(WebOtaManager.isSafeZipEntryPath("a\\..\\..\\b"))
        assertFalse(WebOtaManager.isSafeZipEntryPath("\\windows\\system32\\cmd.exe"))
        assertFalse(WebOtaManager.isSafeZipEntryPath("C:/evil.html"))
        assertFalse(WebOtaManager.isSafeZipEntryPath("C:evil.html"))
        assertFalse(WebOtaManager.isSafeZipEntryPath("./index.html"))
        assertFalse(WebOtaManager.isSafeZipEntryPath("assets/."))
        assertFalse(WebOtaManager.isSafeZipEntryPath("assets//index-abc.js"))
        assertFalse(WebOtaManager.isSafeZipEntryPath("index.html\u0000.txt"))
        assertFalse(WebOtaManager.isSafeZipEntryPath("index.html\n"))
        assertFalse(WebOtaManager.isSafeZipEntryPath("index.html\r"))
        assertFalse(WebOtaManager.isSafeZipEntryPath("index.html\t"))
    }

    @Test
    fun isValidZipHeaderRecognizesLocalFileHeaderMagicOnly() {
        assertTrue(WebOtaManager.isValidZipHeader(byteArrayOf(0x50, 0x4B, 0x03, 0x04)))
        assertTrue(WebOtaManager.isValidZipHeader(byteArrayOf(0x50, 0x4B, 0x03, 0x04, 0x14, 0x00)))
        assertFalse(WebOtaManager.isValidZipHeader(byteArrayOf()))
        assertFalse(WebOtaManager.isValidZipHeader(byteArrayOf(0x50, 0x4B, 0x03)))
        assertFalse(WebOtaManager.isValidZipHeader(byteArrayOf(0x50, 0x4B, 0x05, 0x06)))
        assertFalse(WebOtaManager.isValidZipHeader("<!DOCTYPE html>".toByteArray(Charsets.UTF_8)))
    }

    @Test
    fun compareSemverHandlesVPrefixMultiSegmentAndPrerelease() {
        assertEquals(0, WebOtaManager.compareSemver("0.3.2", "v0.3.2"))
        assertEquals(0, WebOtaManager.compareSemver("V0.3.2", "0.3.2.0"))
        assertEquals(1, WebOtaManager.compareSemver("0.3.3", "0.3.2"))
        assertEquals(1, WebOtaManager.compareSemver("v0.3.10", "0.3.2"))
        assertEquals(1, WebOtaManager.compareSemver("0.3.2.1", "0.3.2"))
        assertEquals(-1, WebOtaManager.compareSemver("0.3.1", "0.3.2"))
        assertEquals(1, WebOtaManager.compareSemver("0.3.3", "0.3.3-rc.1"))
        assertEquals(-1, WebOtaManager.compareSemver("0.3.3-rc.2", "0.3.3-rc.10"))
    }

    @Test
    fun shouldUseOtaSlotEnforcesApkUpgradeCircuitBreakerAndVersionOrder() {
        // Normal newer OTA on matching APK versionCode
        assertTrue(
            WebOtaManager.shouldUseOtaSlot(
                otaVersion = "0.3.3",
                otaBaseVersionCode = 5,
                apkVersionName = "0.3.2",
                apkVersionCode = 5,
                bootAttempts = 0,
                healthy = false,
            ),
        )
        assertTrue(
            WebOtaManager.shouldUseOtaSlot(
                otaVersion = "v0.3.3",
                otaBaseVersionCode = 5,
                apkVersionName = "0.3.2",
                apkVersionCode = 5,
                bootAttempts = 1,
                healthy = false,
            ),
        )

        // Newer APK installed over older OTA must fall back to APK built-in assets
        assertFalse(
            WebOtaManager.shouldUseOtaSlot(
                otaVersion = "0.3.9",
                otaBaseVersionCode = 5,
                apkVersionName = "0.3.3",
                apkVersionCode = 6,
                bootAttempts = 0,
                healthy = true,
            ),
        )

        // Circuit breaker: 2 consecutive unhealthy boot attempts must fall back
        assertFalse(
            WebOtaManager.shouldUseOtaSlot(
                otaVersion = "0.3.3",
                otaBaseVersionCode = 5,
                apkVersionName = "0.3.2",
                apkVersionCode = 5,
                bootAttempts = 2,
                healthy = false,
            ),
        )

        // Healthy OTA remains active
        assertTrue(
            WebOtaManager.shouldUseOtaSlot(
                otaVersion = "0.3.3",
                otaBaseVersionCode = 5,
                apkVersionName = "0.3.2",
                apkVersionCode = 5,
                bootAttempts = 0,
                healthy = true,
            ),
        )

        // Same or lower OTA version must be rejected
        assertFalse(
            WebOtaManager.shouldUseOtaSlot(
                otaVersion = "0.3.2",
                otaBaseVersionCode = 5,
                apkVersionName = "0.3.2",
                apkVersionCode = 5,
                bootAttempts = 0,
                healthy = true,
            ),
        )
        assertFalse(
            WebOtaManager.shouldUseOtaSlot(
                otaVersion = "0.3.1",
                otaBaseVersionCode = 5,
                apkVersionName = "0.3.2",
                apkVersionCode = 5,
                bootAttempts = 0,
                healthy = true,
            ),
        )
        assertFalse(
            WebOtaManager.shouldUseOtaSlot(
                otaVersion = "   ",
                otaBaseVersionCode = 5,
                apkVersionName = "0.3.2",
                apkVersionCode = 5,
                bootAttempts = 0,
                healthy = true,
            ),
        )
    }

    @Test
    fun installBundleFromZipFileRejectsTamperedShaMissingIndexAndZipSlip() {
        val tempRoot = Files.createTempDirectory("catlink-ota-reject-test").toFile()
        val filesDir = File(tempRoot, "files").apply { mkdirs() }
        try {
            // 1. Tampered SHA-256 rejected
            val validZip = writeTempZip(
                dir = tempRoot,
                name = "valid-bundle.zip",
                entries = validBundleEntries("v0.3.3"),
            )
            val realSha = CatLinkRelayCrypto.sha256Hex(validZip.readBytes())
            val tamperedSha = (if (realSha.startsWith("0")) "1" else "0") + realSha.substring(1)
            val tamperedResult = WebOtaManager.installBundleFromZipFileInFilesDir(
                filesDir = filesDir,
                zipFile = validZip,
                expectedSha256 = tamperedSha,
                targetVersion = "0.3.3",
                apkVersionCode = 5,
            )
            assertTrue(tamperedResult.isFailure)
            assertFalse(File(File(filesDir, WebOtaManager.OTA_ROOT_DIR_NAME), WebOtaManager.ACTIVE_STATE_FILE_NAME).exists())

            // 2. Undersized zip (< 4 KiB) rejected
            val tinyZip = writeTempZip(
                dir = tempRoot,
                name = "tiny.zip",
                entries = linkedMapOf(
                    "index.html" to "<html>ok</html>".toByteArray(Charsets.UTF_8),
                    "assets/index-tiny.js" to "console.log(1);".toByteArray(Charsets.UTF_8),
                ),
                requireMinSize = false,
            )
            assertTrue(tinyZip.length() < WebOtaManager.MIN_BUNDLE_ZIP_BYTES)
            val tinySha = CatLinkRelayCrypto.sha256Hex(tinyZip.readBytes())
            assertTrue(
                WebOtaManager.installBundleFromZipFileInFilesDir(
                    filesDir = filesDir,
                    zipFile = tinyZip,
                    expectedSha256 = tinySha,
                    targetVersion = "0.3.3",
                    apkVersionCode = 5,
                ).isFailure,
            )

            // 3. Invalid ZIP magic rejected even when size >= 4 KiB
            val fakeZip = File(tempRoot, "fake.zip").apply {
                writeBytes(ByteArray(WebOtaManager.MIN_BUNDLE_ZIP_BYTES.toInt() + 128) { 'H'.code.toByte() })
            }
            val fakeSha = CatLinkRelayCrypto.sha256Hex(fakeZip.readBytes())
            assertTrue(
                WebOtaManager.installBundleFromZipFileInFilesDir(
                    filesDir = filesDir,
                    zipFile = fakeZip,
                    expectedSha256 = fakeSha,
                    targetVersion = "0.3.3",
                    apkVersionCode = 5,
                ).isFailure,
            )

            // 4. Missing index.html rejected
            val missingIndexZip = writeTempZip(
                dir = tempRoot,
                name = "missing-index.zip",
                entries = linkedMapOf(
                    "assets/index-abc123.js" to buildIncompressibleJsPayload("missing-index", 101L),
                ),
            )
            val missingIndexSha = CatLinkRelayCrypto.sha256Hex(missingIndexZip.readBytes())
            assertTrue(
                WebOtaManager.installBundleFromZipFileInFilesDir(
                    filesDir = filesDir,
                    zipFile = missingIndexZip,
                    expectedSha256 = missingIndexSha,
                    targetVersion = "0.3.3",
                    apkVersionCode = 5,
                ).isFailure,
            )

            // 5. Missing assets/index-*.js rejected
            val missingEntryJsZip = writeTempZip(
                dir = tempRoot,
                name = "missing-entry-js.zip",
                entries = linkedMapOf(
                    "index.html" to "<!doctype html><html><body>ok</body></html>".toByteArray(Charsets.UTF_8),
                    "assets/vendor-only.js" to buildIncompressibleJsPayload("vendor-only", 202L),
                ),
            )
            val missingEntryJsSha = CatLinkRelayCrypto.sha256Hex(missingEntryJsZip.readBytes())
            assertTrue(
                WebOtaManager.installBundleFromZipFileInFilesDir(
                    filesDir = filesDir,
                    zipFile = missingEntryJsZip,
                    expectedSha256 = missingEntryJsSha,
                    targetVersion = "0.3.3",
                    apkVersionCode = 5,
                ).isFailure,
            )

            // 6. Zip-Slip entry rejected and never writes outside slot
            val zipSlipEntries = validBundleEntries("slip").apply {
                put("../escaped-evil.txt", "pwned".toByteArray(Charsets.UTF_8))
            }
            val zipSlipFile = writeTempZip(
                dir = tempRoot,
                name = "zip-slip.zip",
                entries = zipSlipEntries,
            )
            val zipSlipSha = CatLinkRelayCrypto.sha256Hex(zipSlipFile.readBytes())
            val slipResult = WebOtaManager.installBundleFromZipFileInFilesDir(
                filesDir = filesDir,
                zipFile = zipSlipFile,
                expectedSha256 = zipSlipSha,
                targetVersion = "0.3.3",
                apkVersionCode = 5,
            )
            assertTrue(slipResult.isFailure)
            assertFalse(File(File(filesDir, WebOtaManager.OTA_ROOT_DIR_NAME), "escaped-evil.txt").exists())
            assertFalse(File(filesDir, "escaped-evil.txt").exists())
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun installBundleSwitchesSlotsAtomicallyTracksHealthAndTripsCircuitBreaker() {
        val tempRoot = Files.createTempDirectory("catlink-ota-lifecycle-test").toFile()
        val filesDir = File(tempRoot, "files").apply { mkdirs() }
        try {
            // Initially inactive
            val initialStatus = WebOtaManager.getStatusJsonInFilesDir(filesDir)
            assertFalse(initialStatus.getBoolean("active"))
            assertEquals("", initialStatus.getString("version"))
            assertEquals("", initialStatus.getString("slot"))

            // Install v0.3.3 -> slot_a
            val zip1 = writeTempZip(
                dir = tempRoot,
                name = "bundle-0.3.3.zip",
                entries = validBundleEntries("0.3.3", seed = 11L),
            )
            val sha1 = CatLinkRelayCrypto.sha256Hex(zip1.readBytes())
            val res1 = WebOtaManager.installBundleFromZipFileInFilesDir(
                filesDir = filesDir,
                zipFile = zip1,
                expectedSha256 = sha1,
                targetVersion = "v0.3.3",
                apkVersionCode = 5,
            )
            assertTrue(res1.isSuccess)
            val ota1 = res1.getOrThrow()
            assertEquals(WebOtaManager.SLOT_A, ota1.slot)
            assertEquals("0.3.3", ota1.version)
            assertTrue(File(ota1.dir, "index.html").isFile)
            assertTrue(File(ota1.dir, "assets/index-bundle.js").isFile)

            val stateFile = File(File(filesDir, WebOtaManager.OTA_ROOT_DIR_NAME), WebOtaManager.ACTIVE_STATE_FILE_NAME)
            assertTrue(stateFile.isFile)
            val stateObj1 = JSONObject(stateFile.readText(Charsets.UTF_8))
            assertEquals(WebOtaManager.SLOT_A, stateObj1.getString("slot"))
            assertEquals("0.3.3", stateObj1.getString("version"))
            assertEquals(5, stateObj1.getInt("base_version_code"))
            assertEquals(sha1, stateObj1.getString("sha256"))
            assertEquals(0, stateObj1.getInt("boot_attempts"))
            assertFalse(stateObj1.getBoolean("healthy"))

            // First boot resolves slot_a and increments boot_attempts to 1
            val boot1 = WebOtaManager.resolveActiveWebDirInFilesDir(filesDir, "0.3.2", 5)
            assertNotNull(boot1)
            assertEquals(WebOtaManager.SLOT_A, boot1!!.slot)
            assertEquals("0.3.3", boot1.version)
            assertEquals(1, JSONObject(stateFile.readText(Charsets.UTF_8)).getInt("boot_attempts"))

            // Mark healthy resets boot_attempts to 0 and locks healthy=true
            assertTrue(WebOtaManager.markBootHealthyInFilesDir(filesDir))
            val healthyState = JSONObject(stateFile.readText(Charsets.UTF_8))
            assertTrue(healthyState.getBoolean("healthy"))
            assertEquals(0, healthyState.getInt("boot_attempts"))

            val activeStatus1 = WebOtaManager.getStatusJsonInFilesDir(filesDir)
            assertTrue(activeStatus1.getBoolean("active"))
            assertEquals("0.3.3", activeStatus1.getString("version"))
            assertEquals(WebOtaManager.SLOT_A, activeStatus1.getString("slot"))

            // Second OTA v0.3.4 switches atomically from slot_a -> slot_b
            val zip2 = writeTempZip(
                dir = tempRoot,
                name = "bundle-0.3.4.zip",
                entries = validBundleEntries("0.3.4", seed = 22L),
            )
            val sha2 = CatLinkRelayCrypto.sha256Hex(zip2.readBytes())
            val res2 = WebOtaManager.installBundleFromZipFileInFilesDir(
                filesDir = filesDir,
                zipFile = zip2,
                expectedSha256 = sha2,
                targetVersion = "0.3.4",
                apkVersionCode = 5,
            )
            assertTrue(res2.isSuccess)
            val ota2 = res2.getOrThrow()
            assertEquals(WebOtaManager.SLOT_B, ota2.slot)
            assertEquals("0.3.4", ota2.version)

            val stateObj2 = JSONObject(stateFile.readText(Charsets.UTF_8))
            assertEquals(WebOtaManager.SLOT_B, stateObj2.getString("slot"))
            assertEquals("0.3.4", stateObj2.getString("version"))
            assertEquals(0, stateObj2.getInt("boot_attempts"))
            assertFalse(stateObj2.getBoolean("healthy"))

            // Simulate two consecutive unhealthy boots without markBootHealthy -> 3rd boot trips circuit breaker
            assertNotNull(WebOtaManager.resolveActiveWebDirInFilesDir(filesDir, "0.3.2", 5))
            assertEquals(1, JSONObject(stateFile.readText(Charsets.UTF_8)).getInt("boot_attempts"))

            assertNotNull(WebOtaManager.resolveActiveWebDirInFilesDir(filesDir, "0.3.2", 5))
            assertEquals(2, JSONObject(stateFile.readText(Charsets.UTF_8)).getInt("boot_attempts"))

            // 3rd boot must fail back to APK built-in assets and auto-clean OTA state
            assertNull(WebOtaManager.resolveActiveWebDirInFilesDir(filesDir, "0.3.2", 5))
            assertFalse(stateFile.exists())
            assertFalse(WebOtaManager.getStatusJsonInFilesDir(filesDir).getBoolean("active"))

            // Re-install v0.3.5 on apkVersionCode=5, then simulate APK upgrade to versionCode=6 -> auto-cleanup
            val zip3 = writeTempZip(
                dir = tempRoot,
                name = "bundle-0.3.5.zip",
                entries = validBundleEntries("0.3.5", seed = 33L),
            )
            val sha3 = CatLinkRelayCrypto.sha256Hex(zip3.readBytes())
            assertTrue(
                WebOtaManager.installBundleFromZipFileInFilesDir(
                    filesDir = filesDir,
                    zipFile = zip3,
                    expectedSha256 = sha3,
                    targetVersion = "0.3.5",
                    apkVersionCode = 5,
                ).isSuccess,
            )
            assertTrue(WebOtaManager.markBootHealthyInFilesDir(filesDir))
            // Pure read-only peek returns slot only when healthy and required file exists, without mutating state
            val peekMissingMd = WebOtaManager.peekHealthyActiveWebDirInFilesDir(
                filesDir = filesDir,
                apkVersionName = "0.3.2",
                apkVersionCode = 5,
                requiredFileName = "markdown-reader.html",
            )
            assertNull(peekMissingMd)
            assertTrue(stateFile.exists())
            val peekIndex = WebOtaManager.peekHealthyActiveWebDirInFilesDir(
                filesDir = filesDir,
                apkVersionName = "0.3.2",
                apkVersionCode = 5,
                requiredFileName = "index.html",
            )
            assertNotNull(peekIndex)
            assertNull(WebOtaManager.resolveActiveWebDirInFilesDir(filesDir, "0.3.3", 6))
            assertFalse(stateFile.exists())
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    private fun validBundleEntries(tag: String, seed: Long = 42L): LinkedHashMap<String, ByteArray> {
        val map = LinkedHashMap<String, ByteArray>()
        map["index.html"] = (
            "<!doctype html><html><head><title>CatLink $tag</title></head>" +
                "<body><div id=\"root\"></div><script type=\"module\" src=\"./assets/index-bundle.js\"></script></body></html>"
            ).toByteArray(Charsets.UTF_8)
        map["assets/index-bundle.js"] = buildIncompressibleJsPayload(tag, seed)
        map["assets/index-bundle.css"] = "body{background:#16181d;color:#fff;}".toByteArray(Charsets.UTF_8)
        return map
    }

    private fun buildIncompressibleJsPayload(tag: String, seed: Long): ByteArray {
        val alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
        val rng = Random(seed)
        val sb = StringBuilder(7000)
        sb.append("/* bundle:").append(tag).append(" */\nexport const payload = \"")
        for (i in 0 until 6400) {
            sb.append(alphabet[rng.nextInt(alphabet.length)])
        }
        sb.append("\";\n")
        return sb.toString().toByteArray(Charsets.UTF_8)
    }

    private fun writeTempZip(
        dir: File,
        name: String,
        entries: Map<String, ByteArray>,
        requireMinSize: Boolean = true,
    ): File {
        val baos = ByteArrayOutputStream()
        ZipOutputStream(baos).use { zos ->
            for ((entryName, content) in entries) {
                zos.putNextEntry(ZipEntry(entryName))
                zos.write(content)
                zos.closeEntry()
            }
        }
        val bytes = baos.toByteArray()
        val outFile = File(dir, name)
        outFile.writeBytes(bytes)
        if (requireMinSize) {
            assertTrue(
                "Test zip ${outFile.name} (${outFile.length()}B) must be >= ${WebOtaManager.MIN_BUNDLE_ZIP_BYTES}B",
                outFile.length() >= WebOtaManager.MIN_BUNDLE_ZIP_BYTES,
            )
        }
        return outFile
    }
}
