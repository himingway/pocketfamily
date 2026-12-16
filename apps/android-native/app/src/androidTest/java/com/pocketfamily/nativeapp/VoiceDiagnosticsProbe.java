package com.pocketfamily.nativeapp;

import androidx.test.core.app.ActivityScenario;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/** Test-side observation only; never attaches a second service binding. */
public final class VoiceDiagnosticsProbe {
    private VoiceDiagnosticsProbe() {}
    public static long receivedBytes(ActivityScenario<MainActivity> activity) throws Exception {
        var sample = new AtomicReference<CompletionStage<Long>>();
        activity.onActivity(ui -> sample.set(ui.receivedAudioBytes()));
        return sample.get().toCompletableFuture().get(3, TimeUnit.SECONDS);
    }
}
