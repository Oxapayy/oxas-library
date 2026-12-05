import SwiftUI
import Supabase

// Support tickets for signed-in accounts. The app reads only its own tickets
// (row level security) and writes only through the database functions that
// check ownership and limits; replies from support appear in the same thread.

struct SupportTicket: Decodable, Identifiable, Hashable {
    let id: UUID
    let subject: String
    let status: String
    let created_at: String
    let updated_at: String
    var isOpen: Bool { status == "open" }
}
struct SupportMessage: Decodable, Identifiable, Hashable {
    let id: UUID
    let author: String
    let body: String
    let created_at: String
}

extension AccountController {
    func supportTickets() async throws -> [SupportTicket] {
        try await client.from("support_tickets").select("id,subject,status,created_at,updated_at").order("updated_at", ascending: false).execute().value
    }
    func supportMessages(_ ticket: UUID) async throws -> [SupportMessage] {
        try await client.from("support_messages").select("id,author,body,created_at").eq("ticket_id", value: ticket).order("created_at").execute().value
    }
    @discardableResult func openSupportTicket(subject: String, body: String) async throws -> UUID {
        try await client.rpc("open_support_ticket", params: ["subject": subject, "body": body, "platform": "ios", "app_version": UpdateCheck.current]).execute().value
    }
    func replySupportTicket(_ ticket: UUID, body: String) async throws {
        try await client.rpc("reply_support_ticket", params: ["ticket": ticket.uuidString, "body": body]).execute()
    }
    func closeSupportTicket(_ ticket: UUID) async throws {
        try await client.rpc("close_support_ticket", params: ["ticket": ticket.uuidString]).execute()
    }
}

/// Database messages ("You already have 3 open tickets…") are written for people; show them as they are.
@MainActor private func supportMessage(_ error: Error, store: AppStore) -> String {
    if let failure = error as? PostgrestError, !failure.message.isEmpty, failure.code != nil { return failure.message }
    return store.safeMessage(error)
}
private func supportDate(_ text: String) -> String {
    let parser = ISO8601DateFormatter()
    parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let date = parser.date(from: text) ?? ISO8601DateFormatter().date(from: text)
    return date.map { $0.formatted(date: .abbreviated, time: .shortened) } ?? ""
}

struct SupportView: View {
    @Environment(AppStore.self) private var store
    @State private var tickets: [SupportTicket] = []
    @State private var loading = false
    @State private var loaded = false
    @State private var failure: String?
    @State private var composing = false
    private var signedIn: Bool { CloudConfiguration.isConfigured && store.account?.identity != nil }

    var body: some View {
        List {
            if !signedIn {
                Section {
                    Text("Sign in to your Oxa account to contact support. Replies appear here and on your other signed-in devices.").foregroundStyle(OxaTheme.secondary)
                    NavigationLink("Account") { AccountView().environment(store) }
                }
            } else {
                Section {
                    Button { composing = true } label: { Label("New Ticket", systemImage: "square.and.pencil") }.accessibilityIdentifier("support-new")
                }
                if let failure {
                    Section { Text(failure).foregroundStyle(OxaTheme.secondary); Button("Try Again") { Task { await load() } } }
                } else if loading && !loaded {
                    Section { HStack { ProgressView(); Text("Loading your tickets…").foregroundStyle(OxaTheme.secondary) } }
                } else if tickets.isEmpty {
                    Section { Text("No tickets yet. Describe a problem or a question, and the reply appears here.").foregroundStyle(OxaTheme.secondary) }
                } else {
                    let open = tickets.filter(\.isOpen), closed = tickets.filter { !$0.isOpen }
                    if !open.isEmpty { Section("Open") { ForEach(open) { row($0) } } }
                    if !closed.isEmpty { Section("Closed") { ForEach(closed) { row($0) } } }
                }
            }
        }
        .scrollContentBackground(.hidden).background(OxaTheme.ground)
        .navigationTitle("Support").navigationBarTitleDisplayMode(.inline)
        .task { if signedIn { await load() } }
        .refreshable { await load() }
        .sheet(isPresented: $composing) { NewTicketView { Task { await load() } }.environment(store) }
    }
    private func row(_ ticket: SupportTicket) -> some View {
        NavigationLink { TicketView(ticket: ticket, changed: { Task { await load() } }).environment(store) } label: {
            VStack(alignment: .leading, spacing: 4) {
                Text(ticket.subject).font(.body.weight(.medium))
                Text("Updated \(supportDate(ticket.updated_at))").font(.caption).foregroundStyle(OxaTheme.secondary)
            }.padding(.vertical, 2)
        }
    }
    private func load() async {
        guard let account = store.account else { return }
        loading = true; defer { loading = false; loaded = true }
        do { tickets = try await account.supportTickets(); failure = nil }
        catch { failure = supportMessage(error, store: store) }
    }
}

private struct NewTicketView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    var created: () -> Void
    @State private var subject = ""
    @State private var message = ""
    @State private var sending = false
    @State private var failure: String?
    private var ready: Bool { subject.trimmingCharacters(in: .whitespacesAndNewlines).count >= 3 && !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    var body: some View {
        NavigationStack {
            Form {
                Section { TextField("Subject", text: $subject, prompt: Text("What is it about?")).onChange(of: subject) { _, v in if v.count > 120 { subject = String(v.prefix(120)) } }.accessibilityIdentifier("support-subject") } header: { Text("Subject") }
                Section {
                    TextEditor(text: $message).frame(minHeight: 160).accessibilityLabel("Message").accessibilityIdentifier("support-message")
                        .onChange(of: message) { _, v in if v.count > 4000 { message = String(v.prefix(4000)) } }
                } header: { Text("Message") } footer: { Text("Include what you expected and what happened instead. Your app version is added automatically.") }
                if let failure { Section { Text(failure).foregroundStyle(.red) } }
            }
            .scrollContentBackground(.hidden).background(OxaTheme.ground)
            .navigationTitle("New Ticket").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(sending ? "Sending…" : "Send") {
                        sending = true
                        Task {
                            defer { sending = false }
                            do { try await store.account?.openSupportTicket(subject: subject.trimmingCharacters(in: .whitespacesAndNewlines), body: message.trimmingCharacters(in: .whitespacesAndNewlines)); created(); dismiss() }
                            catch { failure = supportMessage(error, store: store) }
                        }
                    }.disabled(!ready || sending).accessibilityIdentifier("support-send")
                }
            }
        }.preferredColorScheme(.dark).tint(.white)
    }
}

private struct TicketView: View {
    @Environment(AppStore.self) private var store
    let ticket: SupportTicket
    var changed: () -> Void
    @State private var messages: [SupportMessage] = []
    @State private var reply = ""
    @State private var sending = false
    @State private var closed: Bool
    @State private var failure: String?
    init(ticket: SupportTicket, changed: @escaping () -> Void) { self.ticket = ticket; self.changed = changed; _closed = State(initialValue: !ticket.isOpen) }
    var body: some View {
        List {
            Section {
                Text(ticket.subject).font(.headline)
                Text(closed ? "Closed · opened \(supportDate(ticket.created_at))" : "Open · opened \(supportDate(ticket.created_at))").font(.caption).foregroundStyle(OxaTheme.secondary)
            }
            Section("Conversation") {
                if messages.isEmpty && failure == nil { HStack { ProgressView(); Text("Loading the conversation…").foregroundStyle(OxaTheme.secondary) } }
                ForEach(messages) { message in
                    VStack(alignment: .leading, spacing: 4) {
                        Text("\(message.author == "support" ? "Oxa’s Library support" : "You") · \(supportDate(message.created_at))").font(.caption.weight(.semibold)).foregroundStyle(message.author == "support" ? OxaTheme.accent : OxaTheme.secondary)
                        Text(message.body).textSelection(.enabled)
                    }.padding(.vertical, 4).accessibilityElement(children: .combine)
                }
            }
            Section {
                TextField("Reply", text: $reply, prompt: Text(closed ? "Replying reopens the ticket" : "Write a reply"), axis: .vertical).lineLimit(3...8).accessibilityIdentifier("support-reply")
                    .onChange(of: reply) { _, v in if v.count > 4000 { reply = String(v.prefix(4000)) } }
                Button(sending ? "Sending…" : "Send Reply") {
                    sending = true
                    Task {
                        defer { sending = false }
                        do { try await store.account?.replySupportTicket(ticket.id, body: reply.trimmingCharacters(in: .whitespacesAndNewlines)); reply = ""; closed = false; await load(); changed() }
                        catch { failure = supportMessage(error, store: store) }
                    }
                }.disabled(reply.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || sending)
                if !closed {
                    Button("Close Ticket") {
                        Task {
                            do { try await store.account?.closeSupportTicket(ticket.id); closed = true; changed() }
                            catch { failure = supportMessage(error, store: store) }
                        }
                    }.foregroundStyle(OxaTheme.secondary)
                }
            }
            if let failure { Section { Text(failure).foregroundStyle(.red) } }
        }
        .scrollContentBackground(.hidden).background(OxaTheme.ground)
        .navigationTitle("Ticket").navigationBarTitleDisplayMode(.inline)
        .task { await load() }
        .refreshable { await load() }
    }
    private func load() async {
        guard let account = store.account else { return }
        do { messages = try await account.supportMessages(ticket.id); failure = nil }
        catch { failure = supportMessage(error, store: store) }
    }
}
