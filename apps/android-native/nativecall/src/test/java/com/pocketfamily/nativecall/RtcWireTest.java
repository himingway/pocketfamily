package com.pocketfamily.nativecall;

import static org.junit.Assert.*;
import java.net.URI;
import org.junit.Test;

public final class RtcWireTest {
    private final RtcWire wire = new RtcWire(URI.create("https://family.example:443"));

    @Test public void separatesOwnPublishPeerPlaybackAndPocket() {
        assertEquals("/api/rtc/whip/call/home", route(RtcWire.Role.HOME, CallMediaController.Leg.WHIP_SEND));
        assertEquals("/api/rtc/whep/call/dad", route(RtcWire.Role.HOME, CallMediaController.Leg.WHEP_PEER));
        assertEquals("/api/rtc/whep/call/home", route(RtcWire.Role.DAD, CallMediaController.Leg.WHEP_PEER));
        assertEquals("/api/rtc/whep/live/pocket4", route(RtcWire.Role.DAD, CallMediaController.Leg.WHEP_POCKET));
    }

    @Test public void acceptsReturnedLocationOnlyInsideExactAuthenticatedOrigin() {
        String valid = "/api/rtc/sessions/Test_A-1";
        assertEquals(valid, wire.sessionLocation(valid).getRawPath());
        assertEquals(valid, wire.sessionLocation("https://FAMILY.EXAMPLE" + valid).getRawPath());
        for (String address : new String[] {
                "//family.example" + valid, "https://elsewhere.invalid" + valid,
                "http://family.example" + valid, "https://family.example:8443" + valid,
                "https://user@family.example" + valid, valid + "?a=1", valid + "#x",
                valid + "/extra", "/api/rtc/sessions/../auth/refresh",
                "/api/rtc/sessions/%2f", "/api/auth/refresh"}) {
            assertThrows(address, IllegalArgumentException.class, () -> wire.sessionLocation(address));
        }
    }

    @Test public void requires201SdpAndSafeETag() {
        String answer = "v=0\r\n";
        String url = "/api/rtc/sessions/test";
        assertEquals("*", wire.parseCreated(201, "application/sdp", url, null, answer).ifMatch);
        assertEquals("\"server123\"", wire.parseCreated(201, "Application/SDP; charset=utf-8",
                url, "\"server123\"", answer).ifMatch);
        assertThrows(IllegalArgumentException.class, () -> wire.parseCreated(200, RtcWire.SDP, url, null, answer));
        assertThrows(IllegalArgumentException.class, () -> wire.parseCreated(201, "text/html", url, null, answer));
        assertThrows(IllegalArgumentException.class, () -> wire.parseCreated(201, RtcWire.SDP, url, "bad\r\n", answer));
        assertThrows(IllegalArgumentException.class, () -> wire.parseCreated(201, RtcWire.SDP, url, null, "{}"));
    }

    private String route(RtcWire.Role role, CallMediaController.Leg leg) {
        return wire.endpoint(role, leg).getRawPath();
    }
    @org.junit.Test public void cameraSidecarUsesExactCallHeaderOnlyOnCameraAdmission() {
        var wire = new RtcWire(java.net.URI.create("https://family.test"));
        var own = CallMediaController.Leg.WHIP_CAMERA;
        var peer = CallMediaController.Leg.WHEP_CAMERA;
        org.junit.Assert.assertEquals("/api/rtc/whip/camera/home", wire.endpoint(RtcWire.Role.HOME, own).getPath());
        org.junit.Assert.assertEquals("/api/rtc/whep/camera/dad", wire.endpoint(RtcWire.Role.HOME, peer).getPath());
        org.junit.Assert.assertEquals("call-a", RtcWire.openHeaders(peer, "call-a").get(RtcWire.CAMERA_CALL_ID));
        org.junit.Assert.assertTrue(RtcWire.openHeaders(CallMediaController.Leg.WHIP_SEND, "call-a").isEmpty());
        org.junit.Assert.assertThrows(IllegalArgumentException.class, () -> RtcWire.openHeaders(own, null));
        org.junit.Assert.assertThrows(IllegalArgumentException.class, () -> RtcWire.openHeaders(own, "bad\r\nID"));
    }
}
