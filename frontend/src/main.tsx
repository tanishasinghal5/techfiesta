import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "@fontsource-variable/anek-latin/wdth.css";

import App from "./App";
import "./index.css";

// A lazy page chunk can fail to load right after the dev server re-bundles dependencies or after a
// new deploy; reload once instead of leaving an empty page.
window.addEventListener("vite:preloadError", () => {
  if (sessionStorage.getItem("mt.reloaded") === "1") return;
  sessionStorage.setItem("mt.reloaded", "1");
  window.location.reload();
});
window.setTimeout(() => sessionStorage.removeItem("mt.reloaded"), 10_000);

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element");

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
