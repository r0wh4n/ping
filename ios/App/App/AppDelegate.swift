import UIKit
import Capacitor

// The app has no browser chrome, so iOS's edge swipe is the back button: it
// walks the web view's history like Safari does. Main.storyboard uses this.
class MainViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        webView?.allowsBackForwardNavigationGestures = true
        bridge?.registerPluginInstance(PingCallsPlugin())
        bridge?.registerPluginInstance(PingSpeakerPlugin())
    }

    override func viewDidLoad() {
        super.viewDidLoad() // starts loading the start page
        // Set only now, so a call answered before the app was open replaces the
        // start page instead of being replaced by it.
        PingCallManager.shared.open = { [weak self] path in
            guard let self, let base = self.bridge?.config.serverURL,
                  let url = URL(string: path, relativeTo: base) else { return }
            self.webView?.load(URLRequest(url: url))
        }
    }
}

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        // A VoIP push (an incoming call) can only wake an app that registered at launch.
        PingCallManager.shared.start()
        return true
    }

    // The caller gave up before anyone answered: a silent push stops the ringing.
    // (VoIP pushes can't do this; iOS requires each one to report a new call.)
    func application(_ application: UIApplication,
                     didReceiveRemoteNotification userInfo: [AnyHashable: Any],
                     fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void) {
        if userInfo["type"] as? String == "call_end", let caller = userInfo["caller"] as? String {
            PingCallManager.shared.callerGaveUp(caller)
        }
        completionHandler(.noData)
    }

    func applicationWillTerminate(_ application: UIApplication) {
        // Called when the application is about to terminate. Save data if appropriate. See also applicationDidEnterBackground:.
    }

    // The push plugin learns this install's APNs token (or why there is none)
    // only through these two.
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        NotificationCenter.default.post(name: .capacitorDidRegisterForRemoteNotifications, object: deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        NotificationCenter.default.post(name: .capacitorDidFailToRegisterForRemoteNotifications, object: error)
    }

    func application(_ application: UIApplication,
                     configurationForConnecting connectingSceneSession: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default Configuration",
                                          sessionRole: connectingSceneSession.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}
