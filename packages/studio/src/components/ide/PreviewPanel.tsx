import { useEffect, useRef, useState } from "react";
import { useTheme } from "next-themes";
import Loader from "~icons/lucide/loader-circle";
import ArrowLeft from "~icons/lucide/arrow-left";
import ArrowRight from "~icons/lucide/arrow-right";
import RotateCw from "~icons/lucide/rotate-cw";
import SquareTerminal from "~icons/lucide/square-terminal";
import ExternalLink from "~icons/lucide/external-link";
import Plus from "~icons/lucide/plus";
import Globe from "~icons/lucide/globe";
import Lock from "~icons/lucide/lock";
import X from "~icons/lucide/x";
import { cn } from "@/lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import {
  ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { useIde } from "./useIde";
import { TAB_STRIP, TabSeparator, onTabStripWheel, tabClass } from "./tabStyle";
import { phaseLabel, type RunPhase } from "@/vv/run-phase";
import type { PreviewTab } from "@/vv/controller";

function ToolButton({
  label, onClick, disabled, children,
}: {
  label: string; onClick: () => void; disabled?: boolean; children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        onClick={onClick}
        disabled={disabled}
        aria-label={label}
        className="flex size-7 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

function tabTitle(t: PreviewTab) {
  // Prefer the running app's real document.title (reported by the preview shim);
  // fall back to the port while it boots, or "New Tab" for an empty tab.
  if (t.title) return t.title;
  return t.port != null ? `Preview (${t.port})` : "New Tab";
}

// A single preview iframe. It deliberately starts at `about:blank` and only
// navigates to the real `/preview/<port>/` URL once mounted (imperatively, in an
// effect). On a fresh page load the preview Service Worker may not yet control a
// brand-new iframe whose *first* navigation is a direct in-scope URL — that
// request escapes to the network and the studio's own SPA fallback serves its
// home page inside the frame. Navigating from an already-existing about:blank
// client (which is what the manual address-bar path does) is reliably
// intercepted by the SW, so we do the same for every tab.
function PreviewFrame({
  tab,
  active,
  src,
  colorScheme,
  setFrame,
  onLoad,
}: {
  tab: PreviewTab;
  active: boolean;
  src: string;
  colorScheme: "light" | "dark";
  setFrame: (id: string, el: HTMLIFrameElement | null) => void;
  onLoad: (id: string) => void;
}) {
  const ref = useRef<HTMLIFrameElement | null>(null);
  const lastSrc = useRef<string | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || lastSrc.current === src) return;
    lastSrc.current = src;
    el.src = src;
  }, [src]);

  return (
    <iframe
      ref={(el) => {
        ref.current = el;
        setFrame(tab.id, el);
      }}
      // Fires on every full document (re)load — re-run the DevTools attach
      // handshake so an open panel reconnects after a preview reload/navigation.
      onLoad={() => onLoad(tab.id)}
      title={tabTitle(tab)}
      className={cn(
        "absolute inset-0 h-full w-full border-0",
        active ? "block" : "hidden",
      )}
      // Make the preview render in the studio's theme. Without this the frame
      // INHERITS `color-scheme` from the studio <html> (next-themes sets it), so in
      // dark mode a template that declares `color-scheme: light dark` gets white UA
      // text — but the frame's backdrop stayed light, so text vanished on white.
      // Setting it on the element ties both the embedded document's used scheme AND
      // the iframe's own default backdrop to the chosen theme, so it's always legible.
      style={{ colorScheme }}
      sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
    />
  );
}

export function PreviewPanel() {
  const { c, snap } = useIde();
  const { resolvedTheme } = useTheme();
  const colorScheme: "light" | "dark" = resolvedTheme === "light" ? "light" : "dark";
  const tabs = snap.previewTabs;
  const active = tabs.find((t) => t.id === snap.activePreviewId) ?? null;

  return (
    <div className="flex h-full flex-col bg-sidebar">
      {/* tab strip */}
      <div className={cn("flex h-8 shrink-0 items-stretch bg-strip", TAB_STRIP)}>
        <div onWheel={onTabStripWheel} className="vv-tabs-scroll flex flex-1 items-stretch overflow-x-auto">
          {tabs.map((t, i) => {
            const isActive = t.id === snap.activePreviewId;
            const prevActive = i > 0 && tabs[i - 1].id === snap.activePreviewId;
            return (
              <ContextMenu key={t.id}>
                <ContextMenuTrigger className="contents">
                  <div
                    title={tabTitle(t)}
                    onClick={() => c.activatePreviewTab(t.id)}
                    className={cn(
                      "group gap-1.5 px-3",
                      tabClass(isActive, "[--tab-bg:var(--sidebar)]"),
                    )}
                  >
                    <TabSeparator show={i > 0 && !isActive && !prevActive} />
                    <Globe className="size-3.5 shrink-0 opacity-70" />
                    <span className="max-w-32 truncate">{tabTitle(t)}</span>
                    <button
                      title="Close"
                      className="flex size-4 items-center justify-center rounded hover:bg-accent"
                      onClick={(e) => { e.stopPropagation(); c.closePreviewTab(t.id); }}
                    >
                      <X className={cn("size-3", isActive ? "block" : "hidden group-hover:block")} />
                    </button>
                  </div>
                </ContextMenuTrigger>
                <ContextMenuContent className="w-48">
                  <ContextMenuItem onClick={() => c.closePreviewTab(t.id)}>Close</ContextMenuItem>
                  <ContextMenuItem disabled={tabs.length <= 1} onClick={() => c.closeOtherPreviewTabs(t.id)}>
                    Close Others
                  </ContextMenuItem>
                  <ContextMenuItem
                    disabled={tabs.findIndex((x) => x.id === t.id) >= tabs.length - 1}
                    onClick={() => c.closePreviewTabsToRight(t.id)}
                  >
                    Close to the Right
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem onClick={() => c.closeAllPreviewTabs()}>Close All</ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
            );
          })}
        </div>
        <Tooltip>
          <TooltipTrigger
            onClick={() => c.addPreviewTab()}
            aria-label="New browser tab"
            className="flex w-8 shrink-0 items-center justify-center border-l text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <Plus className="size-4" />
          </TooltipTrigger>
          <TooltipContent>New browser tab</TooltipContent>
        </Tooltip>
      </div>

      {/* address / nav toolbar (only with an active tab) */}
      {active && (
        <div className="flex h-9 shrink-0 items-center gap-0.5 border-b px-1.5">
          <ToolButton label="Back" onClick={() => c.previewBack(active.id)}>
            <ArrowLeft className="size-4" />
          </ToolButton>
          <ToolButton label="Forward" onClick={() => c.previewForward(active.id)}>
            <ArrowRight className="size-4" />
          </ToolButton>
          <ToolButton label="Reload" onClick={() => c.reloadPreviewTab(active.id)}>
            <RotateCw className="size-4" />
          </ToolButton>
          {/* Address bar — local-only: localhost / 127.0.0.1 / a bare path loads the
              in-VM dev server; external URLs are rejected (see navigatePreview). */}
          <div className="mx-1 flex flex-1 items-center gap-1.5 rounded bg-background px-2 py-1">
            <Lock className="size-3 shrink-0 text-muted-foreground" />
            <input
              value={active.url}
              onChange={(e) => c.setPreviewUrl(active.id, e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") c.navigatePreview(active.id, (e.target as HTMLInputElement).value);
              }}
              placeholder="localhost:3000"
              spellCheck={false}
              className="w-full bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
            />
          </div>
          <ToolButton
            label={snap.devtoolsOpen ? "Close devtools" : "Open devtools"}
            onClick={() => c.toggleDevtools()}
          >
            <SquareTerminal className={cn("size-4", snap.devtoolsOpen && "text-foreground")} />
          </ToolButton>
          <ToolButton label="Open in new tab" disabled={active.port == null} onClick={() => c.openPreviewExternal(active.id)}>
            <ExternalLink className="size-4" />
          </ToolButton>
        </div>
      )}

      {/* body — a vertical split: the preview iframes on top, the DevTools frontend
          below when open. All preview iframes stay mounted so each tab keeps its
          state + HMR socket; the DevTools iframe remounts (key) on re-attach. */}
      <ResizablePanelGroup orientation="vertical" className="min-h-0 flex-1">
        <ResizablePanel id="preview-body" className="relative overflow-hidden bg-panel">
          {tabs.map((t) => (
            <PreviewFrame
              key={t.id}
              tab={t}
              active={t.id === snap.activePreviewId}
              src={c.previewSrc(t)}
              colorScheme={colorScheme}
              setFrame={(id, el) => c.setPreviewFrame(id, el)}
              onLoad={(id) => c.onPreviewFrameLoad(id)}
            />
          ))}
          {active && active.port == null && (
            <div className="absolute inset-0 flex items-center justify-center bg-sidebar text-sm text-muted-foreground">
              Empty tab — type a local address like localhost:3000 and press Enter.
            </div>
          )}
          {tabs.length === 0 && (snap.runPhase ? <RunProgress phase={snap.runPhase} /> : (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-sidebar text-sm text-muted-foreground">
              <span>No preview open.</span>
              <button
                onClick={() => c.addPreviewTab()}
                className="flex items-center gap-1.5 rounded border px-2 py-1 text-xs hover:bg-accent hover:text-foreground"
              >
                <Plus className="size-3.5" /> New browser tab
              </button>
            </div>
          ))}
        </ResizablePanel>
        {snap.devtoolsOpen && (
          <>
            <ResizableHandle variant="hairline" />
            <ResizablePanel id="preview-devtools" defaultSize="45%" minSize="15%" className="bg-white dark:bg-[#292a2d]">
              <iframe
                key={snap.devtoolsNonce}
                ref={(el) => c.setDevtoolsFrame(el)}
                onLoad={() => c.onDevtoolsReady()}
                title="DevTools"
                src={c.devtoolsSrc()}
                className="h-full w-full border-0"
              />
            </ResizablePanel>
          </>
        )}
      </ResizablePanelGroup>
    </div>
  );
}

// What the panel says between "Create" and the first frame — up to half a minute
// on a cold install, during which it used to say "No preview open.", i.e. read
// as *nothing is happening*.
//
// Deliberately not a bare spinner. The phase says which of two very differently
// priced things is running (a snapshot restore or a real install), the counts
// let the user judge whether it is moving, and the elapsed clock lets them
// decide it is not. None of it is a forecast: nothing here knows a total, and a
// fake progress bar that stalls at 90% is worse than an honest counter.
function RunProgress({ phase }: { phase: RunPhase }) {
  const [elapsed, setElapsed] = useState(() => Math.floor((Date.now() - phase.startedAt) / 1000));
  useEffect(() => {
    const t = setInterval(() => setElapsed(Math.floor((Date.now() - phase.startedAt) / 1000)), 1000);
    return () => clearInterval(t);
  }, [phase.startedAt]);
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-sidebar px-6 text-center">
      <div className="flex items-center gap-2 text-sm font-medium">
        <Loader className="size-4 animate-spin text-primary" />
        {phaseLabel(phase.phase)}
      </div>
      <div className="text-xs text-muted-foreground">
        {phase.name}
        {phase.detail ? ` · ${phase.detail}` : ""}
        {elapsed >= 3 ? ` · ${elapsed}s` : ""}
      </div>
      <div className="max-w-xs text-xs text-muted-foreground">
        The preview appears as soon as the dev server binds a port. Watch the terminal for detail.
      </div>
    </div>
  );
}
