import type { PluginContentScriptContext } from "@get-bb/plugin-sdk/app";
import { releasePluginId } from "./model.ts";

export function mountOtherSection({ signal }: PluginContentScriptContext) {
  const selector = `[href="/settings/plugins/${releasePluginId}"]`;
  let section: HTMLElement | undefined;
  let original: HTMLElement | undefined;
  let frame = 0;
  function clear() {
    original?.removeAttribute("data-bie-native-link");
    section?.remove();
    original = undefined;
    section = undefined;
  }
  function refresh() {
    frame = 0;
    const row = document.querySelector<HTMLElement>(`${selector}:not([data-bie-link])`);
    const list = row?.parentElement?.parentElement;
    if (!row || !list) { clear(); return; }
    if (row === original && section?.parentElement === list) {
      const link = section.querySelector("a")!;
      link.className = row.className;
      const active = row.getAttribute("aria-current");
      if (active) link.setAttribute("aria-current", active);
      else link.removeAttribute("aria-current");
      return;
    }
    clear();
    original = row;
    section = document.createElement("section");
    section.className = "bie-other";
    section.setAttribute("aria-label", "Other");
    const heading = document.createElement("div");
    heading.className = "bie-other-heading";
    heading.textContent = "Other";
    const link = row.cloneNode(true) as HTMLAnchorElement;
    link.removeAttribute("id");
    link.setAttribute("data-bie-link", "");
    link.addEventListener("click", (event) => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      row.click();
    });
    section.append(heading, link);
    list.append(section);
    row.setAttribute("data-bie-native-link", "");
  }
  const observer = new MutationObserver(() => { if (!frame) frame = requestAnimationFrame(refresh); });
  observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-current", "href"] });
  refresh();
  const dispose = () => { observer.disconnect(); cancelAnimationFrame(frame); clear(); };
  signal.addEventListener("abort", dispose, { once: true });
  return dispose;
}
