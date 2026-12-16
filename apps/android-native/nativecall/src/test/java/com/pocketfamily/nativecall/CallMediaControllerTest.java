package com.pocketfamily.nativecall;

import java.util.ArrayList;
import java.util.EnumMap;
import java.util.List;
import java.util.concurrent.CompletableFuture;

import static com.pocketfamily.nativecall.CallMediaController.Leg.*;
import static com.pocketfamily.nativecall.CallMediaController.State.*;

public final class CallMediaControllerTest {
    @org.junit.Test public void lifecycleChecks() { main(new String[0]); }
    private static final class LegSession implements CallMediaController.Session {
        final CompletableFuture<Void> ready = new CompletableFuture<>();
        boolean muted;
        boolean failMute;
        long rx;
        CompletableFuture<Long> delayedStats;
        @Override public CompletableFuture<Long> receivedAudioBytes() {
            return delayedStats == null ? CompletableFuture.completedFuture(rx) : delayedStats;
        }
        CallMediaController.Health health = CallMediaController.Health.CONNECTED;
        @Override public CallMediaController.Health health() { return health; }
        int closes;
        @Override public void setMuted(boolean value) {
            if (failMute) throw new IllegalStateException();
            muted = value;
        }
        @Override public void close() { closes++; }
    }

    @org.junit.Test public void initialPeer404UsesBoundedReceiveOnlyReadinessRetries() {
        var receivers = new ArrayList<LegSession>();
        var senders = new ArrayList<LegSession>();
        var result = new int[]{404};
        var call = new CallMediaController((id, leg, muted) -> {
            var session = new LegSession();
            (leg == WHEP_PEER ? receivers : senders).add(session);
            session.muted = muted;
            if (leg == WHIP_SEND || result[0] == 0) session.ready.complete(null);
            else session.ready.completeExceptionally(new java.util.concurrent.CompletionException(
                    new RtcHttpTransport.Failure(result[0])));
            return new CallMediaController.Opening(session, session.ready);
        });
        call.start("first", true);
        check(call.state(WHEP_PEER) == FAILED && call.state(WHIP_SEND) == LIVE);
        check(call.retryInitialPeerNotFound("first", 100, 1300));
        check(call.retryInitialPeerNotFound("first", 100, 2500) && receivers.size() == 2);
        check(!call.retryInitialPeerNotFound("other", 100, 3700));
        result[0] = 0;
        check(call.retryInitialPeerNotFound("first", 100, 3700));
        check(receivers.size() == 3 && call.state(WHEP_PEER) == LIVE);
        check(senders.size() == 1 && senders.get(0).muted && senders.get(0).closes == 0);
        call.reportLost("first", WHEP_PEER, receivers.get(2));
        result[0] = 404;
        call.retry("first", WHEP_PEER);
        check(!call.retryInitialPeerNotFound("first", 100, 4900));
        call.hangup("first");
        check(!call.retryInitialPeerNotFound("first", 100, 6100));
        call.start("second", false);
        check(!call.retryInitialPeerNotFound("second", 100, 15100));
        call.hangup("second");
        result[0] = 403;
        call.start("third", false);
        check(!call.retryInitialPeerNotFound("third", 100, 1300));
        call.hangup("third");
    }

    @org.junit.Test public void handoffGraceAndFailureArePerLegAndPreserveMute() {
        var current = new EnumMap<CallMediaController.Leg, LegSession>(CallMediaController.Leg.class);
        var call = new CallMediaController((id, leg, muted) -> {
            var session = new LegSession();
            session.muted = muted;
            current.put(leg, session);
            session.ready.complete(null);
            return new CallMediaController.Opening(session, session.ready);
        });
        call.start("accepted", true);
        var send = current.get(WHIP_SEND);
        var receive = current.get(WHEP_PEER);
        check(send.muted);
        receive.health = CallMediaController.Health.DISCONNECTED;
        call.checkHealth("accepted", WHEP_PEER, 100);
        call.checkHealth("accepted", WHEP_PEER, 4499);
        check(receive.closes == 0 && send.closes == 0);
        receive.health = CallMediaController.Health.CONNECTED;
        call.checkHealth("accepted", WHEP_PEER, 4499);
        receive.health = CallMediaController.Health.DISCONNECTED;
        call.checkHealth("accepted", WHEP_PEER, 5000);
        call.checkHealth("accepted", WHEP_PEER, 9499);
        check(receive.closes == 0);
        call.checkHealth("accepted", WHEP_PEER, 9500);
        check(receive.closes == 1 && send.closes == 0 && call.state(WHEP_PEER) == FAILED);
        call.retry("accepted", WHEP_PEER);
        check(call.state(WHEP_PEER) == LIVE && current.get(WHEP_PEER) != receive);

        send.health = CallMediaController.Health.FAILED;
        call.checkHealth("old-call", WHIP_SEND, 10000);
        check(send.closes == 0);
        call.checkHealth("accepted", WHIP_SEND, 10000);
        check(send.closes == 1 && call.state(WHIP_SEND) == FAILED);
        call.retry("accepted", WHIP_SEND);
        check(current.get(WHIP_SEND) != send && current.get(WHIP_SEND).muted && call.isMuted());
        call.reportLost("accepted", WHIP_SEND, send);
        check(call.state(WHIP_SEND) == LIVE);
        call.hangup("accepted");
    }

    @org.junit.Test public void onlyProvenStalledReceiverIsRebuiltAfterHandoff() {
        var current = new EnumMap<CallMediaController.Leg, LegSession>(CallMediaController.Leg.class);
        var call = new CallMediaController((id, leg, muted) -> {
            var session = new LegSession();
            session.muted = muted;
            current.put(leg, session);
            session.ready.complete(null);
            return new CallMediaController.Opening(session, session.ready);
        });
        call.start("active", true);
        var send = current.get(WHIP_SEND);
        var receiver = current.get(WHEP_PEER);
        call.watchReceiveAfterHandoff("active", 10);
        call.checkReceiveAfterHandoff("active", 10, Runnable::run); // Missing RTP stats are not a stall.
        call.checkReceiveAfterHandoff("active", 8000, Runnable::run);
        check(receiver.closes == 0);
        receiver.rx = 100;
        call.checkReceiveAfterHandoff("active", 8100, Runnable::run);
        receiver.rx = 101;
        call.checkReceiveAfterHandoff("active", 9300, Runnable::run); // Healthy route changed without a rebuild.
        call.checkReceiveAfterHandoff("active", 17000, Runnable::run);
        check(receiver.closes == 0);

        call.watchReceiveAfterHandoff("active", 18000);
        call.checkReceiveAfterHandoff("active", 18000, Runnable::run);
        call.checkReceiveAfterHandoff("active", 20000, Runnable::run);
        call.checkReceiveAfterHandoff("active", 24499, Runnable::run);
        check(receiver.closes == 0);
        call.checkReceiveAfterHandoff("active", 24500, Runnable::run);
        check(receiver.closes == 1 && send.closes == 0 && send.muted);
        call.retry("active", WHEP_PEER);
        var replacement = current.get(WHEP_PEER);
        check(replacement != receiver && call.state(WHEP_PEER) == LIVE);
        replacement.delayedStats = new CompletableFuture<>();
        call.watchReceiveAfterHandoff("active", 25000);
        call.checkReceiveAfterHandoff("active", 25000, Runnable::run);
        call.hangup("active");
        call.start("new");
        replacement.delayedStats.complete(19L);
        check(call.state(WHEP_PEER) == LIVE && current.get(WHEP_PEER).closes == 0);
    }

    public static void main(String[] args) {
        var latest = new EnumMap<CallMediaController.Leg, LegSession>(CallMediaController.Leg.class);
        var opens = new ArrayList<CallMediaController.Leg>();
        var call = new CallMediaController((id, leg, muted) -> {
            opens.add(leg);
            var next = new LegSession();
            next.muted = muted;
            latest.put(leg, next);
            return new CallMediaController.Opening(next, next.ready);
        });
        call.start("a");
        call.start("a");
        check(opens.equals(List.of(WHEP_PEER, WHIP_SEND)));
        var peer = latest.get(WHEP_PEER);
        var mic = latest.get(WHIP_SEND);
        peer.ready.complete(null);
        check(call.state(WHEP_PEER) == LIVE && call.state(WHIP_SEND) == OPENING);
        call.setMuted("a", true);
        check(mic.muted);
        call.setPocketEnabled("a", true);
        var pocket = latest.get(WHEP_POCKET);
        pocket.ready.completeExceptionally(new IllegalStateException());
        check(pocket.closes == 1 && call.state(WHEP_PEER) == LIVE && mic.closes == 0);
        mic.failMute = true;
        call.setMuted("a", true);
        check(mic.closes == 1 && call.state(WHIP_SEND) == FAILED);
        call.retry("a", WHIP_SEND);
        var nextMic = latest.get(WHIP_SEND);
        check(nextMic != mic && nextMic.muted && opens.size() == 4);
        mic.ready.complete(null);
        check(call.state(WHIP_SEND) == OPENING);
        nextMic.ready.complete(null);
        call.reportLost("a", WHIP_SEND, mic);
        check(call.state(WHIP_SEND) == LIVE);
        call.hangup("a");
        check(nextMic.closes == 1 && peer.closes == 1 && call.activeCallId() == null);
        call.start("b");
        call.hangup("a");
        check("b".equals(call.activeCallId()) && !call.isMuted());
        var bMic = latest.get(WHIP_SEND);
        call.hangup("b");
        bMic.ready.complete(null);
        check(bMic.closes == 1 && call.state(WHIP_SEND) == IDLE);
        System.out.println("Native call lifecycle checks passed");
    }

    private static void check(boolean condition) {
        if (!condition) throw new AssertionError();
    }
}
