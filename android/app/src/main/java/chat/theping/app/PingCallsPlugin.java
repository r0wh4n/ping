package chat.theping.app;

import com.getcapacitor.Plugin;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Marks a build that can ring natively. The site checks
 * Capacitor.isPluginAvailable("PingCalls") when saving its push token, and
 * send-push then sends this install data-only call messages.
 */
@CapacitorPlugin(name = "PingCalls")
public class PingCallsPlugin extends Plugin {}
