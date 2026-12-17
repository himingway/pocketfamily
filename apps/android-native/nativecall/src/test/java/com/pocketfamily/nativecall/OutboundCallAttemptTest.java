package com.pocketfamily.nativecall;

import org.junit.Test;
import static org.junit.Assert.*;

public final class OutboundCallAttemptTest {
    @Test public void onlyExactAttemptCanAuthorizeNewServerSnapshot() {
        var first = new OutboundCallAttempt();
        var next = new OutboundCallAttempt();
        assertTrue(OutboundCallAttempt.Companion.validId(first.getId()));
        assertTrue(first.approves(first.getId(), false));
        assertFalse(first.approves(next.getId(), true));
        assertFalse(first.approves(null, false));
        assertTrue(first.approves(null, true)); // One bound legacy voice ring only.
    }

    @Test public void cancelIsNeverApprovalAndCanReconcileOnceOnEachConnection() {
        var first = new OutboundCallAttempt();
        var next = new OutboundCallAttempt();
        assertFalse(first.cancelIfDue(1));
        first.cancel();
        assertFalse(first.approves(first.getId(), true));
        assertFalse(first.approves(null, true));
        assertTrue(first.cancelIfDue(1));
        assertFalse(first.cancelIfDue(1));
        assertTrue(first.cancelIfDue(2));
        assertFalse(next.matches(first.getId()));
    }
}
