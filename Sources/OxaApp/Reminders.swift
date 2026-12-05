import Foundation
import UserNotifications

/// Local reminders, prepared on this iPhone from what the library shows and
/// scheduled for later: the next evening's title to continue, a second one, a new
/// episode, and a nudge after a quiet week. Opening the app clears the pending
/// ones and leaving it plans them again, so they only arrive while you are away.
/// Nothing leaves the device.
@MainActor enum Reminders {
    static let enabledKey = "reminders-enabled"
    static let askedKey = "reminders-asked"
    private static let prefix = "oxa.reminder."

    struct Plan: Equatable {
        var id: String
        var title: String
        var body: String
        var date: Date
    }

    static var enabled: Bool { UserDefaults.standard.bool(forKey: enabledKey) }

    /// Asks iOS for permission and remembers the answer.
    @discardableResult static func turnOn() async -> Bool {
        UserDefaults.standard.set(true, forKey: askedKey)
        let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])) ?? false
        UserDefaults.standard.set(granted, forKey: enabledKey)
        return granted
    }

    static func turnOff() async {
        UserDefaults.standard.set(false, forKey: enabledKey)
        await cancelPending()
    }

    static func cancelPending() async {
        let center = UNUserNotificationCenter.current()
        let ids = await center.pendingNotificationRequests().map(\.identifier).filter { $0.hasPrefix(prefix) }
        center.removePendingNotificationRequests(withIdentifiers: ids)
    }

    static func schedule(continueWatching: [Media], newEpisodes: [Media], progress: [String: WatchProgress]) async {
        await cancelPending()
        let center = UNUserNotificationCenter.current()
        guard enabled, await center.notificationSettings().authorizationStatus == .authorized else { return }
        for plan in plans(continueWatching: continueWatching, newEpisodes: newEpisodes, progress: progress) {
            let content = UNMutableNotificationContent()
            content.title = plan.title
            content.body = plan.body
            content.sound = .default
            let when = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute], from: plan.date)
            try? await center.add(UNNotificationRequest(identifier: prefix + plan.id, content: content, trigger: UNCalendarNotificationTrigger(dateMatching: when, repeats: false)))
        }
    }

    /// The list to schedule, at 7 pm local time: day 1 and 2 continue the two most
    /// recent titles, day 3 offers a new episode, day 7 asks you back.
    nonisolated static func plans(continueWatching: [Media], newEpisodes: [Media], progress: [String: WatchProgress], now: Date = .now, calendar: Calendar = .current) -> [Plan] {
        func evening(_ days: Int) -> Date {
            let day = calendar.date(byAdding: .day, value: days, to: calendar.startOfDay(for: now)) ?? now
            return calendar.date(bySettingHour: 19, minute: 0, second: 0, of: day) ?? day
        }
        func name(_ item: Media) -> String {
            item.kind == .episode ? "\(item.displayTitle) · \(item.episodeLabel) “\(item.title)”" : item.displayTitle
        }
        var plans: [Plan] = []
        for (offset, item) in continueWatching.prefix(2).enumerated() {
            let left = progress[item.id].map { max(0, $0.duration - $0.seconds) } ?? 0
            let minutes = Int((left / 60).rounded(.up))
            plans.append(Plan(id: "continue-\(offset)", title: "Continue watching", body: minutes > 0 ? "\(name(item)). \(minutes) min left." : "\(name(item)) is waiting where you left off.", date: evening(offset + 1)))
        }
        if let episode = newEpisodes.first {
            plans.append(Plan(id: "new-episode", title: "New episode", body: "\(name(episode)) is ready to watch.", date: evening(3)))
        }
        let comeBack = continueWatching.first.map { "Pick up \($0.displayTitle) where you left off." } ?? "Your films and series are waiting for you."
        plans.append(Plan(id: "come-back", title: "It’s been a while", body: comeBack, date: evening(7)))
        return plans
    }
}
