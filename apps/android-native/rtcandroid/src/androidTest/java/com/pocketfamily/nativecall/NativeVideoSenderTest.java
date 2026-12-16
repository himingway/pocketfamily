package com.pocketfamily.nativecall;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.util.List;
import java.util.concurrent.TimeUnit;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.webrtc.PeerConnectionFactory;
import org.webrtc.SoftwareVideoEncoderFactory;

import static org.junit.Assert.*;

@RunWith(AndroidJUnit4.class)
public final class NativeVideoSenderTest {
    // Transport and decoded-frame verification run separately against actual
    // MediaMTX, not through flaky ICE hairpinning within a single virtual NIC.
    @Test public void cameraOfferIsSendOnlyAndCloseDisablesTrack() throws Exception {
        var context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions
                .builder(context.getApplicationContext()).createInitializationOptions());
        var factory = PeerConnectionFactory.builder()
                .setVideoEncoderFactory(new SoftwareVideoEncoderFactory()).createPeerConnectionFactory();
        try {
            var source = factory.createVideoSource(false);
            try {
                var track = factory.createVideoTrack("ci-video-offer", source);
                try {
                    try (var publisher = NativeAudioPeer.videoSender(factory, List.of(), track)) {
                        String offer = publisher.offer().toCompletableFuture().get(12, TimeUnit.SECONDS);
                        assertTrue(offer.contains("m=video ") && offer.contains("a=sendonly"));
                        assertFalse("The camera leg must not acquire or negotiate a mic", offer.contains("m=audio "));
                    }
                    assertFalse("Closing the publish leg disables its camera track", track.enabled());
                } finally { track.dispose(); }
            } finally { source.dispose(); }
        } finally { factory.dispose(); }
    }
}
