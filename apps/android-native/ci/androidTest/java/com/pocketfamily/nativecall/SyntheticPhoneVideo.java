package com.pocketfamily.nativecall;

import java.net.URI;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.webrtc.JavaI420Buffer;
import org.webrtc.PeerConnectionFactory;
import org.webrtc.SoftwareVideoEncoderFactory;
import org.webrtc.VideoFrame;
import org.webrtc.VideoSource;
import org.webrtc.VideoTrack;

/** Disposable opposite-role video source using the real WHIP route and no phone permissions. */
final class SyntheticPhoneVideo implements AutoCloseable {
    private final ScheduledExecutorService worker = Executors.newSingleThreadScheduledExecutor();
    private final PeerConnectionFactory factory = PeerConnectionFactory.builder()
            .setVideoEncoderFactory(new SoftwareVideoEncoderFactory()).createPeerConnectionFactory();
    private final VideoSource source = factory.createVideoSource(false);
    private final VideoTrack track = factory.createVideoTrack("fixture-opposite-camera", source);
    private final AtomicInteger count = new AtomicInteger();
    private final RtcHttpTransport transport;
    private CallMediaController.Session session;

    SyntheticPhoneVideo(URI endpoint, DevicePairing member, RealStackFixture.FixtureTls tls) {
        var auth = new AuthSession(token -> CompletableFuture.completedFuture(new AuthSession.Reply(401, null)));
        var peers = new NativeAudioPeerFactory(factory);
        transport = new RtcHttpTransport(new RtcWire(endpoint), member.role,
                new OkHttpRtcClient(endpoint, auth.replace(member.tokens), tls.builder()),
                (leg, ice, muted) -> peers.publishCamera(ice, track), worker);
    }

    void start(String id) throws Exception {
        var opening = transport.open(id, CallMediaController.Leg.WHIP_CAMERA, false);
        session = opening.session;
        source.getCapturerObserver().onCapturerStarted(true);
        worker.scheduleAtFixedRate(this::frame, 0, 80, TimeUnit.MILLISECONDS);
        RealStackFixture.get(opening.ready, 35);
    }

    private void frame() {
        var buffer = JavaI420Buffer.allocate(320, 240);
        var y = buffer.getDataY();
        var u = buffer.getDataU();
        var v = buffer.getDataV();
        int step = count.incrementAndGet();
        for (int row = 0; row < 240; row++) {
            for (int col = 0; col < 320; col++) {
                y.put(row * buffer.getStrideY() + col, (byte) (((col + step * 8) / 40 % 2 == 0) ? 64 : 192));
            }
        }
        for (int row = 0; row < 120; row++) {
            for (int col = 0; col < 160; col++) {
                u.put(row * buffer.getStrideU() + col, (byte) 112);
                v.put(row * buffer.getStrideV() + col, (byte) 144);
            }
        }
        var frame = new VideoFrame(buffer, 0, System.nanoTime());
        try { source.getCapturerObserver().onFrameCaptured(frame); }
        finally { frame.release(); }
    }

    @Override public void close() throws Exception {
        try {
            // Stop the producer on its own worker before disposing any native resources.
            worker.submit(() -> {
                if (session != null) session.close();
                source.getCapturerObserver().onCapturerStopped();
                track.dispose();
                source.dispose();
                factory.dispose();
            }).get(8, TimeUnit.SECONDS);
        } finally { worker.shutdownNow(); }
    }
}
