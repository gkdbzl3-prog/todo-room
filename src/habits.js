// 해빗(한 달 칸). 웹사이트와 mobile-lite가 같은 문서를 같은 규칙으로 쓴다.
// 문서: habits/nick_<닉네임> (루틴 문서와 같은 id 규칙)
//   { nickname, avatar, habits: [{ id, name }],
//     months: { "YYYY-MM": { habits: [{ id, name }], done: { [id]: [일, ...] } } } }
// 그날 같은 이름의 루틴이나 오늘의 TO-DO를 완료하면 그날 칸이 채워지고, 되돌리면 비워진다.
// "[외국어] 일본어"처럼 적은 해빗은 그 루틴의 세부 항목(detail 조각) '일본어'를 따라간다.
// 달이 바뀌면 지난달 칸은 그대로 남고(기록 탭), 해빗 목록은 새 달의 빈 칸으로 이어진다.
import { parseRoutineNoteParts } from "./routineState.js";

const asArray = (value) => (Array.isArray(value) ? value : []);
const squash = (s) => String(s ?? "").normalize("NFC").trim().replace(/\s+/g, " ");
const TAG_RE = /^\[([^\]]*)\]\s*(.*)$/;

// 이름 비교용: 앞뒤 공백·연속 공백·대소문자를 무시한다.
// "[외국어] 일본어"는 괄호 안팎 공백과 상관없이 같은 이름으로 본다. "[스트레칭]"만 있으면 "스트레칭"과 같다.
export function habitKey(s) {
  const text = squash(s);
  const m = TAG_RE.exec(text);
  if (m && squash(m[1])) {
    const routine = squash(m[1]).toLowerCase();
    const part = squash(m[2]).toLowerCase();
    return part ? `[${routine}] ${part}` : routine;
  }
  return text.toLowerCase();
}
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
// 루틴의 세부 항목은 끝낸 조각마다 "[루틴] 조각" 이름으로 넣는다.
export function habitDoneNames({ routineItems = [], dailyTodos = [], isRoutineDone }) {
  const names = new Set();
  asArray(routineItems).forEach((it) => {
    if (!it || it.off) return;
    if (isRoutineDone(it)) names.add(habitKey(it.text));
    const state = it.noteState && typeof it.noteState === "object" ? it.noteState : {};
    parseRoutineNoteParts(it).forEach((part) => {
      if (state[part] === "done") names.add(habitKey(`[${it.text}] ${part}`));
    });
  });
  asArray(dailyTodos).forEach((t) => {
    if (t && t.done) names.add(habitKey(t.text));
  });
  names.delete("");
  return names;
}

// 해빗 이름 입력 정리(앞뒤·연속 공백). "[외국어]일본어" → "[외국어] 일본어", "[스트레칭]" → "스트레칭".
export function cleanHabitName(s) {
  const text = squash(s);
  const m = TAG_RE.exec(text);
  if (!m || !squash(m[1])) return text;
  const part = squash(m[2]);
  return part ? `[${squash(m[1])}] ${part}` : squash(m[1]);
}

// 입력 한 줄 → 해빗 이름들. "[외국어] 일본어, 영어"는 세부 항목처럼 쉼표로 나눠 둘로 만든다.
export function splitHabitNames(raw) {
  const text = squash(raw);
  const m = TAG_RE.exec(text);
  if (!m || !squash(m[1])) return text ? [text] : [];
  const parts = m[2].split(",").map(squash).filter(Boolean);
  if (!parts.length) return [cleanHabitName(text)];
  const seen = new Set();
  return parts
    .map((part) => cleanHabitName(`[${m[1]}] ${part}`))
    .filter((name) => !seen.has(habitKey(name)) && seen.add(habitKey(name)));
}

export function addHabit(habits, { id, name }) {
  const list = asArray(habits);
  if (!name || list.some((h) => habitKey(h.name) === habitKey(name))) return list;
  return [...list, { id: String(id), name }];
}

// 여러 개를 한 번에(같은 이름은 건너뛴다). entries: [{ id, name }]
export function addHabits(habits, entries) {
  return asArray(entries).reduce((list, entry) => addHabit(list, entry), asArray(habits));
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
