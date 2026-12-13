import { initializeApp } from "firebase/app";
import { getAuth, onAuthStateChanged, signInAnonymously } from "firebase/auth";
import {
  initializeFirestore,
  getFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  collection,
  doc,
  getDoc,
  setDoc,
  deleteDoc,
  onSnapshot,
  query,
  orderBy,
  addDoc,
  getDocs,
  where,
  serverTimestamp,
  limit,
  arrayUnion,
  arrayRemove,
  runTransaction,
} from "firebase/firestore";

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
  measurementId: import.meta.env.VITE_FIREBASE_MEASUREMENT_ID,
};

const app = initializeApp(firebaseConfig);

// 로그인(화면 없음): Firebase 익명 인증. 기기마다 한 번 로그인하고 이후엔 IndexedDB에 남은
// 로그인을 그대로 쓴다. Firestore 규칙이 "로그인한 요청만"을 요구해도 앱이 계속 쓸 수 있게
// 하는 바탕이다. 실패해도(콘솔에서 익명 로그인을 아직 안 켰거나 오프라인) 앱은 예전처럼 뜬다 —
// 규칙을 좁히기 전까지는 로그인 없이도 읽고 쓸 수 있다.
const AUTH_WAIT_MS = 6000;
let auth = null;
try {
  auth = getAuth(app);
} catch (err) {
  console.warn("Firebase 인증을 쓸 수 없다 — 로그인 없이 계속한다", err?.code || err);
}

const authReady = new Promise((resolve) => {
  if (!auth) {
    resolve(null);
    return;
  }
  let settled = false;
  let unsubscribe = () => {};
  const finish = (user) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    unsubscribe();
    resolve(user || null);
  };
  const timer = setTimeout(() => {
    console.warn("익명 로그인 대기 시간 초과 — 로그인 없이 계속한다");
    finish(null);
  }, AUTH_WAIT_MS);
  try {
    unsubscribe = onAuthStateChanged(
      auth,
      (user) => {
        if (user) {
          finish(user);
          return;
        }
        signInAnonymously(auth).catch((error) => {
          console.warn("익명 로그인 실패 — 로그인 없이 계속한다", error?.code || error);
          finish(null);
        });
      },
      () => finish(null)
    );
  } catch (err) {
    console.warn("익명 로그인을 시작하지 못했다 — 로그인 없이 계속한다", err?.code || err);
    finish(null);
  }
});

// 로컬 영속 캐시(IndexedDB) 활성화.
// 재방문 시 onSnapshot이 캐시에서 즉시 발화 → 스켈레톤 대기시간 최소화하고
// 이후 서버 값으로 갱신된다. 여러 탭이 캐시를 공유하도록 multi-tab 매니저 사용.
// IndexedDB를 못 쓰는 환경(사생활 보호 모드 등)에선 기본 캐시로 폴백.
let db;
try {
  db = initializeFirestore(app, {
    localCache: persistentLocalCache({
      tabManager: persistentMultipleTabManager(),
    }),
  });
} catch (err) {
  console.warn("Firestore 영속 캐시 비활성화 — 기본 캐시로 폴백", err);
  db = getFirestore(app);
}

export {
  auth,
  authReady,
  db,
  collection,
  doc,
  getDoc,
  setDoc,
  deleteDoc,
  onSnapshot,
  query,
  orderBy,
  addDoc,
  getDocs,
  where,
  serverTimestamp,
  limit,
  arrayUnion,
  arrayRemove,
  runTransaction,
};
