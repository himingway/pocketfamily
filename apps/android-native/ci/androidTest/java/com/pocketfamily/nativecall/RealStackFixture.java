package com.pocketfamily.nativecall;

import static org.junit.Assert.*;

import android.util.Base64;
import java.io.ByteArrayInputStream;
import java.security.KeyStore;
import java.security.cert.CertificateFactory;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.function.Predicate;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;
import okhttp3.OkHttpClient;
import org.json.JSONObject;
import org.webrtc.PeerConnectionFactory;

/** Fixture-only RTC client shared by library and application instrumentation. */
final class RealStackFixture {
    private RealStackFixture() {}
    static <T> T get(CompletionStage<T> stage, int seconds) throws Exception {
        return stage.toCompletableFuture().get(seconds, TimeUnit.SECONDS);
    }

    static final class Member {
        final CompletableFuture<Void> online = new CompletableFuture<>();
        final LinkedBlockingQueue<JSONObject> events = new LinkedBlockingQueue<>(256);
        final LinkedBlockingQueue<SignalingSocket.State> states = new LinkedBlockingQueue<>(32);
        final RtcHttpTransport transport;
        final SignalingSocket socket;
        volatile NativeAudioPeer reader;

        Member(DevicePairing member, ScheduledExecutorService actor, FixtureTls tls,
                PeerConnectionFactory factory) {
            var auth = new AuthSession(token -> CompletableFuture.completedFuture(
                    new AuthSession.Reply(401, null)));
            AuthSession.Binding binding = auth.replace(member.tokens);
            var nativeFactory = new NativeAudioPeerFactory(factory);
            transport = new RtcHttpTransport(new RtcWire(member.origin), member.role,
                    new OkHttpRtcClient(member.origin, binding, tls.builder()),
                    (leg, links, muted) -> {
                        NativeAudioPeer peer = (NativeAudioPeer) nativeFactory.create(leg, links, muted);
                        if (leg == CallMediaController.Leg.WHEP_PEER) reader = peer;
                        return peer;
                    }, actor);
            socket = new SignalingSocket(member.origin, binding, actor, new SignalingSocket.Listener() {
                @Override public void state(SignalingSocket.State state) {
                    states.offer(state);
                    if (state == SignalingSocket.State.ONLINE) online.complete(null);
                    if (state == SignalingSocket.State.AUTH_UNAVAILABLE || state == SignalingSocket.State.REVOKED
                            || state == SignalingSocket.State.REPLACED)
                        online.completeExceptionally(new AssertionError("Fixture signaling rejected: " + state));
                }
                @Override public void message(JSONObject event) { events.offer(event); }
            }, tls.builder());
        }

        CallMediaController.Session readWithReadinessRetry(String id) throws Exception {
            for (int n = 0; n < 4; n++) {
                var opening = transport.open(id, CallMediaController.Leg.WHEP_PEER, false);
                try {
                    get(opening.ready, 33);
                    assertNotNull(reader);
                    return opening.session;
                } catch (ExecutionException failure) {
                    opening.session.close();
                    if (!(failure.getCause() instanceof RtcHttpTransport.Failure value)
                            || value.status != 404 || n == 3) throw failure;
                    Thread.sleep(300L * (n + 1));
                } catch (Exception failure) {
                    opening.session.close();
                    throw failure;
                }
            }
            throw new AssertionError("Peer WHEP did not become readable");
        }

        void waitSocket(SignalingSocket.State expected) throws Exception {
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
            while (System.nanoTime() < deadline) {
                if (states.poll(200, TimeUnit.MILLISECONDS) == expected) return;
            }
            throw new AssertionError("Missing signaling reconnect state: " + expected);
        }

        void waitPeerReconnect(String roleOnlineField, String sameCall) throws Exception {
            boolean offlineSeen = false;
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(18);
            while (System.nanoTime() < deadline) {
                var event = events.poll(200, TimeUnit.MILLISECONDS);
                if (event == null || !"presence:sync".equals(event.optString("type"))) continue;
                var presence = event.optJSONObject("presence");
                if (presence == null || !presence.has(roleOnlineField)) continue;
                if (!presence.getBoolean(roleOnlineField)) offlineSeen = true;
                else if (offlineSeen) {
                    var call = presence.optJSONObject("activeCall");
                    if (call != null && sameCall.equals(call.optString("id"))
                            && !"ended".equals(call.optString("status"))) return;
                }
            }
            throw new AssertionError("Server did not observe the app signaling reconnect for the same call");
        }

        JSONObject waitCall(String state, String id) throws Exception {
            return waitFor(call -> state.equals(call.optString("status"))
                    && (id == null || id.equals(call.optString("id"))), state);
        }

        void waitMediaPermission(String id) throws Exception {
            waitFor(call -> id.equals(call.optString("id"))
                    && ("active".equals(call.optString("status")) || "connecting".equals(call.optString("status"))),
                    "accepted");
        }

        void waitEnded(String id) throws Exception {
            waitFor(call -> id.equals(call.optString("id")) && "ended".equals(call.optString("status")), "ended");
        }

        JSONObject waitFor(Predicate<JSONObject> match, String expected) throws Exception {
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(12);
            while (System.nanoTime() < deadline) {
                JSONObject event = events.poll(200, TimeUnit.MILLISECONDS);
                if (event == null) continue;
                if ("error".equals(event.optString("type")))
                    throw new AssertionError("Fixture server rejected a call action: " + event.optString("code"));
                JSONObject declared = event.optJSONObject("call");
                if (declared != null && match.test(declared)) return declared;
                var presence = event.optJSONObject("presence");
                if (presence != null && presence.optJSONObject("activeCall") != null
                        && match.test(presence.optJSONObject("activeCall"))) return presence.optJSONObject("activeCall");
            }
            throw new AssertionError("Missing authenticated server call state: " + expected);
        }
    }

    static final class FixtureTls {
        final SSLContext ssl;
        final X509TrustManager trust;
        FixtureTls(SSLContext ssl, X509TrustManager trust) { this.ssl = ssl; this.trust = trust; }
        OkHttpClient.Builder builder() { return new OkHttpClient.Builder().sslSocketFactory(ssl.getSocketFactory(), trust); }
    }

    static FixtureTls fixtureTls(String base64) throws Exception {
        assertNotNull("Use only the one-boot CI certificate authority", base64);
        var ca = CertificateFactory.getInstance("X.509")
                .generateCertificate(new ByteArrayInputStream(Base64.decode(base64, Base64.DEFAULT)));
        KeyStore root = KeyStore.getInstance(KeyStore.getDefaultType());
        root.load(null);
        root.setCertificateEntry("ci-loopback-ephemeral", ca);
        var managers = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        managers.init(root);
        var trust = (X509TrustManager) managers.getTrustManagers()[0];
        SSLContext ssl = SSLContext.getInstance("TLS");
        ssl.init(null, new X509TrustManager[]{trust}, null);
        return new FixtureTls(ssl, trust);
    }
}

