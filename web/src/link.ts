// oxapay.cc/web/link: confirms signing in on a TV that shows a QR code. A TV's QR code opens
// /web/link?code=ABCD-EFGH (plus the TV's public key in the fragment); typing oxapay.cc/link by
// hand opens it without a code. The phone signs in first if needed, checks the code with the
// account service, and approves it; the TV then signs in to the same account (device-link.ts).
import { normalizeCode } from "./device-link";

const command = (action: string, args: any = {}) => window.oxa.command(action, args);
const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

type Stage = "checking" | "account" | "enter" | "confirm" | "done";

function start() {
  let code = normalizeCode(new URLSearchParams(location.search).get("code"));
  const tvKey = new URLSearchParams(location.hash.slice(1)).get("k") || "";
  let account: any = {},
    initializing = true,
    stage: Stage = "checking";
  const accountDialog = document.getElementById("account") as HTMLDialogElement;
  const dialog = document.createElement("dialog");
  dialog.id = "device-link";
  dialog.setAttribute("aria-label", "Sign in on your TV");
  document.body.append(dialog);

  // Back to the plain library address, so a reload does not reopen this page.
  const leave = () => {
    stage = "done";
    if (dialog.open) dialog.close();
    history.replaceState(null, "", "/web");
  };
  const draw = (title: string, body: string) => {
    dialog.innerHTML = `<header><h2>${esc(title)}</h2><button type="button" data-link-close aria-label="Close">×</button></header>${body}`;
    dialog.querySelector("[data-link-close]")!.addEventListener("click", leave);
    if (!dialog.open && !accountDialog.open) dialog.showModal();
  };
  dialog.addEventListener("cancel", (e) => { e.preventDefault(); leave(); });
  const codeBlock = () => `<p class="link-code" aria-label="Code ${esc(code.replace("-", "").split("").join(" "))}">${esc(code)}</p>`;
  const failure = (message: string) => {
    const target = dialog.querySelector(".form-error");
    if (target) target.textContent = message;
  };
  const busy = (on: boolean) => dialog.querySelectorAll("button").forEach((b) => (b.disabled = on));

  const showChecking = (text = "Checking your account…") =>
    draw("Sign in on your TV", `<p class="busy" role="status">${esc(text)}</p>`);

  const showSignedOut = () => {
    draw(
      "Sign in on your TV",
      `<p>First sign in to your Oxa account on this device, or create a free one. Then confirm, and your TV signs in to the same account.</p>${code ? codeBlock() : ""}<div class="dialog-actions"><button type="button" class="primary" data-link-account>Sign In or Create Account</button></div>`,
    );
    dialog.querySelector("[data-link-account]")!.addEventListener("click", () => {
      dialog.close();
      if (!accountDialog.open) document.querySelector<HTMLElement>('.web-account-button[data-action="account.open"]')?.click();
    });
  };

  const showEnter = (message = "") => {
    stage = "enter";
    draw(
      "Sign in on your TV",
      `<form data-link-form novalidate><p>Enter the code your TV shows.</p><label>Code<input name="code" required autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" maxlength="9" placeholder="ABCD-EFGH" value="${esc(code)}"></label><p class="form-error error" role="alert">${esc(message)}</p><div class="dialog-actions"><button type="submit" class="primary">Continue</button></div></form>`,
    );
    const form = dialog.querySelector<HTMLFormElement>("[data-link-form]")!;
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const entered = normalizeCode((form.elements.namedItem("code") as HTMLInputElement).value);
      if (!entered) return failure("Enter the 8-character code shown on your TV, like ABCD-EFGH.");
      code = entered;
      void lookup();
    });
    if (!message) setTimeout(() => form.querySelector("input")?.focus(), 50);
  };

  const showConfirm = (info: any) => {
    stage = "confirm";
    draw(
      "Sign in on your TV?",
      `<p>Check that your TV shows this code:</p>${codeBlock()}<p>Your ${esc(info.device)} will be signed in as <strong>${esc(info.email || "you")}</strong>. It can then see and change your library, watch history and watchlist.</p><p class="info">Only confirm a code you can see on your own TV right now. Never confirm a code someone sent you.</p><p class="form-error error" role="alert"></p><div class="dialog-actions"><button type="button" data-link-decline>Don’t Sign In</button><button type="button" class="primary" data-link-approve>Sign In on TV</button></div><p class="link-switch"><button type="button" class="quiet" data-link-other>Use another account</button></p>`,
    );
    dialog.querySelector("[data-link-approve]")!.addEventListener("click", () => void decide(true));
    dialog.querySelector("[data-link-decline]")!.addEventListener("click", () => void decide(false));
    dialog.querySelector("[data-link-other]")!.addEventListener("click", () => {
      stage = "checking";
      showChecking("Signing out…");
      void command("signout").catch((e: any) => showEnter(e.message));
    });
  };

  const showResult = (title: string, text: string) => {
    stage = "done";
    history.replaceState(null, "", "/web");
    draw(title, `<p>${esc(text)}</p><div class="dialog-actions"><button type="button" class="primary" data-link-library>Open My Library</button></div>`);
    dialog.querySelector("[data-link-library]")!.addEventListener("click", () => dialog.close());
  };

  async function lookup() {
    stage = "confirm";
    showChecking("Checking the code…");
    try {
      showConfirm(await command("link.lookup", { code }));
    } catch (e: any) {
      showEnter(e.message);
    }
  }
  async function decide(approve: boolean) {
    busy(true);
    try {
      if (approve) {
        await command("link.approve", { code, tvKey });
        showResult("Your TV is signing in", "Your library appears on the TV in a few seconds. You can close this page.");
      } else {
        await command("link.decline", { code });
        showResult("TV not signed in", "You declined the sign-in. The TV stays signed out.");
      }
    } catch (e: any) {
      busy(false);
      if (/not valid|expired/i.test(e.message)) showEnter(e.message);
      else failure(e.message);
    }
  }

  function update() {
    if (stage === "done" || stage === "enter" || stage === "confirm") {
      // Signing out (another account) starts over.
      if (stage !== "done" && !initializing && !account.signedIn) { stage = "account"; showSignedOut(); }
      return;
    }
    if (initializing) return showChecking();
    if (!account.signedIn) {
      if (stage === "account") return;
      stage = "account";
      return showSignedOut();
    }
    // Signed in; wait until the account dialog (where the sign-in happened) has closed.
    if (accountDialog.open) return;
    if (code) void lookup();
    else showEnter();
  }
  accountDialog.addEventListener("close", () => {
    if (stage === "account" && !account.signedIn) showSignedOut();
    else update();
  });
  // A note on the sign-in form, so it is clear why the account is needed.
  accountDialog.addEventListener("oxa-account", (event) => {
    const mode = (event as CustomEvent).detail?.mode;
    if (stage === "done" || !["signin", "signup", "verify"].includes(mode)) return;
    const note = document.createElement("p");
    note.className = "info link-note";
    note.textContent = `After signing in here, you confirm the sign-in on your TV${code ? ` (code ${code})` : ""}.`;
    accountDialog.querySelector("header")?.after(note);
  });
  window.oxa.onUpdate((s: any) => {
    if (s.account) account = s.account;
    if (!s.partial) initializing = !!s.initializing;
    update();
  });
  showChecking();
  void command("state").then((s: any) => {
    account = s.account || {};
    initializing = !!s.initializing;
    update();
  }, () => showEnter("This page could not open your library. Reload and try again."));
}

if (/\/link\/?$/.test(location.pathname)) start();
