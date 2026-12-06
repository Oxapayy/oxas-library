// Signing in on the TV mostly happens on a phone: the account dialog's sign-in page shows a QR code
// and a short code, the phone confirms on oxapay.cc/web/link, and this TV signs in by itself
// (web/src/device-link.ts). Email and password stay one button away.
import { encode } from "uqr";

const dialog = document.getElementById("account") as HTMLDialogElement;
const command = (action: string, args: any = {}) => (window as any).oxa.command(action, args) as Promise<any>;
const device = /\bAFT/.test(navigator.userAgent) ? "Fire TV" : "Android TV";
const MAX_RENEWALS = 5; // new codes in a row while nobody scans, about an hour

let session = 0; // a new session stops the previous code's loop
let ticker: ReturnType<typeof setInterval> | undefined;
let useEmail = false; // the viewer chose email; kept until the dialog closes

const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The QR code as crisp SVG, black on white with the standard four-module quiet zone.
function qrSVG(text: string) {
  const { data, size } = encode(text, { ecc: "M", border: 0 });
  const quiet = 4, total = size + quiet * 2;
  let path = "";
  data.forEach((row, y) => {
    for (let x = 0; x < size; ) {
      if (!row[x]) { x++; continue; }
      let run = 1;
      while (x + run < size && row[x + run]) run++;
      path += `M${x + quiet} ${y + quiet}h${run}v1h-${run}z`;
      x += run;
    }
  });
  return `<svg viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" aria-hidden="true"><rect width="${total}" height="${total}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}

function toast(message: string) {
  const el = document.getElementById("toast");
  if (!el || !message) return;
  el.textContent = message;
  el.hidden = false;
  setTimeout(() => (el.hidden = true), 5500);
}

function stop() {
  session++;
  clearInterval(ticker);
  ticker = undefined;
  void command("link.cancel").catch(() => {});
}

function original() {
  return {
    intro: dialog.querySelector<HTMLElement>(":scope > p"),
    form: dialog.querySelector<HTMLFormElement>("#account-form"),
  };
}

// Email and password, with a way back to the QR code.
function showEmail() {
  useEmail = true;
  stop();
  dialog.classList.remove("tv-link-open");
  dialog.querySelector(".tv-link")?.remove();
  const { intro, form } = original();
  if (intro) intro.hidden = false;
  if (!form) return;
  form.hidden = false;
  if (!form.querySelector("[data-link-phone]")) {
    const back = document.createElement("button");
    back.type = "button";
    back.dataset.linkPhone = "";
    back.textContent = "Sign In with Your Phone";
    back.addEventListener("click", () => { useEmail = false; showQR(); });
    form.querySelector('[data-action="account.guest"]')?.before(back);
  }
  setTimeout(() => form.querySelector<HTMLElement>('input[name="email"]')?.focus(), 80);
}

function showQR() {
  const { intro, form } = original();
  if (!form) return;
  if (intro) intro.hidden = true;
  form.hidden = true;
  dialog.querySelector(".tv-link")?.remove();
  const hideWelcome = form.querySelector<HTMLInputElement>("#hide-welcome");
  const panel = document.createElement("section");
  panel.className = "tv-link";
  panel.innerHTML = `<div class="tv-link-body">
      <div class="tv-link-qr"><p>Preparing your code…</p></div>
      <div class="tv-link-text">
        <p class="tv-link-lead">Scan with your phone’s camera</p>
        <ol class="tv-link-steps">
          <li>Sign in or create a free account on your phone.</li>
          <li>Confirm there, and this TV signs in to the same account.</li>
        </ol>
        <p class="tv-link-manual">No camera? Open <strong>oxapay.cc/link</strong> and enter</p>
        <p class="tv-link-code" aria-live="polite">····-····</p>
        <p class="tv-link-status" role="status">Getting a code…</p>
        <button type="button" class="primary tv-link-retry" data-link-retry hidden>Show New Code</button>
      </div>
    </div>
    <div class="tv-link-actions">
      <button type="button" data-link-email>Sign In with Email</button>
      <button type="button" data-action="account.guest">Continue as Guest</button>
    </div>
    <div class="tv-link-options">
      <label class="check"><input type="checkbox" data-link-guest checked>Include this TV’s guest library in my account</label>
      <label class="check"><input type="checkbox" data-link-hide ${hideWelcome?.checked ? "checked" : ""}>Don’t show this when the app opens</label>
    </div>`;
  dialog.querySelector("header")?.after(panel);
  dialog.classList.add("tv-link-open");
  panel.querySelector("[data-link-email]")!.addEventListener("click", showEmail);
  panel.querySelector("[data-link-retry]")!.addEventListener("click", () => { stop(); void run(panel, session, 0); });
  // "Continue as Guest" and closing the dialog read the original checkbox.
  panel.querySelector<HTMLInputElement>("[data-link-hide]")!.addEventListener("change", (e) => {
    if (hideWelcome) hideWelcome.checked = (e.target as HTMLInputElement).checked;
  });
  stop();
  void run(panel, session, 0);
}

async function run(panel: HTMLElement, mine: number, renewals: number) {
  const status = panel.querySelector<HTMLElement>(".tv-link-status")!;
  const retry = panel.querySelector<HTMLButtonElement>("[data-link-retry]")!;
  const qr = panel.querySelector<HTMLElement>(".tv-link-qr")!;
  const code = panel.querySelector<HTMLElement>(".tv-link-code")!;
  const current = () => mine === session && panel.isConnected;
  const fail = (message: string, label: string) => {
    clearInterval(ticker);
    status.textContent = message;
    status.classList.add("error");
    qr.classList.add("tv-link-spent");
    retry.textContent = label;
    retry.hidden = false;
    if (!dialog.querySelector(".tv-link-actions :focus")) retry.focus();
  };
  retry.hidden = true;
  status.classList.remove("error");
  qr.classList.remove("tv-link-spent");
  status.textContent = "Getting a code…";
  let link: any;
  try {
    link = await command("link.start", { device });
  } catch (e: any) {
    if (current()) fail(e?.message || "Could not get a sign-in code.", "Try Again");
    return;
  }
  if (!current()) { void command("link.cancel").catch(() => {}); return; }
  qr.innerHTML = qrSVG(link.url);
  code.textContent = link.code;
  code.setAttribute("aria-label", "Code " + link.code.replace("-", "").split("").join(" "));
  const expires = Date.now() + link.expiresIn * 1000;
  let note = "";
  const tick = () => {
    const left = Math.max(0, Math.round((expires - Date.now()) / 1000));
    status.textContent = note || `Waiting for your phone · this code works for ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
  };
  clearInterval(ticker);
  ticker = setInterval(tick, 1000);
  tick();
  while (current()) {
    await sleep(link.interval * 1000);
    if (!current()) return;
    if (document.hidden) continue;
    if (Date.now() >= expires) break;
    let result: any;
    try {
      result = await command("link.poll", { includeGuest: panel.querySelector<HTMLInputElement>("[data-link-guest]")!.checked });
    } catch (e: any) {
      // Keep trying while the code is valid: the connection may come back.
      note = e?.message || "Could not reach your Oxa account. Retrying…";
      tick();
      continue;
    }
    if (!current()) return;
    note = "";
    if (result.status === "pending") { tick(); continue; }
    if (result.status === "signedIn") {
      clearInterval(ticker);
      session++;
      dialog.close();
      toast(result.message || "Signed in. Your library is available.");
      return;
    }
    if (result.status === "declined") return fail("The sign-in was declined on the phone.", "Show New Code");
    if (result.status === "failed") return fail(result.message || "Signing in did not finish.", "Show New Code");
    break; // expired
  }
  if (!current()) return;
  // Keep a fresh code on screen for a while, so a late scan still works.
  if (renewals < MAX_RENEWALS) return run(panel, mine, renewals + 1);
  fail("This code expired.", "Show New Code");
}

dialog.addEventListener("oxa-account", (event) => {
  const mode = (event as CustomEvent).detail?.mode;
  stop();
  dialog.classList.remove("tv-link-open");
  if (mode !== "signin") return;
  if (useEmail) showEmail();
  else showQR();
});
dialog.addEventListener("close", () => {
  stop();
  useEmail = false;
  dialog.classList.remove("tv-link-open");
});
