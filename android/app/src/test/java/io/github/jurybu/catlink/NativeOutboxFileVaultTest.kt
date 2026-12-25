package io.github.jurybu.catlink

import io.github.jurybu.catlink.files.NativeOutboxFileVault
import io.github.jurybu.catlink.files.VaultQuotaExceededException
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.File
import java.io.InputStream
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class NativeOutboxFileVaultTest {

    private lateinit var tempWorkspace: File
    private lateinit var vaultRoot: File

    @Before
    fun setUp() {
        tempWorkspace = File(
            System.getProperty("java.io.tmpdir") ?: ".",
            "catlink_outbox_vault_test_${System.nanoTime()}",
        )
        tempWorkspace.mkdirs()
        vaultRoot = File(tempWorkspace, "outbox")
    }

    @After
    fun tearDown() {
        if (::tempWorkspace.isInitialized && tempWorkspace.exists()) {
            tempWorkspace.deleteRecursively()
        }
    }

    private fun sha256Hex(bytes: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
        val sb = StringBuilder(digest.size * 2)
        for (b in digest) {
            sb.append(String.format(Locale.ROOT, "%02x", b))
        }
        return sb.toString()
    }

    @Test
    fun stageStreamPersistsDataMetaSha256ColdReloadsAndReclaimsQuotaOnDelete() {
        assertEquals(4L * 1024L * 1024L * 1024L, NativeOutboxFileVault.MAX_SINGLE_FILE_BYTES)
        assertEquals(4L * 1024L * 1024L * 1024L, NativeOutboxFileVault.MAX_TOTAL_VAULT_BYTES)

        val now = 1_700_000_000_000L
        val vault = NativeOutboxFileVault(rootDir = vaultRoot, nowMsProvider = { now })

        val payload = ByteArray(150_000) { idx -> ((idx * 31 + 7) and 0xFF).toByte() }
        val meta = vault.stageStream(
            input = ByteArrayInputStream(payload),
            expectedBytes = payload.size.toLong(),
            fileName = "../../folder/report final.pdf",
            mimeType = "APPLICATION/PDF; charset=binary",
        )

        assertTrue(NativeOutboxFileVault.isValidVaultId(meta.vaultId))
        assertEquals("report final.pdf", meta.fileName)
        assertEquals("application/pdf", meta.mimeType)
        assertEquals(payload.size.toLong(), meta.sizeBytes)
        assertEquals(sha256Hex(payload), meta.sha256)
        assertEquals(now, meta.createdAtMs)
        assertEquals(payload.size.toLong(), vault.totalBytes())
        assertEquals(0L, vault.reservedBytes())
        assertEquals(setOf(meta.vaultId), vault.listIds())

        val dataFile = vault.resolveDataFile(meta.vaultId)
        assertNotNull(dataFile)
        assertArrayEquals(payload, dataFile!!.readBytes())
        assertEquals(meta, vault.getMeta(meta.vaultId))

        // No leftover .tmp files after commit.
        val leftoverTmp = vaultRoot.listFiles()?.filter { it.name.endsWith(".tmp") }.orEmpty()
        assertTrue("Expected zero leftover .tmp files, found $leftoverTmp", leftoverTmp.isEmpty())

        // Cold restart: a brand-new vault instance scanning the same directory recovers all state.
        val reloaded = NativeOutboxFileVault(rootDir = vaultRoot, nowMsProvider = { now + 5_000L })
        assertEquals(payload.size.toLong(), reloaded.totalBytes())
        assertEquals(setOf(meta.vaultId), reloaded.listIds())
        assertEquals(meta, reloaded.getMeta(meta.vaultId))
        assertArrayEquals(payload, reloaded.resolveDataFile(meta.vaultId)!!.readBytes())

        // Deleting removes both data and metadata and immediately frees quota.
        assertTrue(reloaded.delete(meta.vaultId))
        assertFalse(reloaded.delete(meta.vaultId))
        assertEquals(0L, reloaded.totalBytes())
        assertTrue(reloaded.listIds().isEmpty())
        assertNull(reloaded.getMeta(meta.vaultId))
        assertNull(reloaded.resolveDataFile(meta.vaultId))
    }

    @Test
    fun rejectsOversizedSingleFileEvenWhenExpectedBytesUnderreported() {
        val vault = NativeOutboxFileVault(
            rootDir = vaultRoot,
            maxSingleFileBytes = 1_024L,
            maxTotalVaultBytes = 4_096L,
        )

        // Declared size exceeds single-file cap immediately.
        try {
            vault.stageStream(
                input = ByteArrayInputStream(ByteArray(10)),
                expectedBytes = 1_025L,
                fileName = "big.bin",
                mimeType = "application/octet-stream",
            )
            fail("Expected VaultQuotaExceededException for declared oversized file")
        } catch (_: VaultQuotaExceededException) {
            // expected
        }
        assertEquals(0L, vault.totalBytes())
        assertEquals(0L, vault.reservedBytes())

        // Underreported expectedBytes (-1 or 16) cannot bypass single-file limit during streaming.
        try {
            vault.stageStream(
                input = ByteArrayInputStream(ByteArray(1_025) { 0x5A }),
                expectedBytes = 16L,
                fileName = "sneaky.bin",
                mimeType = "application/octet-stream",
            )
            fail("Expected VaultQuotaExceededException for underreported oversized stream")
        } catch (_: VaultQuotaExceededException) {
            // expected
        }
        assertEquals(0L, vault.totalBytes())
        assertEquals(0L, vault.reservedBytes())
        assertTrue(vault.listIds().isEmpty())
        assertTrue(vaultRoot.listFiles()?.filter { it.name.endsWith(".tmp") }.orEmpty().isEmpty())
    }

    @Test
    fun concurrentStagingEnforcesAggregateQuotaWithoutLeakingReservationsOrTmpFiles() {
        // Total cap 2048 bytes, each thread attempts to write 512 bytes -> at most 4 may succeed.
        val vault = NativeOutboxFileVault(
            rootDir = vaultRoot,
            maxSingleFileBytes = 1_024L,
            maxTotalVaultBytes = 2_048L,
        )

        val threadCount = 8
        val startGate = CountDownLatch(1)
        val readyGate = CountDownLatch(threadCount)
        val succeeded = AtomicInteger(0)
        val quotaRejected = AtomicInteger(0)
        val unexpectedErrors = AtomicInteger(0)
        val pool = Executors.newFixedThreadPool(threadCount)

        try {
            for (i in 0 until threadCount) {
                pool.execute {
                    val data = ByteArray(512) { ((i + it) and 0xFF).toByte() }
                    val chunkedStream = object : InputStream() {
                        private var offset = 0
                        override fun read(): Int {
                            if (offset >= data.size) return -1
                            return data[offset++].toInt() and 0xFF
                        }

                        override fun read(b: ByteArray, off: Int, len: Int): Int {
                            if (offset >= data.size) return -1
                            val toCopy = minOf(len, 128, data.size - offset)
                            System.arraycopy(data, offset, b, off, toCopy)
                            offset += toCopy
                            Thread.yield()
                            return toCopy
                        }
                    }

                    readyGate.countDown()
                    startGate.await(5, TimeUnit.SECONDS)
                    try {
                        vault.stageStream(
                            input = chunkedStream,
                            expectedBytes = if (i % 2 == 0) 512L else -1L,
                            fileName = "concurrent_$i.bin",
                            mimeType = "application/octet-stream",
                        )
                        succeeded.incrementAndGet()
                    } catch (_: VaultQuotaExceededException) {
                        quotaRejected.incrementAndGet()
                    } catch (_: Throwable) {
                        unexpectedErrors.incrementAndGet()
                    }
                }
            }

            assertTrue(readyGate.await(5, TimeUnit.SECONDS))
            startGate.countDown()
            pool.shutdown()
            assertTrue(pool.awaitTermination(10, TimeUnit.SECONDS))
        } finally {
            pool.shutdownNow()
        }

        assertEquals(0, unexpectedErrors.get())
        // Unknown-length (-1L) streams reserve 128B chunks incrementally and can legitimately race
        // on the final 512B slot and both roll back cleanly, so 1..4 may succeed without ever
        // exceeding the 2048B aggregate cap or leaking reservations/tmp files.
        val okCount = succeeded.get()
        assertTrue("Expected 1..4 succeeded under aggregate cap, got $okCount", okCount in 1..4)
        assertEquals(threadCount, okCount + quotaRejected.get())
        assertEquals(okCount * 512L, vault.totalBytes())
        assertTrue(vault.totalBytes() <= 2_048L)
        assertEquals(0L, vault.reservedBytes())
        assertEquals(okCount, vault.listIds().size)
        assertTrue(vaultRoot.listFiles()?.filter { it.name.endsWith(".tmp") }.orEmpty().isEmpty())
    }

    @Test
    fun adoptFileMovesOnlyInsideAllowedRootAndCopiesAllOtherSources() {
        val vault = NativeOutboxFileVault(rootDir = vaultRoot)
        val sharedInbox = File(tempWorkspace, "shared_inbox").apply { mkdirs() }
        val sharedInboxBatch = File(sharedInbox, "batch_1").apply { mkdirs() }
        val viewerCache = File(tempWorkspace, "viewer_cache").apply { mkdirs() }
        val siblingPrefixDir = File(tempWorkspace, "shared_inbox_evil").apply { mkdirs() }

        // 1. Source strictly inside allowedMoveRoot -> moved via renameTo (source no longer present).
        val sharePayload = "incoming system share payload".toByteArray(Charsets.UTF_8)
        val shareSrc = File(sharedInboxBatch, "share.txt").apply { writeBytes(sharePayload) }
        val movedMeta = vault.adoptFile(
            sourceFile = shareSrc,
            allowedMoveRoot = sharedInbox,
            fileName = "share.txt",
            mimeType = "text/plain",
        )
        assertFalse("File inside allowedMoveRoot should be moved out", shareSrc.exists())
        assertEquals(sha256Hex(sharePayload), movedMeta.sha256)
        assertArrayEquals(sharePayload, vault.resolveDataFile(movedMeta.vaultId)!!.readBytes())

        // 2. allowedMoveRoot == null -> MUST copy and preserve source file.
        val cachePayload = "viewer cached photo bytes".toByteArray(Charsets.UTF_8)
        val cacheSrc = File(viewerCache, "cached.jpg").apply { writeBytes(cachePayload) }
        val copiedNullRoot = vault.adoptFile(
            sourceFile = cacheSrc,
            allowedMoveRoot = null,
            fileName = "cached.jpg",
            mimeType = "image/jpeg",
        )
        assertTrue("Source must remain intact when allowedMoveRoot is null", cacheSrc.exists())
        assertArrayEquals(cachePayload, cacheSrc.readBytes())
        assertArrayEquals(cachePayload, vault.resolveDataFile(copiedNullRoot.vaultId)!!.readBytes())

        // 3. Source outside allowedMoveRoot (viewer download cache) -> MUST copy and never delete.
        val copiedOutside = vault.adoptFile(
            sourceFile = cacheSrc,
            allowedMoveRoot = sharedInbox,
            fileName = "cached_copy.jpg",
            mimeType = "image/jpeg",
        )
        assertTrue("Viewer cache source must never be deleted", cacheSrc.exists())
        assertArrayEquals(cachePayload, vault.resolveDataFile(copiedOutside.vaultId)!!.readBytes())

        // 4. Sibling prefix directory attack (/shared_inbox_evil vs /shared_inbox) -> MUST copy, never move.
        val siblingPayload = "sibling prefix guard".toByteArray(Charsets.UTF_8)
        val siblingSrc = File(siblingPrefixDir, "trap.bin").apply { writeBytes(siblingPayload) }
        val copiedSibling = vault.adoptFile(
            sourceFile = siblingSrc,
            allowedMoveRoot = sharedInbox,
            fileName = "trap.bin",
            mimeType = "application/octet-stream",
        )
        assertTrue("Sibling directory sharing string prefix must not allow move", siblingSrc.exists())
        assertArrayEquals(siblingPayload, vault.resolveDataFile(copiedSibling.vaultId)!!.readBytes())

        // 5. Dot-dot traversal escaping allowedMoveRoot -> MUST copy, never move.
        val escapedRef = File(sharedInbox, "../viewer_cache/cached.jpg")
        assertFalse(NativeOutboxFileVault.isStrictlyInsideRoot(escapedRef, sharedInbox))
        val copiedTraversal = vault.adoptFile(
            sourceFile = escapedRef,
            allowedMoveRoot = sharedInbox,
            fileName = "escaped.jpg",
            mimeType = "image/jpeg",
        )
        assertTrue("Traversal target outside allowedMoveRoot must remain intact", cacheSrc.exists())
        assertArrayEquals(cachePayload, vault.resolveDataFile(copiedTraversal.vaultId)!!.readBytes())
        assertEquals(0L, vault.reservedBytes())
    }

    @Test
    fun rejectsInvalidAndTraversalVaultIds() {
        val vault = NativeOutboxFileVault(rootDir = vaultRoot)
        // Plant an outside file that a naive path join could accidentally reach.
        val outsideSecret = File(tempWorkspace, "outside_secret.bin").apply {
            writeText("do-not-touch")
        }

        val badIds = listOf(
            "",
            "short77",
            "a".repeat(65),
            "../outside_secret",
            "..\\outside_secret",
            "ov_12345678/../../outside_secret",
            "ov_12345678..99",
            "ov_1234 5678",
            "ov_1234%2F5678",
        )
        for (bad in badIds) {
            assertFalse("ID '$bad' must be invalid", NativeOutboxFileVault.isValidVaultId(bad))
            assertNull(vault.getMeta(bad))
            assertNull(vault.resolveDataFile(bad))
            assertNull(vault.generateThumbnailBytes(bad))
            assertFalse(vault.delete(bad))
        }
        assertTrue("Outside file must remain untouched", outsideSecret.exists())
        assertEquals("do-not-touch", outsideSecret.readText())
    }

    @Test
    fun reconcileOrphansRespectsMinAgeAndCleanupOrphanTempFiles() {
        var now = 1_000_000L
        val vault = NativeOutboxFileVault(rootDir = vaultRoot, nowMsProvider = { now })

        val oldOrphan = vault.stageStream(
            input = ByteArrayInputStream("old-orphan".toByteArray(Charsets.UTF_8)),
            expectedBytes = 10L,
            fileName = "old.txt",
            mimeType = "text/plain",
        )

        now += 50_000L
        val activeEntry = vault.stageStream(
            input = ByteArrayInputStream("active-keep".toByteArray(Charsets.UTF_8)),
            expectedBytes = 11L,
            fileName = "active.txt",
            mimeType = "text/plain",
        )
        val freshOrphan = vault.stageStream(
            input = ByteArrayInputStream("fresh-orphan".toByteArray(Charsets.UTF_8)),
            expectedBytes = 12L,
            fileName = "fresh.txt",
            mimeType = "text/plain",
        )

        // At t=1_060_000: oldOrphan is 60s old (deleted), freshOrphan is only 10s old (protected), activeEntry kept.
        now = 1_060_000L
        val removedFirst = vault.reconcileOrphans(
            activeVaultIds = setOf(activeEntry.vaultId),
            minAgeMs = 60_000L,
        )
        assertEquals(1, removedFirst)
        assertNull(vault.resolveDataFile(oldOrphan.vaultId))
        assertNotNull(vault.resolveDataFile(freshOrphan.vaultId))
        assertNotNull(vault.resolveDataFile(activeEntry.vaultId))
        assertEquals(23L, vault.totalBytes())

        // At t=1_110_000: freshOrphan reaches 60s age and is now swept.
        now = 1_110_000L
        val removedSecond = vault.reconcileOrphans(
            activeVaultIds = setOf(activeEntry.vaultId),
            minAgeMs = 60_000L,
        )
        assertEquals(1, removedSecond)
        assertNull(vault.resolveDataFile(freshOrphan.vaultId))
        assertNotNull(vault.resolveDataFile(activeEntry.vaultId))
        assertEquals(11L, vault.totalBytes())
        assertEquals(setOf(activeEntry.vaultId), vault.listIds())

        // Orphan .tmp cleanup removes stale temp files while keeping committed vault entries intact.
        val staleBinTmp = File(vaultRoot, "ov_stale123456.bin.tmp").apply { writeText("partial") }
        val staleMetaTmp = File(vaultRoot, "ov_stale123456.meta.json.tmp").apply { writeText("{") }
        assertEquals(2, vault.cleanupOrphanTempFiles())
        assertFalse(staleBinTmp.exists())
        assertFalse(staleMetaTmp.exists())
        assertNotNull(vault.resolveDataFile(activeEntry.vaultId))
    }

    @Test
    fun generateThumbnailBytesSafelyReturnsNullInJvmAndComputesSampleSize() {
        val vault = NativeOutboxFileVault(rootDir = vaultRoot)

        val textMeta = vault.stageStream(
            input = ByteArrayInputStream("plain text document".toByteArray(Charsets.UTF_8)),
            expectedBytes = 19L,
            fileName = "note.txt",
            mimeType = "text/plain",
        )
        val svgMeta = vault.stageStream(
            input = ByteArrayInputStream("<svg/>".toByteArray(Charsets.UTF_8)),
            expectedBytes = 6L,
            fileName = "vector.svg",
            mimeType = "image/svg+xml",
        )
        val fakePngMeta = vault.stageStream(
            input = ByteArrayInputStream(byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A)),
            expectedBytes = 8L,
            fileName = "photo.png",
            mimeType = "image/png",
        )

        assertNull(vault.generateThumbnailBytes(textMeta.vaultId))
        assertNull(vault.generateThumbnailBytes(svgMeta.vaultId))
        assertNull(vault.generateThumbnailBytes(fakePngMeta.vaultId))
        assertNull(vault.generateThumbnailBytes("ov_missing_12345678"))

        assertEquals(1, NativeOutboxFileVault.computeInSampleSize(480, 360, 480))
        assertEquals(1, NativeOutboxFileVault.computeInSampleSize(900, 600, 480))
        assertEquals(2, NativeOutboxFileVault.computeInSampleSize(960, 720, 480))
        assertEquals(4, NativeOutboxFileVault.computeInSampleSize(1920, 1080, 480))
        assertEquals(8, NativeOutboxFileVault.computeInSampleSize(4000, 3000, 480))
    }
}
