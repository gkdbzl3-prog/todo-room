import { appendRoutineNoteParts } from "./routineState.js";

/* ── 미리 세우는 TO-DO → 루틴 detail ──
   루틴 detail은 적는 즉시 오늘 투두로 올라온다. 그래서 "내일 할 설거지"를 루틴에
   미리 적어둘 수가 없다 — 오늘 목록에 끼어버린다. 대신 미리 세우는 TO-DO에
   루틴을 지정해 예약해 두고, 날짜가 바뀌는 순간 그 루틴의 detail로 넣는다.
   그때부터는 기존 detail→투두 경로를 그대로 타므로 체크하면 루틴이 체크된다. */

// 목록에 보일 때만 루틴 이름을 앞에 붙인다. 저장되는 text는 조각뿐이다.
export function formatRoutineTomorrowText(todo) {
  const name = (todo?.routineName || "").trim();
  const text = (todo?.text || "").trim();
  if (!name) return text;
  return `[${name}] ${text}`;
}

export function splitTomorrowTodos(todos) {
  const plain = [];
  const routineBound = [];
  (Array.isArray(todos) ? todos : []).forEach((todo) => {
    if (todo?.routineId != null && (todo.text || "").trim()) routineBound.push(todo);
    else plain.push(todo);
  });
  return { plain, routineBound };
}

// Firestore를 거치면 id가 숫자로도 문자열로도 돌아와서 === 비교는 조용히 빗나간다.
const sameId = (a, b) => a != null && b != null && String(a) === String(b);

export function applyTomorrowRoutineParts(routineItems, boundTodos) {
  const safeItems = Array.isArray(routineItems) ? routineItems : [];
  const bound = Array.isArray(boundTodos) ? boundTodos : [];
  const leftovers = [];
  if (!bound.length) return { items: safeItems, leftovers, changed: false };

  const pendingByRoutine = new Map();
  bound.forEach((todo) => {
    const target = safeItems.find((it) => sameId(it?.id, todo.routineId));
    // 루틴이 지워졌으면 붙일 데가 없다. 예약이 소리 없이 사라지느니 일반 투두로 내보낸다.
    // 쉬는 중(off)인 루틴은 내보내지 않고 아래에서 쉼을 푼다 — 예약을 걸어 뒀다는 건
    // 그날 그 루틴을 하겠다는 뜻이고, "오늘만 쉼"이 다음 날까지 붙잡고 있으면 안 된다.
    if (!target) {
      leftovers.push(todo);
      return;
    }
    const key = String(target.id);
    const list = pendingByRoutine.get(key) || [];
    list.push(todo);
    pendingByRoutine.set(key, list);
  });

  if (!pendingByRoutine.size) return { items: safeItems, leftovers, changed: false };

  let changed = false;
  const items = safeItems.map((it) => {
    const pending = pendingByRoutine.get(String(it?.id));
    if (!pending) return it;

    const appended = appendRoutineNoteParts(it, pending.map((todo) => todo.text));
    // 붙일 조각이 없어도(이미 있는 조각을 또 예약한 경우) 쉼은 푼다. 안 그러면
    // 그 루틴이 오늘 목록에 안 떠서 예약이 아무 흔적 없이 사라진다.
    const wake = it?.off ? { off: false } : null;
    if (!appended.added && !wake) return it;
    changed = true;
    return wake ? { ...appended.item, ...wake } : appended.item;
  });

  return { items: changed ? items : safeItems, leftovers, changed };
}
