import "../polyfills.ts";
import "../styles.css";
import "../protect/protect.css";
import "./break.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BreakApp } from "./BreakApp.tsx";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BreakApp />
  </StrictMode>,
);
