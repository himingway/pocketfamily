package com.pocketfamily.nativeapp;

import static com.pocketfamily.nativecall.CallMediaController.Leg.*;
import static com.pocketfamily.nativecall.CallMediaController.State.*;
import static org.junit.Assert.*;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import com.pocketfamily.nativecall.CallMediaController;
import com.pocketfamily.nativecall.VoiceCallSession.Screen;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public final class VoiceFailureControlsTest {
    @Test public void receiveExhaustionLeavesTheOriginalMicrophoneControllable() {
        var opens = new AtomicInteger();
        var muted = new AtomicBoolean();
        var stopped = new AtomicBoolean();
        var media = new CallMediaController((id, leg, initialMute) -> {
            if (leg == WHIP_SEND) {
                opens.incrementAndGet();
                muted.set(initialMute);
            }
            var ready = new CompletableFuture<Void>();
            if (leg == WHIP_SEND) ready.complete(null);
            else ready.completeExceptionally(new java.io.IOException("Receive unavailable"));
            return new CallMediaController.Opening(new CallMediaController.Session() {
                @Override public void setMuted(boolean value) {
                    assertEquals(WHIP_SEND, leg);
                    muted.set(value);
                }
                @Override public void close() { if (leg == WHIP_SEND) stopped.set(true); }
            }, ready);
        });
        media.start("home");
        for (int n = 0; n < 3; n++) {
            assertEquals(Screen.CONNECTING, Screen.forMedia(media.state(WHIP_SEND), media.state(WHEP_PEER), 0, n));
            media.retry("home", WHEP_PEER);
        }
        var state = Screen.forMedia(media.state(WHIP_SEND), media.state(WHEP_PEER), 0, 3);
        assertEquals(Screen.RECEIVE_FAILED, state);
        assertTrue(state.canMute());
        assertFalse(state.hasVoiceOutput());
        assertFalse(stopped.get());
        assertTrue(VoiceCallUiKt.voiceFailureText(state, media.isMuted()).contains("可能仍能听见你"));
        media.setMuted("home", true);
        assertTrue(muted.get());
        assertTrue(VoiceCallUiKt.voiceFailureText(state, media.isMuted()).contains("已静音"));
        media.setMuted("home", false);
        assertFalse(muted.get());
        assertEquals(1, opens.get());
        assertFalse(stopped.get());
        media.hangup("home");
        assertTrue(stopped.get());
    }

    @Test public void cachedOfflineRingCanOnlyBeDeclined() {
        var offline = Screen.INCOMING_OFFLINE;
        assertTrue(offline.canEnd());
        assertFalse(offline.canConsent());
        assertFalse(offline.isIncoming()); // Do not ring on stale signaling.
        assertFalse(offline.canMute());
        assertFalse(offline.hasVoiceOutput());
    }

    @Test public void directionalFailuresAreDistinctFromConnectedOrEnded() {
        var send = Screen.forMedia(FAILED, LIVE, 3, 0);
        assertEquals(Screen.SEND_FAILED, send);
        assertTrue(send.hasVoiceOutput());
        assertTrue(VoiceCallUiKt.voiceFailureText(send, false).contains("发送失败"));
        var both = Screen.forMedia(FAILED, FAILED, 3, 3);
        assertEquals(Screen.MEDIA_FAILED, both);
        assertTrue(both.canMute());
        assertFalse(both.hasVoiceOutput());
        assertNotNull(VoiceCallUiKt.voiceFailureText(both, false));
        assertEquals(Screen.IN_CALL, Screen.forMedia(LIVE, LIVE, 3, 3));
        assertNull(VoiceCallUiKt.voiceFailureText(Screen.IN_CALL, false));
        assertFalse(Screen.IDLE.canMute());
        assertFalse(Screen.ENDING.canMute());
    }
}
