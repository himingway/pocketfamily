package com.pocketfamily.nativeapp;

import androidx.test.core.app.ActivityScenario;
import java.util.concurrent.atomic.AtomicBoolean;

/** Selects the real AlertDialog adapter item without accessibility-window races. */
public final class RouteDialogProbe {
    private RouteDialogProbe() {}

    public static boolean choose(ActivityScenario<MainActivity> scenario, String title) {
        var clicked = new AtomicBoolean();
        scenario.onActivity(app -> {
            var dialog = app.activeRoutePicker();
            if (dialog == null || !dialog.isShowing()) return;
            var list = dialog.getListView();
            if (list == null || !list.isShown()) return;
            var adapter = list.getAdapter();
            if (adapter == null) return;
            for (int index = 0; index < adapter.getCount(); index++) {
                if (!title.contentEquals(String.valueOf(adapter.getItem(index)))) continue;
                var row = list.getChildAt(index - list.getFirstVisiblePosition());
                if (row == null) { list.setSelection(index); return; }
                clicked.set(list.performItemClick(row, index, adapter.getItemId(index)));
                return;
            }
        });
        return clicked.get();
    }
}
