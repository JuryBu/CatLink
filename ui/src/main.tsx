import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/theme.css";

declare global {
  interface Window {
    __CATLINK_VIEW__?: string;
  }
}

function isRemoteToolbarView(): boolean {
  if (typeof window === "undefined") return false;
  if (window.__CATLINK_VIEW__ === "remote-toolbar") return true;
  try {
    return new URLSearchParams(window.location.search).get("view") === "remote-toolbar";
  } catch {
    return false;
  }
}

async function mountApp(): Promise<void> {
  const rootEl = document.getElementById("root")!;
  if (isRemoteToolbarView()) {
    document.documentElement.dataset.transparentOverlay = "true";
    const { RemoteToolbarOverlay } = await import("./components/RemoteToolbarOverlay");
    createRoot(rootEl).render(
      <StrictMode>
        <RemoteToolbarOverlay />
      </StrictMode>
    );
    return;
  }

  const { App } = await import("./App");
  createRoot(rootEl).render(
    <StrictMode>
      <App />
    </StrictMode>
  );
}

void mountApp();
