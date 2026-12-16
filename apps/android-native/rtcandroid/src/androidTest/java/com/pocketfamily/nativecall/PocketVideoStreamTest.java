package com.pocketfamily.nativecall;

import static com.pocketfamily.nativecall.RealStackFixture.*;
import static org.junit.Assert.*;
import static org.junit.Assume.assumeTrue;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.net.URI;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.Test;
import org.junit.runner.RunWith;

/** Test-generated H.264 or HEVC video; no microphone grant, user camera, or family media. */
@RunWith(AndroidJUnit4.class)
public final class PocketVideoStreamTest {
    @Test public void decodesChangingPocketVideoAndDeletesOnlyItsWhepSession() throws Exception {
        var args = InstrumentationRegistry.getArguments();
        String invite = args.getString("pfStackVideoHome");
        assumeTrue("Requires the disposable MediaMTX video fixture", invite != null);
        String expectedCodec = args.getString("pfStackVideoCodec", "H264");
        assertTrue("Fixture codec must be H264 or H265", "H264".equals(expectedCodec) || "H265".equals(expectedCodec));
        assertEquals("https://127.0.0.1:18443", args.getString("pfStackOrigin"));
        URI origin = URI.create(args.getString("pfStackOrigin"));
        var tls = fixtureTls(args.getString("pfStackCa"));
        var pair = get(new PairingHttpGateway(tls.builder()).pair(origin, invite, "CI Pocket viewer"), 12);
        var auth = new AuthSession(token -> CompletableFuture.completedFuture(new AuthSession.Reply(401, null)));
        var binding = auth.replace(pair.tokens);
        var http = new OkHttpRtcClient(origin, binding, tls.builder());
        var deleted = new CompletableFuture<Integer>();
        var moving = new CompletableFuture<Void>();
        var count = new AtomicInteger();
        var firstChecksum = new AtomicLong(Long.MIN_VALUE);
        var context = InstrumentationRegistry.getInstrumentation().getTargetContext();

        RtcHttpTransport.Http observed = (method, url, headers, body) -> {
            if ("POST".equals(method)) {
                assertEquals("/api/rtc/whep/live/pocket4", url.getPath());
                assertTrue(body.contains("m=video ") && body.contains("a=recvonly"));
                assertFalse("Pocket preview does not negotiate microphone audio", body.contains("m=audio "));
            }
            return http.send(method, url, headers, body).thenApply(reply -> {
                if ("DELETE".equals(method)) deleted.complete(reply.status);
                return reply;
            });
        };

        try (var preview = new PocketVideoStream(context, pair, observed, frame -> {
            var picture = frame.getBuffer().toI420();
            if (picture == null) return;
            try {
                if (picture.getWidth() != 320 || picture.getHeight() != 240) return;
                var y = picture.getDataY();
                long sum = 1;
                for (int row = 0; row < 240; row += 12)
                    for (int col = 0; col < 320; col += 12)
                        sum = sum * 31 + (y.get(row * picture.getStrideY() + col) & 255);
                firstChecksum.compareAndSet(Long.MIN_VALUE, sum);
                if (count.incrementAndGet() >= 4 && sum != firstChecksum.get()) moving.complete(null);
            } finally {
                picture.release();
            }
        })) {
            var codecs = get(preview.supportedCodecs(), 12);
            assertTrue("An emulator " + expectedCodec + " decoder is required for this fixture: " + codecs,
                    codecs.stream().anyMatch(expectedCodec::equalsIgnoreCase));
            get(preview.ready(), 40);
            moving.get(10, TimeUnit.SECONDS);
        }
        // This goes through PocketFamily, whose authenticated DELETE returns 200 only
        // after the upstream deletion is confirmed (202 means cleanup still pending).
        assertEquals("Viewer close must confirm upstream WHEP cleanup", 200, (int) deleted.get(8, TimeUnit.SECONDS));
    }
}
