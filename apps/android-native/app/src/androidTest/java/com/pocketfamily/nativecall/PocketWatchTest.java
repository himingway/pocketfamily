package com.pocketfamily.nativecall;

import static com.pocketfamily.nativecall.RealStackFixture.*;
import static org.junit.Assert.*;
import static org.junit.Assume.assumeTrue;

import android.Manifest;
import android.app.NotificationManager;
import android.app.UiAutomation;
import android.content.Context;
import android.content.res.Configuration;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Rect;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.util.Log;
import android.view.PixelCopy;
import android.view.SurfaceView;
import android.view.View;
import android.view.WindowInsets;
import android.widget.Button;
import android.widget.TextView;
import androidx.lifecycle.Lifecycle;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import com.pocketfamily.nativeapp.MainActivity;
import java.net.URI;
import java.util.ArrayList;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.webrtc.SurfaceViewRenderer;

/** No voice call or capture grants. Observe the real foreground view and isolated MediaMTX. */
@RunWith(AndroidJUnit4.class)
public final class PocketWatchTest {
    private OkHttpClient control;
    private String key;
    private Context context;

    @Test public void pairedHomeCanWatchLatePocketAndReopenWithoutCapturePermissions() throws Exception {
        var args = InstrumentationRegistry.getArguments();
        assumeTrue("Requires the isolated watch-only runner", "true".equals(args.getString("pfStackWatchOnly")));
        context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        assertEquals("com.pocketfamily.nativeapp.fixture", context.getPackageName());
        assertEquals("https://127.0.0.1:18443", args.getString("pfStackOrigin"));
        var tls = fixtureTls(args.getString("pfStackCa"));
        control = tls.builder().followRedirects(false).followSslRedirects(false)
                .callTimeout(4, TimeUnit.SECONDS).build();
        key = args.getString("pfStackFaultKey");
        assertNotNull(key);
        var vault = new PairingVault(context);
        assertNull(vault.load());
        var home = get(new PairingHttpGateway(tls.builder()).pair(URI.create(args.getString("pfStackOrigin")),
                args.getString("pfStackAppHome"), "CI home watch only"), 12);
        assertEquals(RtcWire.Role.HOME, home.role);
        vault.store(home);
        var automation = InstrumentationRegistry.getInstrumentation().getUiAutomation();
        try {
            assertTrue(automation.setRotation(UiAutomation.ROTATION_FREEZE_0));
            noCapture();
            assertTrue(state(false, 0));
            shell("input keyevent KEYCODE_WAKEUP");
            shell("wm dismiss-keyguard");
            long launched = SystemClock.elapsedRealtime();
            try (var app = ActivityScenario.launch(MainActivity.class)) {
                await("Saved pairing enables a single watch tap", 18, () -> button(app, "观看 Pocket 4", false));
                long tapped = SystemClock.elapsedRealtime();
                assertTrue(button(app, "观看 Pocket 4", true));
                await("No publisher must be handled as a waiting state", 18,
                        () -> status(app, "正在等待 Pocket 4 推流"));
                // Deliberately longer than the old two retries (1.5 s + 3 s).
                Thread.sleep(8500);
                assertTrue("Must not give up or require another tap", button(app, "关闭 Pocket 4", false));
                assertTrue(state(false, 0));
                noCapture();
                long published = SystemClock.elapsedRealtime();
                change("start");
                playing(app);
                long firstMotion = SystemClock.elapsedRealtime();
                Log.i("PocketWatch", "paired launch to tap ms=" + (tapped - launched)
                        + " late publisher withheld ms=" + (published - tapped)
                        + " publish request to moving pixels ms=" + (firstMotion - published));

                // Check a separate mid-stream loss after sustained motion, without re-tapping.
                Thread.sleep(9000);
                movingSurface(app);
                change("stop");
                await("Synthetic source and viewer must go away", 12, () -> state(false, 0));
                await("Stalled playback must retry the missing live path", 24,
                        () -> status(app, "正在等待 Pocket 4 推流"));
                change("start");
                playing(app);

                checkFullscreen(app);
                assertTrue(button(app, "全屏", true));
                await("Fullscreen before pressing Home", 12,
                        () -> landscape(app) && button(app, "退出全屏", false) && coversUsableWindow(app));
                shell("input keyevent KEYCODE_HOME");
                await("Home must stop the foreground Activity", 12,
                        () -> app.getState() == Lifecycle.State.CREATED);
                await("Home must release the WHEP reader without stopping the source", 6,
                        () -> state(true, 0));
                noCapture();
                // NEW_TASK | SINGLE_TOP returns to the same stopped task.
                shell("am start -W -f 0x30000000 -n com.pocketfamily.nativeapp.fixture/com.pocketfamily.nativeapp.MainActivity");
                await("The paired screen must reopen in watch-off state", 18,
                        () -> app.getState() == Lifecycle.State.RESUMED && button(app, "观看 Pocket 4", false));
                assertTrue(state(true, 0));
                long reopened = SystemClock.elapsedRealtime();
                assertTrue(button(app, "观看 Pocket 4", true));
                playing(app);
                Log.i("PocketWatch", "return tap to moving pixels ms=" + (SystemClock.elapsedRealtime() - reopened));
                assertTrue(button(app, "关闭 Pocket 4", true));
                await("Explicit close must release the viewer", 6, () -> state(true, 0));

                // A cancelled wait must not open a viewer later even if the publisher returns.
                change("stop");
                await("Publisher stopped before cancel case", 12, () -> state(false, 0));
                assertTrue(button(app, "观看 Pocket 4", true));
                await("Fresh request waits for Pocket", 18, () -> status(app, "正在等待 Pocket 4 推流"));
                assertTrue(button(app, "关闭 Pocket 4", true));
                change("start");
                await("Synthetic source restarted after cancel", 12, () -> state(true, 0));
                Thread.sleep(5500);
                assertTrue("No delayed callback may reopen a cancelled request", state(true, 0));
                assertTrue(button(app, "观看 Pocket 4", false));
                noCapture();
            }
        } finally {
            automation.setRotation(UiAutomation.ROTATION_UNFREEZE);
            vault.clear();
        }
    }

    private void checkFullscreen(ActivityScenario<MainActivity> app) throws Exception {
        assertTrue(button(app, "关闭 Pocket 4", false));
        int portraitInline = surfaceSize(app).height();
        var original = new AtomicReference<SurfaceView>();
        var originalUi = new AtomicReference<MainActivity>();
        app.onActivity(activity -> {
            originalUi.set(activity);
            original.set(activity.getWindow().getDecorView().findViewWithTag("native_pocket_surface"));
        });
        assertNotNull(original.get());
        int viewer = readState().getInt("viewerOrdinal");
        assertTrue(viewer > 0);
        assertTrue(button(app, "全屏", true));
        await("Landscape Pocket fullscreen rotates to landscape even with portrait rotation lock", 12,
                () -> landscape(app) && button(app, "竖屏", false) && button(app, "退出全屏", false) && coversUsableWindow(app));
        assertTrue("Fullscreen must enlarge the renderer", surfaceSize(app).height() > portraitInline);
        assertFalse(button(app, "结束 / 拒接", false));
        checkUnchangedPreview(app, originalUi.get(), original.get(), viewer);

        // Keep the real WHEP session playing. The fixture sends fixed-size frames, so drive
        // its renderer's resolution notification to model a source changing rotation in-place.
        signalDecoderRotation(app, 90);
        await("Portrait video must release the auto landscape lock without leaving fullscreen", 12,
                () -> !landscape(app) && button(app, "横屏", false) && coversUsableWindow(app));
        app.onActivity(a -> assertEquals(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED, a.getRequestedOrientation()));
        checkUnchangedPreview(app, originalUi.get(), original.get(), viewer, 3.0 / 4.0);
        signalDecoderRotation(app, 0);
        await("Returning wide video must reacquire automatic landscape", 12,
                () -> landscape(app) && button(app, "竖屏", false) && coversUsableWindow(app));
        checkUnchangedPreview(app, originalUi.get(), original.get(), viewer);

        tapVisibleControl(app, "竖屏");
        await("Rotate control switches fullscreen to portrait", 12,
                () -> !landscape(app) && button(app, "横屏", false) && coversUsableWindow(app));
        checkUnchangedPreview(app, originalUi.get(), original.get(), viewer);

        signalDecoderRotation(app, 90);
        signalDecoderRotation(app, 0);
        app.onActivity(a -> assertEquals("A later wide video must not undo manual portrait",
                ActivityInfo.SCREEN_ORIENTATION_PORTRAIT, a.getRequestedOrientation()));

        tapVisibleControl(app, "横屏");
        await("Rotate control switches fullscreen back to landscape", 12,
                () -> landscape(app) && button(app, "竖屏", false) && coversUsableWindow(app));
        checkUnchangedPreview(app, originalUi.get(), original.get(), viewer);

        tapVisibleControl(app, "退出全屏");
        await("An actual Exit touch exits fullscreen and restores portrait", 12,
                () -> !landscape(app) && button(app, "全屏", false) && !coversUsableWindow(app));
        checkUnchangedPreview(app, originalUi.get(), original.get(), viewer);

        assertTrue(button(app, "全屏", true));
        await("Fullscreen can be opened again in landscape", 12,
                () -> landscape(app) && button(app, "退出全屏", false) && coversUsableWindow(app));
        checkUnchangedPreview(app, originalUi.get(), original.get(), viewer);
        await("Window is focused for normal Android Back", 12, () -> button(app, "退出全屏", false));
        shell("input keyevent KEYCODE_BACK");
        await("System Back collapses fullscreen and restores portrait instead of leaving the app", 12,
                () -> app.getState() == Lifecycle.State.RESUMED && !landscape(app) && button(app, "全屏", false) && !coversUsableWindow(app));
        checkUnchangedPreview(app, originalUi.get(), original.get(), viewer);
        noCapture();
    }

    private static void signalDecoderRotation(ActivityScenario<MainActivity> app, int rotation) {
        app.onActivity(activity -> {
            SurfaceViewRenderer surface = activity.getWindow().getDecorView().findViewWithTag("native_pocket_surface");
            surface.onFrameResolutionChanged(320, 240, rotation);
        });
        InstrumentationRegistry.getInstrumentation().waitForIdleSync();
    }

    private void checkUnchangedPreview(ActivityScenario<MainActivity> app, MainActivity originalActivity,
            SurfaceView originalSurface, int viewer) throws Exception {
        checkUnchangedPreview(app, originalActivity, originalSurface, viewer, 4.0 / 3.0);
    }

    private void checkUnchangedPreview(ActivityScenario<MainActivity> app, MainActivity originalActivity,
            SurfaceView originalSurface, int viewer, double expectedAspect) throws Exception {
        app.onActivity(current -> {
            assertSame("Display change must not recreate the Activity", originalActivity, current);
            assertSame("Display change must not replace the renderer", originalSurface,
                    current.getWindow().getDecorView().findViewWithTag("native_pocket_surface"));
        });
        movingSurface(app);
        Rect bounds = surfaceSize(app);
        assertEquals("Keep the reported display aspect ratio", expectedAspect, (double) bounds.width() / bounds.height(), .08);
        var state = readState();
        assertEquals("Exactly one established viewer after display change", 1, state.getInt("viewers"));
        assertEquals("Display change must not replace the actual MediaMTX reader", viewer, state.getInt("viewerOrdinal"));
    }

    private static boolean landscape(ActivityScenario<MainActivity> app) {
        var yes = new AtomicBoolean();
        app.onActivity(activity -> yes.set(activity.getResources().getConfiguration().orientation
                == Configuration.ORIENTATION_LANDSCAPE));
        return yes.get();
    }

    private static boolean coversUsableWindow(ActivityScenario<MainActivity> app) {
        var yes = new AtomicBoolean();
        app.onActivity(activity -> {
            View root = activity.getWindow().getDecorView();
            View stage = root.findViewWithTag("native_pocket_stage");
            WindowInsets window = root.getRootWindowInsets();
            var decor = new Rect();
            var bounds = new Rect();
            if (window == null || !window.isVisible(WindowInsets.Type.statusBars()) ||
                    !window.isVisible(WindowInsets.Type.navigationBars()) ||
                    !root.getGlobalVisibleRect(decor) || !stage.getGlobalVisibleRect(bounds)) return;
            var safe = window.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
            int tolerance = Math.max(1, Math.round(2 * activity.getResources().getDisplayMetrics().density));
            yes.set(Math.abs(bounds.left - (decor.left + safe.left)) <= tolerance
                    && Math.abs(bounds.top - (decor.top + safe.top)) <= tolerance
                    && Math.abs(bounds.right - (decor.right - safe.right)) <= tolerance
                    && Math.abs(bounds.bottom - (decor.bottom - safe.bottom)) <= tolerance);
        });
        return yes.get();
    }

    private static void tapVisibleControl(ActivityScenario<MainActivity> app, String caption) throws Exception {
        var target = new AtomicReference<Rect>();
        await("Visible native button with focused window must be ready for touch", 12, () -> {
            app.onActivity(activity -> {
                View root = activity.getWindow().getDecorView();
                var matches = new ArrayList<View>();
                root.findViewsWithText(matches, caption, View.FIND_VIEWS_WITH_TEXT);
                for (View entry : matches) {
                    var bounds = new Rect();
                    if (entry instanceof Button b && caption.contentEquals(b.getText()) &&
                            b.isAttachedToWindow() && b.isShown() && b.isEnabled() && root.hasWindowFocus() &&
                            b.getLocalVisibleRect(bounds) && !bounds.isEmpty()) {
                        int[] screen = new int[2];
                        b.getLocationOnScreen(screen);
                        bounds.offset(screen[0], screen[1]);
                        target.set(bounds);
                        return;
                    }
                }
            });
            return target.get() != null;
        });
        Rect bounds = target.get();
        shell("input tap " + bounds.centerX() + " " + bounds.centerY());
    }

    private static Rect surfaceSize(ActivityScenario<MainActivity> app) {
        var result = new Rect();
        app.onActivity(activity -> {
            SurfaceView surface = activity.getWindow().getDecorView().findViewWithTag("native_pocket_surface");
            assertTrue(surface.getGlobalVisibleRect(result));
        });
        return result;
    }

    private void playing(ActivityScenario<MainActivity> app) throws Exception {
        await("One foreground viewer and a decoded frame are required", 32,
                () -> status(app, "正在播放 Pocket 4") && state(true, 1));
        movingSurface(app);
        assertTrue(button(app, "关闭 Pocket 4", false));
        noCapture();
    }

    private void noCapture() {
        for (String permission : new String[] {Manifest.permission.RECORD_AUDIO, Manifest.permission.CAMERA})
            assertEquals(permission, PackageManager.PERMISSION_DENIED, context.checkSelfPermission(permission));
        for (var notification : context.getSystemService(NotificationManager.class).getActiveNotifications())
            assertNotEquals("ongoing_voice", notification.getNotification().getChannelId());
    }

    private Request.Builder request(String action) {
        return new Request.Builder().url("https://127.0.0.1:18444/pocket" + action).header("x-pf-emulator-key", key);
    }

    private void change(String action) throws Exception {
        try (var reply = control.newCall(request("/" + action).post(RequestBody.create(new byte[0])).build()).execute()) {
            assertEquals(204, reply.code());
        }
    }

    private boolean state(boolean live, int viewers) throws Exception {
        var result = readState();
        return result.getBoolean("live") == live && result.getInt("viewers") == viewers;
    }

    private JSONObject readState() throws Exception {
        try (var reply = control.newCall(request("").build()).execute()) {
            assertEquals(200, reply.code());
            assertNotNull(reply.body());
            var result = new JSONObject(reply.body().string());
            assertEquals("No call or camera sessions while watching", 0, result.getInt("otherMedia"));
            return result;
        }
    }

    private static void movingSurface(ActivityScenario<MainActivity> app) throws Exception {
        long until = SystemClock.elapsedRealtime() + 12000;
        int[] previous = null;
        int transitions = 0;
        do {
            var image = Bitmap.createBitmap(96, 72, Bitmap.Config.ARGB_8888);
            var copied = new CompletableFuture<Integer>();
            app.onActivity(activity -> {
                SurfaceView surface = activity.getWindow().getDecorView().findViewWithTag("native_pocket_surface");
                if (surface == null || !surface.getGlobalVisibleRect(new Rect()) || !surface.getHolder().getSurface().isValid()) {
                    copied.complete(PixelCopy.ERROR_SOURCE_NO_DATA);
                    return;
                }
                PixelCopy.request(surface, image, copied::complete, new Handler(Looper.getMainLooper()));
            });
            if (copied.get(4, TimeUnit.SECONDS) == PixelCopy.SUCCESS) {
                int[] pixels = new int[96 * 72];
                image.getPixels(pixels, 0, 96, 0, 0, 96, 72);
                int changed = 0, bright = 0;
                for (int i = 0; i < pixels.length; i++) {
                    int green = (pixels[i] >> 8) & 255;
                    if (green > 100) bright++;
                    if (previous != null && Math.abs(green - ((previous[i] >> 8) & 255)) > 24) changed++;
                }
                if (bright > 100) {
                    if (changed > 20) transitions++;
                    previous = pixels;
                }
            }
            image.recycle();
            if (transitions >= 2) return;
            Thread.sleep(320);
        } while (SystemClock.elapsedRealtime() < until);
        fail("Need multiple visible, changing Pocket frames on the SurfaceView, not just a ready label");
    }

    private static boolean status(ActivityScenario<MainActivity> app, String prefix) {
        var found = new AtomicBoolean();
        app.onActivity(activity -> {
            TextView label = (TextView) activity.getWindow().getDecorView().findViewWithTag("native_pocket_status");
            found.set(label.isShown() && label.getText().toString().startsWith(prefix));
        });
        return found.get();
    }

    private static boolean button(ActivityScenario<MainActivity> app, String caption, boolean click) {
        var found = new AtomicBoolean();
        app.onActivity(activity -> {
            var root = activity.getWindow().getDecorView();
            var matches = new ArrayList<View>();
            root.findViewsWithText(matches, caption, View.FIND_VIEWS_WITH_TEXT);
            for (View view : matches) {
                if (view instanceof Button button && caption.contentEquals(button.getText()) &&
                        root.hasWindowFocus() && button.isEnabled() && button.getGlobalVisibleRect(new Rect())) {
                    found.set(!click || button.performClick());
                    break;
                }
            }
        });
        return found.get();
    }

    private static void shell(String literal) throws Exception {
        var automation = InstrumentationRegistry.getInstrumentation().getUiAutomation();
        try (var stream = new ParcelFileDescriptor.AutoCloseInputStream(automation.executeShellCommand(literal))) {
            stream.transferTo(java.io.OutputStream.nullOutputStream());
        }
    }

    private interface Condition { boolean check() throws Exception; }

    private static void await(String message, int seconds, Condition condition) throws Exception {
        long until = SystemClock.elapsedRealtime() + seconds * 1000L;
        do {
            if (condition.check()) return;
            Thread.sleep(150);
        } while (SystemClock.elapsedRealtime() < until);
        fail(message);
    }
}
