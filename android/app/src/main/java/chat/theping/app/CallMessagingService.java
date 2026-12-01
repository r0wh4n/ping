package chat.theping.app;

import androidx.annotation.NonNull;
import com.capacitorjs.plugins.pushnotifications.MessagingService;
import com.google.firebase.messaging.RemoteMessage;
import java.util.Map;

/**
 * The push plugin's Firebase service, plus calls. A call (or the caller giving
 * up) arrives as a data-only message and is handled here, natively, so it can
 * ring even when the app is closed. Everything else goes to the plugin as before.
 */
public class CallMessagingService extends MessagingService {

    @Override
    public void onMessageReceived(@NonNull RemoteMessage message) {
        Map<String, String> data = message.getData();
        String type = data.get("type");
        if ("call".equals(type)) {
            IncomingCall.ring(this, data);
            return;
        }
        if ("call_end".equals(type)) {
            IncomingCall.stop(this, data.get("caller"));
            IncomingCallActivity.dismiss();
            return;
        }
        super.onMessageReceived(message);
    }
}
