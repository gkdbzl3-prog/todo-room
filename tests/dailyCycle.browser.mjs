// 오늘 TO-DO의 3단계 순환(진행 전 → 진행중 → 완료)이 연속 클릭에서도 한 칸씩 움직이고,
// 백그라운드에 떠 있던 다른 기기가 낡은 목록을 저장해도 방금 누른 완료가 안 풀리는지 본다.
//
// 2026-12-19: PC에서 두 번 눌러 완료시키면 곧장 빈 동그라미로 돌아가던 사고의 회귀 테스트.
// 폰 미니앱이 자기 낡은 목록을 저장하면 같은 id를 "쓰는 쪽이 이긴다"로 합쳐서 완료가 덮였다.
//
// node tests/dailyCycle.browser.mjs (기본 포트 5194)
import assert from "node:assert/strict";
import { chromium } from "playwright";

const UID = "11111111-1111-4111-8111-111111111111";
const PHONE_UID = "22222222-2222-4222-8222-222222222222";
const NICKNAME = "재현 테스터";
const DAILY = "daily/2026-12-19/users";

const firebaseFixture = `
// 다른 기기의 쓰기도 앱과 같은 병합 규칙을 지나야 의미가 있다.
import { mergeDuplicateList, duplicateItemKey } from "./duplicateSync.js";

const data = new Map(Object.entries({
  historyDates: [],
  // 두 기기 모두 자기 문서를 들고 있는 상태(폰·PC). 내 문서가 없으면 앱이 닉네임
  // 재연결로 상대 문서를 떠안아 1기기 상황이 돼버린다.
  "${DAILY}": [
    { id: "${UID}", nickname: "${NICKNAME}", todos: [], updatedAt: { seconds: Date.now() / 1000 } },
    { id: "${PHONE_UID}", nickname: "${NICKNAME}", todos: [], updatedAt: { seconds: Date.now() / 1000 } }
  ],
  "weekly/2026-12-14/users": [],
  "monthly/2026-12/users": [],
  routines: []
}));
const listeners = new Set();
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
function put(path, id, row) {
  const rows = data.get(path) || [];
  data.set(path, [...rows.filter(r => r.id !== id), { ...row, id }]);
  emit(path);
}
export async function setDoc(ref, payload, options) {
  const old = (data.get(ref.path) || []).find(row => row.id === ref.id);
  put(ref.path, ref.id, { ...(options?.merge ? old : {}), ...payload });
}
export async function deleteDoc() {}
export async function addDoc(ref, payload) { return setDoc({...ref, id: "added"}, payload); }
export async function runTransaction(_, fn) {
  const pending = [];
  const result = await fn({ get: async ref => snapshot(ref), set: (ref, payload, options) => { pending.push([ref, payload, options]); } });
  for (const [ref, payload, options] of pending) await setDoc(ref, payload, options);
  return result;
}
const stateOf = t => t.id + ":" + (t.done ? "done" : t.started ? "doing" : "ready");
window.__fixture = {
  todosOf: (id) => (((data.get("${DAILY}") || []).find(r => r.id === id) || {}).todos || []).map(stateOf),
  // 다른 기기가 자기 목록을 저장할 때 앱이 실제로 하는 일: 자기 문서를 쓰고, 같은 닉네임의
  // 사본(= 내 문서)에도 같은 목록을 mergeDuplicateList로 병합해 넣는다.
  otherDeviceSaves(todos) {
    const known = new Set(todos.map(duplicateItemKey));
    put("${DAILY}", "${PHONE_UID}", { nickname: "${NICKNAME}", todos, updatedAt: { seconds: Date.now() / 1000 } });
    const mineNow = ((data.get("${DAILY}") || []).find(r => r.id === "${UID}") || {}).todos || [];
    put("${DAILY}", "${UID}", {
      nickname: "${NICKNAME}",
      todos: mergeDuplicateList(todos, mineNow, known),
      updatedAt: { seconds: Date.now() / 1000 },
    });
  },
};
`;

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ timezoneId: "Asia/Seoul" });
  await page.clock.install({ time: new Date("2026-12-19T12:00:00+09:00") });
  const errors = [];
  page.on("pageerror", (error) => { errors.push(error.message); console.error(error.stack); });
  await page.route("**/*", async (route) => {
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
  await page.addInitScript(([uid, nickname]) => {
    localStorage.setItem("todoRoom_uid", uid);
    localStorage.setItem("todoRoom_nickname", nickname);
  }, [UID, NICKNAME]);
  await page.goto("http://todo-room.test");

  const row = page.locator(".todo-item").filter({ hasText: "순환 재현" });
  const cycleBtn = row.locator(".todo-cycle-btn");
  const statusOf = () => row.locator(".todo-status-label").innerText();
  const input = page.getByPlaceholder("오늘 할일 입력", { exact: false });
  const serverStates = () => page.evaluate((uid) => window.__fixture.todosOf(uid), UID);

  await input.fill("순환 재현");
  await input.press("Enter");
  await row.waitFor();
  assert.equal(await statusOf(), "진행 전", "추가 직후");

  // 1) 사람이 누르는 속도로 두 번 — 한 번에 한 칸씩만 움직여야 한다.
  await cycleBtn.click();
  await page.waitForTimeout(150);
  assert.equal(await statusOf(), "진행중", "1번째 클릭 후");

  await cycleBtn.click();
  await page.waitForTimeout(150);
  assert.equal(await statusOf(), "완료", "2번째 클릭 후");

  // 내 쓰기가 서버까지 갔다 = 로컬 보호막(pendingDailyTodosRef)이 풀렸다. 여기서부터가 사고 구간.
  await page.waitForFunction(
    (uid) => window.__fixture.todosOf(uid).some((s) => s.endsWith(":done")),
    UID
  );

  // 2) 백그라운드의 폰이 자기 낡은 목록(그 항목은 아직 진행 전)을 저장한다.
  await page.evaluate((uid) => {
    const id = Number(window.__fixture.todosOf(uid)[0].split(":")[0]);
    window.__fixture.otherDeviceSaves([
      { id, text: "순환 재현", done: false, started: false, createdAt: 1 },
    ]);
  }, UID);
  await page.waitForTimeout(400);

  assert.equal(await statusOf(), "완료", "다른 기기의 낡은 쓰기 뒤에도 완료가 유지되어야 한다");
  assert.deepEqual(
    (await serverStates()).map((s) => s.split(":")[1]),
    ["done"],
    "서버에 남은 상태도 완료여야 한다"
  );

  // 3) 그 기기가 정말로 더 나중에 되돌리기를 눌렀다면 따라가야 한다(고침이 과하지 않은지).
  await page.evaluate((uid) => {
    const id = Number(window.__fixture.todosOf(uid)[0].split(":")[0]);
    window.__fixture.otherDeviceSaves([
      { id, text: "순환 재현", done: false, started: false, createdAt: 1, stateAt: Date.now() + 1000 },
    ]);
  }, UID);
  await page.waitForTimeout(400);
  assert.equal(await statusOf(), "진행 전", "다른 기기가 더 나중에 누른 되돌리기는 따라간다");

  assert.deepEqual(errors, []);
  console.log("PASS: 3단계 순환 한 칸씩, 낡은 교차 쓰기에 완료 유지, 진짜 되돌리기는 따라감");
} finally {
  await browser.close();
}
