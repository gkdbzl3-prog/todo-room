/* ═══════════ 조작 ═══════════
   원본 App의 핸들러(addDaily, cycleDaily, …)를 같은 규칙으로 옮겼다. 다만 저장 대기열에
   넣는 조작은 "누른 순간 본 상태 → 목표 상태"로 적어서, 다른 기기 변경 위에 다시
   적용돼도 두 번 넘어가지 않게 했다. */

const inputEl = (key) => document.querySelector(`[data-k="${CSS.escape(key)}"]`);
const readInput = (key) => (inputEl(key)?.value ?? "");
const clearInput = (key) => {
  const el = inputEl(key);
  if (el) el.value = "";
};
const byId = (list, id) => list.find((x) => sameStr(x?.id, id));
const mapById = (list, id, fn) => list.map((x) => (sameStr(x?.id, id) ? fn(x) : x));
const addOnce = (list, item) => (list.some((x) => sameStr(x?.id, item.id)) ? list : [...list, item]);
let lastId = 0;
// Date.now()를 id로 쓰는 원본과 같되, 같은 ms에 두 번 눌러도 겹치지 않게.
const newId = () => {
  lastId = Math.max(Date.now(), lastId + 1);
  return lastId;
};

// 진행 전 → 진행중 → 완료 → 진행 전 (원본 cycleDaily/cycleWeekly)
// stateAt(누른 시각)은 원본 App과 같은 규칙이다 — 같은 닉네임 문서를 합칠 때 "누가 나중에
// 썼나"가 아니라 "누가 나중에 눌렀나"로 가른다. 안 찍으면 여기서 누른 게 React 앱의
// 체크한테 항상 진다(src/itemState.js 참고).
function cyclePatch(t) {
  const stateAt = Date.now();
  if (!t.started && !t.done) return { started: true, stateAt };
  if (t.started && !t.done) return { done: true, completedAt: stateAt, stateAt };
  return { started: false, done: false, completedAt: null, stateAt };
}

function cycleTodo(kind, id) {
  const t = byId(cur(kind), id);
  if (!t) return;
  const from = todoStatus(t);
  const patch = cyclePatch(t);
  if (patch.done) notifyComplete(t.text, kind);
  void mutate(kind, (todos) => mapById(todos, id, (x) => (todoStatus(x) === from ? { ...x, ...patch } : x)));
}

const routineMap = (id, fn) => (r) => ({ ...r, items: mapById(r.items, id, fn) });

const actions = {
  /* ── 닉네임 설정 ── */
  async "pick-member"(el) {
    if (S.picker.busy) return;
    S.picker.busy = true;
    try {
      await resolveNicknameSession(el.dataset.nick, el.dataset.avatar, isValidUid(el.dataset.uid) ? el.dataset.uid : "");
    } finally {
      S.picker.busy = false;
    }
  },
  "pick-cancel"() {
    S.picker.open = false;
    render();
  },
  "pick-retry"() {
    void loadPickerMembers();
  },
  "change-member"() {
    S.picker.open = true;
    void loadPickerMembers();
  },

  tab(el) {
    S.tab = el.dataset.v;
    if (S.tab === "history" && !S.historyView.autoLoaded) autoLoadHistory();
    if (S.tab === "challenge") void sync();
    render();
  },

  /* ── 해빗(라이트 전용) ── */
  "add-habit"() {
    // "[외국어] 일본어, 영어"처럼 쉼표로 적으면 세부 항목마다 해빗을 하나씩 만든다.
    const names = splitHabitNames(readInput("habit-input"));
    if (!names.length) return;
    clearInput("habit-input");
    const entries = names.map((name) => ({ id: `h${newId()}`, name }));
    void mutateHabitList((habits) => addHabits(habits, entries));
  },
  "habit-edit"(el) {
    S.ui.habitEditing = el.dataset.id;
    S.ui.focus = `habit-edit-${el.dataset.id}`;
    render();
  },
  "habit-cancel"() {
    S.ui.habitEditing = null;
    render();
  },
  "habit-save"(el) {
    const id = el.dataset.id;
    const name = cleanHabitName(readInput(`habit-edit-${id}`));
    S.ui.habitEditing = null;
    if (!name) {
      render();
      return;
    }
    void mutateHabitList((habits) => renameHabit(habits, id, name));
  },
  "habit-delete"(el) {
    const id = el.dataset.id;
    const h = byId(cur("habits").habits, id);
    if (!h) return;
    if (!window.confirm(`'${h.name}' 해빗을 지울까요? 이번 달 칸도 함께 지워져요.`)) return;
    if (sameStr(S.ui.habitEditing, id)) S.ui.habitEditing = null;
    void mutateHabitList((habits) => removeHabit(habits, id));
  },
  "habit-month"(el) {
    S.ui.habitMonth = S.ui.habitMonth === el.dataset.v ? null : el.dataset.v;
    render();
  },

  /* ── 오늘 ── */
  "add-daily"() {
    const text = readInput("todo-input").trim();
    if (!text) return;
    clearInput("todo-input");
    // "[집안일] 설거지"처럼 적으면 그 루틴의 detail로 들어간다.
    const tagged = parseRoutineTagInput(text, cur("routine").items);
    if (tagged.routineId != null) {
      addRoutineNotePart(tagged.routineId, tagged.text);
      return;
    }
    const item = { id: newId(), text, done: false, started: false, createdAt: Date.now() };
    void mutate("daily", (todos) => addOnce(todos, item));
  },
  "daily-cycle"(el) {
    cycleTodo("daily", el.dataset.id);
  },
  "daily-delete"(el) {
    const id = el.dataset.id;
    void mutate("daily", (todos) => todos.filter((t) => !sameStr(t.id, id)));
  },
  "daily-oneoff"(el) {
    const id = el.dataset.id;
    const t = byId(cur("daily"), id);
    if (!t) return;
    const oneOff = !t.oneOff;
    void mutate("daily", (todos) => mapById(todos, id, (x) => ({ ...x, oneOff })));
  },

  /* ── 루틴 detail에서 올라온 투두 — 원본은 루틴의 noteState ── */
  "note-cycle"(el) {
    const { rid, part } = el.dataset;
    const it = byId(cur("routine").items, rid);
    if (!it) return;
    const before = (it.noteState || {})[part];
    const target = !before ? "doing" : before === "doing" ? "done" : null;
    if (target === "done") notifyComplete(part, "routine");
    const day = S.dayKey;
    void mutate("routine", (r) => ({
      ...r,
      doneDate: day,
      items: mapById(r.items, rid, (x) => {
        const state = { ...(x.noteState || {}) };
        if (state[part] !== before) return x;
        if (target) state[part] = target;
        else delete state[part];
        const parts = parseRoutineNoteParts(x);
        const allDone = parts.length > 0 && parts.every((p) => state[p] === "done");
        return {
          ...x,
          noteState: state,
          started: allDone || parts.some((p) => state[p]),
          done: allDone,
          completedAt: allDone ? Date.now() : null,
        };
      }),
    }));
  },
  "note-delete"(el) {
    const { rid, part } = el.dataset;
    void mutate("routine", routineMap(rid, (it) => {
      const rest = parseRoutineNoteParts(it).filter((p) => p !== part);
      const state = { ...(it.noteState || {}) };
      delete state[part];
      const allDone = rest.length > 0 && rest.every((p) => state[p] === "done");
      return {
        ...it,
        note: rest.join(", "),
        noteState: state,
        started: rest.length ? allDone : false,
        done: rest.length ? allDone : false,
        completedAt: null,
      };
    }));
  },

  /* ── 미리 세우는 TO-DO ── */
  "tomorrow-toggle"() {
    S.ui.tomorrowOpen = !S.ui.tomorrowOpen;
    render();
  },
  "add-tomorrow"() {
    // 쉬는 중인 루틴에도 걸 수 있다(allowOff) — 날짜가 바뀌어 예약이 들어갈 때 쉼이 풀린다.
    const parsed = parseRoutineTagInput(readInput("tomorrow-input"), cur("routine").items, {
      allowOff: true,
    });
    if (!parsed.text) return;
    clearInput("tomorrow-input");
    const item = { ...parsed, id: newId(), done: false, started: false, createdAt: Date.now() };
    const day = S.dayKey;
    void mutate("tomorrow", (t) => ({ todos: addOnce(t.todos, item), setAt: day }));
  },
  "tomorrow-delete"(el) {
    const id = el.dataset.id;
    const day = S.dayKey;
    void mutate("tomorrow", (t) => ({ todos: t.todos.filter((x) => !sameStr(x.id, id)), setAt: day }));
  },

  /* ── 이벤트(D-day) ── */
  "event-open"() {
    S.ui.eventOpen = true;
    S.ui.eventPublic = false;
    render();
  },
  "event-close"() {
    S.ui.eventOpen = false;
    render();
  },
  "event-close-overlay"(el, event) {
    if (event.target === el) actions["event-close"]();
  },
  "event-add"() {
    const name = readInput("event-name").trim();
    const date = readInput("event-date");
    if (!name || !date) return;
    const event = { id: newId(), name, date, isPublic: !!S.ui.eventPublic };
    clearInput("event-name");
    clearInput("event-date");
    S.ui.eventPublic = false;
    void mutate("events", (events) => addOnce(events, event));
  },
  "event-visibility"(el) {
    const id = el.dataset.id;
    const e = byId(cur("events"), id);
    if (!e) return;
    const isPublic = !e.isPublic;
    void mutate("events", (events) => mapById(events, id, (x) => ({ ...x, isPublic })));
  },
  "event-delete"(el) {
    const id = el.dataset.id;
    void mutate("events", (events) => events.filter((x) => !sameStr(x.id, id)));
  },

  /* ── 주간 ── */
  "add-weekly"() {
    const text = readInput("weekly-input").trim();
    if (!text) return;
    clearInput("weekly-input");
    const item = { id: newId(), text, done: false, started: false, createdAt: Date.now() };
    void mutate("weekly", (todos) => addOnce(todos, item));
  },
  "weekly-cycle"(el) {
    cycleTodo("weekly", el.dataset.id);
  },
  "weekly-delete"(el) {
    const id = el.dataset.id;
    void mutate("weekly", (todos) => todos.filter((t) => !sameStr(t.id, id)));
  },
  "weekly-count"(el) {
    const id = el.dataset.id;
    const t = byId(cur("weekly"), id);
    if (!t) return;
    const countedAt = t.countedAt === S.dayKey ? null : S.dayKey;
    void mutate("weekly", (todos) => mapById(todos, id, (x) => ({ ...x, countedAt })));
  },

  /* ── 루틴 ── */
  "add-routine"() {
    const text = readInput("routine-input").trim();
    if (!text) return;
    clearInput("routine-input");
    const item = { id: newId(), text, section: S.ui.routineSection, done: false, createdAt: Date.now() };
    const day = S.dayKey;
    void mutate("routine", (r) => ({ items: addOnce(r.items, item), doneDate: day }));
  },
  "routine-cycle"(el) {
    const id = el.dataset.id;
    const it = byId(cur("routine").items, id);
    if (!it || it.off) return;
    const day = S.dayKey;
    const parts = parseRoutineNoteParts(it);
    if (parts.length) {
      // detail이 투두로 올라간 루틴은 부모를 누르면 조각이 전부 같이 완료/해제된다.
      const allDone = parts.every((p) => (it.noteState || {})[p] === "done");
      if (!allDone) notifyComplete(it.text, "routine");
      void mutate("routine", (r) => ({
        ...r,
        doneDate: day,
        items: mapById(r.items, id, (x) => {
          const xParts = parseRoutineNoteParts(x);
          const xAllDone = xParts.length > 0 && xParts.every((p) => (x.noteState || {})[p] === "done");
          if (xAllDone !== allDone) return x;
          if (allDone) return { ...x, noteState: {}, started: false, done: false, completedAt: null };
          const nextState = {};
          xParts.forEach((p) => { nextState[p] = "done"; });
          return { ...x, noteState: nextState, started: true, done: true, completedAt: Date.now() };
        }),
      }));
      return;
    }
    const from = todoStatus(it);
    const patch = cyclePatch(it);
    if (patch.done) notifyComplete(it.text, "routine");
    void mutate("routine", (r) => ({
      ...r,
      doneDate: day,
      items: mapById(r.items, id, (x) => (todoStatus(x) === from ? { ...x, ...patch } : x)),
    }));
  },
  "routine-off"(el) {
    const id = el.dataset.id;
    const it = byId(cur("routine").items, id);
    if (!it) return;
    const off = !it.off;
    void mutate("routine", routineMap(id, (x) =>
      off ? { ...x, off: true, started: false, done: false, completedAt: null } : { ...x, off: false }
    ));
  },
  "routine-delete"(el) {
    const id = el.dataset.id;
    if (sameStr(S.ui.editingNote, id)) S.ui.editingNote = null;
    void mutate("routine", (r) => ({ ...r, items: r.items.filter((x) => !sameStr(x.id, id)) }));
  },
  "routine-note-toggle"(el) {
    const id = el.dataset.id;
    if (sameStr(S.ui.editingNote, id)) {
      commitRoutineNote(id);
      return;
    }
    if (S.ui.editingNote != null) commitRoutineNote(S.ui.editingNote);
    S.ui.editingNote = id;
    S.ui.focus = `note-${id}`;
    render();
  },
  "routine-note-edit"(el) {
    actions["routine-note-toggle"](el);
  },

  /* ── 멤버 카드 ── */
  "member-tomorrow"(el) {
    toggleSet(S.ui.memberTomorrowOpen, el.dataset.id);
  },
  "member-routine"(el) {
    toggleSet(S.ui.memberRoutineOpen, el.dataset.id);
  },

  /* ── 기록 ── */
  "history-select"(el) {
    void loadHistory(el.dataset.v);
  },

  /* ── 챌린지 ── */
  "goal-custom-ok"() {
    const label = readInput("goal-custom").trim();
    if (!label) return;
    const next = addChallengeGoalOption(S.ui.goalOptions, label);
    const added = next.find((o) => o.label === label);
    S.ui.goalOptions = next;
    saveGoalOptions(next);
    S.ui.selectedGoalId = added?.id || "";
    S.ui.customMode = false;
    render();
  },
  "goal-custom-cancel"() {
    S.ui.customMode = false;
    render();
  },
  "goal-delete"() {
    if (!S.ui.selectedGoalId) return;
    const next = removeChallengeGoalOption(S.ui.goalOptions, S.ui.selectedGoalId);
    S.ui.goalOptions = next;
    saveGoalOptions(next);
    S.ui.selectedGoalId = "";
    render();
  },
  "challenge-add"() {
    const selectedGoal = S.ui.goalOptions.find((o) => o.id === S.ui.selectedGoalId) || null;
    const title = getChallengeTitle(selectedGoal?.label, readInput("ch-title"));
    if (!title) return;
    const parsedGoal = Number(readInput("ch-goalnum"));
    const goal = Number.isFinite(parsedGoal) && parsedGoal > 0 ? Math.floor(parsedGoal) : null;
    clearInput("ch-title");
    clearInput("ch-goalnum");
    S.ui.selectedGoalId = "";
    const trimmed = title.trim();
    if (!trimmed) return;
    const challenge = { id: newId(), title: trimmed, goal, items: [], createdAt: Date.now() };
    void mutate("challenges", (list) => addOnce(list, challenge));
  },
  "challenge-delete"(el) {
    const cid = el.dataset.cid;
    void mutate("challenges", (list) => list.filter((c) => !sameStr(c.id, cid)));
  },
  "ch-item-add"(el) {
    const cid = el.dataset.cid;
    const key = `ch-item-${cid}`;
    const name = readInput(key).trim();
    if (!name) return;
    clearInput(key);
    const item = createCompletedChallengeItem(name, Date.now());
    void mutate("challenges", (list) =>
      mapById(list, cid, (c) => ({ ...c, items: addOnce(c.items || [], item) }))
    );
  },
  "ch-bulk-toggle"(el) {
    toggleSet(S.ui.bulkOpen, el.dataset.cid);
  },
  "ch-bulk-submit"(el) {
    const cid = el.dataset.cid;
    const entries = parseBulkChallengeInput(S.ui.bulkText[cid] || "");
    if (entries.length === 0) return;
    const normalized = entries
      .map((entry) => {
        if (typeof entry === "string") {
          const name = entry.trim();
          return name ? { name, section: null } : null;
        }
        const name = String(entry?.name ?? "").trim();
        if (!name) return null;
        const section = typeof entry?.section === "string" && entry.section.trim() ? entry.section.trim() : null;
        return { name, section };
      })
      .filter(Boolean);
    if (normalized.length === 0) return;
    const newItems = createPlannedChallengeItems(normalized, Date.now());
    S.ui.bulkText[cid] = "";
    S.ui.bulkOpen.delete(cid);
    const bulkEl = inputEl(`ch-bulk-${cid}`);
    if (bulkEl) bulkEl.value = "";
    void mutate("challenges", (list) =>
      mapById(list, cid, (c) => {
        const have = new Set((c.items || []).map((it) => String(it.id)));
        return { ...c, items: [...(c.items || []), ...newItems.filter((it) => !have.has(String(it.id)))] };
      })
    );
  },
  "ch-list-toggle"(el) {
    toggleSet(S.ui.listExpanded, el.dataset.cid);
  },
  "ch-item-delete"(el) {
    const { cid, iid } = el.dataset;
    void mutate("challenges", (list) =>
      mapById(list, cid, (c) => ({ ...c, items: (c.items || []).filter((it) => !sameStr(it.id, iid)) }))
    );
  },
  "cover-pick"(el) {
    el.closest(".challenge-cover-wrap")?.querySelector('input[type="file"]')?.click();
  },
  "cover-url"(el) {
    const cid = el.dataset.cid;
    const c = byId(cur("challenges"), cid);
    const input = window.prompt("표지 이미지 URL (빈 칸으로 제출하면 삭제)", c?.coverUrl || "");
    if (input === null) return;
    setChallengeCover(cid, input.trim());
  },
  "cover-remove"(el) {
    setChallengeCover(el.dataset.cid, null);
  },
  "done-toggle"() {
    S.ui.doneCollapsed = !S.ui.doneCollapsed;
    render();
  },
};

const changeHandlers = {
  "habit-pick"(el) {
    // 고른 루틴을 [루틴] 꼴로 넣어 두고, 바로 이어서 세부 항목을 적을 수 있게 한다.
    const input = inputEl("habit-input");
    if (input && el.value) {
      input.value = `[${el.value}] `;
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
    el.value = "";
  },
  "routine-section"(el) {
    S.ui.routineSection = el.value;
  },
  "event-public"(el) {
    S.ui.eventPublic = el.checked;
  },
  "goal-select"(el) {
    if (el.value === "__new__") {
      S.ui.customMode = true;
      S.ui.focus = "goal-custom";
    } else {
      S.ui.selectedGoalId = el.value;
    }
    render();
  },
  "ch-item-toggle"(el) {
    const { cid, iid } = el.dataset;
    const c = byId(cur("challenges"), cid);
    const it = c && byId(c.items || [], iid);
    if (!it) return;
    const wasDone = !!it.done;
    const now = Date.now();
    void mutate("challenges", (list) =>
      mapById(list, cid, (cc) => ({
        ...cc,
        items: (cc.items || []).map((x) => (sameStr(x.id, iid) && !!x.done === wasDone ? toggleChallengeItemDone(x, now) : x)),
      }))
    );
  },
  async "cover-file"(el) {
    const file = el.files?.[0];
    const cid = el.dataset.cid;
    el.value = "";
    if (file) await handleCoverFile(cid, file);
  },
};

function toggleSet(set, id) {
  if (set.has(id)) set.delete(id);
  else set.add(id);
  render();
}

function addRoutineNotePart(routineId, text) {
  // 이미 같은 조각이 있으면 아무것도 쓰지 않는다 — 끝낸 루틴을 되돌리지 않기 위해.
  const target = byId(cur("routine").items, routineId);
  if (!target || !appendRoutineNoteParts(target, text).added) return;
  const day = S.dayKey;
  void mutate("routine", (r) => {
    let added = false;
    const items = r.items.map((it) => {
      if (!sameStr(it?.id, routineId)) return it;
      const appended = appendRoutineNoteParts(it, text);
      if (appended.added) added = true;
      return appended.item;
    });
    return added ? { ...r, items, doneDate: day } : r;
  });
}

function commitRoutineNote(id) {
  if (!sameStr(S.ui.editingNote, id)) return;
  const el = inputEl(`note-${id}`);
  S.ui.editingNote = null;
  const it = byId(cur("routine").items, id);
  if (el && it) {
    const note = el.value.trim();
    if (note !== (it.note || "")) {
      void mutate("routine", routineMap(id, (x) => recalcRoutineNoteState(x, parseRoutineNoteParts({ ...x, note }))));
      return;
    }
  }
  render();
}

function setChallengeCover(cid, coverUrl) {
  const url = typeof coverUrl === "string" && coverUrl.trim() ? coverUrl.trim() : null;
  void mutate("challenges", (list) => mapById(list, cid, (c) => ({ ...c, coverUrl: url })));
}

async function handleCoverFile(cid, file) {
  try {
    const dataUrl = await resizeImageFileToDataUrl(file);
    setChallengeCover(cid, dataUrl);
  } catch (err) {
    console.error("표지 업로드 실패", err);
    alert("이미지 처리 실패 — 다른 파일로 다시 시도해주세요.");
  }
}

/* ── 기록 탭 ── */
async function loadHistory(date) {
  S.historyView = { ...S.historyView, date, data: null, weeklyData: null };
  render();
  const weeklyKeys = Array.from(new Set([weekKeyForDate(date), legacyWeekKeyForDate(date)]));
  const paths = [`daily/${date}/users`, ...weeklyKeys.map((k) => `weekly/${k}/users`)];
  try {
    const res = await api("api/batch", { historyLists: paths });
    if (S.historyView.date !== date) return;
    const weeklyRecords = weeklyKeys.flatMap((k) => arr(res.lists[`weekly/${k}/users`]));
    S.historyView = {
      ...S.historyView,
      data: mergeRecordsByNickname(arr(res.lists[paths[0]])),
      weeklyData: mergeRecordsByNickname(weeklyRecords),
    };
  } catch (error) {
    console.error("history load failed", error);
    if (S.historyView.date === date) S.historyView = { ...S.historyView, data: [], weeklyData: [] };
  }
  render();
}

// 원본: 기록 날짜가 처음 들어오면 어제(가장 최근 날)를 자동으로 연다.
function autoLoadHistory() {
  const dates = arr(S.remote?.historyDates).map((d) => d.date).filter((d) => d && d !== S.dayKey).sort();
  if (!dates.length) return;
  S.historyView.autoLoaded = true;
  void loadHistory(dates[dates.length - 1]);
}

/* ── 이벤트 위임 ── */
function bindEvents() {
  document.addEventListener("click", (event) => {
    const tgt = event.target instanceof Element ? event.target : event.target?.parentElement;
    const el = tgt ? tgt.closest("[data-action]") : null;
    if (!el) return;
    const handler = actions[el.dataset.action];
    if (!handler) return;
    if (el.dataset.action !== "event-close-overlay") event.preventDefault();
    void handler(el, event);
  });
  document.addEventListener("keydown", (event) => {
    const el = event.target;
    if (!(el instanceof HTMLElement)) return;
    if (event.isComposing) {
      // 한글 조합 중 Enter: 조합이 끝나 마지막 글자까지 입력값에 들어간 뒤 처리한다.
      // (바로 처리하면 비운 입력칸에 마지막 글자가 다시 남는다.)
      if (event.key === "Enter") {
        el.addEventListener("compositionend", () => setTimeout(() => onKey(el, "Enter", event), 0), { once: true });
      }
      return;
    }
    onKey(el, event.key, event);
  });
  function onKey(el, key, event) {
    if (el.dataset.noteId !== undefined) {
      if (key === "Enter") {
        commitRoutineNote(el.dataset.noteId);
        el.blur();
      } else if (key === "Escape") {
        S.ui.editingNote = null;
        render();
      }
      return;
    }
    if (key === "Enter" && el.dataset.enter && actions[el.dataset.enter]) {
      if (!event.defaultPrevented) event.preventDefault();
      void actions[el.dataset.enter](el, event);
    } else if (key === "Escape" && el.dataset.escape && actions[el.dataset.escape]) {
      void actions[el.dataset.escape](el, event);
    }
  }
  document.addEventListener("change", (event) => {
    const el = event.target;
    const handler = el?.dataset && changeHandlers[el.dataset.change];
    if (handler) void handler(el, event);
  });
  document.addEventListener("input", (event) => {
    const el = event.target;
    if (el?.dataset?.live === "bulk") {
      S.ui.bulkText[el.dataset.cid] = el.value;
      render();
    }
  });
  document.addEventListener("focusout", (event) => {
    const el = event.target;
    if (el?.dataset?.noteId !== undefined) commitRoutineNote(el.dataset.noteId);
  });
  document.addEventListener("dragover", (event) => {
    if (event.target.closest?.("[data-drop-cid]")) event.preventDefault();
  });
  document.addEventListener("drop", (event) => {
    const el = event.target.closest?.("[data-drop-cid]");
    if (!el) return;
    event.preventDefault();
    const file = event.dataTransfer?.files?.[0];
    if (file) void handleCoverFile(el.dataset.dropCid, file);
  });
}

/* ── 시작 ── */
function boot() {
  bindEvents();
  if (S.confirmed) {
    // 기기에 남은 루틴을 먼저 보여 준다(원본도 localStorage 루틴으로 시작).
    const local = LS.json(`todoRoom:routine:${S.uid}`, null);
    if (local && Array.isArray(local.items)) {
      own.routine.base = getRoutineForStorageLoad({
        stored: local,
        current: { items: [] },
        sameStorageKey: false,
        currentDayKey: S.dayKey,
      });
    }
  } else {
    void loadPickerMembers();
  }
  doRender();
  startLoops();
  void sync();
}

boot();
