package com.pocketfamily.nativecall;

import static org.junit.Assert.*;

import java.util.ArrayDeque;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import org.junit.Test;

public final class AuthSessionTest {
    private final ArrayDeque<String> invocations = new ArrayDeque<>();
    private CompletableFuture<AuthSession.Reply> response = new CompletableFuture<>();
    private final AuthSession auth = new AuthSession(refresh -> {
        invocations.add(refresh);
        return response;
    });

    @Test public void coalescesRefreshAndReusesRotatedAccessForLate401() {
        var binding = auth.replace(tokens("d1", "one"));
        var rejected = binding.snapshot();
        var first = binding.refreshAfter401(rejected).toCompletableFuture();
        var second = binding.refreshAfter401(rejected).toCompletableFuture();
        assertTrue(first.cancel(false));
        assertEquals(1, invocations.size());
        assertEquals("r-one", invocations.getFirst());
        response.complete(new AuthSession.Reply(200, tokens("d1", "two")));
        assertEquals("a-two", second.join().bearer());
        assertEquals("a-two", binding.refreshAfter401(rejected).toCompletableFuture().join().bearer());
        assertEquals(1, invocations.size());
    }

    @Test public void pairReplacementAndLateResponseStayInsideOldBinding() {
        var first = auth.replace(tokens("d1", "old"));
        var old = first.snapshot();
        var waiting = first.refreshAfter401(old).toCompletableFuture();
        var replacement = auth.replace(tokens("d2", "new"));
        auth.retire(first);
        response.complete(new AuthSession.Reply(200, tokens("d1", "late")));
        assertEquals(AuthSession.Failure.SIGNED_OUT, error(waiting));
        assertEquals(AuthSession.Failure.SIGNED_OUT,
                error(replacement.refreshAfter401(old).toCompletableFuture()));
        assertEquals("a-new", replacement.snapshot().bearer());
        assertThrows(AuthSession.Unavailable.class, first::snapshot);
    }

    @Test public void temporaryFailuresRetainCredentialsAndRevocationStopsAccess() {
        var binding = auth.replace(tokens("d1", "one"));
        var rejected = binding.snapshot();
        var pending = binding.refreshAfter401(rejected).toCompletableFuture();
        response.complete(new AuthSession.Reply(503, null));
        assertEquals(AuthSession.Failure.TEMPORARY, error(pending));
        assertSame(rejected, binding.snapshot());

        response = new CompletableFuture<>();
        var second = binding.refreshAfter401(rejected).toCompletableFuture();
        response.complete(new AuthSession.Reply(401, null));
        assertEquals(AuthSession.Failure.REVOKED, error(second));
        assertThrows(AuthSession.Unavailable.class, binding::snapshot);
    }

    @Test public void mismatchedDeviceReplyCannotBeInstalled() {
        var binding = auth.replace(tokens("d1", "one"));
        var first = binding.refreshAfter401(binding.snapshot()).toCompletableFuture();
        response.complete(new AuthSession.Reply(200, tokens("d2", "bad")));
        assertEquals(AuthSession.Failure.TEMPORARY, error(first));
        assertEquals("d1", binding.snapshot().deviceId());
        assertEquals("a-one", binding.snapshot().bearer());
    }

    @Test public void failedDurableRotationRetiresTheSpentCredential() {
        int[] clears = {0};
        var persisted = new AuthSession(refresh -> response, new AuthSession.Persistence() {
            @Override public void save(AuthSession.Tokens tokens) throws java.io.IOException {
                throw new java.io.IOException("simulated store error");
            }
            @Override public void clear() { clears[0]++; }
        });
        var binding = persisted.replace(tokens("d1", "one"));
        var pending = binding.refreshAfter401(binding.snapshot()).toCompletableFuture();
        response.complete(new AuthSession.Reply(200, tokens("d1", "two")));
        assertEquals(AuthSession.Failure.SIGNED_OUT, error(pending));
        assertEquals(1, clears[0]);
        assertThrows(AuthSession.Unavailable.class, binding::snapshot);
    }

    private static AuthSession.Failure error(CompletableFuture<?> future) {
        return ((AuthSession.Unavailable) assertThrows(CompletionException.class, future::join).getCause()).failure();
    }
    private static AuthSession.Tokens tokens(String device, String suffix) {
        return new AuthSession.Tokens(device, "a-" + suffix, "r-" + suffix);
    }
}
