package chat.theping.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * Decline in the call notification: stop ringing here.
 * ponytail: the caller isn't told, so their side runs to "No answer" (35 s).
 * Tell them through a small endpoint if early declines turn out to matter.
 */
public class CallActionReceiver extends BroadcastReceiver {

    @Override
    public void onReceive(Context ctx, Intent intent) {
        if (!IncomingCall.ACTION_DECLINE.equals(intent.getAction())) return;
        IncomingCall.cancel(ctx, intent.getIntExtra(IncomingCall.EXTRA_NOTIFICATION, 0));
        IncomingCallActivity.dismiss();
    }
}
