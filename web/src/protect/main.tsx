import "../polyfills.ts";
import "../design/tokens.css";
import "../design/shared.css";
import "./protect.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ProtectApp } from "./ProtectApp.tsx";
import { ProtectSession } from "./session.ts";

// One session for the page's lifetime (StrictMode renders twice; the session must not be recreated).
const session = new ProtectSession();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ProtectApp session={session} />
  </StrictMode>,
);
