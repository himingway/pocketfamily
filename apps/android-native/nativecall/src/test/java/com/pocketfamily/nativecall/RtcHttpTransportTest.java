package com.pocketfamily.nativecall;

import org.junit.After;
import org.junit.Test;
import java.net.URI;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import static org.junit.Assert.*;

public class RtcHttpTransportTest {
    private final ScheduledExecutorService clock = Executors.newSingleThreadScheduledExecutor();
    private static final String SDP = "v=0\r\ns=-\r\n";
    private static final String LOCATION = "/api/rtc/sessions/fixture";
    @After public void shutdown() { clock.shutdownNow(); }
    private static final class Peer implements RtcHttpTransport.Peer {
        final CompletableFuture<Void> answer = new CompletableFuture<>();
        boolean muted, closed;
        public CompletionStage<String> offer() { return CompletableFuture.completedFuture(SDP); }
        public CompletionStage<Void> applyAnswer(String sdp) { assertEquals(SDP, sdp); return answer; }
        public void setMuted(boolean muted) { this.muted = muted; }
        public void close() { closed = true; }
    }
    private static RtcHttpTransport.Reply reply(int n, String location, String tag, String body) {
        return new RtcHttpTransport.Reply(n, RtcWire.SDP, location, tag,
                Collections.singletonList("<stun:fixture.invalid>; rel=\"ice-server\""), body);
    }
    private RtcHttpTransport transport(Peer peer, RtcHttpTransport.Http http) {
        return new RtcHttpTransport(new RtcWire(URI.create("https://fixture.invalid")), RtcWire.Role.DAD,
                http, (leg, links, muted) -> {
                    assertTrue(links.get(0).startsWith("<stun:"));
                    peer.setMuted(muted);
                    return peer;
                }, clock);
    }

    @Test public void disabledCameraConfigurationIsNotConfusedWithAnUnpublishedPath() {
        for (boolean configured : List.of(false, true)) {
            var peer = new Peer();
            var calls = new ArrayList<String>();
            var camera = transport(peer, (method, uri, headers, body) -> {
                calls.add(method);
                assertEquals("/api/rtc/whep/camera/home", uri.getPath());
                assertEquals("call-a", headers.get(RtcWire.CAMERA_CALL_ID));
                if (configured && method.equals("OPTIONS"))
                    return CompletableFuture.completedFuture(reply(204, null, null, null));
                return CompletableFuture.completedFuture(new RtcHttpTransport.Reply(
                        404, "application/json", null, null, null, null, !configured));
            });
            var opening = camera.open("call-a", CallMediaController.Leg.WHEP_CAMERA, false);
            var error = (RtcHttpTransport.Failure) assertThrows(CompletionException.class,
                    () -> opening.ready.toCompletableFuture().join()).getCause();
            assertEquals(404, error.status);
            assertEquals(!configured, error.cameraNotConfigured);
            assertEquals(configured ? "post" : "options", error.phase);
            assertEquals(configured ? List.of("OPTIONS", "POST") : List.of("OPTIONS"), calls);
        }
    }

    @Test public void serialPatchesRequireAnswerAndUseLatestTag() {
        Peer peer = new Peer();
        List<String> trace = new ArrayList<>();
        CompletableFuture<RtcHttpTransport.Reply> firstPatch = new CompletableFuture<>();
        RtcHttpTransport transport = transport(peer, (method, uri, headers, body) -> {
            trace.add(method + ":" + uri.getPath());
            switch (method) {
                case "OPTIONS": return CompletableFuture.completedFuture(reply(204,null,null,null));
                case "POST":
                    assertEquals(RtcWire.SDP,headers.get("Content-Type"));
                    return CompletableFuture.completedFuture(reply(201,LOCATION,"\"a\"",SDP));
                case "PATCH":
                    assertEquals(RtcWire.ICE_FRAGMENT,headers.get("Content-Type"));
                    if ("first".equals(body)) {
                        assertEquals("\"a\"", headers.get("If-Match"));
                        return firstPatch;
                    }
                    assertEquals("\"b\"", headers.get("If-Match"));
                    return CompletableFuture.completedFuture(reply(204,null,null,null));
                default: return CompletableFuture.completedFuture(reply(200,null,null,null));
            }
        });
        var opening = transport.open("call", CallMediaController.Leg.WHIP_SEND, true);
        var handle = (RtcHttpTransport.Handle) opening.session;
        assertTrue(peer.muted);
        assertThrows(CompletionException.class, () -> handle.trickle("early").toCompletableFuture().join());
        peer.answer.complete(null);
        opening.ready.toCompletableFuture().join();
        var one = handle.trickle("first");
        var two = handle.trickle("second");
        assertEquals(3, trace.size());
        firstPatch.complete(reply(204,null,"\"b\"",null));
        one.toCompletableFuture().join();
        two.toCompletableFuture().join();
        handle.close();
        handle.close();
        assertTrue(peer.closed);
        assertEquals(Arrays.asList("OPTIONS:/api/rtc/whip/call/dad","POST:/api/rtc/whip/call/dad",
                "PATCH:"+LOCATION, "PATCH:"+LOCATION, "DELETE:"+LOCATION), trace);
    }

    @Test public void lateCreatedSessionIsDeletedWithoutApplyingAnswer() {
        Peer peer = new Peer();
        List<String> trace = new ArrayList<>();
        CompletableFuture<RtcHttpTransport.Reply> post = new CompletableFuture<>();
        var transport = transport(peer, (method, uri, headers, body) -> {
            trace.add(method + ":" + uri.getPath());
            if (method.equals("POST")) return post;
            return CompletableFuture.completedFuture(reply(204,null,null,null));
        });
        var opening = transport.open("call",CallMediaController.Leg.WHEP_PEER,false);
        opening.session.close();
        assertTrue(peer.closed);
        post.complete(reply(201,LOCATION,"\"a\"", SDP));
        assertThrows(CompletionException.class, () -> opening.ready.toCompletableFuture().join());
        assertEquals(Arrays.asList("OPTIONS:/api/rtc/whep/call/home","POST:/api/rtc/whep/call/home",
                "DELETE:"+LOCATION), trace);
    }

    @Test public void malformed201WithValidLocationIsCleanedUp() {
        Peer peer = new Peer();
        List<String> trace = new ArrayList<>();
        var transport = transport(peer, (method, uri, headers, body) -> {
            trace.add(method);
            return CompletableFuture.completedFuture(method.equals("POST") ? reply(201,LOCATION,null,null)
                    : reply(204,null,null,null));
        });
        var opening = transport.open("call",CallMediaController.Leg.WHEP_POCKET,false);
        assertThrows(CompletionException.class, () -> opening.ready.toCompletableFuture().join());
        assertTrue(peer.closed);
        assertEquals(Arrays.asList("OPTIONS","POST","DELETE"), trace);
    }
}
