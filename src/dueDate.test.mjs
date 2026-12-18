import test from "node:test";
import assert from "node:assert/strict";
import {
  dueDayDiff,
  dueDayInMonth,
  dueState,
  dueTagText,
  parseDueDay,
} from "./dueDate.js";

test("[25]로 시작하면 날짜와 할 일을 갈라낸다", () => {
  assert.deepEqual(parseDueDay("[25] 카드값 정리"), { text: "카드값 정리", dueDay: 25 });
  assert.deepEqual(parseDueDay("[5]월세"), { text: "월세", dueDay: 5 });
  assert.deepEqual(parseDueDay("  [ 7 ]  병원  "), { text: "병원", dueDay: 7 });
});

test("숫자가 아닌 대괄호는 건드리지 않는다", () => {
  // 오늘의 TO-DO의 루틴 조각 문법과 같은 모양 — 월간에서도 글자 그대로 남아야 한다.
  assert.deepEqual(parseDueDay("[집안일] 설거지"), { text: "[집안일] 설거지", dueDay: null });
  assert.deepEqual(parseDueDay("[외국어] 일본어"), { text: "[외국어] 일본어", dueDay: null });
});

test("날짜가 아닌 숫자, 할 일이 빈 입력은 날짜로 안 본다", () => {
  assert.deepEqual(parseDueDay("[0] 어쩌고"), { text: "[0] 어쩌고", dueDay: null });
  assert.deepEqual(parseDueDay("[32] 어쩌고"), { text: "[32] 어쩌고", dueDay: null });
  assert.deepEqual(parseDueDay("[25]"), { text: "[25]", dueDay: null });
  assert.deepEqual(parseDueDay("카드값 [25]"), { text: "카드값 [25]", dueDay: null });
  assert.deepEqual(parseDueDay(""), { text: "", dueDay: null });
  assert.deepEqual(parseDueDay(undefined), { text: "", dueDay: null });
});

test("없는 날짜는 그 달 말일로 당겨 본다", () => {
  // 2026-02는 28일까지 — [31]이 영영 안 오는 기한이 되면 안 된다.
  assert.equal(dueDayInMonth(31, new Date(2026, 1, 10)), 28);
  assert.equal(dueDayInMonth(31, new Date(2024, 1, 10)), 29); // 윤년
  assert.equal(dueDayInMonth(31, new Date(2026, 3, 10)), 30); // 30일 달
  assert.equal(dueDayInMonth(25, new Date(2026, 11, 19)), 25);
  assert.equal(dueDayInMonth(0, new Date(2026, 11, 19)), null);
});

test("기한까지 남은 날", () => {
  assert.equal(dueDayDiff(25, new Date(2026, 11, 19)), 6);
  assert.equal(dueDayDiff(19, new Date(2026, 11, 19)), 0);
  assert.equal(dueDayDiff(5, new Date(2026, 11, 19)), -14);
});

test("꼬리표 글 — 일주일 안으로 들어와야 D-day를 붙인다", () => {
  assert.equal(dueTagText(25, new Date(2026, 11, 19)), "25일 D-6");
  assert.equal(dueTagText(19, new Date(2026, 11, 19)), "19일 D-DAY");
  assert.equal(dueTagText(17, new Date(2026, 11, 19)), "17일 D+2");
  assert.equal(dueTagText(31, new Date(2026, 11, 19)), "31일"); // 12일 뒤 — 아직 멀다
  assert.equal(dueTagText(31, new Date(2026, 1, 22)), "28일 D-6"); // 2월 말일로 당겨짐
});

test("꼬리표 상태", () => {
  assert.equal(dueState(17, new Date(2026, 11, 19)), "over");
  assert.equal(dueState(19, new Date(2026, 11, 19)), "today");
  assert.equal(dueState(26, new Date(2026, 11, 19)), "soon");
  assert.equal(dueState(27, new Date(2026, 11, 19)), "later");
  assert.equal(dueState(null, new Date(2026, 11, 19)), "");
});
