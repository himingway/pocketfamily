package com.pocketfamily.nativeapp;

import static org.junit.Assert.*;

import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.content.pm.ServiceInfo;
import android.os.IBinder;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public final class VoiceCallServiceTest {
    @Test public void boundUnpairedServiceDoesNotArmMicrophoneForegroundMode() throws Exception {
        var instrumentation = InstrumentationRegistry.getInstrumentation();
        Context app = instrumentation.getTargetContext();
        ComponentName name = new ComponentName(app, VoiceCallService.class);
        ServiceInfo descriptor = app.getPackageManager().getServiceInfo(name, 0);
        assertFalse("Only the package itself may start its microphone service", descriptor.exported);
        assertEquals(ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE, descriptor.getForegroundServiceType());
        CompletableFuture<VoiceCallService.State> initial = new CompletableFuture<>();
        CompletableFuture<VoiceCallService.LocalBinder> attached = new CompletableFuture<>();
        VoiceCallService.Observer observer = state -> {
            if (!state.loading) initial.complete(state);
        };
        ServiceConnection client = new ServiceConnection() {
            @Override public void onServiceConnected(ComponentName component, IBinder raw) {
                var binding = (VoiceCallService.LocalBinder) raw;
                binding.attach(observer);
                attached.complete(binding);
            }
            @Override public void onServiceDisconnected(ComponentName component) { }
        };
        assertTrue(app.bindService(new Intent(app, VoiceCallService.class), client, Context.BIND_AUTO_CREATE));
        try {
            VoiceCallService.State unpaired = initial.get(6, TimeUnit.SECONDS);
            assertNull(unpaired.host);
            assertFalse(unpaired.backgroundEnabled);
            VoiceCallService.LocalBinder binding = attached.get(2, TimeUnit.SECONDS);
            CompletableFuture<VoiceCallService.State> after = new CompletableFuture<>();
            instrumentation.runOnMainSync(() -> {
                binding.begin(false);
                binding.attach(after::complete);
            });
            assertFalse("An unpaired bind plus call request still may not start capture",
                    after.get(2, TimeUnit.SECONDS).backgroundEnabled);
        } finally {
            app.unbindService(client);
        }
    }
}
