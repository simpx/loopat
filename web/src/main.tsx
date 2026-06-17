import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { App } from "./App"
import { ErrorBoundary } from "./ErrorBoundary"
import "./i18n"
import "./index.css"

// Disable pinch-zoom on mobile (iOS Safari ignores meta viewport + touch-action)
document.addEventListener("gesturestart", (e) => e.preventDefault())

createRoot(document.getElementById("root")!, {
  // assistant-ui resolves message parts by index via tapClientLookup. While a
  // turn streams, our post-processing (aggregateToolResults + mergeAssistantStreaks)
  // briefly shrinks a message's part count, so a torn render can request a part
  // index past the live resource list and tapClientLookup throws
  // "Index N out of bounds". The GroupedParts ErrorBoundary catches it and the
  // next render recovers, but React 19 still echoes every caught error to the
  // console in dev. Swallow this one known transient; log everything else.
  onCaughtError(error, errorInfo) {
    if (error instanceof Error && error.message.includes("tapClientLookup")) return
    console.error(error, errorInfo)
  },
}).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>
)
