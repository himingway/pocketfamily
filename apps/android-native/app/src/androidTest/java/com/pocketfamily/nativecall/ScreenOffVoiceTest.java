package com.pocketfamily.nativecall;

import static com.pocketfamily.nativecall.RealStackFixture.*;
import static org.junit.Assert.*;
import static org.junit.Assume.assumeTrue;

import android.Manifest;
import android.app.Instrumentation;
import android.app.NotificationManager;
import android.app.UiAutomation;
import android.accessibilityservice.AccessibilityServiceInfo;
import android.content.pm.PackageManager;
import android.view.accessibility.AccessibilityNodeInfo;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.os.Build;
import android.os.ParcelFileDescriptor;
import android.os.PowerManager;
import android.os.SystemClock;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.TextView;
import androidx.lifecycle.Lifecycle;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import com.pocketfamily.nativeapp.MainActivity;
import com.pocketfamily.nativeapp.RouteDialogProbe;
import com.pocketfamily.nativeapp.VoiceDiagnosticsProbe;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import org.json.JSONObject;
import java.io.InputStream;
import java.net.URI;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.webrtc.DefaultVideoDecoderFactory;
import org.webrtc.PeerConnectionFactory;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BooleanSupplier;
import org.junit.FixMethodOrder;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.junit.runners.MethodSorters;

/** Exercises the actual Activity and microphone foreground service against two real media paths. */
// The permission-consent fixture needs a fresh app before the later scenario grants permissions.
@FixMethodOrder(MethodSorters.NAME_ASCENDING)
@RunWith(AndroidJUnit4.class)
public final class ScreenOffVoiceTest {
    @Test public void activeNativeCallKeepsSendingRtpWithScreenOffAndStopsOnRemoteHangup() throws Exception {
        exerciseCall(false);
    }

    @Test public void nativeCallSurvivesEmulatorWifiToCellularAndBack() throws Exception {
        exerciseCall(true);
    }

    /** Existing real fixture: hold only app-bound replies to make the late dial response deterministic;
     * then exercise actual native activity recovery with an independent web-shaped signaling peer. */
    @Test public void voiceCallLifecycleRecoversACommandAndControlPlaneInterruption() throws Exception {
        var args = InstrumentationRegistry.getArguments();
        String appCode = args.getString("pfStackLifecycleDad");
        String peerCode = args.getString("pfStackLifecycleHome");
        assumeTrue("No lifecycle fixture on this invocation", appCode != null && peerCode != null);
        var instrumentation = InstrumentationRegistry.getInstrumentation();
        var context = instrumentation.getTargetContext();
        String pkg = context.getPackageName();
        assertEquals("com.pocketfamily.nativeapp.fixture", pkg);
        var ui = instrumentation.getUiAutomation();
        ui.grantRuntimePermission(pkg, Manifest.permission.RECORD_AUDIO);
        ui.grantRuntimePermission(pkg, Manifest.permission.POST_NOTIFICATIONS);
        var endpoint = URI.create(args.getString("pfStackOrigin"));
        assertEquals("https://127.0.0.1:18443", endpoint.toString());
        var tls = fixtureTls(args.getString("pfStackCa"));
        var gateway = new PairingHttpGateway(tls.builder());
        var repo = PairingRepository.Companion.process(context);
        assertNull(get(repo.current(), 8));
        var home = get(gateway.pair(endpoint, peerCode, "CI web peer"), 12);
        assertEquals(RtcWire.Role.HOME, home.role);
        var notifications = context.getSystemService(NotificationManager.class);
        var power = context.getSystemService(PowerManager.class);
        var actor = Executors.newSingleThreadScheduledExecutor();
        var factory = NativeAudioPeer.createFactory(context);
        var media = new Member(home, actor, tls, factory);
        CallMediaController.Session send = null, read = null;
        shell(instrumentation, "input keyevent KEYCODE_WAKEUP");
        shell(instrumentation, "wm dismiss-keyguard");
        try (var gate = new AppSignalGate();
             var web = new WebModeSocket(endpoint, home, tls);
             var activity = ActivityScenario.launch(MainActivity.class)) {
            eventually("Native pairing UI visible", 12, () -> button(activity, "配对并连接", false));
            activity.onActivity(app -> {
                var decor = app.getWindow().getDecorView();
                ((android.widget.EditText) decor.findViewWithTag("native_pairing_origin"))
                        .setText(gate.origin().toString());
                ((android.widget.EditText) decor.findViewWithTag("native_pairing_invite")).setText(appCode);
            });
            assertTrue(button(activity, "配对并连接", true));
            eventually("Native pairing finishes against the isolated server", 20,
                    () -> button(activity, "发起语音通话", false));
            var dad = get(repo.current(), 8).getDevice();
            assertEquals(RtcWire.Role.DAD, dad.role);

            // Server has seen the dial, but the originating Activity still hasn't learned the call ID.
            gate.holdReplies();
            try {
                assertTrue(button(activity, "发起语音通话", true));
                String cancelled = web.waitCall("ringing", null).getString("id");
                assertTrue(button(activity, "结束 / 拒接", true));
                web.waitCall("ended", cancelled);
            } finally { gate.releaseReplies(); }
            eventually("Cancellation ack returns the app to Idle, not a late ring", 15,
                    () -> button(activity, "发起语音通话", false));

            // A browser requesting an external-camera call sees the same agreed voice mode.
            web.send(new JSONObject().put("type", "call:initiate").put("mode", "external"));
            var downgraded = web.waitCall("ringing", null);
            assertEquals("voice", downgraded.getString("mode"));
            eventually("Native app sees the compatible incoming call", 12,
                    () -> button(activity, "接听语音", false));
            assertTrue(button(activity, "结束 / 拒接", true));
            web.waitCall("ended", downgraded.getString("id"));

            // Simulate the authoritative call surviving Android UI/process recreation.
            activity.moveToState(Lifecycle.State.CREATED);
            web.waitPresence("dadOnline", false, null);
            String active;
            try (var former = new WebModeSocket(endpoint, dad, tls)) {
                web.send(new JSONObject().put("type", "call:initiate").put("mode", "video"));
                var offered = former.waitCall("ringing", null);
                assertEquals("video", offered.getString("mode")); // No Android socket advertised here.
                active = offered.getString("id");
                former.send(new JSONObject().put("type", "call:accept").put("callId", active));
                former.waitCall("active", active);
            }
            web.waitPresence("dadOnline", false, active);
            activity.moveToState(Lifecycle.State.RESUMED);
            eventually("An existing call requires explicit UI approval to restore its microphone", 15,
                    () -> button(activity, "恢复语音", false));
            assertFalse(callNotification(notifications));
            assertEquals(0L, VoiceDiagnosticsProbe.receivedBytes(activity));
            assertFalse(button(activity, "开启视频", false));

            try {
                assertTrue(button(activity, "恢复语音", true));
                eventually("Recovery starts with the microphone muted", 12,
                        () -> button(activity, "取消静音", false));
                assertTrue(button(activity, "取消静音", true));
                var published = media.transport.open(active, CallMediaController.Leg.WHIP_SEND, false);
                send = published.session;
                get(published.ready, 33);
                read = media.readWithReadinessRetry(active);
                requireRtpAfter(media, 0);
                eventually("Explicit resume creates both voice legs and an ongoing notification", 18,
                        () -> status(activity, "语音通话中") && callNotification(notifications));

                shell(instrumentation, "input keyevent KEYCODE_SLEEP");
                eventually("Activity is stopped and the emulator is actually locked", 15,
                        () -> !power.isInteractive() && activity.getState() == Lifecycle.State.CREATED);
                gate.pause();
                web.waitPresence("dadOnline", false, active);
                long before = get(media.reader.inboundAudioBytes(), 3);
                SystemClock.sleep(17000); // Passes the old 15s hangup threshold, without touching RTP.
                assertTrue(callNotification(notifications));
                long after = get(media.reader.inboundAudioBytes(), 3);
                assertTrue("RTP grew through the signaling-only pause", after > before);
                requireRtpAfter(media, after);
            } finally {
                gate.resume();
                shell(instrumentation, "input keyevent KEYCODE_WAKEUP");
                shell(instrumentation, "wm dismiss-keyguard");
            }
            web.waitPresence("dadOnline", true, active);
            activity.moveToState(Lifecycle.State.RESUMED);
            eventually("The original, not a replacement, call reconnects", 16,
                    () -> status(activity, "语音通话中"));
            web.send(new JSONObject().put("type", "call:hangup").put("callId", active));
            web.waitCall("ended", active);
            eventually("Remote hangup fully retires resumed audio", 16,
                    () -> !callNotification(notifications) && button(activity, "发起语音通话", false));
        } finally {
            if (read != null) read.close();
            if (send != null) send.close();
            media.socket.close();
            try { actor.submit(() -> {}).get(4, TimeUnit.SECONDS); }
            finally {
                factory.dispose();
                actor.shutdownNow();
                forgetFixturePairing(repo);
            }
        }
    }

    /** A browser-shaped fixture doesn't set the native callModes query. */
    private static final class WebModeSocket implements AutoCloseable {
        final LinkedBlockingQueue<JSONObject> messages = new LinkedBlockingQueue<>(256);
        final WebSocket socket;

        WebModeSocket(URI endpoint, DevicePairing paired, FixtureTls tls) throws Exception {
            Request request = new Request.Builder().url(endpoint.resolve("/ws").toString())
                    .header("Authorization", "Bearer " + paired.tokens.access()).build();
            socket = tls.builder().followRedirects(false).build().newWebSocket(request, new WebSocketListener() {
                @Override public void onMessage(WebSocket transport, String frame) {
                    try { messages.offer(new JSONObject(frame)); }
                    catch (org.json.JSONException ignored) { }
                }
            });
            waitFor(item -> "presence:sync".equals(item.optString("type")));
        }

        void send(JSONObject action) { assertTrue(socket.send(action.toString())); }

        JSONObject waitCall(String status, String id) throws Exception {
            var match = waitFor(item -> {
                var call = attachedCall(item);
                return call != null && status.equals(call.optString("status"))
                        && (id == null || id.equals(call.optString("id")));
            });
            return attachedCall(match);
        }

        void waitPresence(String key, boolean connected, String callId) throws Exception {
            waitFor(item -> {
                var presence = item.optJSONObject("presence");
                if (presence == null || !presence.has(key) || presence.optBoolean(key) != connected) return false;
                var call = presence.optJSONObject("activeCall");
                return callId == null ? call == null : call != null && callId.equals(call.optString("id"));
            });
        }

        private JSONObject waitFor(java.util.function.Predicate<JSONObject> accepted) throws Exception {
            long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(24);
            while (System.nanoTime() < until) {
                var item = messages.poll(150, TimeUnit.MILLISECONDS);
                if (item == null) continue;
                assertNotEquals("Fixture signaling rejected an action", "error", item.optString("type"));
                if (accepted.test(item)) return item;
            }
            throw new AssertionError("Expected authenticated signaling event not seen");
        }

        private static JSONObject attachedCall(JSONObject item) {
            var direct = item.optJSONObject("call");
            if (direct != null) return direct;
            var presence = item.optJSONObject("presence");
            return presence == null ? null : presence.optJSONObject("activeCall");
        }

        @Override public void close() { socket.cancel(); }
    }

    private static void forgetFixturePairing(PairingRepository repo) throws Exception {
        var pairing = get(repo.current(), 8);
        if (pairing != null) get(repo.forget(pairing), 8);
    }

    private void exerciseCall(boolean handoff) throws Exception {
        var args = InstrumentationRegistry.getArguments();
        String appHome = args.getString(handoff ? "pfStackHandoffHome" : "pfStackAppHome");
        String appDad = args.getString(handoff ? "pfStackHandoffDad" : "pfStackAppDad");
        assumeTrue("No CI-only app fixture on this invocation", appHome != null);
        assertTrue(Build.VERSION.SDK_INT >= 33);
        assertEquals("https://127.0.0.1:18443", args.getString("pfStackOrigin"));
        assertNotNull(appDad);
        boolean cameraEnabled = "true".equals(args.getString("pfStackEmulatedCamera"));
        boolean weakCamera = "true".equals(args.getString("pfStackWeakCamera"));
        boolean browserCamera = "true".equals(args.getString("pfStackBrowserCamera"));
        boolean delayedPeer = "true".equals(args.getString("pfStackLateVoicePublisher"));

        var instrumentation = InstrumentationRegistry.getInstrumentation();
        var context = instrumentation.getTargetContext();
        String pkg = context.getPackageName();
        assertTrue("Only the isolated fixture app may exercise active screen-off",
                pkg.equals("com.pocketfamily.nativeapp.fixture"));
        var power = context.getSystemService(PowerManager.class);
        var notifications = context.getSystemService(NotificationManager.class);
        var ui = instrumentation.getUiAutomation();
        if (!delayedPeer) {
            ui.grantRuntimePermission(pkg, Manifest.permission.RECORD_AUDIO);
            ui.grantRuntimePermission(pkg, Manifest.permission.POST_NOTIFICATIONS);
        }
        // The bilateral fixture must prove viewing alone doesn't grant or request camera.
        if (!handoff && !cameraEnabled) ui.grantRuntimePermission(pkg, Manifest.permission.CAMERA);

        var repository = PairingRepository.Companion.process(context);
        assertNull("The disposable fixture must start unpaired", get(repository.current(), 8));
        var tls = fixtureTls(args.getString("pfStackCa"));
        var gateway = new PairingHttpGateway(tls.builder());
        OkHttpClient cameraControl = cameraEnabled
                ? tls.builder().followRedirects(false).followSslRedirects(false)
                        .callTimeout(3, TimeUnit.SECONDS).build() : null;
        Request cameraUplink = cameraEnabled ? new Request.Builder()
                .url("https://127.0.0.1:18444/camera-uplink")
                .header("x-pf-emulator-key", args.getString("pfStackFaultKey")).build() : null;
        var endpoint = URI.create(args.getString("pfStackOrigin"));
        var dad = get(gateway.pair(endpoint, appDad, "CI remote peer"), 12);
        assertEquals(RtcWire.Role.DAD, dad.role);
        var actor = Executors.newSingleThreadScheduledExecutor();
        var factory = NativeAudioPeer.createFactory(context);
        var remote = new Member(dad, actor, tls, factory);
        CallMediaController.Session publish = null, read = null, cameraViewer = null;
        SyntheticPhoneVideo remoteCamera = null;
        var cameraDecoder = cameraEnabled ? PeerConnectionFactory.builder()
                .setVideoDecoderFactory(new DefaultVideoDecoderFactory(null)).createPeerConnectionFactory() : null;
        try (var gate = delayedPeer ? new AppSignalGate() : null) {
            var home = get(repository.pair(gate == null ? endpoint : gate.origin(), appHome), 12).getDevice();
            assertEquals(RtcWire.Role.HOME, home.role);
            remote.socket.start();
            get(remote.online, 12);
            shell(instrumentation, "input keyevent KEYCODE_WAKEUP");
            shell(instrumentation, "wm dismiss-keyguard");
            try (var activity = ActivityScenario.launch(MainActivity.class)) {
                eventually("Native UI must sign in before dialing", 18,
                        () -> button(activity, "发起语音通话", false));
                if (gate != null) {
                    exerciseStalePermissionAndOfflineEnd(instrumentation, activity, remote, gate, notifications);
                }
                assertTrue(button(activity, "发起语音通话", true));
                String id = remote.waitCall("ringing", null).getString("id");
                try {
                    assertTrue(get(remote.socket.send(SignalingSocket.Command.ACCEPT, id, false), 4));
                    remote.waitMediaPermission(id);
                    if (!handoff) {
                        if (delayedPeer) {
                            long releaseAt = SystemClock.elapsedRealtime() + 8000;
                            // There is still no remote publisher. The local microphone must
                            // nevertheless deliver RTP while its own WHEP is waiting.
                            read = remote.readWithReadinessRetry(id);
                            requireRtpAfter(remote, 0);
                            long uplinkBefore = get(remote.reader.inboundAudioBytes(), 3);
                            assertEquals(0L, VoiceDiagnosticsProbe.receivedBytes(activity));
                            SystemClock.sleep(Math.max(0L, releaseAt - SystemClock.elapsedRealtime()));
                            requireRtpAfter(remote, uplinkBefore);
                            assertEquals(0L, VoiceDiagnosticsProbe.receivedBytes(activity));
                        }
                        var send = remote.transport.open(id, CallMediaController.Leg.WHIP_SEND, !delayedPeer);
                        publish = send.session;
                        get(send.ready, 33);
                        if (!delayedPeer) read = remote.readWithReadinessRetry(id);
                    }
                    eventually("Ongoing microphone service must post its call notification", 25,
                            () -> callNotification(notifications));
                    eventually("Native UI must report both media legs ready", 18,
                            () -> status(activity, "语音通话中"));
                    if (delayedPeer) {
                        boolean inbound = false;
                        long limit = SystemClock.elapsedRealtime() + 10000L;
                        while (SystemClock.elapsedRealtime() < limit) {
                            if (VoiceDiagnosticsProbe.receivedBytes(activity) > 0L) {
                                inbound = true;
                                break;
                            }
                            Thread.sleep(200);
                        }
                        assertTrue("The app must actually receive RTP from the late voice publisher", inbound);
                    }
                    if (handoff) {
                        var connectivity = context.getSystemService(ConnectivityManager.class);
                        String key = args.getString("pfStackFaultKey");
                        assertNotNull(key);
                        var control = tls.builder().followRedirects(false).followSslRedirects(false)
                                .callTimeout(3, TimeUnit.SECONDS).build();
                        exerciseDefaultNetworkChange(instrumentation, connectivity, remote, id, activity, control, key);
                    } else {
                        requireRtpAfter(remote, 0);
                        if (!cameraEnabled) {
                            // Keep the unsupported-server case separate from the enabled fixture.
                            assertTrue(button(activity, "开启视频", true));
                            eventually("Unconfigured camera must not interrupt voice", 10,
                                    () -> taggedText(activity, "native_camera_status", "服务器尚未开启本机摄像头"));
                        }
                        requireRtpAfter(remote, get(remote.reader.inboundAudioBytes(), 3));
                        assertTrue(button(activity, "观看 Pocket 4", true));
                        eventually("The foreground Pocket preview must render a real decoded frame", 32,
                                () -> taggedText(activity, "native_pocket_status", "正在播放 Pocket 4"));
                        requireRtpAfter(remote, get(remote.reader.inboundAudioBytes(), 3));
                        if (!cameraEnabled && !delayedPeer) {
                            assertTrue(button(activity, "全屏", true));
                            assertTrue(button(activity, "退出全屏", false));
                            requireRtpAfter(remote, get(remote.reader.inboundAudioBytes(), 3));
                            assertTrue(callNotification(notifications));
                            assertTrue(button(activity, "退出全屏", true));
                            assertTrue(status(activity, "语音通话中"));
                            requireRtpAfter(remote, get(remote.reader.inboundAudioBytes(), 3));
                        }
                        assertTrue(button(activity, "关闭 Pocket 4", true));
                        requireRtpAfter(remote, get(remote.reader.inboundAudioBytes(), 3));
                        var audio = context.getSystemService(AudioManager.class);
                        assertTrue("The standard emulator exposes a communication speaker",
                                audio.getAvailableCommunicationDevices().stream()
                                        .anyMatch(device -> device.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER));
                        assertTrue(button(activity, "音频输出", true));
                        eventually("Speaker selectable in the actual route picker", 12,
                                () -> RouteDialogProbe.choose(activity, "扬声器"));
                        eventually("The audio system confirms the speaker route", 9, () -> {
                            var target = audio.getCommunicationDevice();
                            return target != null && target.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER;
                        });
                        requireRtpAfter(remote, get(remote.reader.inboundAudioBytes(), 3));
                        assertTrue(button(activity, "音频输出", true));
                        eventually("System routing selectable in the actual route picker", 12,
                                () -> RouteDialogProbe.choose(activity, "系统自动"));

                        if (cameraEnabled) {
                            // The independently paired opposite role sends real synthetic video RTP
                            // through the authenticated production WHIP proxy, using no Camera2.
                            remoteCamera = new SyntheticPhoneVideo(endpoint, dad, tls);
                            remoteCamera.start(id);
                            assertEquals(PackageManager.PERMISSION_DENIED,
                                    context.checkSelfPermission(Manifest.permission.CAMERA));
                            assertEquals(0L, serverUplink(cameraControl, cameraUplink));
                            assertTrue(button(activity, "只看对方", true));
                            eventually("Real phone-camera frames must render in the native app",
                                    40, () -> taggedText(activity, "native_peer_camera_status", "正在播放对方手机画面"));
                            assertEquals(PackageManager.PERMISSION_DENIED,
                                    context.checkSelfPermission(Manifest.permission.CAMERA));
                            assertEquals(0L, serverUplink(cameraControl, cameraUplink));
                            activity.onActivity(app -> assertNotEquals("Peer video without Pocket preview keeps the visible screen awake",
                                    0, app.getWindow().getAttributes().flags & android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON));
                            requireRtpAfter(remote, get(remote.reader.inboundAudioBytes(), 3));
                            ui.grantRuntimePermission(pkg, Manifest.permission.CAMERA);
                            assertTrue(button(activity, "开启视频", true));
                            eventually("Virtual Camera2 must publish encoded outbound video RTP", 45,
                                    () -> taggedText(activity, "native_camera_status", "正在发送手机画面"));
                            var frames = new AtomicInteger();
                            var decoded = new CompletableFuture<Void>();
                            var cameraPeers = new NativeAudioPeerFactory(cameraDecoder);
                            var tokens = new AuthSession(token -> CompletableFuture.completedFuture(
                                    new AuthSession.Reply(401, null)));
                            var cameraHttp = new OkHttpRtcClient(endpoint, tokens.replace(dad.tokens), tls.builder());
                            var watch = new RtcHttpTransport(new RtcWire(endpoint), dad.role, cameraHttp,
                                    (leg, links, muted) -> cameraPeers.create(leg, links, muted, frame -> {
                                        if (frame.getBuffer().getWidth() > 0 && frame.getBuffer().getHeight() > 0
                                                && frames.incrementAndGet() == 6) decoded.complete(null);
                                    }), actor);
                            cameraViewer = openCameraViewer(watch, id);
                            get(decoded, 15);
                            assertTrue("Decoded camera frames must arrive at the opposite role", frames.get() >= 6);
                            requireUplink(cameraControl, cameraUplink, false, 0);
                            requireUplink(cameraControl, cameraUplink, false,
                                    serverUplink(cameraControl, cameraUplink));
                            if (browserCamera) {
                                var checked = new Request.Builder().url("https://127.0.0.1:18444/browser-camera-ready")
                                        .header("x-pf-emulator-key", args.getString("pfStackFaultKey")).build();
                                long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(32);
                                boolean browserDecoded = false;
                                do {
                                    try (var reply = cameraControl.newCall(checked).execute()) {
                                        browserDecoded = reply.code() == 204;
                                        assertTrue(browserDecoded || reply.code() == 404);
                                    }
                                    if (!browserDecoded) Thread.sleep(180);
                                } while (!browserDecoded && System.nanoTime() < deadline);
                                assertTrue("Real Chrome must decode Camera2 via independently authenticated MediaMTX WHEP",
                                        browserDecoded);
                                requireRtpAfter(remote, get(remote.reader.inboundAudioBytes(), 3));
                            }
                            if (weakCamera) {
                                String key = args.getString("pfStackFaultKey");
                                changeFixtureNetwork(cameraControl, key, "moderate");
                                int beforeLoss = frames.get();
                                eventually("Original camera viewer keeps decoding under loss and delay", 12,
                                        () -> frames.get() >= beforeLoss + 6);
                                changeFixtureNetwork(cameraControl, key, "blackout");
                                Thread.sleep(1600); // The isolated fixture blacks out media for 1400 ms.
                                int afterBlackout = frames.get();
                                eventually("Original camera viewer resumes decoding after a blackout", 14,
                                        () -> frames.get() >= afterBlackout + 6);
                                requireRtpAfter(remote, get(remote.reader.inboundAudioBytes(), 3));
                            }
                            requireRtpAfter(remote, get(remote.reader.inboundAudioBytes(), 3));
                        }
                        shell(instrumentation, "input keyevent KEYCODE_SLEEP");
                        eventually("Screen must be off and visible Activity stopped (no binder kept by this test)",
                                15, () -> !power.isInteractive() && activity.getState() == Lifecycle.State.CREATED);
                        assertTrue(callNotification(notifications));
                        if (cameraEnabled) requireUplink(cameraControl, cameraUplink, true, 0);
                        long first = get(remote.reader.inboundAudioBytes(), 3);
                        Thread.sleep(1600);
                        requireRtpAfter(remote, first);
                        Thread.sleep(1600);
                        requireRtpAfter(remote, get(remote.reader.inboundAudioBytes(), 3));
                        assertFalse("Screen must still be off", power.isInteractive());
                    }

                } catch (Exception | AssertionError failed) {
                    try {
                        if (get(remote.socket.send(SignalingSocket.Command.HANGUP, id, false), 4))
                            remote.waitEnded(id);
                    } catch (Exception | AssertionError cleanup) {
                        failed.addSuppressed(cleanup);
                    }
                    throw failed;
                }
                assertTrue(get(remote.socket.send(SignalingSocket.Command.HANGUP, id, false), 4));
                remote.waitEnded(id);
                eventually("Remote hangup must remove the foreground call notification", 15,
                        () -> !callNotification(notifications));
                shell(instrumentation, "input keyevent KEYCODE_WAKEUP");
                shell(instrumentation, "wm dismiss-keyguard");
                activity.moveToState(Lifecycle.State.RESUMED);
                eventually("Reopened native UI must show idle, not a stale call", 15,
                        () -> status(activity, "已连接 · 可发起语音"));
            }
        } finally {
            shell(instrumentation, "input keyevent KEYCODE_WAKEUP");
            shell(instrumentation, "wm dismiss-keyguard");
            if (cameraViewer != null) cameraViewer.close();
            if (remoteCamera != null) remoteCamera.close();
            if (read != null) read.close();
            if (publish != null) publish.close();
            remote.socket.close();
            try { actor.submit(() -> {}).get(4, TimeUnit.SECONDS); }
            finally {
                if (cameraDecoder != null) cameraDecoder.dispose();
                factory.dispose();
                actor.shutdownNow();
                forgetFixturePairing(repository);
            }
        }
    }

    /** Exercise two separate OS permissions, replacing the ring while each dialog is open. */
    private static void exerciseStalePermissionAndOfflineEnd(Instrumentation instrumentation,
            ActivityScenario<MainActivity> activity, Member remote, AppSignalGate gate,
            NotificationManager notifications) throws Exception {
        var owned = new AtomicReference<String>();
        try {
            stalePermissionAndOfflineEnd(instrumentation, activity, remote, gate, notifications, owned);
        } catch (Exception | AssertionError failed) {
            gate.resume();
            try {
                String id = owned.get();
                if (id != null && get(remote.socket.send(SignalingSocket.Command.HANGUP, id, false), 4))
                    remote.waitEnded(id);
            } catch (Exception | AssertionError cleanup) {
                failed.addSuppressed(cleanup);
            }
            throw failed;
        }
    }

    private static void stalePermissionAndOfflineEnd(Instrumentation instrumentation,
            ActivityScenario<MainActivity> activity, Member remote, AppSignalGate gate,
            NotificationManager notifications, AtomicReference<String> owned) throws Exception {
        var ui = instrumentation.getUiAutomation();
        var info = ui.getServiceInfo();
        int oldFlags = info.flags;
        info.flags |= AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS;
        ui.setServiceInfo(info);
        String ring;
        try {
            ring = incoming(activity, remote, owned);
            for (String permission : new String[]{Manifest.permission.RECORD_AUDIO, Manifest.permission.POST_NOTIFICATIONS}) {
                assertEquals(PackageManager.PERMISSION_DENIED,
                        instrumentation.getTargetContext().checkSelfPermission(permission));
                String buttonId = Manifest.permission.RECORD_AUDIO.equals(permission)
                        ? "permission_allow_foreground_only_button" : "permission_allow_button";
                assertTrue(button(activity, "接听语音", true));
                eventually("Expected OS permission dialog for " + permission, 10,
                        () -> permissionButton(ui, buttonId, false));
                assertTrue(get(remote.socket.send(SignalingSocket.Command.CANCEL, ring, false), 4));
                remote.waitEnded(ring);
                owned.compareAndSet(ring, null);
                eventually("Original ring must disappear under the open permission dialog", 8,
                        () -> status(activity, "已连接 · 可发起语音"));
                String replacement = incoming(activity, remote, owned);
                assertNotEquals(ring, replacement);
                ring = replacement;
                eventually("Grant permission only after the ring has changed", 8,
                        () -> permissionButton(ui, buttonId, true));
                eventually("Return to the new ring after the permission result", 8,
                        () -> activity.getState() == Lifecycle.State.RESUMED &&
                                instrumentation.getTargetContext().checkSelfPermission(permission)
                                        == PackageManager.PERMISSION_GRANTED &&
                                button(activity, "接听语音", false));
                instrumentation.waitForIdleSync();
                assertFalse("Stale permission must not arm the microphone service", callNotification(notifications));
                // Server acknowledgement proves the replacement is still ringing.
                remote.events.clear();
                assertTrue(get(remote.socket.send(SignalingSocket.Command.SET_MUTED, ring, false), 4));
                remote.waitCall("ringing", ring);
            }
        } finally {
            info.flags = oldFlags;
            ui.setServiceInfo(info);
        }

        // A was rejected locally during a real WSS outage. The caller cancels it and
        // starts B before we reconnect; a pending decline must never leak into B.
        interruptApp(remote, ring, gate);
        eventually("An offline cached ring can be declined but not accepted", 8,
                () -> !button(activity, "接听语音", false) && !button(activity, "仅接听语音", false)
                        && button(activity, "结束 / 拒接", false)
                        && status(activity, "信令重连中 · 可先拒接来电"));
        assertFalse("Offline ring cannot retain microphone foreground mode", callNotification(notifications));
        assertTrue(button(activity, "结束 / 拒接", true));
        eventually("Offline decline must retire the local ring", 5,
                () -> status(activity, "已在本机挂断，等待同步"));
        assertTrue(get(remote.socket.send(SignalingSocket.Command.CANCEL, ring, false), 4));
        remote.waitEnded(ring);
        owned.compareAndSet(ring, null);
        assertTrue(get(remote.socket.send(SignalingSocket.Command.INITIATE_VOICE, null, false), 4));
        String fresh = remote.waitCall("ringing", null).getString("id");
        owned.set(fresh);
        assertNotEquals(ring, fresh);
        gate.resume();
        eventually("A new call survives stale offline rejection", 12, () -> button(activity, "接听语音", false));
        assertTrue(button(activity, "接听语音", true));
        remote.waitMediaPermission(fresh);
        var send = remote.transport.open(fresh, CallMediaController.Leg.WHIP_SEND, false);
        try {
            get(send.ready, 33);
            eventually("An explicit fresh accept connects both media legs", 20,
                    () -> status(activity, "语音通话中") && callNotification(notifications));
            // Disconnect only the app, then hang up from its actual ongoing
            // notification with the Activity unbound and no replacement owner.
            var record = new java.io.File(instrumentation.getTargetContext().getNoBackupFilesDir(),
                    "pocketfamily-ended.v1");
            assertFalse("Replacement ring cleared obsolete end intent", record.exists());
            activity.moveToState(Lifecycle.State.CREATED);
            interruptApp(remote, fresh, gate);
            android.app.PendingIntent end = null;
            for (var item : notifications.getActiveNotifications()) {
                var note = item.getNotification();
                if (!"ongoing_voice".equals(note.getChannelId()) || note.actions == null) continue;
                for (var action : note.actions) if ("挂断".contentEquals(action.title)) end = action.actionIntent;
            }
            assertNotNull("Foreground service should expose hangup", end);
            end.send();
            eventually("Local service stops and saves only a bounded intent before reconnect", 8,
                    () -> record.length() == 40 && !callNotification(notifications));
            gate.resume();
            activity.moveToState(Lifecycle.State.RESUMED);
            remote.waitEnded(fresh);
            owned.compareAndSet(fresh, null);
            eventually("Same-call acknowledgement clears the intent and permits redial", 12,
                    () -> !record.exists() && button(activity, "发起语音通话", false) && !callNotification(notifications));
        } finally {
            gate.resume();
            send.session.close();
        }
    }

    private static String incoming(ActivityScenario<MainActivity> activity, Member remote,
            AtomicReference<String> owned) throws Exception {
        assertTrue(get(remote.socket.send(SignalingSocket.Command.INITIATE_VOICE, null, false), 4));
        String id = remote.waitCall("ringing", null).getString("id");
        owned.set(id);
        eventually("The native UI must show the incoming voice ring", 10,
                () -> button(activity, "接听语音", false));
        return id;
    }

    private static boolean permissionButton(UiAutomation ui, String id, boolean click) {
        var root = ui.getRootInActiveWindow();
        if (root == null || root.getPackageName() == null) return false;
        String pkg = root.getPackageName().toString();
        if (!pkg.equals("com.android.permissioncontroller") && !pkg.equals("com.google.android.permissioncontroller")) {
            return false;
        }
        for (String resourceOwner : new String[]{pkg, "com.android.permissioncontroller"}) {
            for (var node : root.findAccessibilityNodeInfosByViewId(resourceOwner + ":id/" + id)) {
                if (node.isEnabled() && node.isVisibleToUser() && node.isClickable()) {
                    return !click || node.performAction(AccessibilityNodeInfo.ACTION_CLICK);
                }
            }
        }
        return false;
    }

    private static void interruptApp(Member remote, String id, AppSignalGate gate) throws Exception {
        remote.events.clear();
        gate.pause();
        long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(8);
        while (System.nanoTime() < until) {
            var event = remote.events.poll(150, TimeUnit.MILLISECONDS);
            if (event == null) continue;
            var presence = event.optJSONObject("presence");
            if (presence == null || presence.optBoolean("homeOnline", true)) continue;
            var active = presence.optJSONObject("activeCall");
            if (active != null && id.equals(active.optString("id"))) return;
        }
        fail("Remote did not observe an app-only signaling interruption with the original call ID");
    }

    private static void exerciseDefaultNetworkChange(Instrumentation instrumentation,
            ConnectivityManager connectivity, Member remote, String callId,
            ActivityScenario<MainActivity> activity, OkHttpClient control, String key) throws Exception {
        final int wifi = NetworkCapabilities.TRANSPORT_WIFI;
        final int cell = NetworkCapabilities.TRANSPORT_CELLULAR;
        shell(instrumentation, "svc data enable");
        var hasCellular = new AtomicBoolean();
        var standby = new ConnectivityManager.NetworkCallback() {
            @Override public void onAvailable(Network network) { hasCellular.set(true); }
            @Override public void onLost(Network network) { hasCellular.set(false); }
        };
        connectivity.requestNetwork(new NetworkRequest.Builder().addTransportType(cell)
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET).build(), standby);
        try {
            eventually("The emulator must have cellular available before changing defaults", 30, hasCellular::get);
            eventually("Emulator must start on Wi-Fi", 15, () -> usesTransport(connectivity, wifi));
            verifyVoiceFlows(activity, control, key, "initial Wi-Fi");
            for (int round = 1; round <= 2; round++) {
                assertTrue(usesTransport(connectivity, wifi));
                Network initial = connectivity.getActiveNetwork();
                assertNotNull(initial);
                String cellularStage = "round " + round + " Wi-Fi to cellular";
                remote.events.clear();
                shell(instrumentation, "svc wifi disable");
                eventually(cellularStage + ": Android must change its default network", 22,
                        () -> usesTransport(connectivity, cell) && !initial.equals(connectivity.getActiveNetwork()));
                remote.waitPeerReconnect("homeOnline", callId);
                verifyVoiceFlows(activity, control, key, cellularStage);
                assertTrue(usesTransport(connectivity, cell));
                Network cellular = connectivity.getActiveNetwork();
                assertNotNull(cellular);

                String wifiStage = "round " + round + " cellular to Wi-Fi";
                remote.events.clear();
                shell(instrumentation, "svc wifi enable");
                eventually(wifiStage + ": Android must change its default network", 22,
                        () -> usesTransport(connectivity, wifi) && !cellular.equals(connectivity.getActiveNetwork()));
                remote.waitPeerReconnect("homeOnline", callId);
                verifyVoiceFlows(activity, control, key, wifiStage);
                assertTrue(usesTransport(connectivity, wifi));
            }
        } finally {
            connectivity.unregisterNetworkCallback(standby);
            shell(instrumentation, "svc wifi enable");
            eventually("Restore emulator Wi-Fi before the other cases", 25,
                    () -> usesTransport(connectivity, wifi));
        }
    }

    private static void verifyVoiceFlows(ActivityScenario<MainActivity> activity,
            OkHttpClient control, String key, String stage) throws Exception {
        var uplink = new Request.Builder().url("https://127.0.0.1:18444/handoff-uplink")
                .header("x-pf-emulator-key", key).build();
        Thread.sleep(1500);
        long previousRx = VoiceDiagnosticsProbe.receivedBytes(activity);
        long previousTx = serverUplink(control, uplink);
        int inboundIncreases = 0, uplinkIncreases = 0;
        long expires = System.nanoTime() + TimeUnit.SECONDS.toNanos(24);
        do {
            long nextRx = VoiceDiagnosticsProbe.receivedBytes(activity);
            long nextTx = serverUplink(control, uplink);
            // A receive or publish replacement resets its counters. Require new
            // RTP progress from a post-reset sample rather than beating the old leg.
            if (nextRx < previousRx) inboundIncreases = 0;
            else if (nextRx > previousRx) inboundIncreases++;
            if (nextTx < previousTx) uplinkIncreases = 0;
            else if (nextTx > previousTx) uplinkIncreases++;
            previousRx = nextRx;
            previousTx = nextTx;
            if (inboundIncreases >= 2 && uplinkIncreases >= 2) return;
            Thread.sleep(300);
        } while (System.nanoTime() < expires);
        fail(stage + ": audio did not sustain RTP; Android inbound increases=" + inboundIncreases
                + ", stationary MediaMTX uplink increases=" + uplinkIncreases);
    }

    private static long serverUplink(OkHttpClient client, Request request) throws Exception {
        try (var reply = client.newCall(request).execute()) {
            assertEquals(200, reply.code());
            assertNotNull(reply.body());
            return new JSONObject(reply.body().string()).getLong("bytesReceived");
        }
    }

    private static CallMediaController.Session openCameraViewer(RtcHttpTransport transport, String id)
            throws Exception {
        long expires = System.nanoTime() + TimeUnit.SECONDS.toNanos(15);
        while (true) {
            var attempt = transport.open(id, CallMediaController.Leg.WHEP_CAMERA, false);
            try {
                get(attempt.ready, 15);
                return attempt.session;
            } catch (ExecutionException failure) {
                attempt.session.close();
                if (!(failure.getCause() instanceof RtcHttpTransport.Failure status) ||
                        status.status != 404 || System.nanoTime() >= expires) throw failure;
                Thread.sleep(200);
            } catch (Exception failure) {
                attempt.session.close();
                throw failure;
            }
        }
    }

    private static void changeFixtureNetwork(OkHttpClient client, String key, String mode) throws Exception {
        var request = new Request.Builder().url("https://127.0.0.1:18444/" + mode)
                .header("x-pf-emulator-key", key).post(okhttp3.RequestBody.create(new byte[0])).build();
        try (var reply = client.newCall(request).execute()) {
            assertEquals(200, reply.code());
            assertNotNull(reply.body());
            var state = new JSONObject(reply.body().string());
            assertEquals(mode, state.getString("mode"));
        }
    }

    private static void requireUplink(OkHttpClient control, Request request, boolean closed,
            long before) throws Exception {
        long expires = System.nanoTime() + TimeUnit.SECONDS.toNanos(14);
        do {
            long bytes = serverUplink(control, request);
            if (closed ? bytes == 0 : bytes > before) return;
            Thread.sleep(250);
        } while (System.nanoTime() < expires);
        fail(closed ? "Camera path still ready after screen-off" : "Camera video RTP did not progress at MediaMTX");
    }

    private static boolean usesTransport(ConnectivityManager manager, int transport) {
        Network active = manager.getActiveNetwork();
        NetworkCapabilities properties = active == null ? null : manager.getNetworkCapabilities(active);
        return properties != null && properties.hasTransport(transport);
    }

    private static void requireRtpAfter(Member remote, long before) throws Exception {
        long expires = System.nanoTime() + TimeUnit.SECONDS.toNanos(9);
        do {
            if (get(remote.reader.inboundAudioBytes(), 3) > before) return;
            Thread.sleep(120);
        } while (System.nanoTime() < expires);
        fail("Original remote receiver did not observe additional inbound audio RTP");
    }

    private static boolean callNotification(NotificationManager notifications) {
        for (var item : notifications.getActiveNotifications())
            if ("ongoing_voice".equals(item.getNotification().getChannelId())) return true;
        return false;
    }

    private static boolean status(ActivityScenario<MainActivity> scenario, String expected) {
        return taggedText(scenario, "native_pairing_status", expected);
    }

    private static boolean taggedText(ActivityScenario<MainActivity> scenario, String tag, String expected) {
        var yes = new AtomicBoolean();
        scenario.onActivity(app -> {
            var label = (TextView) app.getWindow().getDecorView().findViewWithTag(tag);
            yes.set(label != null && label.getText().toString().startsWith(expected));
        });
        return yes.get();
    }

    private static boolean button(ActivityScenario<MainActivity> scenario, String caption, boolean click) {
        var yes = new AtomicBoolean();
        scenario.onActivity(app -> {
            Button item = findButton(app.getWindow().getDecorView(), caption);
            if (item != null && item.isEnabled() && item.isShown()) {
                yes.set(!click || item.performClick());
            }
        });
        return yes.get();
    }

    private static Button findButton(View view, String caption) {
        if (view instanceof Button b && caption.contentEquals(b.getText())) return b;
        if (view instanceof ViewGroup group) {
            for (int i = 0; i < group.getChildCount(); i++) {
                Button found = findButton(group.getChildAt(i), caption);
                if (found != null) return found;
            }
        }
        return null;
    }

    private static void eventually(String message, int seconds, BooleanSupplier condition) throws Exception {
        long expires = System.nanoTime() + TimeUnit.SECONDS.toNanos(seconds);
        do {
            if (condition.getAsBoolean()) return;
            Thread.sleep(150);
        } while (System.nanoTime() < expires);
        fail(message);
    }

    private static void shell(Instrumentation instrumentation, String literal) throws Exception {
        try (InputStream output = new ParcelFileDescriptor.AutoCloseInputStream(
                instrumentation.getUiAutomation().executeShellCommand(literal))) {
            output.transferTo(java.io.OutputStream.nullOutputStream());
        }
    }
}
