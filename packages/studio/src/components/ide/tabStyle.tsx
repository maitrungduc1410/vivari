import { cn } from "@/lib/utils";

// VS Code-style tabs, shared by the editor, the bottom panel and the preview.
//
// The strip draws its baseline as an INSET shadow rather than a border-b, so the
// active tab (which has an opaque background matching the body below) paints over
// it and reads as one surface with the content. A real border-b would sit outside
// the children and could only be covered with a negative margin, which the strip's
// `overflow-x-auto` clips.
export const TAB_STRIP = "shadow-[inset_0_-1px_0_var(--tab-border)]";

// `activeBg` sets `--tab-bg` (e.g. "[--tab-bg:var(--surface-editor)]"): the
// active tab and its two curved "feet" (.vv-tab-active in index.css) both paint it.
export function tabClass(active: boolean, activeBg: string) {
  return cn(
    "relative flex shrink-0 cursor-pointer items-center rounded-t-md text-xs transition-colors",
    active
      ? cn(activeBg, "vv-tab-active z-10 bg-[var(--tab-bg)] text-foreground shadow-[inset_1px_0_0_var(--tab-border),inset_-1px_0_0_var(--tab-border),inset_0_1px_0_var(--tab-border)]")
      // Hover tints an inset rounded pill, not the whole tab: only the active tab
      // joins the body. `isolate` + `-z-10` keep the pill under the label.
      : "isolate text-muted-foreground before:absolute before:inset-1 before:-z-10 before:rounded-md before:transition-colors hover:text-foreground hover:before:bg-black/[0.05] dark:hover:before:bg-white/[0.06]",
  );
}

// The light divider between two tabs. Pass `show` false next to the active tab,
// so it never cuts into the tab that joins the body.
export function TabSeparator({ show }: { show: boolean }) {
  if (!show) return null;
  return <span aria-hidden className="pointer-events-none absolute left-0 top-1/2 h-4 w-px -translate-y-1/2 bg-border" />;
}

// The strips hide their scrollbar (see .vv-tabs-scroll), so a plain mouse wheel has
// to scroll them sideways, as VS Code's tab bar does. A trackpad's own horizontal
// delta is left to the browser.
export function onTabStripWheel(e: React.WheelEvent<HTMLElement>) {
  if (e.deltaY === 0 || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
  e.currentTarget.scrollLeft += e.deltaY;
}
