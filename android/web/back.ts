// Android's Back button (TV remote, phone gesture or button): close the long-press menu or the open
// dialog first, then return to the library, and only then leave the app (the activity does that
// when this returns false).
(window as any).__oxaBack = () => {
  const menu = document.getElementById("context-menu");
  const preview = document.getElementById("preview");
  if ((menu && !menu.hidden) || (preview && !preview.hidden)) {
    // The interface's own Escape handling closes both and puts focus back on the card.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    return true;
  }
  const dialogs = document.querySelectorAll<HTMLDialogElement>("dialog[open]");
  const top = dialogs[dialogs.length - 1];
  if (top) { top.close(); return true; }
  const home = document.querySelector<HTMLElement>('nav [data-page="Library"]');
  if (home && home.getAttribute("aria-current") !== "page") { home.click(); return true; }
  return false;
};
