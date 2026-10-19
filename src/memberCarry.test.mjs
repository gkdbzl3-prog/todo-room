import assert from "node:assert/strict";
import { test } from "node:test";
import * as carry from "./memberCarry.js";
import { mergeDisplayMembers } from "./displayMembers.js";

const open = { id: 1, text: "남은 일", done: false };
const done = { id: 2, text: "끝낸 일", done: true, completedAt: 1 };
const record = (todos, extra = {}) => ({ id: "haru", nickname: "하루끝", todos, ...extra });
const weekStart = new Date("2026-10-19T02:00:00").getTime();
const project = (current, history, kind = "daily") =>
  carry.projectMemberCarry(current, history, kind, weekStart);

test("오프라인 멤버의 지난 일간 미완료만 오늘로 표시한다", () => {
  const source = record([open, done, { id: 3, oneOff: true }]);
  const result = project([], [{ key: "2026-10-16", records: [source] }]);
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].todos, [{ ...open, completedAt: null }]);
  assert.equal(result[0].fromHistory, true);
  assert.deepEqual(source.todos, [open, done, { id: 3, oneOff: true }]);
});

test("여러 주 접속하지 않아도 미완료는 남고 지난주 done은 제외한다", () => {
  const result = project([], [{ key: "2026-08-03", records: [record([open, done])] }], "weekly");
  assert.deepEqual(result[0].todos, [open]);
  const [member] = mergeDisplayMembers([], result);
  assert.equal(member.fromHistory, true, "과거 표시용 멤버를 ghost 삭제 대상으로 넣지 않는다");
});

test("오늘/이번 주의 빈 목록과 완료 상태가 과거보다 우선한다", () => {
  for (const kind of ["daily", "weekly"]) {
    const history = [{ key: "2026-10-12", records: [record([open])] }];
    assert.deepEqual(project([record([])], history, kind)[0].todos, []);
    assert.deepEqual(project([record([{ ...open, done: true }])], history, kind)[0].todos, [{ ...open, done: true }]);
  }
});

test("가장 최근 과거 기록이 비었거나 완료됐으면 더 옛날 미완료를 되살리지 않는다", () => {
  for (const kind of ["daily", "weekly"]) {
    for (const latestTodos of [[], [done]]) {
      assert.deepEqual(project([], [
        { key: "2026-09-01", records: [record([open])] },
        { key: "2026-10-12", records: [record(latestTodos)] },
      ], kind), []);
    }
  }
});

test("닉네임의 기기 uid가 바뀌어도 현재 기록을 과거 기록과 중복 표시하지 않는다", () => {
  const result = project([record([], { id: "new-haru" })], [
    { key: "2026-10-12", records: [record([open])] },
  ]);
  assert.equal(result.length, 1);
  assert.equal(result[0].id, "new-haru");
  assert.deepEqual(result[0].todos, []);
});

test("같은 기간의 중복 uid는 최신 삭제를 오래된 많은 항목보다 우선한다", () => {
  assert.deepEqual(project([], [{ key: "2026-10-12", records: [
    record([open], { updatedAt: { seconds: 10 } }),
    record([], { id: "other-device", updatedAt: { seconds: 20 } }),
  ] }]), []);
});

test("최근 접속한 날의 빈 일간 목록도 활동 근거를 보존한다", () => {
  const now = Date.now();
  const daily = project([], [{ key: "2026-10-18", records: [record([], { updatedAt: now - 86400000 })] }]);
  assert.equal(daily.length, 1);
  assert.deepEqual(daily[0].todos, []);
  const [member] = mergeDisplayMembers(daily, [record([open], { updatedAt: 1 })]);
  assert.equal(member.updatedAt, now - 86400000);
  assert.deepEqual(member.weeklyTodos, [open]);
});
