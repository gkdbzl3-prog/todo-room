import assert from "node:assert/strict";
import {
  addHabit,
  addHabits,
  applyHabitCells,
  cleanHabitName,
  daysInMonth,
  habitDoneNames,
  habitKey,
  normalizeHabitsDoc,
  pastHabitMonths,
  removeHabit,
  renameHabit,
  splitHabitNames,
  stableJson,
} from "./habits.js";

const names = (...list) => new Set(list.map(habitKey));
const base = {
  habits: [
    { id: "h1", name: "스트레칭" },
    { id: "h2", name: "물 2L 마시기" },
  ],
  months: {},
};

// 이번 달 칸이 처음 생기고, 완료한 이름만 그날 칸이 채워진다.
{
  const v = applyHabitCells(base, { ym: "2026-12", day: 8, names: names("스트레칭"), currentYm: "2026-12" });
  assert.deepEqual(v.months["2026-12"], {
    habits: [
      { id: "h1", name: "스트레칭" },
      { id: "h2", name: "물 2L 마시기" },
    ],
    done: { h1: [8] },
  });
  // 되돌리면 비워진다.
  const back = applyHabitCells(v, { ym: "2026-12", day: 8, names: names(), currentYm: "2026-12" });
  assert.deepEqual(back.months["2026-12"].done, {});
  // fillOnly면 비우지 않는다(지난날 채우기용).
  const keep = applyHabitCells(v, { ym: "2026-12", day: 8, names: names(), currentYm: "2026-12", fillOnly: true });
  assert.deepEqual(keep.months["2026-12"].done, { h1: [8] });
}

// 이름은 공백·대소문자를 무시하고 맞춘다.
{
  const v = applyHabitCells(base, { ym: "2026-12", day: 3, names: names("  물   2l 마시기 "), currentYm: "2026-12" });
  assert.deepEqual(v.months["2026-12"].done, { h2: [3] });
}

// 지난달은 그달에 남긴 목록을 지키고, 이번 달은 지금 목록을 따른다(이름 고치기·지우기).
{
  let v = applyHabitCells(base, { ym: "2026-12", day: 31, names: names("스트레칭"), currentYm: "2026-12" });
  v = { ...v, habits: [{ id: "h1", name: "아침 스트레칭" }] };
  const jan = applyHabitCells(v, { ym: "2027-01", day: 1, names: names(), currentYm: "2027-01" });
  assert.deepEqual(jan.months["2026-12"].habits.map((h) => h.name), ["스트레칭", "물 2L 마시기"]);
  assert.deepEqual(jan.months["2027-01"], { habits: [{ id: "h1", name: "아침 스트레칭" }], done: {} });
  // 지난날(12/30) 채우기는 그달 목록의 이름으로 맞춘다.
  const cap = applyHabitCells(jan, { ym: "2026-12", day: 30, names: names("물 2L 마시기"), currentYm: "2027-01", fillOnly: true });
  assert.deepEqual(cap.months["2026-12"].done, { h1: [31], h2: [30] });
  assert.deepEqual(cap.habits, [{ id: "h1", name: "아침 스트레칭" }]);
}

// day 0이면 칸은 그대로 두고 목록만 맞춘다.
{
  const v = applyHabitCells(
    { ...base, months: { "2026-12": { habits: base.habits, done: { h1: [1, 2] } } } },
    { ym: "2026-12", day: 0, names: names(), currentYm: "2026-12" }
  );
  assert.deepEqual(v.months["2026-12"].done, { h1: [1, 2] });
}

// 루틴은 off를 빼고, 오늘의 TO-DO는 done만.
{
  const set = habitDoneNames({
    routineItems: [
      { text: "스트레칭", done: true },
      { text: "명상", done: true, off: true },
      { text: "일기", done: false },
    ],
    dailyTodos: [
      { text: "산책", done: true },
      { text: "빨래", done: false },
      { text: "  ", done: true },
    ],
    isRoutineDone: (it) => !!it.done,
  });
  assert.deepEqual([...set].sort(), ["산책", "스트레칭"]);
}

// 목록 조작: 같은 이름은 두 번 못 넣고, 다른 해빗과 같은 이름으로는 못 고친다.
{
  assert.equal(cleanHabitName("  물  2L "), "물 2L");
  let list = addHabit(base.habits, { id: 3, name: "독서" });
  assert.deepEqual(list.at(-1), { id: "3", name: "독서" });
  assert.equal(addHabit(list, { id: 4, name: "스트레칭 " }), list);
  assert.equal(renameHabit(list, "h1", "독서"), list);
  list = renameHabit(list, "h1", "아침 스트레칭");
  assert.equal(list[0].name, "아침 스트레칭");
  assert.deepEqual(removeHabit(list, "3").map((h) => h.id), ["h1", "h2"]);
}

// 기타
{
  assert.equal(daysInMonth("2026-02"), 28);
  assert.equal(daysInMonth("2028-02"), 29);
  assert.equal(daysInMonth("2026-12"), 31);
  assert.equal(stableJson({ b: 1, a: [2, { d: 1, c: 2 }] }), stableJson({ a: [2, { c: 2, d: 1 }], b: 1 }));
  assert.deepEqual(normalizeHabitsDoc(null), { habits: [], months: {} });
  assert.deepEqual(
    pastHabitMonths(
      { "2026-10": { habits: [{ id: 1 }] }, "2026-11": { habits: [] }, "2026-12": { habits: [{ id: 1 }] }, junk: {} },
      "2026-12"
    ),
    ["2026-10"]
  );
}

// 루틴 세부 항목: "[외국어] 일본어"는 외국어 루틴의 '일본어' 조각을 따라간다.
{
  assert.equal(habitKey("[ 외국어 ]일본어"), habitKey("[외국어] 일본어"));
  assert.equal(habitKey("[스트레칭]"), habitKey("스트레칭"));
  assert.equal(cleanHabitName("[외국어]일본어"), "[외국어] 일본어");
  assert.equal(cleanHabitName("[스트레칭] "), "스트레칭");
  assert.deepEqual(splitHabitNames("[외국어] 일본어, 영어,중국어, 영어"), ["[외국어] 일본어", "[외국어] 영어", "[외국어] 중국어"]);
  assert.deepEqual(splitHabitNames("[외국어]"), ["외국어"]);
  assert.deepEqual(splitHabitNames("물, 비타민"), ["물, 비타민"]);
  assert.deepEqual(splitHabitNames("   "), []);

  const routineItems = [
    { id: 1, text: "외국어", note: "일본어, 영어", noteState: { 일본어: "done", 영어: "doing" } },
    { id: 2, text: "운동", note: "스쿼트", noteState: { 스쿼트: "done" }, off: true },
  ];
  const done = habitDoneNames({ routineItems, isRoutineDone: () => false });
  assert.deepEqual([...done], ["[외국어] 일본어"]);

  const habits = addHabits([], [
    { id: "a", name: "[외국어] 일본어" },
    { id: "b", name: "[외국어] 영어" },
    { id: "c", name: "[외국어]일본어" },
  ]);
  assert.deepEqual(habits.map((h) => h.id), ["a", "b"]);
  const v = applyHabitCells({ habits, months: {} }, { ym: "2026-12", day: 8, names: done, currentYm: "2026-12" });
  assert.deepEqual(v.months["2026-12"].done, { a: [8] });
}

console.log("habits tests passed");
