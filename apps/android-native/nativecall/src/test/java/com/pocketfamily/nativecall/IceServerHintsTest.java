package com.pocketfamily.nativecall;

import static org.junit.Assert.*;
import java.util.Arrays;
import java.util.Collections;
import org.junit.Test;

public final class IceServerHintsTest {
    @Test public void parsesStunAndPasswordTurnWithoutSplittingQuotedCredentials() {
        String header = "<stun:stun.example:3478>; rel=\"ice-server\", "
                + "<turns:relay.example:5349?transport=tcp>; rel=ice-server; username=\"user,1\"; "
                + "credential=\"secret;2\"; credential-type=password";
        var hints = IceServerHints.parse(Collections.singletonList(header));
        assertEquals(2, hints.size());
        assertEquals("stun:stun.example:3478", hints.get(0).uri);
        assertNull(hints.get(0).credential);
        assertEquals("user,1", hints.get(1).username);
        assertEquals("secret;2", hints.get(1).credential);
    }
    @Test public void rejectsOtherLinksAndUnsupportedCredentialsWithoutAnyDefaultServer() {
        assertTrue(IceServerHints.parse(Arrays.asList(
                "<https://should-not-fetch.example>; rel=ice-server",
                "<stun:publisher.example:3478>; rel=related",
                "<turn:relay.example>; rel=ice-server; username=u",
                "<turn:relay.example>; rel=ice-server; username=u; credential=c; credential-type=oauth",
                "<stun:user@stun.example>; rel=ice-server",
                "<stun:stun.example#fragment>; rel=ice-server")).isEmpty());
    }
}
