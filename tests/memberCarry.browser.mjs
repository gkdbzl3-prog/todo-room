// 실행 중인 로컬 Vite에 연결하되 Firebase 모듈과 모든 외부 요청은 차단/대체한다.
// node tests/memberCarry.browser.mjs (기본 포트 5194)
import assert from "node:assert/strict";
import { chromium } from "playwright";

const firebaseFixture = `
const data = new Map(Object.entries({
  historyDates: ["2026-08-03", "2026-10-16"].map(date => ({ id: date, date })),
  "daily/2026-10-19/users": [{ id: "11111111-1111-4111-8111-111111111111", nickname: "테스트 관찰자", todos: [
    { id: 10, text: "30일 넘은 내 일간", done: false, createdAt: 1 }
  ] }],
  "weekly/2026-10-19/users": [{ id: "11111111-1111-4111-8111-111111111111", nickname: "테스트 관찰자", todos: [
    { id: 11, text: "30일 넘은 내 주간", done: false, createdAt: 1 }
  ] }],
  "daily/2026-10-16/users": [{ id: "haru", nickname: "하루끝", updatedAt: { seconds: Date.parse("2026-10-16T03:00:00Z") / 1000 }, todos: [
    { id: 1, text: "일간 미완료", done: false, createdAt: 1 },
    { id: 2, text: "일간 완료", done: true },
    { id: 3, text: "오늘만 항목", oneOff: true }
  ] }],
  "weekly/2026-08-03/users": [{ id: "haru", nickname: "하루끝", updatedAt: { seconds: Date.parse("2026-08-03T03:00:00Z") / 1000 }, todos: [
    { id: 4, text: "오래된 주간 미완료", done: false, createdAt: 1 },
    { id: 5, text: "지난주 완료", done: true, completedAt: 1 }
  ] }, { id: "inactive", nickname: "장기미접속", updatedAt: { seconds: Date.parse("2026-08-03T03:00:00Z") / 1000 }, todos: [
    { id: 20, text: "장기미접속자의 미완료", done: false }
  ] }]
}));
const listeners = new Set();
const writes = [];
// main.jsx가 로그인(authReady)을 기다린 뒤에야 앱을 그린다. 이게 없으면 마운트가 안 된다.
export const auth = null;
export const authReady = Promise.resolve(null);
export const db = {};
export const collection = (_, path) => ({ path });
export const doc = (_, path, id) => ({ path, id });
export const query = (ref, ...filters) => ({ ...ref, filters });
export const where = (field, op, value) => ({ field, op, value });
export const orderBy = (field, direction) => ({ field, direction });
export const limit = value => ({ limit: value });
export const serverTimestamp = () => ({ seconds: Date.now() / 1000 });
export const arrayUnion = (...items) => items;
export const arrayRemove = (...items) => items;
const docSnap = (value, id) => ({ id, exists: () => !!value, data: () => value });
function snapshot(ref) {
  let rows = data.get(ref.path) || [];
  if (ref.id) return docSnap(rows.find(row => row.id === ref.id), ref.id);
  for (const filter of ref.filters || []) {
    if (filter.op === "==") rows = rows.filter(row => row[filter.field] === filter.value);
    if (filter.direction) rows = [...rows].sort((a,b) => String(a[filter.field]).localeCompare(String(b[filter.field])) * (filter.direction === "desc" ? -1 : 1));
    if (filter.limit) rows = rows.slice(0, filter.limit);
  }
  const docs = rows.map(row => docSnap(row, row.id));
  return { docs, empty: !docs.length, size: docs.length, forEach: fn => docs.forEach(fn) };
}
export const getDocs = async ref => snapshot(ref);
export const getDoc = async ref => snapshot(ref);
export function onSnapshot(ref, callback) {
  const listener = { ref, callback };
  listeners.add(listener);
  queueMicrotask(() => { if (listeners.has(listener)) callback(snapshot(ref)); });
  return () => listeners.delete(listener);
}
function emit(path) {
  for (const {ref, callback} of listeners) if (ref.path === path) callback(snapshot(ref));
}
export async function setDoc(ref, payload, options) {
  writes.push(ref);
  const rows = data.get(ref.path) || [];
  const old = rows.find(row => row.id === ref.id);
  data.set(ref.path, [...rows.filter(row => row.id !== ref.id), { ...(options?.merge ? old : {}), ...payload, id: ref.id }]);
  emit(ref.path);
}
export async function deleteDoc(ref) { writes.push(ref); }
export async function addDoc(ref, payload) { return setDoc({...ref, id: "added"}, payload); }
export async function runTransaction(_, fn) {
  const pending = [];
  const result = await fn({ get: async ref => snapshot(ref), set: (ref, payload, options) => { pending.push([ref, payload, options]); } });
  for (const [ref, payload, options] of pending) await setDoc(ref, payload, options);
  return result;
}
window.__fixture = { writes, replace(path, rows) { data.set(path, rows); emit(path); } };
`;

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ timezoneId: "Asia/Seoul" });
  await page.clock.install({ time: new Date("2026-10-19T12:00:00+09:00") });
  const errors = [];
  page.on("pageerror", error => { errors.push(error.message); console.error(error.stack); });
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.hostname !== "todo-room.test") return route.abort();
    // 개발 서버의 HMR 소켓은 테스트 대상이 아니다. 브라우저는 외부 DNS를 쓰지 않는다.
    if (url.pathname === "/@vite/client") {
      return route.fulfill({ contentType: "application/javascript", body: `
        export const createHotContext = () => ({ accept() {}, dispose() {}, prune() {}, on() {}, send() {}, invalidate() {} });
        export const injectQuery = url => url;
        export function updateStyle(id, css) { const el = document.createElement('style'); el.textContent = css; document.head.append(el); }
        export function removeStyle() {}
      ` });
    }
    if (url.pathname === "/src/firebase.js") {
      return route.fulfill({ contentType: "application/javascript", body: firebaseFixture });
    }
    const response = await route.fetch({ url: `http://127.0.0.1:5194${url.pathname}${url.search}` });
    return route.fulfill({ response });
  });
  await page.addInitScript(() => {
    localStorage.setItem("todoRoom_uid", "11111111-1111-4111-8111-111111111111");
    localStorage.setItem("todoRoom_nickname", "테스트 관찰자");
  });
  await page.goto("http://todo-room.test");
  const card = page.locator(".member-card").filter({ hasText: "하루끝" });
  await card.getByText("일간 미완료", { exact: true }).waitFor();
  await card.getByText("오래된 주간 미완료", { exact: true }).waitFor();
  assert.equal(await page.locator(".member-card").filter({ hasText: "장기미접속" }).count(), 0);
  assert.equal(await card.getByText("일간 완료", { exact: true }).count(), 0);
  assert.equal(await card.getByText("오늘만 항목", { exact: true }).count(), 0);
  assert.equal(await card.getByText("지난주 완료", { exact: true }).count(), 0);
  const selfCard = page.locator(".member-card.is-me");
  await selfCard.getByText("30일 넘은 내 일간", { exact: true }).waitFor();
  await selfCard.getByText("30일 넘은 내 주간", { exact: true }).waitFor();

  // 당사자가 접속해 현재 목록을 저장하면 과거 표시가 즉시 물러나야 한다.
  await page.evaluate(() => {
    window.__fixture.replace("daily/2026-10-19/users", [{ id: "haru", nickname: "하루끝", todos: [], updatedAt: { seconds: Date.now() / 1000 } }]);
    window.__fixture.replace("weekly/2026-10-19/users", [{ id: "haru", nickname: "하루끝", todos: [
      { id: 6, text: "이번 주 새 항목", done: true, completedAt: Date.now() },
      { id: 7, text: "다음 주에도 남길 일", done: false }
    ], updatedAt: { seconds: Date.now() / 1000 } }]);
  });
  await card.getByText("이번 주 새 항목", { exact: true }).waitFor();
  assert.equal(await card.getByText("일간 미완료", { exact: true }).count(), 0);
  assert.equal(await card.getByText("오래된 주간 미완료", { exact: true }).count(), 0);
  await page.clock.setSystemTime(new Date("2026-10-26T12:00:00+09:00"));
  await page.clock.runFor(10001);
  await page.waitForFunction(() => {
    const card = [...document.querySelectorAll(".member-card")].find(el => el.textContent.includes("하루끝"));
    return card?.textContent.includes("다음 주에도 남길 일") && !card.textContent.includes("이번 주 새 항목");
  });
  assert.equal(await card.getByText("일간 미완료", { exact: true }).count(), 0);
  assert.equal(await page.evaluate(() => window.__fixture.writes.some(ref => ref.id === "haru")), false);
  assert.equal(await page.evaluate(() => window.__fixture.writes.some(ref => ref.id === "inactive")), false);
  // 다시 접속하면 기존 미완료 주간 투두를 가진 채 카드가 돌아온다.
  await page.evaluate(() => window.__fixture.replace("daily/2026-10-26/users", [{
    id: "inactive", nickname: "장기미접속", todos: [], updatedAt: { seconds: Date.now() / 1000 }
  }]));
  await page.locator(".member-card").filter({ hasText: "장기미접속" }).getByText("장기미접속자의 미완료", { exact: true }).waitFor();
  await page.clock.setSystemTime(new Date("2026-10-27T12:00:00+09:00"));
  await page.clock.runFor(10001);
  await page.waitForFunction(() => window.__fixture.writes.some(ref => ref.path === "daily/2026-10-27/users"));
  await page.locator(".member-card").filter({ hasText: "장기미접속" }).getByText("장기미접속자의 미완료", { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log("PASS: 미접속 이월, 30일 미접속 숨김/재접속 복귀, 오래된 미완료 유지, 최신 빈 목록 우선, 다음 주 완료 정리");
} finally {
  await browser.close();
}
