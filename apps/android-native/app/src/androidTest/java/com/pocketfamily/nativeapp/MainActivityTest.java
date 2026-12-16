package com.pocketfamily.nativeapp;

import static org.junit.Assert.*;

import android.app.Instrumentation;
import android.os.SystemClock;
import android.view.View;
import android.widget.EditText;
import android.widget.TextView;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public final class MainActivityTest {
    @Test public void cleanLaunchShowsNativePairingAndDoesNotAutoPair() {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            Instrumentation instr = InstrumentationRegistry.getInstrumentation();
            instr.waitForIdleSync();
            boolean[] ready = {false};
            long deadline = SystemClock.uptimeMillis() + 8000;
            do {
                scenario.onActivity(activity -> {
                    View screen = activity.getWindow().getDecorView();
                    EditText address = screen.findViewWithTag("native_pairing_origin");
                    TextView status = screen.findViewWithTag("native_pairing_status");
                    ready[0] = address != null && address.isShown() && status != null
                            && status.getText().toString().contains("配对码");
                    if (ready[0]) {
                        assertEquals("", address.getText().toString());
                        assertFalse(containsWebView(screen));
                    }
                });
                if (!ready[0]) SystemClock.sleep(80);
            } while (!ready[0] && SystemClock.uptimeMillis() < deadline);
            assertTrue("Expected native pairing screen before any credentials", ready[0]);
        }
    }
    private static boolean containsWebView(View view) {
        if (view instanceof android.webkit.WebView) return true;
        if (view instanceof android.view.ViewGroup group) {
            for (int i = 0; i < group.getChildCount(); i++) {
                if (containsWebView(group.getChildAt(i))) return true;
            }
        }
        return false;
    }
}
