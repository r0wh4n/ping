package chat.theping.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Decline in the call notification: stop ringing here and tell the caller. */
public class CallActionReceiver extends BroadcastReceiver {

    @Override
    public void onReceive(Context ctx, Intent intent) {
        if (!IncomingCall.ACTION_DECLINE.equals(intent.getAction())) return;
        IncomingCall.cancel(ctx, intent.getIntExtra(IncomingCall.EXTRA_NOTIFICATION, 0));
        IncomingCallActivity.dismiss();
        String caller = intent.getStringExtra(IncomingCall.EXTRA_CALLER);
        String callee = intent.getStringExtra(IncomingCall.EXTRA_CALLEE);
        // goAsync keeps a closed app alive until the caller has been told.
        PendingResult done = goAsync();
        new Thread(() -> {
            IncomingCall.declined(ctx.getApplicationContext(), caller, callee);
            done.finish();
        }).start();
    }
}
