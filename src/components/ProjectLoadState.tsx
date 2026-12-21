// #334: what a screen shows while a project cannot be shown as it really is.
// Wording is the owner's (2026-12-21); styling is DESIGN.md's inline warning panel.

function LoadFailedPanel({ onRetry }: { onRetry: () => void }) {
  return (
    <div
      data-testid="project-load-failed"
      role="alert"
      className="bg-white/5 border border-white/10 border-l-2 border-l-[#FF8A65] rounded-md p-3 flex items-center justify-between gap-4"
    >
      <p className="text-sm text-[#e5e5e5]">Couldn't open this project. Your saved work hasn't been changed.</p>
      <button type="button" onClick={onRetry} className="text-sm text-[#FF8A65] font-medium hover:underline whitespace-nowrap">
        Try again
      </button>
    </div>
  );
}

/**
 * Nothing to show yet: a spinner while loading, the notice if the load failed. It covers the
 * screen down to the bottom tab bar, so the screen underneath stays mounted and Home stays usable.
 */
export function ProjectLoadScreen({ failed, onRetry }: { failed: boolean; onRetry: () => void }) {
  return (
    <div data-testid="project-load-screen" className="fixed inset-x-0 top-0 bottom-12 z-30 bg-[#0a0a0a] flex items-center justify-center px-6">
      {failed ? (
        <LoadFailedPanel onRetry={onRetry} />
      ) : (
        <span data-testid="project-loading" className="inline-block w-8 h-8 border-2 border-[#FF8A65] border-t-transparent rounded-full animate-spin" />
      )}
    </div>
  );
}

/**
 * The project from memory is on screen and the refresh failed: say so without blanking it.
 * Sits in its own row under the title bar, so it covers no control.
 */
export function ProjectLoadNotice({ failed, onRetry }: { failed: boolean; onRetry: () => void }) {
  if (!failed) return null;
  return (
    <div className="flex-shrink-0 flex justify-center px-4 py-2">
      <LoadFailedPanel onRetry={onRetry} />
    </div>
  );
}
