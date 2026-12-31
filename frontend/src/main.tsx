import { createRoot } from "react-dom/client";
import { App } from "./App";
import { AuthCallbackPage } from "./components/settings/AuthCallbackPage";
import { isAuthCallbackPath } from "./lib/fnosAuth";
import { primeFnosSdk } from "./lib/fnos";
import "./lib/autofill";
import { runtimeBase } from "./lib/runtime";
import "./styles.css";

// 飞牛路由授权回调页：直接渲染回调页，不进应用壳层（不登录、不建 WS）。
if (isAuthCallbackPath(window.location.pathname, runtimeBase())) {
  const rootEl = document.getElementById("root");
  if (rootEl) createRoot(rootEl).render(<AuthCallbackPage />);
} else {
  // 宿主握手趁早发起（飞牛宿主只在 iframe 挂载后 60 秒内应答）。
  primeFnosSdk();
  const rootEl = document.getElementById("root");
  if (rootEl) createRoot(rootEl).render(<App />);
}
