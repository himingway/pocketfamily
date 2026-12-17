package com.pocketfamily.nativecall;

import static org.junit.Assert.*;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public final class VoiceEndJournalTest {
    @Rule public TemporaryFolder folder = new TemporaryFolder();
    private static final long NOW = 1_800_000_000_000L, TTL = 7_200_000L;
    private static final URI ORIGIN = URI.create("https://family.invalid");
    private static final String CALL = "fixture-unique-call";
    private VoiceEndJournal create() {
        return new VoiceEndJournal(folder.getRoot(), ORIGIN, RtcWire.Role.HOME, "fixture-device");
    }

    @Test public void restoresOnceAcrossServiceRecreationAndClearsOnConfirmation() throws Exception {
        create().remember(CALL, NOW);
        var files = folder.getRoot().listFiles();
        assertEquals(1, files.length);
        byte[] bytes = Files.readAllBytes(files[0].toPath());
        assertEquals(40, bytes.length);
        String raw = new String(bytes, java.nio.charset.StandardCharsets.ISO_8859_1);
        for (String value : new String[]{CALL, "fixture-device", ORIGIN.getHost()}) assertFalse(raw.contains(value));
        var reloaded = create();
        assertTrue(reloaded.restore(CALL, NOW + TTL - 1));
        assertFalse(reloaded.restore(CALL, NOW + TTL - 1));
        reloaded.confirmed();
        assertFalse(create().restore(CALL, NOW + 5));
    }

    @Test public void unboundCancellationOnlyMatchesItsExactOriginatingAttempt() {
        String attempt = new OutboundCallAttempt().getId();
        create().rememberAttempt(attempt, NOW);
        assertTrue(create().restore("arrived-after-close", NOW + 1, attempt));
        create().rememberAttempt(attempt, NOW);
        assertFalse(create().restore("other-call", NOW + 1, new OutboundCallAttempt().getId()));
        create().rememberAttempt(attempt, NOW);
        assertFalse(create().restore(attempt, NOW + 1)); // Scope is not an ordinary call ID.
    }

    @Test public void invalidOrUnrelatedFirstSnapshotNeverEndsAnotherCall() throws Exception {
        for (String other : new String[]{null, "new-call"}) {
            create().remember(CALL, NOW);
            var restored = create();
            assertFalse(restored.restore(other, NOW + 1));
            assertFalse(restored.restore(CALL, NOW + 2));
            assertFalse(create().restore(CALL, NOW + 2));
        }
        for (var other : new VoiceEndJournal[]{
                new VoiceEndJournal(folder.getRoot(), ORIGIN, RtcWire.Role.DAD, "fixture-device"),
                new VoiceEndJournal(folder.getRoot(), ORIGIN, RtcWire.Role.HOME, "new-device"),
                new VoiceEndJournal(folder.getRoot(), URI.create("https://other.invalid"), RtcWire.Role.HOME, "fixture-device")}) {
            create().remember(CALL, NOW);
            assertFalse(other.restore(CALL, NOW + 1));
        }
        for (long now : new long[]{NOW - 1, NOW + TTL, NOW + TTL + 1}) {
            create().remember(CALL, NOW);
            assertFalse(create().restore(CALL, now));
        }
        create().remember(CALL, NOW);
        var retired = create();
        VoiceEndJournal.clear(folder.getRoot());
        assertFalse(create().restore(CALL, NOW + 1));
        create().remember("fresh", NOW + 1);
        retired.remember(CALL, NOW + 2);
        assertTrue(create().restore("fresh", NOW + 3));
    }

    @Test public void staleAcknowledgementAndCorruptOrUnavailableStorageAreSafe() throws Exception {
        var previous = create();
        previous.remember("old-call", NOW);
        create().remember(CALL, NOW + 1);
        previous.confirmed();
        assertTrue(create().restore(CALL, NOW + 2));
        Path path = folder.getRoot().listFiles()[0].toPath();
        byte[] bytes = Files.readAllBytes(path);
        bytes[20] ^= 1;
        Files.write(path, bytes);
        assertFalse(create().restore(CALL, NOW + 3));
        Files.write(path, Arrays.copyOf(bytes, 16));
        assertFalse(create().restore(CALL, NOW + 3));
        var unavailable = new VoiceEndJournal(folder.newFile(), ORIGIN, RtcWire.Role.HOME, "fixture-device");
        unavailable.remember(CALL, NOW);
        assertFalse(unavailable.restore(CALL, NOW + 1));
        unavailable.confirmed();
    }
}
