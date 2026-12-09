import Foundation
import UIKit
import Capacitor
import AVFoundation
import CallKit
import PushKit

/// Ping calls on the iPhone's own call screen.
///
/// A call arrives as a VoIP push (PushKit), which wakes the app even when it is
/// closed. It is reported to CallKit straight away, as iOS requires for every
/// VoIP push, so the phone rings with its own ringtone, locked or not.
/// Answering opens the call's chat link with answer=1; the site then tells the
/// caller it is ready and picks up when the call arrives, as on Android.
///
/// The media still runs in the web view, which iOS pauses in the background.
/// So a call answered on the lock screen connects once Ping is opened (the
/// "Ping" button on the call screen), not before.
final class PingCallManager: NSObject, PKPushRegistryDelegate, CXProviderDelegate {

    static let shared = PingCallManager()
    // Matches the caller's ring timeout in useCall (RING_MS).
    private static let ringSeconds: TimeInterval = 35

    private struct Call {
        let caller: String
        let callee: String // me, as the caller knows me
        let url: String
        var answered: Bool
    }

    private let provider: CXProvider
    private let controller = CXCallController()
    private var registry: PKPushRegistry?
    private var calls: [UUID: Call] = [:]

    private(set) var voipToken: String?
    weak var plugin: PingCallsPlugin?
    /// Loads a site path ("/app/dm/x?call=…") in the web view; nil until it exists.
    var open: ((String) -> Void)? {
        didSet { if let open, let path = pendingOpen { pendingOpen = nil; open(path) } }
    }
    private var pendingOpen: String?

    private override init() {
        let config = CXProviderConfiguration()
        config.supportsVideo = true
        config.maximumCallGroups = 1
        config.maximumCallsPerCallGroup = 1
        config.supportedHandleTypes = [.generic]
        config.includesCallsInRecents = false
        // No ringtoneSound: CallKit then rings with the phone's own ringtone.
        provider = CXProvider(configuration: config)
        super.init()
        provider.setDelegate(self, queue: nil)
    }

    /// Called at launch: a VoIP push can only wake an app that registered.
    func start() {
        guard registry == nil else { return }
        let r = PKPushRegistry(queue: .main)
        r.delegate = self
        r.desiredPushTypes = [.voIP]
        registry = r
    }

    // MARK: PushKit

    func pushRegistry(_ registry: PKPushRegistry, didUpdate credentials: PKPushCredentials, for type: PKPushType) {
        guard type == .voIP else { return }
        let token = credentials.token.map { String(format: "%02x", $0) }.joined()
        voipToken = token
        plugin?.notifyListeners("voipToken", data: ["token": token])
    }

    func pushRegistry(_ registry: PKPushRegistry, didInvalidatePushTokenFor type: PKPushType) {
        if type == .voIP { voipToken = nil }
    }

    func pushRegistry(
        _ registry: PKPushRegistry,
        didReceiveIncomingPushWith payload: PKPushPayload,
        for type: PKPushType,
        completion: @escaping () -> Void
    ) {
        let d = payload.dictionaryPayload
        let caller = d["caller"] as? String ?? ""
        let callee = d["callee"] as? String ?? ""
        let name = d["name"] as? String ?? "someone"
        let url = d["url"] as? String ?? "/app"
        let video = (d["video"] as? String) == "1"

        // iOS ends an app that receives a VoIP push without reporting a call,
        // so every one is reported, even a duplicate for a call already ringing.
        let uuid = UUID()
        let update = CXCallUpdate()
        update.remoteHandle = CXHandle(type: .generic, value: "@" + name)
        update.localizedCallerName = "@" + name
        update.hasVideo = video
        update.supportsHolding = false
        update.supportsGrouping = false
        update.supportsUngrouping = false
        update.supportsDTMF = false

        // With Ping open, the app's own call screen is already ringing (as on
        // Android), so the system one is ended at once rather than ringing twice.
        let foreground = UIApplication.shared.applicationState == .active
        let duplicate = calls.values.contains { $0.caller == caller && !$0.answered }
        calls[uuid] = Call(caller: caller, callee: callee, url: url, answered: false)
        provider.reportNewIncomingCall(with: uuid, update: update) { [weak self] error in
            if error != nil || duplicate || foreground { self?.calls.removeValue(forKey: uuid) }
            if error == nil && (duplicate || foreground) {
                self?.provider.reportCall(with: uuid, endedAt: nil, reason: .answeredElsewhere)
            }
            completion()
        }

        // Stop ringing when the caller would have given up.
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.ringSeconds) { [weak self] in
            guard let self, let call = self.calls[uuid], !call.answered else { return }
            self.calls.removeValue(forKey: uuid)
            self.provider.reportCall(with: uuid, endedAt: nil, reason: .unanswered)
        }
    }

    // MARK: Ending

    /// The caller gave up before anyone answered (a background push).
    func callerGaveUp(_ caller: String) {
        for (uuid, call) in calls where call.caller == caller && !call.answered {
            calls.removeValue(forKey: uuid)
            provider.reportCall(with: uuid, endedAt: nil, reason: .remoteEnded)
        }
    }

    /// The call ended in the app: end it on the system call screen too.
    /// ringingOnly: it was picked up in the app, so only stop it ringing.
    func endCall(_ caller: String, ringingOnly: Bool = false) {
        for (uuid, call) in calls where (call.caller == caller || caller.isEmpty) && !(ringingOnly && call.answered) {
            calls.removeValue(forKey: uuid)
            controller.request(CXTransaction(action: CXEndCallAction(call: uuid))) { _ in }
        }
    }

    // MARK: CallKit

    func providerDidReset(_ provider: CXProvider) {
        calls.removeAll()
    }

    func provider(_ provider: CXProvider, perform action: CXAnswerCallAction) {
        if var call = calls[action.callUUID] {
            call.answered = true
            calls[action.callUUID] = call
            let path = call.url + (call.url.contains("?") ? "&" : "?") + "answer=1"
            if let open { open(path) } else { pendingOpen = path }
        }
        action.fulfill()
    }

    func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
        // Declined, or hung up on the system call screen. Calls this app ends
        // itself are out of `calls` before they get here.
        if let call = calls.removeValue(forKey: action.callUUID) {
            if call.answered {
                // The app's call is live: tell the site to hang up.
                plugin?.notifyListeners("callEnded", data: ["caller": call.caller])
            } else {
                declined(call)
            }
        }
        action.fulfill()
    }

    /// Declined on the call screen: tell the caller, whose app otherwise rings on
    /// to "No answer". The site's /call-declined sends them the same "end" its
    /// own Decline does. The site may not be running, so this asks it directly.
    private func declined(_ call: Call) {
        guard !call.callee.isEmpty, let base = Self.serverURL,
              let url = URL(string: "/call-declined", relativeTo: base) else { return }
        var req = URLRequest(url: url, timeoutInterval: 8)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["caller": call.caller, "callee": call.callee])
        // Keep a backgrounded app awake until it's sent.
        var task = UIBackgroundTaskIdentifier.invalid
        task = UIApplication.shared.beginBackgroundTask { UIApplication.shared.endBackgroundTask(task) }
        URLSession.shared.dataTask(with: req) { _, _, _ in
            DispatchQueue.main.async { UIApplication.shared.endBackgroundTask(task) }
        }.resume()
    }

    /// The site's address (server.url in capacitor.config.json). Read from the
    /// bundle because a call can arrive before any web view exists.
    private static let serverURL: URL? = {
        guard let file = Bundle.main.url(forResource: "capacitor.config", withExtension: "json"),
              let data = try? Data(contentsOf: file),
              let config = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let server = config["server"] as? [String: Any],
              let url = server["url"] as? String else { return nil }
        return URL(string: url)
    }()
}

/// The site's handle on the call manager: the VoIP token to store, ending the
/// system call when the app's call ends, and "callEnded" when it's hung up there.
/// Its presence also tells the site this build rings natively (isPluginAvailable).
@objc(PingCallsPlugin)
public class PingCallsPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PingCallsPlugin"
    public let jsName = "PingCalls"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "voipToken", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "endCall", returnType: CAPPluginReturnPromise)
    ]

    override public func load() {
        PingCallManager.shared.plugin = self
    }

    @objc func voipToken(_ call: CAPPluginCall) {
        call.resolve(["token": PingCallManager.shared.voipToken ?? ""])
    }

    @objc func endCall(_ call: CAPPluginCall) {
        let caller = call.getString("caller") ?? ""
        let ringing = call.getBool("ringing") ?? false
        DispatchQueue.main.async { PingCallManager.shared.endCall(caller, ringingOnly: ringing) }
        call.resolve()
    }
}

/// Loudspeaker or earpiece during a call. A web page can't choose on an iPhone:
/// WebKit plays call audio on the loudspeaker (video-chat mode, defaultToSpeaker).
/// The earpiece needs voice-chat mode without defaultToSpeaker. WebKit puts its
/// own settings back whenever its media changes, so the choice is applied again
/// after every route change. Its presence tells the site this build can switch.
@objc(PingSpeakerPlugin)
public class PingSpeakerPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PingSpeakerPlugin"
    public let jsName = "PingSpeaker"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "set", returnType: CAPPluginReturnPromise)
    ]

    /// nil outside a call: the route is WebKit's.
    private var speaker: Bool?

    override public func load() {
        NotificationCenter.default.addObserver(
            self, selector: #selector(routeChanged), name: AVAudioSession.routeChangeNotification, object: nil)
    }

    /// {on: true} loudspeaker, {on: false} earpiece, {} the call is over.
    @objc func set(_ call: CAPPluginCall) {
        let on = call.getBool("on")
        DispatchQueue.main.async {
            self.speaker = on
            self.apply()
            call.resolve()
        }
    }

    @objc private func routeChanged() {
        // Only while the mic is live: never touch a voice note playing later.
        DispatchQueue.main.async {
            if AVAudioSession.sharedInstance().category == .playAndRecord { self.apply() }
        }
    }

    private func apply() {
        let session = AVAudioSession.sharedInstance()
        // Held to the ear: turn the screen off so a cheek can't press End.
        UIDevice.current.isProximityMonitoringEnabled = speaker == false
        guard let speaker else {
            try? session.overrideOutputAudioPort(.none)
            return
        }
        // Headphones, Bluetooth or a car: leave them be.
        let out = session.currentRoute.outputs.first?.portType
        guard out == .builtInSpeaker || out == .builtInReceiver else { return }
        if speaker {
            if out != .builtInSpeaker { try? session.overrideOutputAudioPort(.speaker) }
        } else if out != .builtInReceiver {
            try? session.setCategory(
                .playAndRecord, mode: .voiceChat, options: session.categoryOptions.subtracting(.defaultToSpeaker))
            try? session.overrideOutputAudioPort(.none)
        }
    }
}
