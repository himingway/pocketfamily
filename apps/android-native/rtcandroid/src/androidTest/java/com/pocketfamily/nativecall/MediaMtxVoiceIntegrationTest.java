package com.pocketfamily.nativecall;

import static org.junit.Assert.*;
import static com.pocketfamily.nativecall.RealStackFixture.*;
import static org.junit.Assume.assumeTrue;

import android.Manifest;
import android.util.Base64;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.test.rule.GrantPermissionRule;
import java.io.ByteArrayInputStream;
import java.net.URI;
import java.security.KeyStore;
import java.security.cert.CertificateFactory;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.function.Predicate;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;
import okhttp3.OkHttpClient;
import org.json.JSONObject;
import org.junit.Rule;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.webrtc.PeerConnectionFactory;
import org.webrtc.JavaI420Buffer;
import org.webrtc.SoftwareVideoDecoderFactory;
import org.webrtc.SoftwareVideoEncoderFactory;
import org.webrtc.VideoFrame;

/** Both roles use real PocketFamily HTTP/WSS and MediaMTX, on a disposable same-runner fixture. */
@RunWith(AndroidJUnit4.class)
public final class MediaMtxVoiceIntegrationTest {
    @Rule public final GrantPermissionRule microphone =
            GrantPermissionRule.grant(Manifest.permission.RECORD_AUDIO);

    @Test public void twoPairedNativeRolesExchangeRtpViaRealMediaMtxAndHangup() throws Exception {
        var args = InstrumentationRegistry.getArguments();
        String raw = args.getString("pfStackOrigin");
        assumeTrue("Enable the isolated real-stack CI fixture to run this test", raw != null);
        assertEquals("The fixture must be the isolated emulator reverse port",
                "https://127.0.0.1:18443", raw);
        URI origin = URI.create(raw);
        var tls = fixtureTls(args.getString("pfStackCa"));
        assertNotNull(args.getString("pfStackDad"));
        assertNotNull(args.getString("pfStackHome"));
        PairingHttpGateway pairing = new PairingHttpGateway(tls.builder());
        DevicePairing dad = get(pairing.pair(origin, args.getString("pfStackDad"), "CI native dad"), 12);
        DevicePairing home = get(pairing.pair(origin, args.getString("pfStackHome"), "CI native home"), 12);
        assertEquals(RtcWire.Role.DAD, dad.role);
        assertEquals(RtcWire.Role.HOME, home.role);
        assertNotEquals(dad.tokens.deviceId(), home.tokens.deviceId());

        ScheduledExecutorService actor = Executors.newSingleThreadScheduledExecutor();
        var context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        PeerConnectionFactory factory = NativeAudioPeer.createFactory(context);
        List<CallMediaController.Session> sessions = new ArrayList<>();
        Member left = null, right = null;
        try {
            left = new Member(dad, actor, tls, factory);
            right = new Member(home, actor, tls, factory);
            left.socket.start();
            right.socket.start();
            get(left.online, 12);
            get(right.online, 12);
            assertTrue(get(left.socket.send(SignalingSocket.Command.INITIATE_VOICE, null, false), 4));
            String callId = right.waitCall("ringing", null).getString("id");
            assertTrue(get(right.socket.send(SignalingSocket.Command.ACCEPT, callId, false), 4));
            left.waitMediaPermission(callId);
            right.waitMediaPermission(callId);

            var leftPublish = left.transport.open(callId, CallMediaController.Leg.WHIP_SEND, false);
            var rightPublish = right.transport.open(callId, CallMediaController.Leg.WHIP_SEND, false);
            sessions.add(leftPublish.session);
            sessions.add(rightPublish.session);
            get(leftPublish.ready, 33);
            get(rightPublish.ready, 33);

            sessions.add(left.readWithReadinessRetry(callId));
            sessions.add(right.readWithReadinessRetry(callId));
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(12);
            long leftBytes = 0, rightBytes = 0;
            do {
                leftBytes = get(left.reader.inboundAudioBytes(), 3);
                rightBytes = get(right.reader.inboundAudioBytes(), 3);
                if (leftBytes > 0 && rightBytes > 0) break;
                Thread.sleep(160);
            } while (System.nanoTime() < deadline);
            assertTrue("dad must receive actual RTP audio from the home publisher", leftBytes > 0);
            assertTrue("home must receive actual RTP audio from the dad publisher", rightBytes > 0);
            exerciseCameraSidecar(origin, tls, actor, dad, home, left, right, callId);
            leftBytes = get(left.reader.inboundAudioBytes(), 3);
            rightBytes = get(right.reader.inboundAudioBytes(), 3);

            // Break only the signaling socket. The established native voice media must
            // continue and the replacement WS must rediscover the same accepted call.
            right.events.clear();
            right.states.clear();
            right.socket.reconnectAfterNetworkChange();
            right.waitSocket(SignalingSocket.State.OFFLINE);
            right.waitSocket(SignalingSocket.State.ONLINE);
            right.waitMediaPermission(callId);
            long resumed = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
            boolean bothStillFlowing;
            do {
                bothStillFlowing = get(left.reader.inboundAudioBytes(), 3) > leftBytes
                        && get(right.reader.inboundAudioBytes(), 3) > rightBytes;
                if (bothStillFlowing) break;
                Thread.sleep(160);
            } while (System.nanoTime() < resumed);
            assertTrue("Both owned media legs still receive RTP after signaling reconnect", bothStillFlowing);
            String faultKey = args.getString("pfStackFaultKey");
            assertNotNull("The isolated CI runner must enable UDP impairment", faultKey);
            exerciseMediaNetwork(tls, faultKey, left, right);

            assertTrue(get(left.socket.send(SignalingSocket.Command.HANGUP, callId, false), 4));
            left.waitEnded(callId);
            right.waitEnded(callId);
            for (var session : sessions) session.close();
            sessions.clear();

            // A foreground shutdown must flush its final hangup before closing the socket.
            assertTrue(get(left.socket.send(SignalingSocket.Command.INITIATE_VOICE, null, false), 4));
            String closeCallId = right.waitCall("ringing", null).getString("id");
            assertNotEquals(callId, closeCallId);
            assertTrue(get(right.socket.send(SignalingSocket.Command.ACCEPT, closeCallId, false), 4));
            left.waitMediaPermission(closeCallId);
            right.waitMediaPermission(closeCallId);
            right.states.clear();
            right.socket.closeWithFinalCommand(SignalingSocket.Command.HANGUP, closeCallId);
            right.waitSocket(SignalingSocket.State.CLOSED);
            left.waitEnded(closeCallId);
        } finally {
            for (var session : sessions) session.close();
            if (left != null) left.socket.close();
            if (right != null) right.socket.close();
            actor.submit(() -> {}).get(4, TimeUnit.SECONDS);
            factory.dispose();
            actor.shutdownNow();
        }
    }


    private static void exerciseCameraSidecar(URI origin, FixtureTls tls, ScheduledExecutorService actor,
            DevicePairing dad, DevicePairing home, Member left, Member right, String callId) throws Exception {
        var media = PeerConnectionFactory.builder()
                .setVideoEncoderFactory(new SoftwareVideoEncoderFactory())
                .setVideoDecoderFactory(new SoftwareVideoDecoderFactory())
                .createPeerConnectionFactory();
        var cameraWorker = Executors.newSingleThreadScheduledExecutor();
        var source = media.createVideoSource(false);
        var track = media.createVideoTrack("ci-camera-sidecar", source);
        var nativePeers = new NativeAudioPeerFactory(media);
        var input = source.getCapturerObserver();
        var frameIndex = new java.util.concurrent.atomic.AtomicInteger();
        var previousLuma = new java.util.concurrent.atomic.AtomicInteger(-1);
        var changed = new CompletableFuture<Void>();
        var publishedDeleted = new CompletableFuture<Integer>();
        var viewerDeleted = new CompletableFuture<Integer>();
        var txAuth = new AuthSession(token -> CompletableFuture.completedFuture(new AuthSession.Reply(401, null)));
        var rxAuth = new AuthSession(token -> CompletableFuture.completedFuture(new AuthSession.Reply(401, null)));
        var tx = new OkHttpRtcClient(origin, txAuth.replace(dad.tokens), tls.builder());
        var rx = new OkHttpRtcClient(origin, rxAuth.replace(home.tokens), tls.builder());
        var publish = new RtcHttpTransport(new RtcWire(origin), dad.role,
                observeCamera(tx, callId, "whip", publishedDeleted),
                (leg, links, muted) -> nativePeers.publishCamera(links, track), actor);
        var receive = new RtcHttpTransport(new RtcWire(origin), home.role,
                observeCamera(rx, callId, "whep", viewerDeleted),
                (leg, links, muted) -> nativePeers.create(leg, links, muted, frame -> {
                    var pixels = frame.getBuffer().toI420();
                    if (pixels == null) return;
                    try {
                        if (pixels.getWidth() != 160 || pixels.getHeight() != 120) return;
                        int luma = pixels.getDataY().get(60 * pixels.getStrideY() + 80) & 255;
                        int former = previousLuma.getAndSet(luma);
                        if (former >= 0 && Math.abs(luma - former) > 35) changed.complete(null);
                    } finally { pixels.release(); }
                }), actor);

        long beforeTx = get(left.reader.inboundAudioBytes(), 3);
        long beforeRx = get(right.reader.inboundAudioBytes(), 3);
        CallMediaController.Opening sender = null, viewer = null;
        try {
            input.onCapturerStarted(true);
            cameraWorker.scheduleAtFixedRate(() -> {
                var pixels = JavaI420Buffer.allocate(160, 120);
                var y = pixels.getDataY();
                var u = pixels.getDataU();
                var v = pixels.getDataV();
                byte luma = (byte) ((frameIndex.getAndIncrement() / 6) % 2 == 0 ? 55 : 185);
                for (int i = 0; i < y.limit(); i++) y.put(i, luma);
                for (int i = 0; i < u.limit(); i++) u.put(i, (byte) 128);
                for (int i = 0; i < v.limit(); i++) v.put(i, (byte) 128);
                var frame = new VideoFrame(pixels, 0, System.nanoTime());
                try { input.onFrameCaptured(frame); } finally { frame.release(); }
            }, 0, 80, TimeUnit.MILLISECONDS);
            sender = publish.open(callId, CallMediaController.Leg.WHIP_CAMERA, false);
            get(sender.ready, 33);
            long admissionLimit = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
            while (true) {
                viewer = receive.open(callId, CallMediaController.Leg.WHEP_CAMERA, false);
                try {
                    get(viewer.ready, 33);
                    break;
                } catch (ExecutionException notReady) {
                    viewer.session.close();
                    if (!(notReady.getCause() instanceof RtcHttpTransport.Failure status)
                            || status.status != 404 || System.nanoTime() >= admissionLimit) throw notReady;
                    Thread.sleep(200);
                }
            }
            changed.get(12, TimeUnit.SECONDS);
            assertTrue("Original dad voice still receives during camera", get(left.reader.inboundAudioBytes(), 3) > beforeTx);
            assertTrue("Original home voice still receives during camera", get(right.reader.inboundAudioBytes(), 3) > beforeRx);
        } finally {
            try {
                try { if (viewer != null) viewer.session.close(); }
                finally { if (sender != null) sender.session.close(); }
            } finally {
                cameraWorker.shutdownNow();
                try {
                    assertTrue(cameraWorker.awaitTermination(4, TimeUnit.SECONDS));
                    input.onCapturerStopped();
                } finally {
                    try { track.dispose(); }
                    finally { try { source.dispose(); } finally { media.dispose(); } }
                }
            }
        }
        assertEquals("Confirmed deletion of only camera publisher", 200, (int) publishedDeleted.get(8, TimeUnit.SECONDS));
        assertEquals("Confirmed deletion of only camera viewer", 200, (int) viewerDeleted.get(8, TimeUnit.SECONDS));
        long a = get(left.reader.inboundAudioBytes(), 3), b = get(right.reader.inboundAudioBytes(), 3);
        long limit = System.nanoTime() + TimeUnit.SECONDS.toNanos(6);
        long measuredLeft = a, measuredRight = b;
        do {
            Thread.sleep(120);
            measuredLeft = get(left.reader.inboundAudioBytes(), 3);
            measuredRight = get(right.reader.inboundAudioBytes(), 3);
            if (measuredLeft > a && measuredRight > b) return;
        } while (System.nanoTime() < limit);
        fail("Untouched voice must continue after both camera sessions close: left " + a + " to "
                + measuredLeft + ", right " + b + " to " + measuredRight
                + "; peers " + left.reader.health() + "/" + right.reader.health());
    }

    private static RtcHttpTransport.Http observeCamera(OkHttpRtcClient delegate, String callId,
            String protocol, CompletableFuture<Integer> deleted) {
        return (method, url, headers, body) -> {
            if ("OPTIONS".equals(method) || "POST".equals(method)) {
                assertEquals("/api/rtc/" + protocol + "/camera/dad", url.getPath());
                assertEquals(callId, headers.get(RtcWire.CAMERA_CALL_ID));
            }
            if ("POST".equals(method)) {
                assertTrue(body.contains("m=video "));
                assertFalse(body.contains("m=audio "));
            }
            return delegate.send(method, url, headers, body).thenApply(reply -> {
                if ("DELETE".equals(method)) deleted.complete(reply.status);
                return reply;
            });
        };
    }

    private static void exerciseMediaNetwork(FixtureTls tls, String key, Member left, Member right)
            throws Exception {
        OkHttpClient control = tls.builder().followRedirects(false).followSslRedirects(false)
                .callTimeout(3, TimeUnit.SECONDS).build();
        JSONObject start = controlRequest(control, key, "/moderate", true);
        assertEquals("moderate", start.getString("mode"));
        long l0 = get(left.reader.inboundAudioBytes(), 3);
        long r0 = get(right.reader.inboundAudioBytes(), 3);
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        boolean bothProgressed = false;
        do {
            JSONObject moderate = controlRequest(control, key, "/stats", false)
                    .getJSONObject("seen").getJSONObject("moderate");
            bothProgressed = moderate.getInt("dropServer") > 0 && moderate.getInt("dropDevice") > 0
                    && get(left.reader.inboundAudioBytes(), 3) > l0
                    && get(right.reader.inboundAudioBytes(), 3) > r0;
            if (bothProgressed) break;
            Thread.sleep(180);
        } while (System.nanoTime() < deadline);
        assertTrue("RTP in both directions must advance under measured UDP delay and packet drops",
                bothProgressed);

        JSONObject blackout = controlRequest(control, key, "/blackout", true);
        assertEquals("blackout", blackout.getString("mode"));
        long restore = System.nanoTime() + TimeUnit.SECONDS.toNanos(6);
        JSONObject sample;
        do {
            Thread.sleep(100);
            sample = controlRequest(control, key, "/stats", false);
        } while ("blackout".equals(sample.getString("mode")) && System.nanoTime() < restore);
        assertEquals("moderate", sample.getString("mode"));
        assertTrue(sample.getBoolean("blackoutDone"));
        JSONObject drops = sample.getJSONObject("seen").getJSONObject("blackout");
        assertTrue("UDP blackout must actually drop traffic", drops.getInt("dropServer") > 0);

        l0 = get(left.reader.inboundAudioBytes(), 3);
        r0 = get(right.reader.inboundAudioBytes(), 3);
        long recovering = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        boolean recovered;
        do {
            recovered = get(left.reader.inboundAudioBytes(), 3) > l0
                    && get(right.reader.inboundAudioBytes(), 3) > r0;
            if (recovered) break;
            Thread.sleep(180);
        } while (System.nanoTime() < recovering);
        assertTrue("Both original peer streams must resume after the timed UDP interruption", recovered);
    }

    private static JSONObject controlRequest(OkHttpClient client, String key, String route, boolean post)
            throws Exception {
        okhttp3.Request.Builder request = new okhttp3.Request.Builder()
                .url("https://127.0.0.1:18444" + route).header("x-pf-emulator-key", key);
        if (post) request.post(okhttp3.RequestBody.create(new byte[0], null));
        try (okhttp3.Response response = client.newCall(request.build()).execute()) {
            assertEquals("Fixture media impairment controller response", 200, response.code());
            assertNotNull(response.body());
            return new JSONObject(response.body().string());
        }
    }

}
