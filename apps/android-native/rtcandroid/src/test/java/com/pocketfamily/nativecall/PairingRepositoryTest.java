package com.pocketfamily.nativecall;

import java.net.URI;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.TimeUnit;
import org.junit.Test;
import static org.junit.Assert.*;

public final class PairingRepositoryTest {
    private static final URI ENDPOINT = URI.create("https://family.invalid");
    private static AuthSession.Tokens tokens(String generation) {
        return new AuthSession.Tokens("fixture-device", "bearer-" + generation, "refresh-" + generation);
    }
    private static DevicePairing pairing(String generation) {
        return new DevicePairing(ENDPOINT, RtcWire.Role.HOME, tokens(generation));
    }
    private static <T> T get(CompletionStage<T> stage) throws Exception {
        return stage.toCompletableFuture().get(3, TimeUnit.SECONDS);
    }

    static final class Memory implements PairingRepository.Store {
        DevicePairing saved;
        @Override public DevicePairing load() { return saved; }
        @Override public void save(DevicePairing value, boolean newPairing) { saved = value; }
        @Override public void clear() { saved = null; }
    }

    @Test public void departingUiDoesNotCancelDelayAfterInviteWasConsumed() throws Exception {
        var store = new Memory();
        var network = new CompletableFuture<DevicePairing>();
        var repository = new PairingRepository(store, (origin, invite) -> network,
                origin -> refresh -> { throw new AssertionError("No refresh asked"); }, Runnable::run);
        assertNull(get(repository.current()));
        var oldUi = repository.pair(ENDPOINT, "one-shot-test-code").toCompletableFuture();
        assertTrue(oldUi.cancel(false));
        var reopened = repository.current();
        assertFalse(reopened.toCompletableFuture().isDone());
        network.complete(pairing("fresh"));
        assertSame(store.saved, get(reopened).getDevice());
        assertEquals("bearer-fresh", get(repository.current()).getBinding().snapshot().bearer());
    }

    @Test public void newUiUsesSuccessfulRotationEvenIfOldServiceHasGone() throws Exception {
        var store = new Memory();
        store.saved = pairing("old");
        var response = new CompletableFuture<AuthSession.Reply>();
        var repository = new PairingRepository(store, (origin, invite) -> {
            throw new AssertionError("No exchange asked");
        }, origin -> refresh -> response, Runnable::run);
        var original = get(repository.current());
        var binding = original.getBinding();
        var oldUi = binding.refreshAfter401(binding.snapshot()).toCompletableFuture();
        assertTrue(oldUi.cancel(false));
        assertSame(binding, get(repository.current()).getBinding());
        response.complete(new AuthSession.Reply(200, tokens("rotated")));
        assertEquals("refresh-rotated", store.saved.tokens.refresh());
        assertEquals("bearer-rotated", get(repository.current()).getBinding().snapshot().bearer());
    }

    @Test public void explicitlyForgettingPairingStillFencesAnOldRotation() throws Exception {
        var store = new Memory();
        store.saved = pairing("old");
        var response = new CompletableFuture<AuthSession.Reply>();
        var repository = new PairingRepository(store, (origin, invite) -> {
            throw new AssertionError("No exchange asked");
        }, origin -> refresh -> response, Runnable::run);
        var owner = get(repository.current());
        var binding = owner.getBinding();
        binding.refreshAfter401(binding.snapshot());
        get(repository.forget(owner));
        response.complete(new AuthSession.Reply(200, tokens("too-late")));
        assertNull(store.saved);
        assertNull(get(repository.current()));
        assertThrows(AuthSession.Unavailable.class, binding::snapshot);
    }
}
