package com.pocketfamily.nativecall;

import static org.junit.Assert.*;

import android.content.Context;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.File;
import java.io.RandomAccessFile;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public final class PairingVaultTest {
    @Test public void encryptedPairingRoundTripAndTamperDetection() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        assertEquals("Only touch credentials in the test package", "com.pocketfamily.rtcandroid.test",
                context.getPackageName());
        PairingVault vault = new PairingVault(context);
        File persisted = new File(context.getNoBackupFilesDir(), "pocketfamily-device.v1");
        vault.clear();
        try {
            assertNull(vault.load());
            String refresh = "test-refresh-not-a-real-secret";
            String access = "test-access-not-a-real-secret";
            DevicePairing profile = new DevicePairing(URI.create("https://family.invalid"),
                    RtcWire.Role.HOME, new AuthSession.Tokens("test-device", access, refresh));
            vault.store(profile);
            byte[] first = Files.readAllBytes(persisted.toPath());
            String opaque = new String(first, StandardCharsets.ISO_8859_1);
            assertFalse(opaque.contains(access));
            assertFalse(opaque.contains(refresh));
            vault.store(profile);
            assertFalse("Repeat save must produce a new nonce",
                    java.util.Arrays.equals(first, Files.readAllBytes(persisted.toPath())));

            DevicePairing restored = new PairingVault(context).load();
            assertNotNull(restored);
            assertEquals(profile.origin, restored.origin);
            assertEquals(profile.role, restored.role);
            assertEquals("test-device", restored.tokens.deviceId());
            assertEquals(access, restored.tokens.access());
            assertEquals(refresh, restored.tokens.refresh());

            try (RandomAccessFile file = new RandomAccessFile(persisted, "rw")) {
                long last = file.length() - 1;
                file.seek(last);
                int before = file.read();
                file.seek(last);
                file.write(before ^ 1);
            }
            assertThrows(java.io.IOException.class, vault::load);
        } finally {
            vault.clear();
        }
        assertNull(vault.load());
    }

    @Test public void mapsPairingRoleFromServerAndRejectsInvalidRole() throws Exception {
        URI origin = URI.create("https://family.invalid");
        String json = "{\"device\":{\"id\":\"sim-device\",\"role\":\"home\"},"
                + "\"accessToken\":\"sim-access\",\"refreshToken\":\"sim-refresh\"}";
        DevicePairing profile = PairingHttpGateway.decode(origin, json);
        assertEquals(RtcWire.Role.HOME, profile.role);
        assertEquals("sim-device", profile.tokens.deviceId());
        assertThrows(IllegalArgumentException.class,
                () -> PairingHttpGateway.decode(origin, json.replace("\"home\"", "\"admin\"")));
    }
}
