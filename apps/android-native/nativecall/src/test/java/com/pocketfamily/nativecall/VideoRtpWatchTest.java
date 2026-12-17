package com.pocketfamily.nativecall;

import org.junit.Test;
import static org.junit.Assert.*;
import static com.pocketfamily.nativecall.VideoRtpWatch.State.*;

public final class VideoRtpWatchTest {
    @Test public void cameraFramesOrConnectionAloneNeverCountAsSending() {
        var watch = new VideoRtpWatch(1000, 12000);
        assertEquals(WAITING, watch.update(1100, null));
        assertEquals(WAITING, watch.update(2000, new VideoRtpWatch.Sample("stream", 200, 0)));
        assertEquals(STALLED, watch.update(13000, new VideoRtpWatch.Sample("stream", 220, 0)));
    }

    @Test public void progressRequiresBothCountersAndStallsWithoutThem() {
        var watch = new VideoRtpWatch(1000, 12000);
        assertEquals(FLOWING, watch.update(3000, new VideoRtpWatch.Sample("stream", 2, 9)));
        assertEquals(FLOWING, watch.update(9000, new VideoRtpWatch.Sample("stream", 45, 9)));
        assertEquals(FLOWING, watch.update(10000, new VideoRtpWatch.Sample("stream", 45, 99)));
        assertEquals(STALLED, watch.update(22000, new VideoRtpWatch.Sample("stream", 46, 99)));
    }
}
