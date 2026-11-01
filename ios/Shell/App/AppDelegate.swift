import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
    ) -> Bool {
        // Creates every subsystem, installs the notification delegate (so a
        // cold-launch notification tap is delivered) and starts SSH.
        let shell = Shell.shared
        shell.voice.registerBackgroundTasks()
        shell.voice.launched()
        return true
    }

    func application(
        _ application: UIApplication,
        configurationForConnecting connectingSceneSession: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: "Default", sessionRole: connectingSceneSession.role)
        configuration.delegateClass = SceneDelegate.self
        return configuration
    }

    func application(_ application: UIApplication, supportedInterfaceOrientationsFor window: UIWindow?) -> UIInterfaceOrientationMask {
        .portrait
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Shell.shared.notifications.didRegister(token: deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        Shell.shared.notifications.didFailToRegister(error)
    }

    func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any]
    ) async -> UIBackgroundFetchResult {
        Shell.shared.notifications.didReceiveRemote(userInfo)
        return .noData
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }
        let shell = Shell.shared
        if let url = options.urlContexts.first?.url { shell.openedURL(url) }
        let window = UIWindow(windowScene: windowScene)
        window.backgroundColor = shell.appearance.backgroundColor
        let controller = ShellViewController(shell: shell)
        shell.viewController = controller
        window.rootViewController = controller
        window.makeKeyAndVisible()
        self.window = window
    }

    func scene(_ scene: UIScene, openURLContexts contexts: Set<UIOpenURLContext>) {
        for context in contexts { Shell.shared.openedURL(context.url) }
    }

    func sceneDidBecomeActive(_ scene: UIScene) { Shell.shared.appStateChanged("active") }
    func sceneWillResignActive(_ scene: UIScene) { Shell.shared.appStateChanged("inactive") }
    func sceneWillEnterForeground(_ scene: UIScene) { Shell.shared.appStateChanged("inactive") }
    func sceneDidEnterBackground(_ scene: UIScene) { Shell.shared.appStateChanged("background") }
}
