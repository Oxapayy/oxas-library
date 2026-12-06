// Remote-control navigation for the TV app: the arrow keys move focus to the nearest control in
// that direction, OK activates it, and Back closes a dialog or returns to the library.
document.documentElement.classList.add("tv");

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
type Direction = "up" | "down" | "left" | "right";
const keys: Record<string, Direction> = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" };

function visible(el: HTMLElement) {
  if (el.closest("[hidden]") || el.offsetParent === null) return false;
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return false;
  const style = getComputedStyle(el);
  return style.visibility !== "hidden" && style.display !== "none" && style.pointerEvents !== "none";
}

function scope(): ParentNode {
  const dialogs = [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")];
  return dialogs.at(-1) || document;
}

function candidates() {
  return [...scope().querySelectorAll<HTMLElement>(FOCUSABLE)].filter(visible);
}

// Where focus starts: inside an open dialog, otherwise the page content rather than the sidebar.
function preferred() {
  const list = candidates();
  if (document.querySelector("dialog[open]"))
    return list.find((el) => el.dataset.action === "play") ||
      list.find((el) => !/close/i.test(el.dataset.action || "") && !/^close$/i.test(el.getAttribute("aria-label") || "")) || list[0];
  return list.find((el) => el.closest("#content")) || list[0];
}

const TEXT = 'input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]), textarea';

// Moving onto a text field only highlights it; the on-screen keyboard opens when OK is pressed.
function lock(el: HTMLElement) {
  if (el.matches(TEXT) && !(el as HTMLInputElement).readOnly) {
    (el as HTMLInputElement).readOnly = true;
    el.dataset.tvLocked = "1";
    el.addEventListener("blur", () => unlock(el, false), { once: true });
  }
}
function unlock(el: HTMLElement, type: boolean) {
  if (el.dataset.tvLocked !== "1") return false;
  delete el.dataset.tvLocked;
  (el as HTMLInputElement).readOnly = false;
  if (type) { el.blur(); el.focus(); }
  return true;
}

function focus(el: HTMLElement | undefined) {
  if (!el) return;
  lock(el);
  el.focus({ preventScroll: true });
  el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
}

// Distance along the direction plus a strong penalty for being off to the side.
function score(from: DOMRect, to: DOMRect, dir: Direction) {
  const horizontal = dir === "left" || dir === "right";
  const gap = dir === "right" ? to.left - from.right : dir === "left" ? from.left - to.right : dir === "down" ? to.top - from.bottom : from.top - to.bottom;
  const ahead = dir === "right" ? to.left >= from.left + 4 : dir === "left" ? to.right <= from.right - 4 : dir === "down" ? to.top >= from.top + 4 : to.bottom <= from.bottom - 4;
  if (!ahead) return Infinity;
  const [a1, a2, b1, b2] = horizontal ? [from.top, from.bottom, to.top, to.bottom] : [from.left, from.right, to.left, to.right];
  const side = Math.max(0, Math.max(a1, b1) - Math.min(a2, b2)); // 0 when the ranges overlap
  const centre = Math.abs((a1 + a2) / 2 - (b1 + b2) / 2);
  return Math.max(0, gap) + side * 4 + centre * 0.25;
}

let movedSinceOpen = false;
function move(dir: Direction) {
  movedSinceOpen = true;
  const list = candidates();
  const current = document.activeElement as HTMLElement | null;
  if (!current || current === document.body || !list.includes(current)) { focus(preferred()); return; }
  const from = current.getBoundingClientRect();
  let best: HTMLElement | undefined, bestScore = Infinity;
  for (const el of list) {
    if (el === current || el.contains(current)) continue;
    const s = score(from, el.getBoundingClientRect(), dir);
    if (s < bestScore) { bestScore = s; best = el; }
  }
  focus(best);
}

window.addEventListener("keydown", (event) => {
  const dir = keys[event.key];
  const target = event.target as HTMLElement;
  if (dir) {
    // While typing, left and right move the cursor.
    if ((dir === "left" || dir === "right") && target.matches?.(TEXT) && target.dataset.tvLocked !== "1") return;
    event.preventDefault();
    event.stopPropagation();
    move(dir);
    return;
  }
  // OK on a highlighted text field opens the keyboard.
  if (event.key === "Enter" && target?.dataset?.tvLocked === "1") {
    event.preventDefault();
    unlock(target, true);
    return;
  }
  // OK on a focused element that is not natively clickable.
  if (event.key === "Enter" && target?.dataset?.action && !target.matches("button, a, input, select, textarea")) {
    event.preventDefault();
    target.click();
  }
}, true);

// Keep focus where it was when the library re-renders (a sync or refresh replaces the markup).
let lastKey = "";
const keyOf = (el: HTMLElement) =>
  [el.id, el.dataset.action, el.dataset.args, el.dataset.page, el.dataset.filter, el.textContent?.trim().slice(0, 40)].join("|");
let lastOutside: HTMLElement | null = null; // the last focus outside any dialog
document.addEventListener("focusin", (e) => {
  const el = e.target as HTMLElement;
  if (!el || el === document.body) return;
  lastKey = keyOf(el);
  if (!el.closest("dialog")) lastOutside = el;
});
// When a dialog closes, go back to where the viewer was.
document.addEventListener("close", (e) => {
  if (!(e.target instanceof HTMLDialogElement)) return;
  setTimeout(() => {
    if (document.activeElement && document.activeElement !== document.body && visible(document.activeElement as HTMLElement)) return;
    focus(lastOutside?.isConnected && visible(lastOutside) ? lastOutside : preferred());
  }, 60);
}, true);
new MutationObserver(() => {
  const active = document.activeElement as HTMLElement | null;
  // A dialog that fills in after opening (details load later) moves focus to its Play button once.
  if (!movedSinceOpen && document.querySelector("dialog[open]")) {
    const target = preferred();
    if (target && target !== active) focus(target);
    return;
  }
  if (active && active !== document.body && active.isConnected && visible(active)) return;
  const list = candidates();
  focus(list.find((el) => keyOf(el) === lastKey) || preferred());
}).observe(document.body, { childList: true, subtree: true });

// A dialog that opens puts focus on its main action (Play), not on its Close button.
new MutationObserver((records) => {
  for (const r of records)
    if (r.target instanceof HTMLDialogElement && r.target.open) { movedSinceOpen = false; setTimeout(() => focus(preferred()), 80); }
}).observe(document.body, { attributes: true, attributeFilter: ["open"], subtree: true });

// Called by Android's Back button. Returns true when the page handled it.
(window as any).__oxaBack = () => {
  const dialogs = [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")];
  const top = dialogs.at(-1);
  if (top) { top.close(); return true; }
  const home = document.querySelector<HTMLElement>('nav [data-page="Library"]');
  if (home && home.getAttribute("aria-current") !== "page") { home.click(); return true; }
  return false;
};

// Start with something focused so the remote works immediately.
window.addEventListener("load", () => setTimeout(() => {
  if (!document.activeElement || document.activeElement === document.body) focus(preferred());
}, 400));
