// 해빗(한 달 칸). 웹사이트와 mobile-lite가 같은 문서를 같은 규칙으로 쓴다.
// 문서: habits/nick_<닉네임> (루틴 문서와 같은 id 규칙)
//   { nickname, avatar, habits: [{ id, name }],
//     months: { "YYYY-MM": { habits: [{ id, name }], done: { [id]: [일, ...] } } } }
// 그날 같은 이름의 루틴이나 오늘의 TO-DO를 완료하면 그날 칸이 채워지고, 되돌리면 비워진다.
// 달이 바뀌면 지난달 칸은 그대로 남고(기록 탭), 해빗 목록은 새 달의 빈 칸으로 이어진다.

const asArray = (value) => (Array.isArray(value) ? value : []);

// 이름 비교용: 앞뒤 공백·연속 공백·대소문자를 무시한다.
export const habitKey = (s) => String(s ?? "").trim().replace(/\s+/g, " ").toLowerCase();
export const monthOf = (dayKey) => String(dayKey || "").slice(0, 7);
export const dayOf = (dayKey) => Number(String(dayKey || "").slice(8, 10));

export function daysInMonth(ym) {
  const [y, m] = String(ym).split("-").map(Number);
  return new Date(y, m, 0).getDate();
}

// 키 순서와 상관없이 같은 값인지(서버가 돌려주는 맵 순서가 달라도 저장을 반복하지 않게).
export function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export const habitSnapshot = (habits) =>
  asArray(habits).map((h) => ({ id: String(h.id), name: String(h.name ?? "") }));

export function normalizeHabitsDoc(data) {
  return {
    habits: asArray(data?.habits).filter((h) => h && h.id != null),
    months: data?.months && typeof data.months === "object" ? data.months : {},
  };
}

// 순수 함수: ym의 day 칸을 names(완료한 항목 이름들, habitKey 기준)에 맞춘다. fillOnly면 채우기만 한다.
// 이번 달(currentYm) 칸은 현재 해빗 목록을 그대로 따르고, 지난달은 그달에 남긴 목록을 지킨다.
// day가 0이면 칸은 건드리지 않고 목록만 맞춘다.
export function applyHabitCells(value, { ym, day, names, currentYm, fillOnly = false }) {
  const habits = asArray(value.habits).filter((h) => h && h.id != null);
  const months = { ...(value.months || {}) };
  const prev = months[ym] && typeof months[ym] === "object" ? months[ym] : null;
  const isCurrent = ym === currentYm;
  const listed = isCurrent || !prev ? habitSnapshot(habits) : habitSnapshot(asArray(prev.habits));
  const done = {};
  const prevDone = prev && prev.done && typeof prev.done === "object" ? prev.done : {};
  listed.forEach((h) => {
    const days = new Set(asArray(prevDone[h.id]).map(Number).filter((d) => d >= 1 && d <= 31));
    if (day) {
      if (names.has(habitKey(h.name))) days.add(day);
      else if (!fillOnly) days.delete(day);
    }
    if (days.size) done[h.id] = [...days].sort((a, b) => a - b);
  });
  months[ym] = { habits: listed, done };
  return { habits: habitSnapshot(habits), months };
}

// 그날 완료한 항목 이름(habitKey 기준). 루틴은 off를 빼고, 오늘의 TO-DO는 done인 것만.
export function habitDoneNames({ routineItems = [], dailyTodos = [], isRoutineDone }) {
  const names = new Set();
  asArray(routineItems).forEach((it) => {
    if (it && !it.off && isRoutineDone(it)) names.add(habitKey(it.text));
  });
  asArray(dailyTodos).forEach((t) => {
    if (t && t.done) names.add(habitKey(t.text));
  });
  names.delete("");
  return names;
}

// 해빗 이름 입력 정리(앞뒤·연속 공백).
export const cleanHabitName = (s) => String(s ?? "").trim().replace(/\s+/g, " ");

export function addHabit(habits, { id, name }) {
  const list = asArray(habits);
  if (!name || list.some((h) => habitKey(h.name) === habitKey(name))) return list;
  return [...list, { id: String(id), name }];
}

export function renameHabit(habits, id, name) {
  const list = asArray(habits);
  if (!name || list.some((h) => String(h.id) !== String(id) && habitKey(h.name) === habitKey(name))) return list;
  return list.map((h) => (String(h.id) === String(id) ? { ...h, name } : h));
}

export const removeHabit = (habits, id) => asArray(habits).filter((h) => String(h.id) !== String(id));

// 기록 탭에 보일 지난달(최근 달이 앞).
export function pastHabitMonths(months, currentYm) {
  const m = months && typeof months === "object" ? months : {};
  return Object.keys(m)
    .filter((ym) => /^\d{4}-\d{2}$/.test(ym) && ym < currentYm && asArray(m[ym]?.habits).length)
    .sort()
    .reverse();
}
