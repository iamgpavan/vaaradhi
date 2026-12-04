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

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary scope="Vaaradhi">
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
