package com.pocketfamily.nativecall;

import static org.junit.Assert.*;

import org.junit.Test;

public final class PocketPreviewRecoveryTest {
    @Test public void missingPublisherGetsBoundedTimeButOtherFailuresDoNot() {
        var policy = new PocketPreviewRecovery();
        long elapsed = 0;
        int attempts = 0;
        Long delay;
        while ((delay = policy.nextDelay(404, 5000 + elapsed)) != null) {
            assertTrue(delay >= 1500 && delay <= 4500);
            assertTrue(++attempts <= 8);
            elapsed += delay;
        }
        assertTrue("An 8-second late publisher must still get a retry", elapsed >= 8000);
        assertTrue(elapsed <= 30000);
        assertNull(policy.nextDelay(404, 35000));
        for (Integer status : new Integer[] {null, 0, 400, 401, 403, 409, 503}) {
            policy.reset();
            assertEquals(Long.valueOf(1500), policy.nextDelay(status, 0));
            assertEquals(Long.valueOf(3000), policy.nextDelay(status, 1500));
            assertNull(policy.nextDelay(status, 4500));
        }
    }

    @Test public void stablePlaybackRestoresBudgetButSingleOrBriefFramesDoNot() {
        var policy = new PocketPreviewRecovery();
        assertFalse(policy.getRetrying());
        policy.nextDelay(404, 1000);
        policy.nextDelay(null, 3000);
        policy.nextDelay(null, 6000);
        policy.playback(7000, 7000);
        policy.playback(7000, 13499);
        assertTrue(policy.getRetrying());
        assertNull(policy.nextDelay(null, 13500));
        assertNull(policy.nextDelay(404, 30600));
        policy.playback(7000, 13500);
        assertFalse(policy.getRetrying());
        assertEquals(Long.valueOf(1500), policy.nextDelay(null, 50000));
        assertEquals(Long.valueOf(1500), policy.nextDelay(404, 60000));
        assertNull(policy.nextDelay(404, 59000));
    }
}
