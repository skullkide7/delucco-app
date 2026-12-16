import React from "react";
import ReactDOM from "react-dom/client";
import PortalDelucco from "./PortalDelucco.jsx";
import { LanguageProvider } from "./i18n.jsx";
import "./index.css";

ReactDOM.createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <LanguageProvider>
      <PortalDelucco />
    </LanguageProvider>
  </React.StrictMode>
);
