import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource-variable/inter";
import App from "./App";
import { applyAppearance, applyTheme, loadAppearance, loadTheme } from "./appearance";
import { ErrorBoundary } from "./ErrorBoundary";
import { applyPlatformClass } from "./platform";
import "./styles.css";
import "./glass.css";

applyPlatformClass();
applyAppearance(loadAppearance());
applyTheme(loadTheme());

// dragDropEnabled is off in tauri.conf.json so HTML5 drag-and-drop works on Windows;
// block default webview navigation when files are dropped onto the window.
for (const type of ["dragover", "drop"] as const)
  window.addEventListener(type, (e) => {
    if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
  });

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary scope="Vaaradhi">
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
