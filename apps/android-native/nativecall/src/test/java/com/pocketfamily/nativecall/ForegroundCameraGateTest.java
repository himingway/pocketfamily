package com.pocketfamily.nativecall;

import java.util.concurrent.atomic.AtomicInteger;

import org.junit.Test;
import static org.junit.Assert.*;

public final class ForegroundCameraGateTest {
    @Test public void onlyExplicitForegroundActionAndPermissionCanStart() {
        try (var gate = new ForegroundCameraGate()) {
            gate.update(null, true);
            assertNull(gate.request());
            gate.update("call-a", false);
            assertNull(gate.request());
            gate.update("call-a", true);
            var ticket = gate.request();
            assertNotNull(ticket);
            assertNull(gate.request());
            assertFalse(gate.begin(ticket));
            assertFalse(gate.permissionResult(ticket, false));
            assertFalse(gate.permissionResult(ticket, true));
            assertFalse(gate.begin(ticket));
            var second = gate.request();
            assertNotNull(second);
            assertTrue(gate.permissionResult(second, true));
            assertTrue(gate.begin(second));
            assertFalse(gate.begin(second));
        }
    }

    @Test public void backgroundRevokesPermissionTicketAndRetiresLateCapture() {
        try (var gate = new ForegroundCameraGate()) {
            gate.update("call-a", true);
            var pending = gate.request();
            gate.update("call-a", false);
            gate.update("call-a", true);
            assertFalse(gate.permissionResult(pending, true));
            var opening = gate.request();
            assertTrue(gate.permissionResult(opening, true));
            assertTrue(gate.begin(opening));
            gate.update("call-a", false);
            var closes = new AtomicInteger();
            assertFalse(gate.attach(opening, true, closes::incrementAndGet));
            assertEquals(1, closes.get());
            gate.update("call-a", true);
            assertFalse(gate.begin(opening));
        }
    }

    @Test public void interruptedCameraRetryUsesOnlyTheOriginalForegroundConsent() {
        try (var gate = new ForegroundCameraGate()) {
            gate.update("call-a", true);
            var first = gate.request();
            var closes = new AtomicInteger();
            assertTrue(gate.permissionResult(first, true));
            assertTrue(gate.begin(first));
            assertTrue(gate.attach(first, true, closes::incrementAndGet));
            assertTrue(gate.retry(first));
            assertEquals(1, closes.get());
            assertFalse(gate.retry(first)); // Already retired.
            assertTrue(gate.begin(first));
            assertTrue(gate.attach(first, true, closes::incrementAndGet));
            assertTrue(gate.retry(first));
            gate.update("call-b", true);
            assertFalse(gate.begin(first));
            assertNotNull(gate.request());
            assertEquals(2, closes.get());
        }
    }

    @Test public void cameraPermissionRevocationAndCallReplacementNeverLeakCapture() {
        var gate = new ForegroundCameraGate();
        gate.update("call-a", true);
        var revoked = gate.request();
        assertTrue(gate.permissionResult(revoked, true));
        assertTrue(gate.begin(revoked));
        var deniedCloses = new AtomicInteger();
        assertFalse(gate.attach(revoked, false, deniedCloses::incrementAndGet));
        assertEquals(1, deniedCloses.get());

        var first = gate.request();
        assertTrue(gate.permissionResult(first, true));
        assertTrue(gate.begin(first));
        var firstCloses = new AtomicInteger();
        assertTrue(gate.attach(first, true, firstCloses::incrementAndGet));
        gate.update("call-b", true);
        assertEquals(1, firstCloses.get());

        var second = gate.request();
        gate.failed(first);
        assertTrue(gate.permissionResult(second, true));
        assertTrue(gate.begin(second));
        var secondCloses = new AtomicInteger();
        assertTrue(gate.attach(second, true, secondCloses::incrementAndGet));
        gate.close();
        gate.close();
        assertEquals(1, secondCloses.get());
        gate.update("call-c", true);
        assertNull(gate.request());
    }
}
