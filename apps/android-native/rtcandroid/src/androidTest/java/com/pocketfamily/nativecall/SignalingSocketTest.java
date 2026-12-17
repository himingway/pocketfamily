package com.pocketfamily.nativecall;

import static org.junit.Assert.*;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public final class SignalingSocketTest {
    @Test public void buildsExactVoiceInitiateAndMediaUpdateFrames() throws Exception {
        var invite = SignalingSocket.encode(SignalingSocket.Command.INITIATE_VOICE, null, false);
        assertEquals("call:initiate", invite.getString("type"));
        assertEquals("voice", invite.getString("mode"));
        assertFalse(invite.has("callId"));

        var accept = SignalingSocket.encode(SignalingSocket.Command.ACCEPT, "fixture-call", false);
        assertEquals("call:accept", accept.getString("type"));
        assertEquals("fixture-call", accept.getString("callId"));
        assertFalse(accept.has("videoEnabled"));

        var mute = SignalingSocket.encode(SignalingSocket.Command.SET_MUTED, "fixture-call", true);
        assertEquals("call:media_state", mute.getString("type"));
        assertTrue(mute.getBoolean("audioMuted"));
        assertFalse("Microphone toggles never change either phone camera", mute.has("videoEnabled"));
    }

    @Test public void exactDialAttemptCanBeCancelledBeforeAnyCallIdExists() throws Exception {
        String id = new OutboundCallAttempt().getId();
        var invite = SignalingSocket.encode(SignalingSocket.Command.INITIATE_VOICE, null, false, id);
        assertEquals(id, invite.getString("attemptId"));
        var cancel = SignalingSocket.encode(SignalingSocket.Command.CANCEL_ATTEMPT, null, false, id);
        assertEquals("call:cancel_attempt", cancel.getString("type"));
        assertEquals(id, cancel.getString("attemptId"));
        assertFalse(cancel.has("callId"));
        assertThrows(IllegalArgumentException.class,
                () -> SignalingSocket.encode(SignalingSocket.Command.CANCEL_ATTEMPT, "other", false, id));
        assertThrows(IllegalArgumentException.class,
                () -> SignalingSocket.encode(SignalingSocket.Command.INITIATE_VOICE, null, false, "../invalid"));
    }

    @Test public void refusesStaleOrUnboundedCommandIdentifiers() {
        assertThrows(IllegalArgumentException.class,
                () -> SignalingSocket.encode(SignalingSocket.Command.HANGUP, null, false));
        assertThrows(IllegalArgumentException.class,
                () -> SignalingSocket.encode(SignalingSocket.Command.INITIATE_VOICE, "previous-call", false));
        assertThrows(IllegalArgumentException.class,
                () -> SignalingSocket.encode(SignalingSocket.Command.ACCEPT, "external/url", false));
    }

    @Test public void pendingEndRequiresSameIdAndOneAttemptPerAuthenticatedSocket() {
        var hangup = SignalingSocket.Command.HANGUP;
        var end = new PendingCallEnd("A", hangup);
        assertNull(end.takeIfDue("A", false, false, 1));
        assertNull(end.takeIfDue(null, false, true, 2));
        assertNull(end.takeIfDue("B", false, true, 2));
        assertEquals(hangup, end.takeIfDue("A", false, true, 2));
        assertNull("presence:sync + call:state must not loop", end.takeIfDue("A", false, true, 2));
        assertNull(end.takeIfDue("A", false, false, 3));
        assertEquals("Queueing is not acknowledgement", hangup, end.takeIfDue("A", false, true, 4));
        assertNull(end.takeIfDue("A", false, true, 4));
        for (var command : new SignalingSocket.Command[]{
                SignalingSocket.Command.REJECT, SignalingSocket.Command.CANCEL}) {
            var ring = new PendingCallEnd("A", command);
            assertEquals(command, ring.takeIfDue("A", true, true, 1));
            assertNull(ring.takeIfDue("A", true, true, 1));
            assertNull(ring.takeIfDue("B", false, true, 2));
            assertEquals(command, ring.takeIfDue("A", true, true, 2));
            assertEquals("Already answered: cancel/reject no longer legal", hangup,
                    ring.takeIfDue("A", false, true, 2));
            assertNull(ring.takeIfDue("A", false, true, 2));
            assertNull(ring.takeIfDue("A", true, true, 2));
        }
        assertThrows(IllegalArgumentException.class, () -> new PendingCallEnd("A", SignalingSocket.Command.ACCEPT));
    }

    @Test public void commandsAfterActorShutdownDoNotEscapeOrHang() throws Exception {
        var actor = java.util.concurrent.Executors.newSingleThreadScheduledExecutor();
        actor.shutdownNow();
        var auth = new AuthSession(token -> {
            throw new AssertionError("A stopped actor cannot refresh credentials");
        });
        var binding = auth.replace(new AuthSession.Tokens("test-device", "test-access", "test-refresh"));
        var socket = new SignalingSocket(java.net.URI.create("https://127.0.0.1"), binding, actor,
                new SignalingSocket.Listener() {
                    @Override public void state(SignalingSocket.State state) {
                        throw new AssertionError("No callback may escape a stopped actor");
                    }
                    @Override public void message(org.json.JSONObject event) {
                        throw new AssertionError("The stopped actor cannot open a socket");
                    }
                });
        socket.start();
        org.junit.Assert.assertFalse(socket.send(SignalingSocket.Command.INITIATE_VOICE, null, false)
                .toCompletableFuture().get(1, java.util.concurrent.TimeUnit.SECONDS));
        socket.close();
        socket.close();
    }
}
