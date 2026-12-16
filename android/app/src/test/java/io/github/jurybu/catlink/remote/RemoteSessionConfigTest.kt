package io.github.jurybu.catlink.remote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class RemoteSessionConfigTest {

    @Test
    fun launchSpecRoundTripsAndNormalizesIdleAndBackgroundDisconnectFields() {
        val defaultSpec = RemoteSessionConfig.SessionLaunchSpec(
            deviceId = "dev_main",
            deviceName = "开发主机",
            hostAddress = "198.51.100.10",
        )
        assertEquals(15, defaultSpec.idleAutoDisconnectMin)
        assertEquals(60, defaultSpec.bgAutoDisconnectSec)

        // Round-trip explicit allowed values including 0 (disabled)
        for (minutes in listOf(0, 5, 10, 15, 30)) {
            val spec = defaultSpec.copy(
                idleAutoDisconnectMin = minutes,
                bgAutoDisconnectSec = 90,
            )
            val parsed = RemoteSessionConfig.parseLaunchSpec(spec.toJson().toString())
            assertNotNull(parsed)
            assertEquals(minutes, parsed!!.idleAutoDisconnectMin)
            assertEquals(90, parsed.bgAutoDisconnectSec)
        }

        // Legacy JSON omitting new fields defaults cleanly to 15 min / 60 sec
        val legacyParsed = RemoteSessionConfig.parseLaunchSpec(
            """{"host_address":"198.51.100.10","device_id":"dev_main"}"""
        )
        assertNotNull(legacyParsed)
        assertEquals(15, legacyParsed!!.idleAutoDisconnectMin)
        assertEquals(60, legacyParsed.bgAutoDisconnectSec)

        // Out-of-range values clamp/normalize safely
        val clampedLow = RemoteSessionConfig.parseLaunchSpec(
            """{"host_address":"198.51.100.10","idle_auto_disconnect_min":-3,"bg_auto_disconnect_sec":5}"""
        )
        assertNotNull(clampedLow)
        assertEquals(0, clampedLow!!.idleAutoDisconnectMin)
        assertEquals(30, clampedLow.bgAutoDisconnectSec)

        val clampedHigh = RemoteSessionConfig.parseLaunchSpec(
            """{"host_address":"198.51.100.10","idle_auto_disconnect_min":99,"bg_auto_disconnect_sec":9999}"""
        )
        assertNotNull(clampedHigh)
        assertEquals(30, clampedHigh!!.idleAutoDisconnectMin)
        assertEquals(600, clampedHigh.bgAutoDisconnectSec)
    }

    @Test
    fun gesturePrefsPersistSyncAndProtectIdleAutoDisconnectMin() {
        val base = RemoteGesturePrefs.GestureSettings(
            idleAutoDisconnectMin = 15,
            updatedAtMs = 1_000L,
        )

        // Patch updating only idle_auto_disconnect_min (including 0 = disabled) succeeds
        val disabledPatch = RemoteGesturePrefs.parseGesturePrefsPatch(
            rawJson = """{"idle_auto_disconnect_min":0}""",
            base = base,
            nowMs = 2_000L,
        )
        assertNotNull(disabledPatch)
        assertEquals(0, disabledPatch!!.idleAutoDisconnectMin)
        assertEquals(2_000L, disabledPatch.updatedAtMs)
        assertEquals(0, disabledPatch.toJson().getInt("idle_auto_disconnect_min"))

        // Patch updating to 30m normalizes and persists
        val thirtyPatch = RemoteGesturePrefs.parseGesturePrefsPatch(
            rawJson = """{"idle_auto_disconnect_min":30}""",
            base = disabledPatch,
            nowMs = 3_000L,
        )
        assertNotNull(thirtyPatch)
        assertEquals(30, thirtyPatch!!.idleAutoDisconnectMin)
        assertEquals(30, thirtyPatch.toJson().getInt("idle_auto_disconnect_min"))

        // Invalid non-numeric field alone is rejected
        assertNull(
            RemoteGesturePrefs.parseGesturePrefsPatch(
                rawJson = """{"idle_auto_disconnect_min":"invalid"}""",
                base = base,
                nowMs = 4_000L,
            )
        )

        // Timestamp protection: older/un-timestamped LaunchSpec never rolls back drawer edit
        val staleSpec = """{"host_address":"198.51.100.10","idle_auto_disconnect_min":5}"""
        val kept = RemoteGesturePrefs.resolveLaunchGestureSettings(staleSpec, thirtyPatch)
        assertEquals(30, kept.idleAutoDisconnectMin)

        // Newer timestamped LaunchSpec updates idle_auto_disconnect_min cleanly
        val newerSpec = """{"host_address":"198.51.100.10","idle_auto_disconnect_min":10,"updated_at_ms":5000}"""
        val updated = RemoteGesturePrefs.resolveLaunchGestureSettings(newerSpec, thirtyPatch)
        assertEquals(10, updated.idleAutoDisconnectMin)
        assertEquals(5_000L, updated.updatedAtMs)

        // applyToSpec propagates idleAutoDisconnectMin back onto LaunchSpec
        val rawSpec = RemoteSessionConfig.SessionLaunchSpec(
            deviceId = "dev_main",
            deviceName = "开发主机",
            hostAddress = "198.51.100.10",
            idleAutoDisconnectMin = 15,
        )
        val applied = RemoteGesturePrefs.applyToSpec(rawSpec, updated)
        assertEquals(10, applied.idleAutoDisconnectMin)
    }

    @Test
    fun gesturePrefsPersistVirtualMouseSizeAndProtectFromStaleSpec() {
        val base = RemoteGesturePrefs.GestureSettings(updatedAtMs = 1_000L)
        assertEquals(RemoteSessionConfig.VirtualMouseSize.STANDARD, base.virtualMouseSize)

        val largePatch = RemoteGesturePrefs.parseGesturePrefsPatch(
            rawJson = """{"virtual_mouse_size":"large"}""",
            base = base,
            nowMs = 2_000L,
        )
        assertNotNull(largePatch)
        assertEquals(RemoteSessionConfig.VirtualMouseSize.LARGE, largePatch!!.virtualMouseSize)
        assertEquals("large", largePatch.toJson().getString("virtual_mouse_size"))

        val staleSpec = """{"host_address":"198.51.100.10","virtual_mouse_size":"standard"}"""
        val kept = RemoteGesturePrefs.resolveLaunchGestureSettings(staleSpec, largePatch)
        assertEquals(RemoteSessionConfig.VirtualMouseSize.LARGE, kept.virtualMouseSize)

        val newerSpec = """{"host_address":"198.51.100.10","virtual_mouse_size":"xlarge","updated_at_ms":5000}"""
        val updated = RemoteGesturePrefs.resolveLaunchGestureSettings(newerSpec, largePatch)
        assertEquals(RemoteSessionConfig.VirtualMouseSize.XLARGE, updated.virtualMouseSize)

        val spec = RemoteSessionConfig.SessionLaunchSpec(
            deviceId = "dev_main",
            deviceName = "开发主机",
            hostAddress = "198.51.100.10",
        )
        assertEquals(
            RemoteSessionConfig.VirtualMouseSize.XLARGE,
            RemoteGesturePrefs.applyToSpec(spec, updated).virtualMouseSize,
        )
    }
}
