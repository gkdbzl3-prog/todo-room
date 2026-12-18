import assert from "node:assert/strict";
import test from "node:test";

import {
  daysLeftInMonth,
  historicalMonthKeys,
  monthCountdownText,
  monthKeyForDateKey,
  monthKeyFromDate,
  monthStartMsFrom,
  nextMonthNumberFrom,
  previousMonthKeyFrom,
} from "./monthPeriod.js";

const at = (y, m, d) => new Date(y, m - 1, d, 12, 0, 0);

test("월 키는 날짜 키의 앞 7글자와 같은 모양이다", () => {
  assert.equal(monthKeyFromDate(at(2026, 12, 18)), "2026-12");
  assert.equal(monthKeyFromDate(at(2026, 1, 1)), "2026-01");
  assert.equal(monthKeyForDateKey("2026-12-18"), "2026-12");
  assert.equal(monthKeyForDateKey("2026-12"), "2026-12");
  assert.equal(monthKeyForDateKey("엉터리"), "");
  assert.equal(monthKeyForDateKey(undefined), "");
});

test("지난달은 연초에서 작년 12월로 넘어간다", () => {
  assert.equal(previousMonthKeyFrom("2026-12"), "2026-11");
  assert.equal(previousMonthKeyFrom("2026-01"), "2025-12");
  assert.equal(previousMonthKeyFrom("엉터리"), "");
  assert.equal(previousMonthKeyFrom("2026-13"), "");
});

test("다음 달 숫자는 12월 다음에 1을 준다", () => {
  assert.equal(nextMonthNumberFrom("2026-11"), 12);
  assert.equal(nextMonthNumberFrom("2026-12"), 1);
  assert.equal(nextMonthNumberFrom(""), null);
});

test("달의 시작은 1일 새벽 2시다", () => {
  assert.equal(monthStartMsFrom("2026-12"), new Date("2026-12-01T02:00:00").getTime());
  assert.equal(monthStartMsFrom("엉터리"), null);
});

test("남은 날은 오늘을 세지 않는다 — 마지막 날이면 0", () => {
  assert.equal(daysLeftInMonth(at(2026, 12, 18)), 13);
  assert.equal(daysLeftInMonth(at(2026, 12, 31)), 0);
  assert.equal(daysLeftInMonth(at(2026, 12, 30)), 1);
  // 달마다 길이가 다르다
  assert.equal(daysLeftInMonth(at(2026, 2, 1)), 27); // 2026-02는 28일
  assert.equal(daysLeftInMonth(at(2024, 2, 1)), 28); // 윤년
  assert.equal(daysLeftInMonth(at(2026, 4, 15)), 15); // 30일 달
});

test("안내 문구는 다음 달을 가리키고, 마지막 날엔 그 날을 말한다", () => {
  assert.equal(monthCountdownText(at(2026, 12, 18)), "1월까지 13일 남았습니다");
  assert.equal(monthCountdownText(at(2026, 12, 30)), "1월까지 1일 남았습니다");
  assert.equal(monthCountdownText(at(2026, 12, 31)), "오늘이 12월 마지막 날입니다");
  assert.equal(monthCountdownText(at(2026, 3, 10)), "4월까지 21일 남았습니다");
  assert.equal(monthCountdownText(at(2026, 2, 28)), "오늘이 2월 마지막 날입니다");
});

test("이어받기 후보는 지난 달들만, 최신 순으로", () => {
  const keys = historicalMonthKeys(
    ["2026-09-03", "2026-10-11", "2026-12-01", "2027-01-05"],
    "2026-12"
  );
  assert.deepEqual(keys, ["2026-11", "2026-10", "2026-09"]);
});

test("기록이 없어도 최근 3개월은 찾아본다", () => {
  assert.deepEqual(historicalMonthKeys([], "2026-01"), ["2025-12", "2025-11", "2025-10"]);
});
