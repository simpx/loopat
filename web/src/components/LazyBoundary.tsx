import React, { Suspense } from "react"
import i18n from "../i18n"

interface State {
  error: Error | null
}

/**
 * Error boundary for lazily-loaded panels (Terminal / Editor in LoopPage).
 *
 * Dynamic-import chunk loads can fail transiently — most notably when Vite's
 * dev server discovers a new dependency and triggers a deps re-optimization
 * that aborts the in-flight import ("Failed to fetch dynamically imported
 * module: .../Terminal.tsx"), but also on flaky networks or after a deploy
 * swaps the chunk hashes. The top-level ErrorBoundary would catch these, but
 * it presents a scary red full-panel "UI crashed" screen with no cheap
 * recovery. This boundary instead shows a compact, retryable fallback scoped
 * to the lazy panel, so a single failed chunk fetch never takes down the page.
 *
 * Retry works by remounting the children via a `key` bump, which re-triggers
 * the `lazy()` import. (React.lazy caches the rejected promise, so a deps
 * re-optimization that has already settled resolves on the next attempt.)
 */
export class LazyBoundary extends React.Component<
  { children: React.ReactNode; fallback?: React.ReactNode },
  State & { attempt: number }
> {
  state = { error: null as Error | null, attempt: 0 }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error("[LazyBoundary]", error, info.componentStack)
  }

  retry = (): void => {
    this.setState((s) => ({ error: null, attempt: s.attempt + 1 }))
  }

  render(): React.ReactNode {
    const { error, attempt } = this.state
    if (error) {
      return (
        <div className="flex-1 min-h-0 flex flex-col items-center justify-center gap-3 p-6 text-center text-sm text-gray-400">
          <div>{i18n.t("lazyBoundary.failedToLoad")}</div>
          <button
            type="button"
            className="rounded border border-gray-600 bg-transparent px-3 py-1 text-xs font-medium text-gray-300 hover:bg-white/5"
            onClick={this.retry}
          >
            {i18n.t("lazyBoundary.retry")}
          </button>
        </div>
      )
    }
    return (
      <Suspense
        key={attempt}
        fallback={
          this.props.fallback ?? (
            <div className="flex-1 flex items-center justify-center text-gray-400 text-sm">
              Loading...
            </div>
          )
        }
      >
        {this.props.children}
      </Suspense>
    )
  }
}
