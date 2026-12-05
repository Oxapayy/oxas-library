// Admin dashboard. It holds no secrets: every check happens in the admin Edge
// Function behind /web/api/admin, which also owns the session cookie
// (HttpOnly, so this script never sees it). Text from tickets and accounts is
// only ever placed with textContent, never parsed as HTML.

type Json = Record<string, any>;
const main = document.getElementById("main")!;
const sessionBar = document.getElementById("session")!;
const sessionUntil = document.getElementById("session-until")!;

// ---------- small helpers ----------
type Child = Node | string | null | undefined | false;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, any> = {}, ...children: Child[]) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value);
    else if (key in node && typeof value !== "string") (node as any)[key] = value;
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children) if (child !== null && child !== undefined && child !== false) node.append(child);
  return node;
}
const when = (iso?: string | null) =>
  iso ? new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso)) : "Never";
const platforms: Record<string, string> = { ios: "iPhone", mac: "Mac", windows: "Windows", web: "Web", unknown: "Unknown" };

class SignedOut extends Error {}
async function call(op: string, body: Json = {}) {
  let response: Response;
  try {
    response = await fetch(`/web/api/admin/${op}`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-Oxa-Admin": "1" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error("No connection. Check your network and try again.");
  }
  const data = await response.json().catch(() => ({}));
  // An expired session mid-work returns to sign-in; the first check on load just shows it.
  if (response.status === 401 && !["login", "verify", "link", "me"].includes(op)) {
    showLogin("Your session ended. Sign in again.");
    throw new SignedOut();
  }
  if (!response.ok) throw new Error(data.error || "Something went wrong. Try again.");
  return data;
}

// A status line that screen readers announce.
function statusLine(id: string) {
  return h("p", { id, class: "status", role: "status", "aria-live": "polite" });
}
function say(node: HTMLElement | null, text: string, kind: "ok" | "error" = "ok") {
  if (!node) return;
  node.textContent = text;
  node.className = `status ${kind}`;
}
// Runs an action with its button disabled, showing the result or the error.
async function busy(button: HTMLButtonElement, status: HTMLElement | null, work: () => Promise<string | void>) {
  const label = button.textContent;
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  try {
    const message = await work();
    if (message) say(status, message);
  } catch (error) {
    if (!(error instanceof SignedOut)) say(status, (error as Error).message, "error");
  } finally {
    button.disabled = false;
    button.removeAttribute("aria-busy");
    button.textContent = label;
  }
}

// ---------- sign-in ----------
function showLogin(notice = "", email = "") {
  sessionBar.hidden = true;
  const status = statusLine("login-status");
  const field = h("input", { id: "login-email", type: "email", name: "email", required: true, autocomplete: "username", value: email, spellcheck: "false" });
  const send = h("button", { type: "submit", class: "primary" }, "Send Code");
  const form = h(
    "form",
    {
      class: "card narrow",
      onsubmit: (event: Event) => {
        event.preventDefault();
        void busy(send, status, async () => {
          await call("login", { email: field.value });
          showCode(field.value.trim());
        });
      },
    },
    h("h1", {}, "Sign in"),
    h("p", { class: "muted" }, "Enter the admin address. A one-time code is sent there."),
    h("label", { for: "login-email" }, "Admin email"),
    field,
    send,
    status,
  );
  main.replaceChildren(form);
  if (notice) say(status, notice, "error");
  field.focus();
}

function showCode(email: string) {
  const status = statusLine("code-status");
  const field = h("input", { id: "login-code", name: "code", required: true, inputmode: "numeric", autocomplete: "one-time-code", pattern: "[0-9]{6,10}", maxlength: "10", spellcheck: "false" });
  const signIn = h("button", { type: "submit", class: "primary" }, "Sign In");
  const resend = h("button", { type: "button", class: "quiet" }, "Send a New Code");
  resend.addEventListener("click", () =>
    void busy(resend, status, async () => {
      await call("login", { email });
      return "A new code is on its way.";
    }),
  );
  const form = h(
    "form",
    {
      class: "card narrow",
      onsubmit: (event: Event) => {
        event.preventDefault();
        void busy(signIn, status, async () => {
          await call("verify", { email, code: field.value });
          await showDashboard();
        });
      },
    },
    h("h1", {}, "Enter the code"),
    h("p", { class: "muted" }, `The code was sent to ${email}. You can also open the sign-in link in that email on this device.`),
    h("label", { for: "login-code" }, "Code from the email"),
    field,
    signIn,
    h("div", { class: "row" }, resend, h("button", { type: "button", class: "quiet", onclick: () => showLogin("", email) }, "Use a Different Address")),
    status,
  );
  main.replaceChildren(form);
  field.focus();
}

// ---------- dashboard ----------
type View = "tickets" | "accounts" | "activity";
let view: View = "tickets";
let ticketFilter: "open" | "closed" | "all" = "open";
let selectedTicket = "";
let selectedAccount = "";
let accountQuery = "";

async function showDashboard() {
  const me = await call("me");
  sessionUntil.textContent = `Signed in until ${new Intl.DateTimeFormat("en", { timeStyle: "short" }).format(new Date(me.expires))}`;
  sessionBar.hidden = false;
  render();
}

function render() {
  const tabs = h(
    "nav",
    { class: "tabs", "aria-label": "Sections" },
    ...(["tickets", "accounts", "activity"] as View[]).map((name) =>
      h(
        "button",
        {
          type: "button",
          "aria-current": view === name ? "page" : false,
          onclick: () => {
            view = name;
            render();
          },
        },
        { tickets: "Tickets", accounts: "Accounts", activity: "Activity" }[name],
      ),
    ),
  );
  const body = h("section", { class: "view", "aria-live": "polite" }, h("p", { class: "loading", role: "status" }, "Loading…"));
  main.replaceChildren(tabs, body);
  const load = { tickets: ticketsView, accounts: accountsView, activity: activityView }[view];
  load(body).catch((error) => {
    if (error instanceof SignedOut) return;
    body.replaceChildren(errorState((error as Error).message, () => render()));
  });
}

function errorState(message: string, retry: () => void) {
  return h("div", { class: "empty" }, h("p", { class: "error" }, message), h("button", { type: "button", onclick: retry }, "Try Again"));
}

// Tickets: the queue on the left, the conversation on the right.
async function ticketsView(body: HTMLElement) {
  const { tickets } = await call("tickets", { status: ticketFilter === "all" ? "" : ticketFilter });
  const ordered = [...tickets].sort((a: Json, b: Json) => Number(b.waiting) - Number(a.waiting) || String(b.updated_at).localeCompare(String(a.updated_at)));
  const filters = h(
    "div",
    { class: "chips", role: "group", "aria-label": "Show tickets" },
    ...(["open", "closed", "all"] as const).map((name) =>
      h(
        "button",
        {
          type: "button",
          "aria-pressed": String(ticketFilter === name),
          onclick: () => {
            ticketFilter = name;
            selectedTicket = "";
            render();
          },
        },
        { open: "Open", closed: "Closed", all: "All" }[name],
      ),
    ),
  );
  const waiting = ordered.filter((t: Json) => t.waiting && t.status === "open").length;
  const list = ordered.length
    ? h(
        "ul",
        { class: "list", "aria-label": "Tickets" },
        ...ordered.map((t: Json) =>
          h(
            "li",
            {},
            h(
              "button",
              {
                type: "button",
                class: "item",
                "aria-current": selectedTicket === t.id ? "true" : false,
                onclick: () => {
                  selectedTicket = t.id;
                  void openTicket(t.id, detail);
                  list.querySelectorAll("[aria-current]").forEach((n) => n.removeAttribute("aria-current"));
                  (list.querySelector(`[data-id="${t.id}"]`) as HTMLElement)?.setAttribute("aria-current", "true");
                },
                "data-id": t.id,
              },
              h("span", { class: "item-title" }, t.subject),
              h("span", { class: "item-meta" }, [t.email || "Deleted account", platforms[t.platform] || t.platform, t.app_version].filter(Boolean).join(" · ")),
              h(
                "span",
                { class: "item-meta" },
                t.status === "closed" ? h("span", { class: "tag" }, "Closed") : t.waiting ? h("span", { class: "tag waiting" }, "Waiting for you") : h("span", { class: "tag" }, "Answered"),
                ` ${when(t.updated_at)}`,
              ),
            ),
          ),
        ),
      )
    : h("div", { class: "empty" }, h("p", {}, ticketFilter === "open" ? "No open tickets. New tickets from the apps appear here." : "No tickets here yet."));
  const detail = h("div", { class: "detail" }, h("p", { class: "muted" }, ordered.length ? "Choose a ticket to read and answer it." : ""));
  body.replaceChildren(
    h("div", { class: "toolbar" }, h("h1", {}, "Tickets"), waiting ? h("span", { class: "count" }, `${waiting} waiting for you`) : null, filters),
    h("div", { class: "split" }, list, detail),
  );
  if (selectedTicket && ordered.some((t: Json) => t.id === selectedTicket)) await openTicket(selectedTicket, detail);
}

async function openTicket(id: string, detail: HTMLElement) {
  detail.replaceChildren(h("p", { class: "loading", role: "status" }, "Loading the conversation…"));
  try {
    const { ticket, messages } = await call("ticket", { id });
    const status = statusLine("ticket-status");
    const text = h("textarea", { id: "reply", name: "reply", rows: 5, maxlength: "4000", required: true });
    const send = h("button", { type: "submit", class: "primary" }, "Send Reply");
    const closed = ticket.status === "closed";
    const toggle = h("button", { type: "button" }, closed ? "Reopen Ticket" : "Close Ticket");
    toggle.addEventListener("click", () =>
      void busy(toggle, status, async () => {
        await call("ticket.status", { id, status: closed ? "open" : "closed" });
        render();
      }),
    );
    detail.replaceChildren(
      h("button", { type: "button", class: "quiet back", onclick: () => { selectedTicket = ""; render(); } }, "All Tickets"),
      h("h2", {}, ticket.subject),
      h("p", { class: "muted" }, [ticket.email || "Deleted account", platforms[ticket.platform] || ticket.platform, ticket.app_version && `version ${ticket.app_version}`, `opened ${when(ticket.created_at)}`].filter(Boolean).join(" · ")),
      h(
        "ol",
        { class: "thread", "aria-label": "Conversation" },
        ...messages.map((m: Json) =>
          h("li", { class: m.author === "support" ? "message support" : "message" }, h("span", { class: "item-meta" }, `${m.author === "support" ? "You" : ticket.email || "User"} · ${when(m.created_at)}`), h("p", {}, m.body)),
        ),
      ),
      h(
        "form",
        {
          class: "reply",
          onsubmit: (event: Event) => {
            event.preventDefault();
            void busy(send, status, async () => {
              await call("ticket.reply", { id, body: text.value });
              await openTicket(id, detail);
            });
          },
        },
        h("label", { for: "reply" }, closed ? "Reply (the ticket stays closed)" : "Reply"),
        text,
        h("div", { class: "row" }, send, toggle),
        status,
      ),
    );
  } catch (error) {
    if (!(error instanceof SignedOut)) detail.replaceChildren(errorState((error as Error).message, () => void openTicket(id, detail)));
  }
}

// Accounts: a searchable table; choosing a row shows what can be done with it.
let searchTimer: ReturnType<typeof setTimeout> | undefined;
async function accountsView(body: HTMLElement) {
  const { users, total } = await call("users", { query: accountQuery });
  const search = h("input", { id: "account-search", type: "search", value: accountQuery, placeholder: "Search by email", autocomplete: "off", spellcheck: "false" });
  search.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      accountQuery = search.value;
      render();
    }, 250);
  });
  const table = users.length
    ? h(
        "table",
        { class: "accounts" },
        h("caption", { class: "sr-only" }, "Accounts"),
        h("thead", {}, h("tr", {}, ...["Email", "Created", "Last sign-in", "Sign-up IP", "Open tickets"].map((c) => h("th", { scope: "col" }, c)))),
        h(
          "tbody",
          {},
          ...users.map((u: Json) =>
            h(
              "tr",
              { "data-selected": selectedAccount === u.id ? "true" : false },
              h("td", {}, h("button", { type: "button", class: "link", onclick: () => { selectedAccount = u.id; render(); } }, u.email || "No email"), u.admin ? h("span", { class: "tag" }, "Admin") : null, !u.confirmed ? h("span", { class: "tag" }, "Not confirmed") : null),
              h("td", {}, when(u.created)),
              h("td", {}, when(u.lastSignIn)),
              h("td", { class: "mono" }, u.ip || "Not recorded"),
              h("td", {}, String(u.openTickets)),
            ),
          ),
        ),
      )
    : h("div", { class: "empty" }, h("p", {}, accountQuery ? "No account matches this search." : "No accounts yet."));
  const chosen = users.find((u: Json) => u.id === selectedAccount);
  body.replaceChildren(
    h("div", { class: "toolbar" }, h("h1", {}, "Accounts"), h("span", { class: "count" }, `${total} in total`), h("label", { for: "account-search", class: "sr-only" }, "Search accounts"), search),
    h("p", { class: "muted small" }, "Sign-up IP is the address of the account’s first sign-in: the email code check right after it was created."),
    h("div", { class: "table-wrap" }, table),
    ...(chosen ? [accountPanel(chosen)] : []),
  );
  if (document.activeElement === document.body && accountQuery) search.focus();
}

function accountPanel(u: Json) {
  const status = statusLine("account-status");
  if (u.admin) return h("section", { class: "card" }, h("h2", {}, u.email), h("p", { class: "muted" }, "This is the admin account. It can’t be changed from here."));
  const reset = h("button", { type: "button" }, "Send Password Reset");
  reset.addEventListener("click", () => void busy(reset, status, async () => (await call("user.reset", { id: u.id })).message));
  const nextEmail = h("input", { id: "new-email", type: "email", required: true, autocomplete: "off", spellcheck: "false" });
  const saveEmail = h("button", { type: "submit" }, "Change Email");
  const confirmField = h("input", { id: "confirm-delete", autocomplete: "off", spellcheck: "false" });
  const remove = h("button", { type: "submit", class: "danger", disabled: true }, "Delete Account");
  confirmField.addEventListener("input", () => (remove.disabled = confirmField.value.trim().toLowerCase() !== String(u.email).toLowerCase()));
  return h(
    "section",
    { class: "card", "aria-labelledby": "account-title" },
    h("h2", { id: "account-title" }, u.email),
    h("p", { class: "muted" }, `Created ${when(u.created)} · last sign-in ${when(u.lastSignIn)} · sign-up IP ${u.ip || "not recorded"}`),
    h("div", { class: "actions" },
      h("div", {}, h("h3", {}, "Password"), h("p", { class: "muted small" }, "Emails a reset code. The account’s password itself is never shown or set here."), reset),
      h(
        "form",
        {
          onsubmit: (event: Event) => {
            event.preventDefault();
            void busy(saveEmail, status, async () => {
              const message = (await call("user.email", { id: u.id, email: nextEmail.value })).message;
              render();
              return message;
            });
          },
        },
        h("h3", {}, "Email"),
        h("label", { for: "new-email" }, "New email address"),
        nextEmail,
        saveEmail,
      ),
      h(
        "form",
        {
          onsubmit: (event: Event) => {
            event.preventDefault();
            void busy(remove, status, async () => {
              const message = (await call("user.delete", { id: u.id, confirm: confirmField.value })).message;
              selectedAccount = "";
              render();
              return message;
            });
          },
        },
        h("h3", {}, "Delete"),
        h("p", { class: "muted small" }, "Deletes the account with its synced library and tickets. This can’t be undone."),
        h("label", { for: "confirm-delete" }, `Type ${u.email} to confirm`),
        confirmField,
        remove,
      ),
    ),
    status,
  );
}

const actions: Record<string, string> = {
  login: "Signed in", logout: "Signed out", verify: "Code checked", code_sent: "Code sent", login_rejected: "Sign-in refused (other address)",
  "user.reset": "Password reset sent", "user.email": "Email changed", "user.delete": "Account deleted",
  "ticket.reply": "Replied to a ticket", "ticket.open": "Reopened a ticket", "ticket.closed": "Closed a ticket",
};
async function activityView(body: HTMLElement) {
  const { entries } = await call("audit");
  body.replaceChildren(
    h("div", { class: "toolbar" }, h("h1", {}, "Activity"), h("span", { class: "count" }, "Everything done here and every sign-in attempt")),
    entries.length
      ? h(
          "ol",
          { class: "log" },
          ...entries.map((e: Json) =>
            h("li", { class: e.ok ? "" : "failed" }, h("span", { class: "item-title" }, `${actions[e.action] || e.action}${e.ok ? "" : " (failed)"}`), h("span", { class: "item-meta" }, [when(e.at), e.ip && `IP ${e.ip}`, e.target && `target ${e.target}`].filter(Boolean).join(" · "))),
          ),
        )
      : h("div", { class: "empty" }, h("p", {}, "Nothing yet.")),
  );
}

// ---------- start ----------
document.getElementById("sign-out")!.addEventListener("click", async () => {
  try {
    await call("logout");
  } catch { /* Signed out either way. */ }
  showLogin("You signed out.");
});

(async () => {
  // A sign-in link from the email lands here with a one-time token in the fragment.
  const fragment = new URLSearchParams(location.hash.slice(1));
  const token = fragment.get("access_token");
  if (token || fragment.get("error_description")) history.replaceState(null, "", location.pathname);
  try {
    if (token) await call("link", { access_token: token });
    await showDashboard();
  } catch (error) {
    if (error instanceof SignedOut) return;
    showLogin(token || fragment.get("error_description") ? (error as Error).message || "That sign-in link is not valid. Request a new code." : "");
  }
})();
