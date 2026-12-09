package io.github.jurybu.catlink.remote

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RemoteClipboardBridgeTest {

    @Test
    fun parseInputFocusTrustsAuthoritativeHostEditableAndBlocksStaleOutsideFocus() {
        // Case 1: Antigravity/Electron contenteditable click on inner text node
        // (editable=true, pointer_in_focus_rect=true, point_editable=false) -> true
        val contentEditableHit = RemoteClipboardBridge.parseInputFocusResponse(
            """{"ok":true,"data":{"editable":true,"pointer_in_focus_rect":true,"point_editable":false,"cursor_kind":"ibeam"}}"""
        )
        assertEquals(true, contentEditableHit.editable)
        assertEquals(true, contentEditableHit.pointerInFocusRect)
        assertEquals(false, contentEditableHit.pointEditable)
        assertEquals("ibeam", contentEditableHit.cursorKind)

        // Case 2: Monaco/xterm 1x1 hidden proxy textarea where focus rect hit cannot be determined
        // (editable=true, pointer_in_focus_rect=null, point_editable=false) -> true
        val monacoProxy = RemoteClipboardBridge.parseInputFocusResponse(
            """{"ok":true,"data":{"editable":true,"pointer_in_focus_rect":null,"point_editable":false,"cursor_kind":"ibeam"}}"""
        )
        assertEquals(true, monacoProxy.editable)
        assertNull(monacoProxy.pointerInFocusRect)
        assertEquals(false, monacoProxy.pointEditable)

        // Case 3: Fast switch to another editable input before Windows UIA focus updates
        // (editable=true, pointer_in_focus_rect=false, point_editable=true) -> true
        val fastSwitchInput = RemoteClipboardBridge.parseInputFocusResponse(
            """{"ok":true,"data":{"editable":true,"pointer_in_focus_rect":false,"point_editable":true,"cursor_kind":"ibeam"}}"""
        )
        assertEquals(true, fastSwitchInput.editable)
        assertEquals(false, fastSwitchInput.pointerInFocusRect)
        assertEquals(true, fastSwitchInput.pointEditable)

        // Case 4: Clicked non-editable article body while focus lingered in bottom composer
        // (editable=true, pointer_in_focus_rect=false, point_editable=false) -> false
        val bodyClickStaleComposer = RemoteClipboardBridge.parseInputFocusResponse(
            """{"ok":true,"data":{"editable":true,"pointer_in_focus_rect":false,"point_editable":false,"cursor_kind":"arrow"}}"""
        )
        assertEquals(false, bodyClickStaleComposer.editable)
        assertEquals(false, bodyClickStaleComposer.pointerInFocusRect)
        assertEquals(false, bodyClickStaleComposer.pointEditable)
        assertEquals("arrow", bodyClickStaleComposer.cursorKind)

        // Case 5: Host already converged editable=false -> always false even if cursor/point hints look editable
        val hostExplicitFalse = RemoteClipboardBridge.parseInputFocusResponse(
            """{"ok":true,"data":{"editable":false,"pointer_in_focus_rect":true,"point_editable":true,"cursor_kind":"ibeam"}}"""
        )
        assertEquals(false, hostExplicitFalse.editable)
        assertEquals(true, hostExplicitFalse.pointerInFocusRect)
        assertEquals(true, hostExplicitFalse.pointEditable)

        // Case 6: pointer_in_focus_rect=false with omitted point_editable also blocks
        val outsideFocusNoPoint = RemoteClipboardBridge.parseInputFocusResponse(
            """{"ok":true,"data":{"editable":true,"pointer_in_focus_rect":false,"cursor_kind":"arrow"}}"""
        )
        assertEquals(false, outsideFocusNoPoint.editable)
        assertEquals(false, outsideFocusNoPoint.pointerInFocusRect)

        // Case 7: Compatible alias cursor_inside_focus=false and string/numeric false encodings
        val aliasOutside = RemoteClipboardBridge.parseInputFocusResponse(
            """{"ok":true,"data":{"editable":true,"cursor_inside_focus":false,"cursor_kind":"ibeam"}}"""
        )
        assertEquals(false, aliasOutside.editable)
        assertEquals(false, aliasOutside.pointerInFocusRect)

        val stringOutside = RemoteClipboardBridge.parseInputFocusResponse(
            """{"editable":true,"pointer_in_focus_rect":"false","point_editable":"false"}"""
        )
        assertEquals(false, stringOutside.editable)
        assertEquals(false, stringOutside.pointerInFocusRect)
        assertEquals(false, stringOutside.pointEditable)

        val numericZero = RemoteClipboardBridge.parseInputFocusResponse(
            """{"cursor_kind":"ibeam","pointer_in_focus_rect":0}"""
        )
        assertEquals(false, numericZero.editable)
        assertEquals(false, numericZero.pointerInFocusRect)

        // Case 8: Genuine click inside an editable input succeeds
        val genuineInput = RemoteClipboardBridge.parseInputFocusResponse(
            """{"ok":true,"data":{"editable":true,"pointer_in_focus_rect":true,"point_editable":true,"cursor_kind":"ibeam"}}"""
        )
        assertEquals(true, genuineInput.editable)
        assertEquals(true, genuineInput.pointerInFocusRect)
        assertEquals(true, genuineInput.pointEditable)
        assertEquals("ibeam", genuineInput.cursorKind)
    }

    @Test
    fun parseInputFocusRemainsBackwardsCompatibleWithLegacyHosts() {
        val legacyEditable = RemoteClipboardBridge.parseInputFocusResponse(
            """{"ok":true,"data":{"editable":true,"cursor_kind":"ibeam"}}"""
        )
        assertEquals(true, legacyEditable.editable)
        assertNull(legacyEditable.pointerInFocusRect)
        assertNull(legacyEditable.pointEditable)

        val legacyNotEditable = RemoteClipboardBridge.parseInputFocusResponse(
            """{"ok":true,"data":{"editable":false,"cursor_kind":"arrow"}}"""
        )
        assertEquals(false, legacyNotEditable.editable)
        assertNull(legacyNotEditable.pointerInFocusRect)
        assertNull(legacyNotEditable.pointEditable)

        val legacyIbeamOnly = RemoteClipboardBridge.parseInputFocusResponse(
            """{"cursor_kind":"ibeam"}"""
        )
        assertEquals(true, legacyIbeamOnly.editable)

        val unsupported = RemoteClipboardBridge.parseInputFocusResponse(
            """{"ok":true,"data":{"supported":false}}"""
        )
        assertNull(unsupported.editable)
        assertNull(unsupported.cursorKind)

        val errorEnvelope = RemoteClipboardBridge.parseInputFocusResponse(
            """{"ok":false,"error":"unsupported_action"}"""
        )
        assertNull(errorEnvelope.editable)
    }

    @Test
    fun buildsInputFocusAndHeartbeatPayloadsWithStrictHostValidation() {
        assertFalse(RemoteClipboardBridge.isValidTargetHostId(""))
        assertFalse(RemoteClipboardBridge.isValidTargetHostId("dev_local"))
        assertNull(RemoteClipboardBridge.buildInputFocusQueryPayload(""))
        assertNull(RemoteClipboardBridge.buildInputFocusQueryPayload("dev_local"))
        assertNull(RemoteClipboardBridge.buildRemoteHeartbeatPayload("", "sid_1"))
        assertNull(RemoteClipboardBridge.buildRemoteHeartbeatPayload("DEV_LOCAL", "sid_1"))

        val focusRaw = RemoteClipboardBridge.buildInputFocusQueryPayload("host_pc_01")
        assertNotNull(focusRaw)
        val focusObj = JSONObject(focusRaw!!)
        assertEquals("host_pc_01", focusObj.getString("host_id"))
        assertEquals("query_input_focus", focusObj.getString("action"))
        assertTrue(focusObj.getBoolean("require_pointer_hit"))
        assertFalse(focusObj.has("session_id"))

        val focusWithSidRaw = RemoteClipboardBridge.buildInputFocusQueryPayload("host_pc_01", "sess_focus_42")
        assertNotNull(focusWithSidRaw)
        val focusWithSidObj = JSONObject(focusWithSidRaw!!)
        assertEquals("host_pc_01", focusWithSidObj.getString("host_id"))
        assertEquals("sess_focus_42", focusWithSidObj.getString("session_id"))
        assertTrue(focusWithSidObj.getBoolean("require_pointer_hit"))

        val hbRaw = RemoteClipboardBridge.buildRemoteHeartbeatPayload("host_pc_01", "sess_987")
        assertNotNull(hbRaw)
        val hbObj = JSONObject(hbRaw!!)
        assertEquals("host_pc_01", hbObj.getString("host_id"))
        assertEquals("sess_987", hbObj.getString("session_id"))
        assertEquals("heartbeat", hbObj.getString("action"))

        // Non-immediate disconnect grace shortened from 120s to 45s
        assertEquals(45, RemoteClipboardBridge.NON_IMMEDIATE_IDLE_SHUTDOWN_SEC)
    }

    @Test
    fun stopSessionTargetsPreserveExactSessionIdsEvenWhenImmediate() {
        // Immediate teardown with tracked session IDs must send exact session_ids (never wildcard null)
        val immediateTargets = RemoteClipboardBridge.resolveStopSessionTargets(
            primarySessionId = "sess_active",
            extraSessionIds = listOf("sess_old_lan", "sess_active", " "),
            immediate = true,
        )
        assertEquals(listOf("sess_active", "sess_old_lan"), immediateTargets)

        val immediatePayload = JSONObject(
            RemoteClipboardBridge.buildStopSessionPayload(sessionId = "sess_active", immediate = true)
        )
        assertTrue(immediatePayload.getBoolean("immediate"))
        assertEquals(0, immediatePayload.getInt("idle_shutdown_sec"))
        assertEquals("sess_active", immediatePayload.getString("session_id"))

        // Only when no session IDs exist does immediate=true fall back to wildcard null
        val wildcardTargets = RemoteClipboardBridge.resolveStopSessionTargets(
            primarySessionId = "",
            extraSessionIds = emptyList(),
            immediate = true,
        )
        assertEquals(listOf<String?>(null), wildcardTargets)

        val wildcardPayload = JSONObject(
            RemoteClipboardBridge.buildStopSessionPayload(sessionId = null, immediate = true)
        )
        assertTrue(wildcardPayload.getBoolean("immediate"))
        assertEquals(0, wildcardPayload.getInt("idle_shutdown_sec"))
        assertFalse(wildcardPayload.has("session_id"))

        // Non-immediate with empty IDs emits nothing
        val emptyGracefulTargets = RemoteClipboardBridge.resolveStopSessionTargets(
            primarySessionId = "",
            extraSessionIds = emptyList(),
            immediate = false,
        )
        assertTrue(emptyGracefulTargets.isEmpty())
    }

    @Test
    fun resolveInputFocusProbeDelayDebouncesDoubleTapsWithoutSlowingSingleTap() {
        assertEquals(
            RemoteClipboardBridge.INPUT_FOCUS_PROBE_SINGLE_TAP_DEBOUNCE_MS,
            RemoteClipboardBridge.resolveInputFocusProbeDelayMs(0),
        )
        assertEquals(130L, RemoteClipboardBridge.resolveInputFocusProbeDelayMs(1))
        assertEquals(
            RemoteClipboardBridge.INPUT_FOCUS_PROBE_DOUBLE_TAP_DEBOUNCE_MS,
            RemoteClipboardBridge.resolveInputFocusProbeDelayMs(2),
        )
        assertEquals(260L, RemoteClipboardBridge.resolveInputFocusProbeDelayMs(3))
    }
}
