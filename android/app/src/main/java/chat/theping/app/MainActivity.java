package chat.theping.app;

import android.content.Intent;
import android.os.Bundle;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    /** On screen right now, so a call rings in the app's own call screen instead. */
    static volatile boolean inForeground = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(PingCallsPlugin.class);
        super.onCreate(savedInstanceState);
        // Back walks the site's own history (a chat back to the chat list). With
        // nowhere left to go, the app steps aside to the home screen, as Android
        // does for any app's first screen.
        // ponytail: a native handler, not @capacitor/app, whose default back
        // does nothing at all on the first screen.
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (bridge.getWebView().canGoBack()) {
                    bridge.getWebView().goBack();
                } else {
                    moveTaskToBack(true);
                }
            }
        });
        openCallLink(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        openCallLink(intent);
    }

    @Override
    public void onResume() {
        super.onResume();
        inForeground = true;
    }

    @Override
    public void onPause() {
        inForeground = false;
        super.onPause();
    }

    /**
     * Started from a call's Answer button or ringing screen: stop the ringing
     * and open the call's chat link, where the site says "ready" to the caller
     * and picks up when the call arrives (?answer=1).
     */
    private void openCallLink(Intent intent) {
        if (intent == null) return;
        IncomingCall.cancel(this, intent.getIntExtra(IncomingCall.EXTRA_NOTIFICATION, 0));
        String url = intent.getStringExtra(IncomingCall.EXTRA_URL);
        if (url == null || !url.startsWith("/")) return;
        intent.removeExtra(IncomingCall.EXTRA_URL);
        String base = bridge.getServerUrl();
        if (base == null) return;
        bridge.getWebView().post(() -> bridge.getWebView().loadUrl(base + url));
    }
}
