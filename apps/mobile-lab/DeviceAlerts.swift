import SwiftUI
import UserNotifications
import CryptoKit

// Local notifications are opt-in per room. No provider payload, routing
// details or session material may appear in an OS notification.
@MainActor @Observable final class DeviceAlerts:NSObject, UNUserNotificationCenterDelegate {
    static let shared = DeviceAlerts()
    private let center = UNUserNotificationCenter.current()
    private let defaults = UserDefaults.standard
    private var clicked:String?
    private var revision = 0
    private(set) var failure = false

    func install() { center.delegate = self }
    private func key(_ link:Connection) -> String {
        let scope = (link.host ?? "fixture") + "/" + link.room
        return "room-alerts." + SHA256.hash(data:Data(scope.utf8)).map { String(format:"%02x",$0) }.joined()
    }
    func enabled(_ link:Connection) -> Bool {
        _ = revision
        return defaults.bool(forKey:key(link))
    }
    private func known(_ link:Connection) -> Set<String> {
        Set(defaults.stringArray(forKey:key(link)+".tickets") ?? [])
    }
    private func remove(_ tickets:Set<String>) {
        let ids = tickets.map { "room." + $0 }
        guard !ids.isEmpty else { return }
        center.removePendingNotificationRequests(withIdentifiers:ids)
        center.removeDeliveredNotifications(withIdentifiers:ids)
        if let clicked, tickets.contains(clicked) { self.clicked = nil }
    }
    func disable(_ link:Connection) {
        remove(known(link))
        defaults.removeObject(forKey:key(link)+".tickets")
        defaults.removeObject(forKey:key(link))
        revision += 1
        failure = false
    }
    func enable(_ link:Connection,quiet:Bool = false) async {
        let before = revision
        do {
            let allowed = try await center.requestAuthorization(options:quiet ? [.alert,.provisional] : [.alert])
            guard before == revision else { return }
            guard allowed, !link.pendingRemoval,
                  link.host == nil || (try? Connection.saved().contains(link)) == true
            else { failure = true; return }
            defaults.set(true,forKey:key(link))
            revision += 1
            failure = false
        } catch { failure = true }
    }

    static func request(_ ticket:String) -> UNNotificationRequest {
        let content = UNMutableNotificationContent()
        content.title = "Organis"
        content.body = "앱을 열어 새 알림을 확인하세요."
        return UNNotificationRequest(identifier:"room."+ticket,content:content,
            trigger:UNTimeIntervalNotificationTrigger(timeInterval:5,repeats:false))
    }
    func reconcile(_ link:Connection, _ items:[Entry]) async {
        guard enabled(link) else { return }
        let before = revision
        let current = Set(items.compactMap { item -> String? in
            guard let n = item.notice, n.unread == true, n.matches(item) else { return nil }
            return n.ticket
        })
        let id = key(link)+".tickets"
        let prior = known(link)
        remove(prior.subtracting(current))
        var saved = prior.intersection(current)
        defaults.set(Array(saved),forKey:id)
        let missing = current.subtracting(saved)
        guard !missing.isEmpty else { return }
        // On a fresh install SpringBoard can acknowledge permission before
        // the local provider exists. Retry only failed submissions, always
        // under their original identifier, and stop if permission changes.
        for delay in [0,200,500,1000] {
            if delay > 0 {
                do { try await Task.sleep(for:.milliseconds(delay)) } catch { return }
            }
            let settings = await center.notificationSettings()
            guard before == revision, !Task.isCancelled else { return }
            guard [.authorized,.provisional,.ephemeral].contains(settings.authorizationStatus) else {
                failure = true
                return
            }
            for ticket in current.subtracting(saved) {
                guard before == revision, !Task.isCancelled else { return }
                do {
                    try await center.add(Self.request(ticket))
                    guard before == revision else { remove([ticket]); return }
                    saved.insert(ticket)
                    defaults.set(Array(saved),forKey:id)
                } catch { continue }
            }
            if saved == current { failure = false; return }
        }
        failure = true
    }
    // Only match in the active room. A tap cannot select a host or open a URL.
    func accept(_ identifier:String) {
        guard identifier.hasPrefix("room.") else { return }
        let ticket = String(identifier.dropFirst(5))
        guard UUID(uuidString:ticket)?.uuidString.lowercased() == ticket else { return }
        clicked = ticket
    }
    func take(_ link:Connection) -> String? {
        guard let clicked, enabled(link), known(link).contains(clicked) else { return nil }
        self.clicked = nil
        return clicked
    }
    nonisolated func userNotificationCenter(_ center:UNUserNotificationCenter,
        didReceive response:UNNotificationResponse) async {
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier else { return }
        await accept(response.notification.request.identifier)
    }
    nonisolated func userNotificationCenter(_ center:UNUserNotificationCenter,
        willPresent notification:UNNotification) async -> UNNotificationPresentationOptions {
        return [.list]
    }
    func verifiedDelivery(_ ticket:String) async -> Bool {
        let delivered = await center.deliveredNotifications().filter { $0.request.identifier == "room."+ticket }
        guard delivered.count == 1, let content = delivered.first?.request.content else { return false }
        return generic(content)
    }
    func verifyPending(_ ticket:String) async -> Bool {
        let requests = await center.pendingNotificationRequests().filter { $0.identifier == "room."+ticket }
        guard requests.count == 1, let content = requests.first?.content else { return false }
        return generic(content)
    }
    private func generic(_ content: UNNotificationContent) -> Bool {
        return content.title == "Organis" && content.body == "앱을 열어 새 알림을 확인하세요." &&
            content.userInfo.isEmpty && content.subtitle.isEmpty && content.attachments.isEmpty &&
            content.threadIdentifier.isEmpty && content.categoryIdentifier.isEmpty
    }
}

struct DeviceAlertButton:View {
    let room:Room
    var body:some View {
        if let link = room.connection {
            let alerts = DeviceAlerts.shared
            let on = alerts.enabled(link)
            Button(on ? "이 방의 기기 알림 끄기" : "이 방의 기기 알림 켜기",
                   systemImage:on ? "bell.fill" : "bell") {
                if on { alerts.disable(link) }
                else { Task { await alerts.enable(link); await room.call("refresh") } }
            }.disabled(room.busy || (!on && !room.online))
        }
    }
}
