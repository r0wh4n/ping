package chat.theping.app;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.lang.ref.WeakReference;

/**
 * The ringing screen over the lock screen: the call notification's
 * full-screen intent. Black and white like the rest of Ping. The ringtone
 * itself comes from the notification, so this screen only offers the choice.
 */
public class IncomingCallActivity extends Activity {

    private static final String EXTRA_NAME = "ping_name";
    private static final String EXTRA_VIDEO = "ping_video";
    private static WeakReference<IncomingCallActivity> showing = new WeakReference<>(null);

    static Intent intent(Context ctx, String name, boolean video, String url, int id, String caller, String callee) {
        return new Intent(ctx, IncomingCallActivity.class)
            .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_NO_USER_ACTION)
            .putExtra(EXTRA_NAME, name)
            .putExtra(EXTRA_VIDEO, video)
            .putExtra(IncomingCall.EXTRA_URL, url)
            .putExtra(IncomingCall.EXTRA_NOTIFICATION, id)
            .putExtra(IncomingCall.EXTRA_CALLER, caller)
            .putExtra(IncomingCall.EXTRA_CALLEE, callee);
    }

    /** The caller gave up or Decline was tapped in the notification. */
    static void dismiss() {
        IncomingCallActivity a = showing.get();
        if (a != null) a.runOnUiThread(a::finish);
    }

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
        } else {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON);
        }
        showing = new WeakReference<>(this);

        Intent in = getIntent();
        String url = in.getStringExtra(IncomingCall.EXTRA_URL);
        int id = in.getIntExtra(IncomingCall.EXTRA_NOTIFICATION, 0);
        String name = in.getStringExtra(EXTRA_NAME);
        boolean video = in.getBooleanExtra(EXTRA_VIDEO, false);
        String caller = in.getStringExtra(IncomingCall.EXTRA_CALLER);
        String callee = in.getStringExtra(IncomingCall.EXTRA_CALLEE);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setGravity(Gravity.CENTER_HORIZONTAL);
        root.setBackgroundColor(Color.BLACK);
        root.setPadding(dp(32), dp(140), dp(32), dp(72));

        TextView who = text(name != null ? name : "Ping", 34, Color.WHITE);
        who.setTypeface(Typeface.DEFAULT_BOLD);
        root.addView(who);
        TextView kind = text(video ? "Ping video call" : "Ping voice call", 17, Color.rgb(155, 155, 168));
        kind.setPadding(0, dp(10), 0, 0);
        root.addView(kind);

        LinearLayout spacer = new LinearLayout(this);
        root.addView(spacer, new LinearLayout.LayoutParams(1, 0, 1f));

        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        Button decline = pill("Decline", Color.TRANSPARENT, Color.WHITE, true);
        Button answer = pill("Answer", Color.WHITE, Color.BLACK, false);
        LinearLayout.LayoutParams half = new LinearLayout.LayoutParams(0, dp(60), 1f);
        half.setMargins(dp(8), 0, dp(8), 0);
        row.addView(decline, half);
        row.addView(answer, new LinearLayout.LayoutParams(half));
        root.addView(row, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        decline.setOnClickListener(v -> {
            IncomingCall.cancel(this, id);
            Context app = getApplicationContext();
            new Thread(() -> IncomingCall.declined(app, caller, callee)).start();
            finish();
        });
        answer.setOnClickListener(v -> {
            IncomingCall.cancel(this, id);
            if (url != null) startActivity(IncomingCall.open(this, IncomingCall.withAnswer(url), id));
            finish();
        });
        setContentView(root);

        // The notification stops ringing on its own after RING_MS; so does this.
        new Handler(Looper.getMainLooper()).postDelayed(this::finish, IncomingCall.RING_MS);
    }

    @Override
    protected void onDestroy() {
        if (showing.get() == this) showing = new WeakReference<>(null);
        super.onDestroy();
    }

    private TextView text(String s, int sp, int color) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        t.setTextColor(color);
        t.setGravity(Gravity.CENTER);
        return t;
    }

    private Button pill(String label, int fill, int ink, boolean outlined) {
        Button b = new Button(this);
        b.setText(label);
        b.setAllCaps(false);
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17);
        b.setTextColor(ink);
        GradientDrawable bg = new GradientDrawable();
        bg.setCornerRadius(dp(30));
        bg.setColor(fill);
        if (outlined) bg.setStroke(dp(1), Color.rgb(95, 95, 108));
        b.setBackground(bg);
        return b;
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }
}
