package com.deepstudent.app;

import android.os.Bundle;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;

public class MainActivity extends BridgeActivity {
    private static final String UI_PREFERENCES = "deep_student_native_ui";
    private static final String IMMERSIVE = "immersive";
    static volatile boolean inForeground;
    private boolean rendererGone;
    private boolean launchedFromShare;
    private String launchShareId;
    private int lastSafeTop;
    private int lastSafeBottom;
    private int lastSafeLeft;
    private int lastSafeRight;

    String shareIdFor(android.content.Intent intent) {
        if (intent == getIntent() && launchedFromShare) return launchShareId;
        return java.util.UUID.randomUUID().toString();
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        String action = getIntent().getAction();
        launchedFromShare = android.content.Intent.ACTION_SEND.equals(action) || android.content.Intent.ACTION_SEND_MULTIPLE.equals(action);
        if (launchedFromShare) {
            launchShareId = savedInstanceState == null ? null : savedInstanceState.getString("launchShareId");
            if (launchShareId == null) launchShareId = java.util.UUID.randomUUID().toString();
        }
        if (launchedFromShare && savedInstanceState != null && savedInstanceState.getBoolean("deliveredShare")) {
            getIntent().setAction(null);
        }
        registerPlugin(DeepStudentNativePlugin.class);
        registerPlugin(DeepStudentHttpPlugin.class);
        registerPlugin(LegacyDataPlugin.class);
        super.onCreate(savedInstanceState);
        if (getPreferencesValue()) applyImmersiveMode(true);
        installSafeAreaInsetsListener();
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (rendererGone) return;
                getBridge().getWebView().evaluateJavascript(
                    "Boolean(window.__DEEP_STUDENT_HANDLE_BACK__?.())",
                    handled -> {
                        if ("false".equals(handled)) moveTaskToBack(true);
                    }
                );
            }
        });
    }

    @Override
    public void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        state.putString("launchShareId", launchShareId);
        state.putBoolean("deliveredShare", launchedFromShare && getIntent().getAction() == null);
    }

    @Override
    public void onResume() {
        super.onResume();
        inForeground = true;
        pushSafeAreaToWebView();
    }

    private void installSafeAreaInsetsListener() {
        if (rendererGone || getBridge() == null || getBridge().getWebView() == null) return;
        // Capacitor already applies padding to the decor on non-edge-to-edge WebViews.
        // Report only the insets that reach the WebView, without replacing its parent's listener.
        ViewCompat.setOnApplyWindowInsetsListener(getBridge().getWebView(), (view, insets) -> {
            Insets bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
            );
            float density = Math.max(1f, getResources().getDisplayMetrics().density);
            lastSafeTop = Math.round(bars.top / density);
            lastSafeBottom = Math.round(bars.bottom / density);
            lastSafeLeft = Math.round(bars.left / density);
            lastSafeRight = Math.round(bars.right / density);
            pushSafeAreaToWebView();
            return ViewCompat.onApplyWindowInsets(view, insets);
        });
        // Initial layout can finish before the app installs its JavaScript inset callback.
        getBridge().addWebViewListener(new WebViewListener() {
            @Override
            public boolean onRenderProcessGone(WebView webView, android.webkit.RenderProcessGoneDetail detail) {
                // A dead renderer cannot be reloaded. Detach its view now. BridgeActivity
                // disposes it in onDetachedFromWindow and creates a fresh bridge on recreate.
                rendererGone = true;
                if (webView.getParent() instanceof android.view.ViewGroup parent) {
                    parent.removeView(webView);
                }
                android.util.Log.w("DeepStudent", "WebView renderer exited. Recreating the study window.");
                getWindow().getDecorView().post(() -> {
                    if (!isFinishing() && !isDestroyed()) recreate();
                });
                return true;
            }

            @Override
            public void onPageLoaded(WebView webView) {
                pushSafeAreaToWebView();
            }
        });
        ViewCompat.requestApplyInsets(getBridge().getWebView());
    }

    private void pushSafeAreaToWebView() {
        if (rendererGone || getBridge() == null || getBridge().getWebView() == null) return;
        final String values = "[" + lastSafeTop + "," + lastSafeBottom + "," + lastSafeLeft + "," + lastSafeRight + "]";
        final String js = "if (window.__DEEP_STUDENT_SET_SAFE_AREA__) { window.__DEEP_STUDENT_SET_SAFE_AREA__(..." + values
            + "); } else { window.__DEEP_STUDENT_PENDING_SAFE_AREA__=" + values + "; }";
        WebView view = getBridge().getWebView();
        view.post(() -> {
            if (!rendererGone && !isDestroyed()) view.evaluateJavascript(js, null);
        });
    }

    @Override
    public void onPause() {
        inForeground = false;
        super.onPause();
    }

    private boolean getPreferencesValue() {
        return getSharedPreferences(UI_PREFERENCES, MODE_PRIVATE).getBoolean(IMMERSIVE, false);
    }

    void setImmersiveMode(boolean enabled) {
        applyImmersiveMode(enabled);
        getSharedPreferences(UI_PREFERENCES, MODE_PRIVATE).edit().putBoolean(IMMERSIVE, enabled).apply();
    }

    private void applyImmersiveMode(boolean enabled) {
        WindowInsetsControllerCompat controls = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        if (enabled) {
            controls.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            controls.hide(WindowInsetsCompat.Type.systemBars());
        } else {
            controls.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_DEFAULT);
            controls.show(WindowInsetsCompat.Type.systemBars());
        }
    }
}
