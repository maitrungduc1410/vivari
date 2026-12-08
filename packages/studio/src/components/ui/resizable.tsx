"use client"

import * as ResizablePrimitive from "react-resizable-panels"

import { cn } from "@/lib/utils"

function ResizablePanelGroup({
  className,
  ...props
}: ResizablePrimitive.GroupProps) {
  return (
    <ResizablePrimitive.Group
      data-slot="resizable-panel-group"
      className={cn(
        "flex h-full w-full aria-[orientation=vertical]:flex-col",
        className
      )}
      {...props}
    />
  )
}

function ResizablePanel({ ...props }: ResizablePrimitive.PanelProps) {
  return <ResizablePrimitive.Panel data-slot="resizable-panel" {...props} />
}

function ResizableHandle({
  withHandle = true,
  variant = "gap",
  className,
  ...props
}: ResizablePrimitive.SeparatorProps & {
  withHandle?: boolean
  // "gap": the 4px space between two rounded workbench panes (AppShell).
  // "hairline": a 1px divider INSIDE one pane (terminal list, preview DevTools),
  // where a 4px transparent gap would just show the pane's own background.
  variant?: "gap" | "hairline"
}) {
  return (
    <ResizablePrimitive.Separator
      data-slot="resizable-handle"
      className={cn(
        // VS Code-style sash. The separator IS the gap between two rounded panes
        // (4px), transparent at rest so the shell background shows through; the
        // VS Code-blue hover/drag highlight lives in index.css, keyed off the
        // library's data-separator=inactive|hover|active state.
        // A vertical separator splits panels left/right, so it drags horizontally
        // (col-resize); a horizontal one drags vertically (row-resize).
        // The `after:` grab strip is 1px wider than the gap on each side, so it also
        // covers the neighbouring panes' border pixel: grabbing at +1px from either
        // side still lands on the handle. It stops at the border on purpose, so it
        // never takes pointer events from a pane's own content (scrollbars included).
        // `z-10` is what makes that overhang grabbable: at `z-index: auto` the next
        // pane paints over it and eats the pointer. Must stay under the ScrollArea
        // scrollbar's z-30 and the z-40/z-50 overlays.
        "group/handle relative z-10 flex w-1 shrink-0 cursor-col-resize items-center justify-center bg-transparent ring-offset-background aria-[orientation=horizontal]:cursor-row-resize after:absolute after:inset-y-0 after:left-1/2 after:w-1.5 after:-translate-x-1/2 focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-hidden aria-[orientation=horizontal]:h-1 aria-[orientation=horizontal]:w-full aria-[orientation=horizontal]:after:inset-x-0 aria-[orientation=horizontal]:after:left-0 aria-[orientation=horizontal]:after:top-1/2 aria-[orientation=horizontal]:after:h-1.5 aria-[orientation=horizontal]:after:w-full aria-[orientation=horizontal]:after:translate-x-0 aria-[orientation=horizontal]:after:-translate-y-1/2",
        variant === "hairline" &&
          "w-px bg-border aria-[orientation=horizontal]:h-px",
        className
      )}
      {...props}
    >
      {withHandle && variant === "gap" && (
        // The "..." grip VS Code draws on a sash: three dots along the handle's long
        // axis, stacked for a left/right split and in a row for a top/bottom one.
        <div
          data-slot="resizable-grip"
          aria-hidden
          className="pointer-events-none flex shrink-0 flex-col items-center gap-0.5 group-aria-[orientation=horizontal]/handle:flex-row"
        >
          <span className="size-0.5 rounded-full bg-current" />
          <span className="size-0.5 rounded-full bg-current" />
          <span className="size-0.5 rounded-full bg-current" />
        </div>
      )}
    </ResizablePrimitive.Separator>
  )
}

export { ResizableHandle, ResizablePanel, ResizablePanelGroup }