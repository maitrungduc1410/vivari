// Which of a project's listening ports gets the preview.
//
// Plain JS with no imports, so the kernel worker (browser-only) and an offline spike
// run the same code. The worker keeps the timers and the posting; the decision is
// here.
//
// A dev server binds more than one port, and the first one to listen is not always
// the app: Nuxt 4.7's CLI listens on an ephemeral port and closes it again (a
// free-port probe) before binding :3000, and its Nitro worker later serves SSR alone
// on that same number. The preview used to take whichever port listened first and
// showed a page that rendered and never hydrated. When the template declares the
// port its app is on, that is the one to wait for.
//
// `project` is { serving, pending, multiPreview, declaredPort }.
// Returns:
//   "primary"  - open the project's preview on this port now
//   "wait"     - not the declared port: hold off, and fall back later if it never binds
//   "extra"    - a multi-preview template's additional server: its own tab
//   "internal" - another port of a server that already has its preview
export function previewRoleFor(project, port) {
  const first = !project.serving && !project.pending;
  if (first && !project.multiPreview && project.declaredPort && port !== project.declaredPort) return "wait";
  if (first) return "primary";
  if (project.multiPreview) return "extra";
  return "internal";
}
