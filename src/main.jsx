import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App.jsx";
import { authReady } from "./firebase";

// 로그인(익명 인증)이 끝난 뒤에 앱을 그린다. 처음 여는 기기만 잠깐 기다리고, 이미 로그인한
// 기기는 저장된 로그인으로 바로 넘어간다. 실패·시간 초과여도 앱은 그린다(firebase.js 참고).
authReady.finally(() => {
  ReactDOM.createRoot(document.getElementById("root")).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
});
