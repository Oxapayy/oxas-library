import SwiftUI
import UIKit

final class AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, handleEventsForBackgroundURLSession identifier: String, completionHandler: @escaping () -> Void) {
        Task { @MainActor in BackgroundEvents.completions[identifier] = completionHandler }
    }
}
@main struct OxasLibraryApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) var delegate
    @State private var store = AppStore()
    @State private var shelves = ShelfModel()
    init() {
        URLCache.shared = URLCache(memoryCapacity: 32 * 1024 * 1024, diskCapacity: 0, diskPath: nil)
    }
    var body: some Scene {
        WindowGroup { RootView().environment(store).environment(shelves).preferredColorScheme(.dark).environment(\.locale, Locale(identifier: "en")) }
    }
}
struct RootView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage("hide-account-welcome") private var hideAccountWelcome = false
    @AppStorage(Reminders.askedKey) private var remindersAsked = false
    @State private var offerReminders = false
    @State private var showAccountWelcome = false
    @State private var consideredAccountWelcome = false
    var body: some View {
        @Bindable var store = store
        TabView(selection: $store.selectedTab) {
            NavigationStack { LibraryView() }.tabItem { Label("Library", systemImage: "rectangle.stack") }.tag(0)
            NavigationStack { SearchView() }.tabItem { Label("Search", systemImage: "magnifyingglass") }.tag(1)
            NavigationStack { IPTVView() }.tabItem { Label("Live TV", systemImage: "tv") }.tag(2)
            NavigationStack { DownloadsView() }.tabItem { Label("Downloads", systemImage: "arrow.down.circle") }.tag(3)
            NavigationStack { SettingsView() }.tabItem { Label("Settings", systemImage: "slider.horizontal.3") }.tag(4)
        }.tint(.white).background(ShelfUpdater())
            .sheet(isPresented: $showAccountWelcome) { AccountWelcome().environment(store) }
            .sheet(isPresented: $store.showAddSource) { SourceEditor().environment(store) }
            .sheet(item: Binding(get: { store.playback == nil ? store.sourceSelection : nil }, set: { store.sourceSelection = $0 }), onDismiss: { store.presentPendingPlayback() }) { SourcePicker(selection: $0).environment(store) }
            // After the first time something is left half-watched, offer reminders once.
            .fullScreenCover(item: $store.playback, onDismiss: { if !remindersAsked, !store.preview, !store.continueWatching.isEmpty { offerReminders = true } }) { playback in PlaybackScreen(playback: playback).environment(store) }
            .alert("Get a reminder to keep watching?", isPresented: $offerReminders) {
                Button("Turn On") { Task { await Reminders.turnOn() } }
                Button("Not Now", role: .cancel) { remindersAsked = true }
            } message: { Text("Oxa’s Library can remind you of what you were watching and of new episodes. Reminders are prepared on this iPhone. You can change this in Settings.") }
            .alert("Oxa’s Library", isPresented: Binding(get: { store.error != nil }, set: { if !$0 { store.error = nil } })) { Button("OK") { store.error = nil } } message: { Text(store.error ?? "") }
            .onAppear {
                guard !consideredAccountWelcome else { return }; consideredAccountWelcome = true
                let args = ProcessInfo.processInfo.arguments
                if (!hideAccountWelcome || args.contains("--ui-test-account-welcome")), store.account?.identity == nil, (!args.contains("--ui-test-reset") || args.contains("--ui-test-account-welcome")), !store.preview { showAccountWelcome = true }
            }
            .overlay { if store.preparingPlayback { ProgressView("Preparing playback…").padding(24).background(OxaTheme.raised, in: RoundedRectangle(cornerRadius: 20)) } }
            .onChange(of: scenePhase) { _, phase in
                if phase != .active { store.saveForBackground() } else { store.startRefresh(); Task { await store.account?.sync(); await store.checkForUpdate() } }
                // Reminders only arrive while you are away: plan them on leaving, clear them on return.
                if phase == .background, !store.preview { Task { await Reminders.schedule(continueWatching: store.continueWatching, newEpisodes: store.newEpisodes, progress: store.state.progress) } }
                if phase == .active { Task { await Reminders.cancelPending() } }
            }
            .task { await store.checkForUpdate() }
            .task { store.startRefresh(); while !Task.isCancelled { try? await Task.sleep(for: .seconds(ProcessInfo.processInfo.isLowPowerModeEnabled ? 120 : 30)); if scenePhase == .active { await store.account?.sync() } } }
    }
}

/// Recomputes the shelves off RootView, so progress changes only invalidate this view.
private struct ShelfUpdater: View {
    @Environment(AppStore.self) private var store
    @Environment(ShelfModel.self) private var shelves
    var body: some View {
        let key = "\(store.state.catalogRevision)|\(store.libraryEpoch)|\(Shelves.signature(progress: store.state.progress, favorites: store.state.favorites))"
        Color.clear.accessibilityHidden(true)
            .task(id: key) { await shelves.update(catalog: store.catalog, progress: store.state.progress, favorites: store.state.favorites, revision: store.state.catalogRevision, epoch: store.libraryEpoch) }
    }
}

struct AccountWelcome: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @AppStorage("hide-account-welcome") private var hideAccountWelcome = false
    var body: some View {
        NavigationStack {
            Form {
                Section { OxaMark(size: 48).padding(.vertical, 16); Text("Your library, across devices").font(.title2.weight(.bold)); Text("Sign in to sync your sources, watchlist and viewing progress. An account is optional.").foregroundStyle(OxaTheme.secondary) }
                Section {
                    NavigationLink("Sign In") { AccountView().environment(store) }
                    NavigationLink("Create Account") { AccountView(initialMode: "signup").environment(store) }
                    Button("Continue Without Account") { dismiss() }.accessibilityIdentifier("welcome-guest")
                }
                Section { Toggle("Don’t show this message again", isOn: $hideAccountWelcome).tint(OxaTheme.accent) }
            }.scrollContentBackground(.hidden).background(OxaTheme.ground).navigationTitle("Oxa’s Library").navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } } }
        }.preferredColorScheme(.dark).tint(.white).onChange(of: store.account?.unlocked) { _, unlocked in if unlocked == true { dismiss() } }
    }
}
