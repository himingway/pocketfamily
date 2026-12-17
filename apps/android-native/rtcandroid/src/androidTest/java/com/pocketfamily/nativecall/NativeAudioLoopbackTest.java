package com.pocketfamily.nativecall;

import static org.junit.Assert.*;

import android.Manifest;
import android.content.Context;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.test.rule.GrantPermissionRule;
import java.net.URI;
import java.util.Collections;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import org.junit.Rule;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.webrtc.*;

/** Emulator test: no public STUN, no external server, no stored recording, no assertion on listening quality. */
@RunWith(AndroidJUnit4.class)
public final class NativeAudioLoopbackTest {
    @Rule public final GrantPermissionRule microphone = GrantPermissionRule.grant(Manifest.permission.RECORD_AUDIO);

    @Test public void nativeWhipNegotiatesDtlsAndProducesAudioRtpThroughTransport() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        // Both peers are in the same emulator. Enumerate its local interfaces directly:
        // this fixture does not depend on Android reporting a usable Wi-Fi/mobile route
        // to a just-created per-process observer. The separate real-stack tests still do.
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions
                .builder(context.getApplicationContext()).createInitializationOptions());
        PeerConnectionFactory.Options options = new PeerConnectionFactory.Options();
        options.networkIgnoreMask = 0;
        options.disableNetworkMonitor = true;
        PeerConnectionFactory factory = PeerConnectionFactory.builder().setOptions(options)
                .createPeerConnectionFactory();
        PeerConnection receiver = null;
        CallMediaController.Session sender = null;
        ScheduledExecutorService worker = Executors.newSingleThreadScheduledExecutor();
        try {
            Receiver signaling = new Receiver(worker);
            receiver = factory.createPeerConnection(
                    new PeerConnection.RTCConfiguration(Collections.emptyList()), signaling);
            assertNotNull(receiver);
            signaling.peer = receiver;
            // This fake only handles HTTP/SDP. Both WebRTC peer connections and RTP stats are real.
            var peerFailure = new java.util.concurrent.atomic.AtomicReference<RuntimeException>();
            var factoryAdapter = new NativeAudioPeerFactory(factory);
            RtcHttpTransport transport = new RtcHttpTransport(
                    new RtcWire(URI.create("https://family.invalid")), RtcWire.Role.HOME,
                    (method, url, headers, body) -> {
                        if ("OPTIONS".equals(method)) {
                            assertEquals("/api/rtc/whip/call/home", url.getPath());
                            return CompletableFuture.completedFuture(
                                    new RtcHttpTransport.Reply(204,null,null,null,null,null));
                        }
                        if ("POST".equals(method)) {
                            assertEquals(RtcWire.SDP, headers.get("Content-Type"));
                            return signaling.accept(body).thenApply(answer -> new RtcHttpTransport.Reply(
                                    201,RtcWire.SDP,"/api/rtc/sessions/local_test","*",null,answer));
                        }
                        if ("DELETE".equals(method)) {
                            assertEquals("/api/rtc/sessions/local_test", url.getPath());
                            signaling.deleted.complete(null);
                            return CompletableFuture.completedFuture(
                                    new RtcHttpTransport.Reply(204,null,null,null,null,null));
                        }
                        throw new AssertionError("Unexpected signaling method " + method);
                    }, (leg, links, muted) -> {
                        try { return factoryAdapter.create(leg, links, muted); }
                        catch (RuntimeException failure) { peerFailure.set(failure); throw failure; }
                    }, worker);
            CallMediaController.Opening opening = transport.open(
                    "loopback-call", CallMediaController.Leg.WHIP_SEND, false);
            sender = opening.session;
            try { opening.ready.toCompletableFuture().get(32, TimeUnit.SECONDS); }
            catch (java.util.concurrent.ExecutionException failure) {
                if (peerFailure.get() != null) throw new AssertionError("Test peer constructor failed", peerFailure.get());
                throw new AssertionError("Direct fixture readiness failed; receiver ICE="
                        + receiver.iceConnectionState() + ", peer=" + receiver.connectionState()
                        + "; offer candidates=" + signaling.remoteTypes
                        + "; answer candidates=" + signaling.localTypes, failure);
            }
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(12);
            long received = 0;
            do {
                CompletableFuture<RTCStatsReport> report = new CompletableFuture<>();
                receiver.getStats(report::complete);
                received = audioBytes(report.get(2, TimeUnit.SECONDS).getStatsMap());
                if (received > 0) break;
                Thread.sleep(150);
            } while (System.nanoTime() < deadline);
            assertTrue("Native receiver did not observe incoming audio RTP bytes", received > 0);
            sender.close();
            signaling.deleted.get(4, TimeUnit.SECONDS);
        } finally {
            if (sender != null) sender.close();
            if (receiver != null) receiver.dispose();
            factory.dispose();
            worker.shutdownNow();
        }
    }

    // Report only protocol and type, never candidate addresses or SDP credentials.
    private static String candidateTypes(String sdp) {
        var types = new java.util.TreeMap<String, Integer>();
        for (String line : sdp.split("\\r?\\n")) {
            if (!line.startsWith("a=candidate:")) continue;
            String[] parts = line.split("\\s+");
            if (parts.length >= 8 && parts[6].equals("typ"))
                types.merge(parts[2].toLowerCase(java.util.Locale.ROOT) + "/" + parts[7], 1, Integer::sum);
        }
        return types.toString();
    }

    private static long audioBytes(Map<String, RTCStats> values) {
        long total = 0;
        for (RTCStats row : values.values()) {
            Map<String, Object> fields = row.getMembers();
            if (!"inbound-rtp".equals(row.getType()) || !"audio".equals(fields.get("kind"))) continue;
            Object count = fields.get("bytesReceived");
            if (count instanceof Number) total += ((Number) count).longValue();
        }
        return total;
    }

    private static final class Receiver implements PeerConnection.Observer {
        final CompletableFuture<String> answer = new CompletableFuture<>();
        final CompletableFuture<Void> deleted = new CompletableFuture<>();
        final ScheduledExecutorService worker;
        volatile PeerConnection peer;
        volatile boolean localApplied;
        volatile String remoteTypes = "not applied", localTypes = "not applied";
        Receiver(ScheduledExecutorService worker) { this.worker = worker; }
        CompletableFuture<String> accept(String offer) {
            remoteTypes = candidateTypes(offer);
            worker.execute(() -> peer.setRemoteDescription(new Observer(answer) {
                @Override public void onSetSuccess() {
                    worker.execute(() -> peer.createAnswer(new Observer(answer) {
                        @Override public void onCreateSuccess(SessionDescription description) {
                            worker.execute(() -> peer.setLocalDescription(new Observer(answer) {
                                @Override public void onSetSuccess() {
                                    localApplied = true;
                                    worker.execute(Receiver.this::finish);
                                }
                            }, description));
                        }
                    }, new MediaConstraints()));
                }
            }, new SessionDescription(SessionDescription.Type.OFFER, offer)));
            return answer;
        }
        private void finish() {
            if (localApplied && !answer.isDone()
                    && peer.iceGatheringState() == PeerConnection.IceGatheringState.COMPLETE) {
                String description = peer.getLocalDescription().description;
                localTypes = candidateTypes(description);
                answer.complete(description);
            }
        }
        @Override public void onIceGatheringChange(PeerConnection.IceGatheringState state) {
            if (state == PeerConnection.IceGatheringState.COMPLETE) worker.execute(this::finish);
        }
        @Override public void onSignalingChange(PeerConnection.SignalingState state) {}
        @Override public void onIceConnectionChange(PeerConnection.IceConnectionState state) {}
        @Override public void onIceConnectionReceivingChange(boolean receiving) {}
        @Override public void onIceCandidate(IceCandidate candidate) {}
        @Override public void onIceCandidatesRemoved(IceCandidate[] candidates) {}
        @Override public void onAddStream(MediaStream stream) {}
        @Override public void onRemoveStream(MediaStream stream) {}
        @Override public void onDataChannel(DataChannel channel) {}
        @Override public void onRenegotiationNeeded() {}
    }

    private static class Observer implements SdpObserver {
        final CompletableFuture<String> result;
        Observer(CompletableFuture<String> result) { this.result = result; }
        @Override public void onCreateSuccess(SessionDescription sdp) {}
        @Override public void onSetSuccess() {}
        @Override public void onCreateFailure(String message) { failed(); }
        @Override public void onSetFailure(String message) { failed(); }
        private void failed() { result.completeExceptionally(new AssertionError("Receiver SDP failed")); }
    }
}

