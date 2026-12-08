/* ═══════════ 화면 ═══════════
   원본 React 컴포넌트의 마크업과 class 이름을 그대로 따른다(App.css를 그대로 쓰기 위해).
   매번 HTML을 새로 만들고, 바뀐 부분만 실제 DOM에 맞춘다(morph). 그래서 12초마다
   동기화돼도 입력 중인 글자, 포커스, 멤버 카드 스크롤, 애니메이션이 유지된다. */

const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const STATUS_LABEL = { ready: "진행 전", doing: "진행중", done: "완료" };
const todoStatus = (t) => (t.done ? "done" : t.started ? "doing" : "ready");
const avatarOf = (m) => m.avatar || m.nickname?.charAt(0)?.toUpperCase() || "?";
const richText = (text) =>
  parseChallengeItemText(text || "").map((p) => `<span class="ctext-${p.type}">${esc(p.text)}</span>`).join("");
const MEMBER_SNAPSHOT_CACHE_PREFIX = "todoRoom_memberSnapshot";

/* ───────── DOM 맞추기 ───────── */
function sameNode(a, b) {
  if (a.nodeType !== b.nodeType) return false;
  if (a.nodeType !== 1) return true;
  return a.nodeName === b.nodeName && a.getAttribute("data-key") === b.getAttribute("data-key");
}

function syncAttributes(from, to) {
  for (const { name } of Array.from(from.attributes)) {
    if (!to.hasAttribute(name)) from.removeAttribute(name);
  }
  for (const { name, value } of Array.from(to.attributes)) {
    if (from.getAttribute(name) === value) continue;
    from.setAttribute(name, value);
    // 렌더한 기본값이 바뀐 경우에만 입력값을 덮는다 — 사용자가 치는 중인 글자는 둔다.
    if (name === "value" && (from.nodeName === "INPUT" || from.nodeName === "TEXTAREA")) from.value = value;
  }
  if (from.nodeName === "INPUT" && (from.type === "checkbox" || from.type === "radio")) {
    from.checked = to.hasAttribute("checked");
  }
  if (from.nodeName === "SELECT" && to.hasAttribute("data-value")) {
    const v = to.getAttribute("data-value");
    if (from.value !== v) from.value = v;
  }
}

function morphNode(from, to) {
  if (from.nodeType === 3 || from.nodeType === 8) {
    if (from.nodeValue !== to.nodeValue) from.nodeValue = to.nodeValue;
    return;
  }
  syncAttributes(from, to);
  if (from.nodeName === "TEXTAREA") return; // 내용은 사용자가 친 값
  morphChildren(from, to);
  if (from.nodeName === "SELECT" && to.hasAttribute("data-value")) from.value = to.getAttribute("data-value");
}

function morphChildren(from, to) {
  const keyed = new Map();
  for (let n = from.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 1 && n.hasAttribute("data-key")) keyed.set(n.getAttribute("data-key"), n);
  }
  let cursor = from.firstChild;
  for (const next of Array.from(to.childNodes)) {
    const key = next.nodeType === 1 ? next.getAttribute("data-key") : null;
    let match = null;
    if (key !== null) {
      match = keyed.get(key) || null;
      if (match && match.nodeName !== next.nodeName) match = null;
      if (match) keyed.delete(key);
    } else if (cursor && sameNode(cursor, next)) {
      match = cursor;
    }
    if (match) {
      if (match === cursor) cursor = cursor.nextSibling;
      else from.insertBefore(match, cursor);
      morphNode(match, next);
    } else {
      from.insertBefore(next, cursor);
    }
  }
  while (cursor) {
    const nextSibling = cursor.nextSibling;
    from.removeChild(cursor);
    cursor = nextSibling;
  }
}

function morphInto(container, html) {
  const tpl = document.createElement("template");
  tpl.innerHTML = html;
  morphChildren(container, tpl.content);
}

let renderQueued = false;
function render() {
  if (renderQueued) return;
  renderQueued = true;
  queueMicrotask(() => {
    renderQueued = false;
    doRender();
  });
}

function doRender() {
  const root = document.getElementById("root");
  const portal = document.getElementById("portal");
  let model = null;
  if (S.confirmed) {
    model = buildModel();
    noticeChallengeTransitions(model.challenges);
  }
  morphInto(root, renderApp(model));
  morphInto(portal, renderPortal(model));
  if (S.ui.focus) {
    const el = document.querySelector(`[data-k="${CSS.escape(S.ui.focus)}"]`);
    if (el) {
      S.ui.focus = null;
      el.focus();
      if (typeof el.setSelectionRange === "function" && el.type !== "date" && el.type !== "number") {
        const len = el.value.length;
        try { el.setSelectionRange(len, len); } catch { /* 일부 입력 타입은 지원 안 함 */ }
      }
    }
  }
  if (model) saveMemberSnapshot(model);
}

/* ───────── 화면 모델 (원본 App 렌더 직전 계산과 같다) ───────── */
function computeOtherMembers() {
  const R = S.remote;
  if (!R || !R.daily) return [];
  const { uid, nickname } = S;
  const dailyAll = mergeRecordsByNickname(R.daily);
  const { selfCandidates: dailySelf } = chooseSelfRecord(dailyAll, uid, nickname);
  const members = projectMemberCarry(R.daily, S.hist.daily, "daily").filter(
    (m) => m.id !== uid && !hasSameNickname(m, nickname) && !dailySelf.some((s) => s.id === m.id)
  );
  const weeklyAll = mergeWeeklyRecords(R.weeklyByKey);
  const { selfCandidates: weeklySelf } = chooseSelfRecord(weeklyAll, uid, nickname);
  const weeklyMembers = projectMemberCarry(weeklyAll, S.hist.weekly, "weekly", weekStartMsFrom(S.weekKey)).filter(
    (m) => m.id !== uid && !hasSameNickname(m, nickname) && !weeklySelf.some((s) => s.id === m.id)
  );
  const myKey = normalizeNickname(nickname);
  const isSelf = (m) => (uid && m.id === uid) || (myKey && normalizeNickname(m.nickname) === myKey);
  const routineMembers = arr(R.routines)
    .map((d) => ({
      id: d.id,
      nickname: d.nickname || "",
      avatar: d.avatar || "",
      items: arr(d.items),
      doneDate: d.doneDate || "",
      updatedAt: d.updatedAt || null,
    }))
    .filter((m) => normalizeNickname(m.nickname) !== myKey);
  const eventMembers = arr(R.events)
    .map((d) => ({ id: d.id, nickname: d.nickname || "", avatar: d.avatar || "", events: arr(d.events) }))
    .filter((m) => m.id !== uid && !hasSameNickname(m, nickname));
  const tomorrowMembers = arr(R.tomorrows)
    .map((d) => ({
      id: d.id,
      nickname: d.nickname || "",
      avatar: d.avatar || "",
      todos: arr(d.todos),
      setAt: typeof d.setAt === "string" ? d.setAt : "",
    }))
    .filter((m) => m.id !== uid);
  const challengeMembers = arr(S.challengesList)
    .map((d) => ({ id: d.id, nickname: d.nickname || "", avatar: d.avatar || "", challenges: arr(d.challenges) }))
    .filter((m) => m.id !== uid);
  const others = (list) => list.filter((m) => !isSelf(m));
  return attachChallenges(
    attachTomorrows(
      attachEvents(
        attachRoutines(
          mergeDisplayMembers(members, weeklyMembers, others(routineMembers)).filter((m) => !isSelf(m)),
          others(routineMembers),
          S.dayKey
        ),
        others(eventMembers)
      ),
      others(tomorrowMembers),
      S.dayKey
    ),
    others(challengeMembers)
  );
}

function memberSnapshotKey() {
  return `${MEMBER_SNAPSHOT_CACHE_PREFIX}_${S.dayKey}_${S.weekKey}`;
}

let memberSnapshotSaved = "";
function saveMemberSnapshot(model) {
  if (!S.membersReady || model.otherMembers.length === 0) return;
  const snapshot = model.otherMembers.map((member) => ({
    id: member.id,
    nickname: member.nickname || "",
    avatar: member.avatar || "",
    todos: member.todos || [],
    weeklyTodos: member.weeklyTodos || [],
    routineItems: member.routineItems || [],
    routineDoneDate: member.routineDoneDate || "",
    events: member.events || [],
    challenges: member.challenges || [],
    isMe: false,
  }));
  const signature = `${memberSnapshotKey()}:${JSON.stringify(snapshot)}`;
  if (signature === memberSnapshotSaved) return;
  memberSnapshotSaved = signature;
  LS.set(memberSnapshotKey(), JSON.stringify(snapshot));
}

function buildModel() {
  const myDaily = cur("daily");
  const myWeekly = cur("weekly");
  const routine = cur("routine");
  const tomorrow = cur("tomorrow");
  const events = cur("events");
  const challenges = cur("challenges");
  const routineActiveItems = routine.items.filter(isRoutineCountable);
  const routineDoneCount = routineActiveItems.filter((i) => i.done).length;
  const routineTotalCount = routineActiveItems.length;
  const routineNoteTodos = getRoutineNoteTodos(routine.items);
  const routineAllDone =
    routineTotalCount + routineNoteTodos.length > 0 &&
    routineDoneCount === routineTotalCount &&
    routineNoteTodos.every((t) => t.done);
  const effectiveDaily = [...myDaily, ...routineNoteTodos];
  const certRows = buildCertList({
    dailyTodos: effectiveDaily,
    weeklyTodos: myWeekly,
    routineItems: routineActiveItems,
    dayKey: S.dayKey,
  });
  const dailyDoneCount = effectiveDaily.filter((t) => t.done).length;
  const weeklyCountedToday = myWeekly.filter((t) => t.countedAt === S.dayKey);
  const weeklyCountedDoneToday = weeklyCountedToday.filter((t) => t.done).length;
  const badge = getBadge(
    dailyDoneCount + routineDoneCount + weeklyCountedDoneToday,
    effectiveDaily.length + routineTotalCount + weeklyCountedToday.length
  );

  const myNicknameKey = normalizeNickname(S.nickname);
  const isSelfMember = (m) =>
    (S.uid && m.id === S.uid) || (myNicknameKey && normalizeNickname(m.nickname) === myNicknameKey);
  const otherMembers = computeOtherMembers();
  const cached = LS.json(memberSnapshotKey(), []);
  const fallbackOtherMembers = (Array.isArray(cached) ? cached : []).filter((m) => !isSelfMember(m));
  const displayOtherMembers = otherMembers.length > 0 || S.dailyReady ? otherMembers : fallbackOtherMembers;
  const allMembers = [
    {
      id: S.uid,
      nickname: S.nickname,
      avatar: S.avatar,
      todos: myDaily,
      weeklyTodos: myWeekly,
      tomorrowTodos: tomorrow.todos,
      routineItems: routine.items.map((it) => ({ ...it })),
      routineDoneDate: routine.doneDate || S.dayKey,
      events,
      challenges,
      isMe: true,
    },
    ...displayOtherMembers,
  ].sort((a, b) => {
    if (a.isMe !== b.isMe) return a.isMe ? -1 : 1;
    const aTodos = getMemberTodoTotal(a);
    const bTodos = getMemberTodoTotal(b);
    if (aTodos > 0 && bTodos === 0) return -1;
    if (aTodos === 0 && bTodos > 0) return 1;
    return 0;
  });
  const visibleMembers = allMembers.filter((member) => isMemberVisible(member));

  return {
    myDaily,
    myWeekly,
    routine,
    tomorrow,
    events,
    challenges,
    effectiveDaily,
    certRows,
    dailyDoneCount,
    badge,
    routineAllDone,
    closestEvent: pickClosestEvent(events),
    weekEndNotice: getWeekEndNotice(),
    otherMembers,
    displayOtherMembers,
    fallbackOtherMembers,
    visibleMembers,
  };
}

/* ───────── 화면 조각 ───────── */
function renderApp(model) {
  if (!S.confirmed || S.picker.open) return renderPicker();
  const tabBtn = (id, label) =>
    `<button class="tab-btn ${S.tab === id ? "active" : ""}" data-action="tab" data-v="${id}">${label}</button>`;
  const badge = model.badge.emoji
    ? `<span class="my-badge">${esc(model.badge.emoji)} ${esc(model.badge.label)}</span>`
    : "";
  let body;
  if (S.tab === "today") body = renderToday(model);
  else if (S.tab === "challenge") body = renderChallengePanel(model);
  else if (S.tab === "quiz") body = renderQuiz();
  else if (S.tab === "habit") body = renderHabitPanel();
  else body = renderHabitHistory() + renderHistoryPanel();
  return `<main class="room">
<header class="room-header"><h1>TO-DO ROOM</h1><p>${esc(S.dayKey)}</p><div class="my-info"><span class="my-avatar-header">${esc(S.avatar)}</span><span class="my-nickname">${esc(S.nickname)}</span>${badge}</div></header>
<div class="tab-bar">${tabBtn("today", "오늘")}${tabBtn("challenge", "챌린지")}${tabBtn("habit", "해빗")}${tabBtn("history", "기록")}</div>
${body}
</main>`;
}

function renderPicker() {
  const P = S.picker;
  let body;
  if (P.loading && !P.members.length) {
    body = `<p class="setup-desc">멤버를 불러오는 중...</p>`;
  } else if (P.error) {
    body = `<p class="setup-desc">멤버 목록을 불러오지 못했어요</p><button class="btn-primary" data-action="pick-retry">다시 시도</button>`;
  } else if (!P.members.length) {
    body = `<p class="setup-desc">아직 방에 멤버가 없어요</p>`;
  } else {
    const items = P.members.map((m) => {
      const current = S.confirmed && m.nickname === S.nickname;
      return `<button class="member-pick${current ? " current" : ""}" data-key="${esc(m.nickname)}" data-action="pick-member" data-nick="${esc(m.nickname)}" data-avatar="${esc(m.avatar)}" data-uid="${esc(m.uid)}"><span class="member-pick-avatar">${esc(m.avatar)}</span><span class="member-pick-name">${esc(m.nickname)}</span></button>`;
    }).join("");
    body = `<p class="setup-desc">누구인지 골라 주세요</p><div class="member-pick-list">${items}</div>`;
  }
  const cancel = S.confirmed ? `<button class="btn-small" data-action="pick-cancel">취소</button>` : "";
  return `<main class="room"><div class="nickname-setup">
<h1>TO-DO ROOM</h1>
${body}
${cancel}
</div></main>`;
}

function renderTodoItem(todo, { kind, countedToday = false, fromRoutine = false }) {
  const status = todoStatus(todo);
  const cls = `todo-item ${status}${countedToday ? " counted-today" : ""}${todo.oneOff ? " one-off" : ""}${fromRoutine ? " from-routine" : ""}`;
  const ref = fromRoutine
    ? `data-rid="${esc(todo.fromRoutine)}" data-part="${esc(todo.notePart)}"`
    : `data-id="${esc(todo.id)}"`;
  const cycleAction = fromRoutine ? "note-cycle" : `${kind}-cycle`;
  const deleteAction = fromRoutine ? "note-delete" : `${kind}-delete`;
  let extra = "";
  if (fromRoutine) extra += `<span class="todo-routine-tag" title="루틴 detail에서 올라온 항목">루틴</span>`;
  extra += `<span class="todo-status-label ${status}">${STATUS_LABEL[status]}</span>`;
  if (kind === "weekly") {
    extra += `<button type="button" class="todo-count-btn${countedToday ? " active" : ""}" data-action="weekly-count" ${ref} aria-label="${countedToday ? "오늘 카운트 해제" : "오늘 카운트로 표시"}" title="${countedToday ? "오늘 카운트 해제" : "오늘 뱃지 카운트에 포함"}">📌</button>`;
  }
  if (kind === "daily" && !fromRoutine) {
    extra += `<button type="button" class="todo-oneoff-btn${todo.oneOff ? " active" : ""}" data-action="daily-oneoff" ${ref} aria-label="${todo.oneOff ? "이월 켜기" : "오늘만 (이월 안 함)"}" title="${todo.oneOff ? "daily — 내일로 이월 안 됨 (클릭하면 이월)" : "오늘만 — 내일로 이월 안 함으로 표시"}">📅</button>`;
  }
  const key = fromRoutine ? `rt-${todo.fromRoutine}-${todo.notePart}` : `t-${todo.id}`;
  return `<div class="${cls}" data-key="${esc(key)}"><button class="todo-cycle-btn ${status}" data-action="${cycleAction}" ${ref}></button><div class="todo-text">${esc(todo.text)}</div>${extra}<button class="todo-delete" data-action="${deleteAction}" ${ref}>×</button></div>`;
}

// 완수 알림 로그(원본에서 9/27에 뺀 ACTIVITY를 같은 마크업으로)
function renderNoticeLog() {
  if (!S.notices.length) return "";
  return `<div class="noti-log"><div class="noti-log-title">ACTIVITY</div>${S.notices
    .map(
      (n) =>
        `<div class="noti-log-item" data-key="noti-${esc(n.id)}"><span class="noti-log-icon">🎉</span><span class="noti-log-msg">${esc(n.message)}</span></div>`
    )
    .join("")}</div>`;
}

function renderToday(model) {
  const { visibleMembers, fallbackOtherMembers } = model;
  const memberCards = visibleMembers.map((m) => renderMemberCard(m)).join("");
  const skeleton =
    !S.dailyReady && fallbackOtherMembers.length === 0
      ? `<div class="member-loading-card"></div><div class="member-loading-card"></div>`
      : "";

  const dailyList =
    model.effectiveDaily.length === 0
      ? `<div class="empty">아직 투두가 없어요.</div>`
      : `<div class="todo-list">${model.effectiveDaily
          .map((todo) =>
            todo.fromRoutine
              ? renderTodoItem(todo, { kind: "daily", fromRoutine: true })
              : renderTodoItem(todo, { kind: "daily" })
          )
          .join("")}</div>`;

  const tomorrowTodos = model.tomorrow.todos;
  const tomorrowPanel = S.ui.tomorrowOpen
    ? `<div class="tomorrow-panel">
<p class="tomorrow-hint">날짜가 바뀌면 오늘 TO-DO로 자동 이동합니다.<br><span class="tomorrow-hint-routine">[집안일] 빨래 처럼 적으면 그 루틴에 예약됩니다.</span></p>
<div class="todo-input-row"><input data-k="tomorrow-input" data-enter="add-tomorrow" placeholder="내일 할일 미리 입력"><button class="btn-add" data-action="add-tomorrow">추가</button></div>
${
  tomorrowTodos.length === 0
    ? `<div class="empty">내일 투두가 없어요.</div>`
    : `<div class="todo-list tomorrow-list">${tomorrowTodos
        .map(
          (todo) =>
            `<div class="todo-item ready tomorrow-item" data-key="tm-${esc(todo.id)}"><span class="todo-cycle-btn ready tomorrow-disabled" aria-hidden="true"></span><div class="todo-text">${
              todo.routineName ? `<span class="tomorrow-routine-tag">${esc(todo.routineName)}</span>` : ""
            }${esc(todo.text)}</div><button class="todo-delete" data-action="tomorrow-delete" data-id="${esc(todo.id)}" aria-label="삭제">×</button></div>`
        )
        .join("")}</div>`
}
</div>`
    : "";

  const weekly = model.myWeekly;
  const weeklyList =
    weekly.length === 0
      ? `<div class="empty">주간 투두가 없어요.</div>`
      : `<div class="todo-list">${weekly
          .map((todo) => renderTodoItem(todo, { kind: "weekly", countedToday: todo.countedAt === S.dayKey }))
          .join("")}</div>`;

  const certRows = model.certRows;
  const certBody =
    certRows.length === 0
      ? `<div class="cert-empty">오늘 인증할 항목이 없음</div>`
      : `<div class="cert-list">${certRows
          .map(
            (row) =>
              `<div class="cert-item ${row.status}" data-key="${esc(row.key)}"><span class="cert-mark ${row.status}" aria-hidden="true">·</span><span class="cert-text">${esc(row.text)}</span><span class="cert-source ${row.source}">${esc(CERT_SOURCE_LABEL[row.source])}</span></div>`
          )
          .join("")}</div>`;

  return `<div class="room-layout">
<section class="my-panel my-panel-input"><div class="me-card">
<div class="me-card-header"><span class="me-label">내 프로필</span><button class="btn-small" data-action="change-member">멤버 변경</button></div>
<div class="me-nickname-display"><span class="me-avatar-inline">${esc(S.avatar)}</span>${esc(S.nickname)}</div>
<div class="todo-input-row"><input data-k="todo-input" data-enter="add-daily" placeholder="오늘 할일 입력 (예: [집안일] 빨래)"><button class="btn-add" data-action="add-daily">추가</button></div>
</div></section>
<section class="member-panel"><h2>MEMBERS</h2><div class="member-list">${memberCards}${skeleton}</div>${renderNoticeLog()}</section>
<section class="my-panel my-panel-todos">
<div class="todo-panel todo-panel-daily">
<button type="button" class="todo-panel-star" data-action="event-open" aria-label="이벤트 편집">✴︎</button>
<h2>오늘의 TO-DO <span class="count-badge">${model.dailyDoneCount}/${model.effectiveDaily.length}</span></h2>
${
  model.closestEvent
    ? `<div class="event-dday-line"><span class="event-dday-name">${esc(model.closestEvent.event.name)}</span><span class="event-dday-tag">${esc(formatDDay(model.closestEvent.diff))}</span></div>`
    : ""
}
<p class="reset-notice">매일 새벽 2시에 초기화됩니다</p>
${dailyList}
<div class="tomorrow-section">
<button type="button" class="tomorrow-toggle-btn" aria-expanded="${S.ui.tomorrowOpen}" data-action="tomorrow-toggle"><span>미리 세우는 TO-DO${
    tomorrowTodos.length > 0 ? `<span class="tomorrow-count">${tomorrowTodos.length}</span>` : ""
  }</span><span class="tomorrow-chevron">${S.ui.tomorrowOpen ? "▴" : "▾"}</span></button>
${tomorrowPanel}
</div>
</div>
<div class="todo-panel weekly">
<h2>주간 TO-DO <span class="count-badge">${weekly.filter((t) => t.done).length}/${weekly.length}</span>${
    model.weekEndNotice
      ? `<span class="week-end-badge">${esc(model.weekEndNotice.emoji)} ${esc(model.weekEndNotice.text)}</span>`
      : ""
  }</h2>
<div class="todo-input-row"><input data-k="weekly-input" data-enter="add-weekly" placeholder="이번 주 할일 입력"><button class="btn-add" data-action="add-weekly">추가</button></div>
${weeklyList}
</div>
${renderRoutineCard(model)}
</section>
<section class="my-panel my-panel-cert"><div class="todo-panel cert-panel">
<h2>인증 목록 <span class="cert-count">${certRows.filter((r) => r.status === "done").length}/${certRows.length}</span></h2>
${certBody}
</div></section>
</div>`;
}

function renderRoutineDonut(done, total, isComplete) {
  const radius = 14;
  const circumference = 2 * Math.PI * radius;
  const progress = total ? done / total : 0;
  const offset = circumference * (1 - progress);
  return `<svg class="routine-donut${isComplete ? " complete" : ""}" viewBox="0 0 36 36" width="32" height="32" aria-label="${done}/${total}"><circle cx="18" cy="18" r="${radius}" fill="none" stroke="var(--routine-track, #e8eadf)" stroke-width="3.5"></circle><circle cx="18" cy="18" r="${radius}" fill="none" stroke="var(--routine-fill, #6bb38a)" stroke-width="3.5" stroke-linecap="round" stroke-dasharray="${circumference}" stroke-dashoffset="${offset}" transform="rotate(-90 18 18)" style="transition: stroke-dashoffset 0.4s ease;"></circle><text x="18" y="21" text-anchor="middle" font-size="8.5" font-weight="700" fill="currentColor">${isComplete ? "✓" : `${done}/${total}`}</text></svg>`;
}

function renderRoutineItem(item) {
  const isOff = !!item.off;
  const status = isOff ? "off" : item.done ? "done" : item.started ? "doing" : "ready";
  const label = STATUS_LABEL[status];
  const hasNote = Boolean((item.note || "").trim());
  const id = esc(item.id);
  const editing = sameStr(S.ui.editingNote, item.id);
  let note = "";
  if (editing) {
    note = `<input class="routine-note-input" value="${esc(item.note || "")}" data-k="note-${id}" data-note-id="${id}" placeholder="Detail">`;
  } else if (hasNote) {
    note = `<button type="button" class="routine-note-text" data-action="routine-note-edit" data-id="${id}">${esc(item.note)}</button>`;
  }
  return `<div class="routine-item ${status}" data-key="r-${id}"><div class="routine-item-main"><button type="button" class="todo-cycle-btn routine-cycle ${status}" data-action="routine-cycle" data-id="${id}" aria-label="${isOff ? "off — 오늘 카운트에서 빠짐" : label}"${isOff ? " disabled" : ""}></button><span class="routine-text">${esc(item.text)}</span>${
    label ? `<span class="todo-status-label ${status}">${label}</span>` : ""
  }<button type="button" class="routine-off-btn${isOff ? " active" : ""}" data-action="routine-off" data-id="${id}" aria-label="${isOff ? "off 해제 (다시 카운트)" : "off — 카운트에서 빼기"}" title="${isOff ? "off 해제 — 다시 카운트에 포함" : "off — 오늘 카운트에서 빼기"}">off</button><button type="button" class="routine-note-btn${hasNote ? " has-note" : ""}" data-action="routine-note-toggle" data-id="${id}" aria-label="Detail" title="Detail">✎</button><button type="button" class="routine-del" data-action="routine-delete" data-id="${id}" aria-label="삭제">×</button></div>${note}</div>`;
}

function renderRoutineCard(model) {
  const items = model.routine.items;
  const activeItems = items.filter((i) => !i.off);
  const done = activeItems.filter((i) => i.done).length;
  const total = activeItems.length;
  const isComplete = total > 0 && done === total;
  const options = ROUTINE_SECTIONS.map(
    (s) => `<option value="${s.id}"${S.ui.routineSection === s.id ? " selected" : ""}>${s.emoji} ${s.label}</option>`
  ).join("");
  const sections =
    total === 0
      ? `<div class="empty">아직 등록한 루틴이 없어요.</div>`
      : ROUTINE_SECTIONS.map((s) => {
          const sectionItems = items.filter((i) => (i.section || "anytime") === s.id);
          if (sectionItems.length === 0) return "";
          return `<div class="routine-section" data-key="rs-${s.id}"><div class="routine-section-divider"><span>${s.emoji} ${s.label}</span></div><div class="routine-list">${sectionItems
            .map(renderRoutineItem)
            .join("")}</div></div>`;
        }).join("");
  return `<div class="todo-panel routine${model.routineAllDone ? " celebrated" : ""}">
<div class="routine-donut-anchor">${renderRoutineDonut(done, total, isComplete)}</div>
<h2>루틴${isComplete ? `<span class="routine-finish-badge">🌿 완료!</span>` : ""}</h2>
<p class="reset-notice">매일 자정에 체크가 자동으로 풀려요.</p>
<div class="routine-input-row"><select class="routine-section-select" data-change="routine-section" data-value="${esc(S.ui.routineSection)}" aria-label="시간대">${options}</select><input data-k="routine-input" data-enter="add-routine" placeholder="반복할 습관 입력"><button class="btn-add" data-action="add-routine">추가</button></div>
${sections}
</div>`;
}

function renderMiniTodoList(todos) {
  if (!todos.length) return `<div class="mini-empty">아직 투두 없음</div>`;
  return `<div class="member-mini-todos">${todos
    .map((todo) => {
      const st = todoStatus(todo);
      return `<div class="mini-todo"><span class="todo-dot ${st}"></span><span class="${todo.done ? "mini-text done" : "mini-text"}">${esc(todo.text)}</span></div>`;
    })
    .join("")}</div>`;
}

function renderMemberCard(member) {
  const day = S.dayKey;
  const visibleWeeklyTodos = member.weeklyTodos || [];
  const visibleTomorrowTodos = member.tomorrowTodos || [];
  const routineItems = (member.routineItems || []).filter(isRoutineCountable);
  const routineNoteTodos = getRoutineNoteTodos(member.routineItems);
  const routineDisplayItems = (member.routineItems || []).filter((it) => !it.off);
  const memberDailyTodos = [...(member.todos || []), ...routineNoteTodos];
  const dailyDone = memberDailyTodos.filter((t) => t.done).length;
  const weeklyCountedToday = visibleWeeklyTodos.filter((t) => t.countedAt === day);
  const weeklyCountedDoneToday = weeklyCountedToday.filter((t) => t.done).length;
  const routineCounts = ROUTINE_SECTIONS.reduce((acc, s) => {
    acc[s.id] = { done: 0, total: 0 };
    return acc;
  }, {});
  routineDisplayItems.forEach((it) => {
    const s = routineCounts[it.section] ? it.section : "anytime";
    routineCounts[s].total += 1;
    if (isRoutineItemDone(it)) routineCounts[s].done += 1;
  });
  const routineTotal = routineItems.length;
  const routineDoneSum = routineItems.filter((it) => it.done).length;
  const routineAllDone =
    routineTotal + routineNoteTodos.length > 0 &&
    routineDoneSum === routineTotal &&
    routineNoteTodos.every((t) => t.done);
  const totalDone = dailyDone + routineDoneSum + weeklyCountedDoneToday;
  const totalCount = memberDailyTodos.length + routineTotal + weeklyCountedToday.length;
  const badge = getBadge(totalDone, totalCount);
  const mid = String(member.id);
  const routineExpanded = S.ui.memberRoutineOpen.has(mid);
  const tomorrowExpanded = S.ui.memberTomorrowOpen.has(mid);
  const closestEvent = pickClosestEvent(member.events || []);
  const showEventName = closestEvent && shouldShowMemberEventName(closestEvent.event);

  let html = `<div class="member-card ${member.isMe ? "is-me" : ""}" data-key="m-${esc(mid)}" data-scroll-key="m-${esc(mid)}">
<div class="member-head"><div class="member-name-row"><div class="member-avatar">${esc(avatarOf(member))}</div><div><strong>${esc(member.nickname)}${
    member.isMe ? `<span class="me-tag">나</span>` : ""
  }</strong>${badge.emoji ? `<span class="badge">${esc(badge.emoji)} ${esc(badge.label)}</span>` : ""}</div></div><div class="member-count">${totalDone}/${totalCount}</div></div>`;
  if (closestEvent) {
    html += `<div class="member-event-line">${
      showEventName ? `<span class="member-event-name">${esc(closestEvent.event.name)}</span>` : ""
    }<span class="member-event-dday">${esc(formatDDay(closestEvent.diff))}</span></div>`;
  }
  html += `<div class="member-todo-title">TODAY</div>${renderMiniTodoList(memberDailyTodos)}`;
  if (visibleWeeklyTodos.length > 0) {
    html += `<div class="member-todo-title">WEEKLY</div>${renderMiniTodoList(visibleWeeklyTodos)}`;
  }
  if (visibleTomorrowTodos.length > 0) {
    html += `<button type="button" class="member-tomorrow-toggle" data-key="mt-btn-${esc(mid)}" data-action="member-tomorrow" data-id="${esc(mid)}" aria-label="${
      tomorrowExpanded ? "내일 투두 접기" : "내일 투두 펼치기"
    }"><span class="member-tomorrow-chevron">${tomorrowExpanded ? "▴" : "▾"}</span>TOMORROW<span class="member-tomorrow-dot">·</span><span class="member-tomorrow-num">${visibleTomorrowTodos.length}</span></button>`;
    if (tomorrowExpanded) html += `<div class="member-tomorrow-list" data-key="mt-list-${esc(mid)}">${renderMiniTodoList(visibleTomorrowTodos)}</div>`;
  }
  if (routineDisplayItems.length > 0) {
    html += `<div class="member-todo-title member-routine-title" data-key="mr-title-${esc(mid)}">ROUTINE${
      routineAllDone ? `<span class="member-routine-complete"> · 🌿 완료</span>` : ""
    }</div>`;
    const chips = ROUTINE_SECTIONS.map((s) => {
      const c = routineCounts[s.id];
      if (c.total === 0) return "";
      return `<span class="member-routine-chip">${s.emoji} ${c.done}/${c.total}</span>`;
    }).join("");
    html += `<button type="button" class="member-routine-summary${routineExpanded ? " expanded" : ""}" data-key="mr-btn-${esc(mid)}" data-action="member-routine" data-id="${esc(mid)}" aria-label="${
      routineExpanded ? "루틴 접기" : "루틴 펼치기"
    }"><span class="member-routine-counts">${chips}</span><span class="member-routine-toggle">${routineExpanded ? "▴" : "▾"}</span></button>`;
    if (routineExpanded) {
      html += `<div class="member-routine-list" data-key="mr-list-${esc(mid)}">${ROUTINE_SECTIONS.map((s) => {
        const sItems = routineDisplayItems.filter((i) => (i.section || "anytime") === s.id);
        if (!sItems.length) return "";
        return `<div class="member-routine-group"><div class="member-routine-group-label">${s.emoji} ${s.label}</div>${sItems
          .map((it) => {
            const st = isRoutineItemDone(it) ? "done" : it.started ? "doing" : "ready";
            return `<div class="mini-todo ${st}"><span class="todo-dot ${st}"></span><span class="${st === "done" ? "mini-text done" : "mini-text"}">${esc(it.text)}${
              it.note ? `<span class="mini-note"> · ${esc(it.note)}</span>` : ""
            }</span></div>`;
          })
          .join("")}</div>`;
      }).join("")}</div>`;
    }
  }
  return `${html}</div>`;
}

/* ───────── 이벤트(D-day) 팝오버 — 원본처럼 body 쪽(portal)에 띄운다 ───────── */
function renderPortal(model) {
  let html = "";
  if (model && S.tab === "today" && S.ui.eventOpen) html += renderEventPopover(model.events);
  if (model && S.ui.celebrateTitle) {
    html += `<div class="challenge-celebrate-pop" role="status" aria-live="polite"><div class="challenge-celebrate-pop-card"><div class="challenge-celebrate-pop-emoji">🎉</div><div class="challenge-celebrate-pop-title">목표 달성!</div><div class="challenge-celebrate-pop-sub">‘${esc(S.ui.celebrateTitle)}’ 챌린지 완료</div></div></div>`;
  }
  return html;
}

function renderEventPopover(events) {
  const sorted = [...events].sort((a, b) => (a.date || "").localeCompare(b.date || ""));
  const list =
    sorted.length === 0
      ? `<div class="empty">등록된 이벤트가 없어요.</div>`
      : `<div class="event-list">${sorted
          .map((e) => {
            const id = esc(e.id);
            return `<div class="event-row" data-key="ev-${id}"><span class="event-row-name">${esc(e.name)}</span><span class="event-row-date">${esc(e.date)}</span><span class="event-row-dday">${esc(formatDDay(computeDayDiff(e.date)))}</span><button type="button" class="event-row-visibility ${e.isPublic ? "public" : "private"}" data-action="event-visibility" data-id="${id}" aria-label="공개 여부 전환">${e.isPublic ? "공개" : "비공개"}</button><button type="button" class="event-row-del" data-action="event-delete" data-id="${id}" aria-label="이벤트 삭제">×</button></div>`;
          })
          .join("")}</div>`;
  return `<div class="event-popover-overlay" data-action="event-close-overlay"><div class="event-popover" role="dialog" aria-label="이벤트 편집">
<div class="event-popover-head"><span>이벤트</span><button class="event-popover-close" data-action="event-close" aria-label="닫기">×</button></div>
<div class="event-form"><label class="event-public-toggle"><input type="checkbox" data-change="event-public"${S.ui.eventPublic ? " checked" : ""}><span>공개</span></label>
<div class="event-form-row"><input class="event-name-input" data-k="event-name" data-enter="event-add" placeholder="이벤트 이름"><input type="date" data-k="event-date"><button class="event-add-btn" data-action="event-add" aria-label="추가">+</button></div>
</div>
${list}
</div></div>`;
}

/* ───────── 챌린지 ───────── */
function challengeIsComplete(c) {
  const items = (c.items || []).map(normalizeChallengeItem);
  const progress = getChallengeProgress(items, c.goal);
  const checklistComplete = progress.hasChecklist && progress.total > 0 && progress.done >= progress.total;
  return (
    checklistComplete ||
    (progress.hasNumeric && progress.numericMax >= progress.numericGoal && progress.numericGoal > 0)
  );
}

// 원본 ChallengePanel/ChallengeCard의 useEffect: 새로 완료된 순간 축하, 카드 목록 접기.
const celebrateTimers = {};
function noticeChallengeTransitions(challenges) {
  const ui = S.ui;
  const panelNow = new Set(challenges.filter((c) => isChallengeComplete(c)).map((c) => String(c.id)));
  if (ui.prevPanelComplete && S.tab === "challenge") {
    const newlyDone = challenges.find((c) => panelNow.has(String(c.id)) && !ui.prevPanelComplete.has(String(c.id)));
    if (newlyDone) {
      const parsed = parseChallengeTitle(newlyDone.title);
      ui.celebrateTitle = parsed.detailLabel || parsed.goalLabel || newlyDone.title;
      clearTimeout(celebrateTimers.panel);
      celebrateTimers.panel = setTimeout(() => {
        ui.celebrateTitle = null;
        render();
      }, 2800);
    }
  }
  ui.prevPanelComplete = S.tab === "challenge" ? panelNow : null;

  const cardNow = new Map(challenges.map((c) => [String(c.id), challengeIsComplete(c)]));
  if (ui.prevComplete && S.tab === "challenge") {
    cardNow.forEach((complete, id) => {
      if (complete && ui.prevComplete.get(id) === false) {
        ui.celebrating.add(id);
        ui.listExpanded.delete(id);
        clearTimeout(celebrateTimers[id]);
        celebrateTimers[id] = setTimeout(() => {
          ui.celebrating.delete(id);
          render();
        }, 3200);
      }
    });
  }
  ui.prevComplete = S.tab === "challenge" ? cardNow : null;
}

function renderChallengeCard(c) {
  const cid = esc(c.id);
  const items = (c.items || []).map(normalizeChallengeItem);
  const progress = getChallengeProgress(items, c.goal);
  const { hasChecklist, hasNumeric } = progress;
  const showProgressBar = hasChecklist || hasNumeric;
  const complete = challengeIsComplete(c);
  const celebrating = S.ui.celebrating.has(String(c.id));
  const listCollapsed = !S.ui.listExpanded.has(String(c.id));
  const showCoverSlot = hasNumeric && complete;
  const bulkOpen = S.ui.bulkOpen.has(String(c.id));
  const bulkText = S.ui.bulkText[String(c.id)] || "";
  const parsedBulk = parseBulkChallengeInput(bulkText);
  const sectionGroups = groupItemsBySection(items);
  const totalItemCount = sectionGroups.reduce((sum, g) => sum + g.items.length, 0);

  let html = `<div class="challenge-card${complete ? " complete" : ""}${celebrating ? " celebrating" : ""}" data-key="ch-${cid}">`;
  if (celebrating) html += `<div class="challenge-celebrate" aria-live="polite">🎉 목표 달성!</div>`;
  if (showCoverSlot) {
    html += `<div class="challenge-cover-wrap">${
      c.coverUrl
        ? `<div class="challenge-cover-frame"><button type="button" class="challenge-cover" data-action="cover-pick" data-cid="${cid}" data-drop-cid="${cid}" aria-label="표지 변경 (클릭 또는 드롭)"><img src="${esc(safeCoverSrc(c.coverUrl))}" alt=""></button><button type="button" class="challenge-cover-remove" data-action="cover-remove" data-cid="${cid}" aria-label="표지 삭제">×</button></div>`
        : `<button type="button" class="challenge-cover challenge-cover-empty" data-action="cover-pick" data-cid="${cid}" data-drop-cid="${cid}" aria-label="표지 추가 (클릭 또는 드롭)">+ 표지<span class="challenge-cover-hint">드롭/클릭</span></button>`
    }<input type="file" accept="image/*" data-change="cover-file" data-cid="${cid}" style="display: none;"><button type="button" class="challenge-cover-url" data-action="cover-url" data-cid="${cid}">URL로</button></div>`;
  }
  const count = hasNumeric
    ? `${progress.numericMax}/${progress.numericGoal}`
    : hasChecklist
      ? `${progress.done}/${progress.total}`
      : `${progress.done}개`;
  html += `<div class="challenge-card-head"><span class="challenge-card-title">${richText(c.displayTitle || c.title)}</span><span class="challenge-card-count">${esc(count)}</span><button type="button" class="challenge-card-del" data-action="challenge-delete" data-cid="${cid}" aria-label="챌린지 삭제">×</button></div>`;
  if (showProgressBar) {
    html += `<div class="challenge-progress"><div class="challenge-progress-fill" style="width: ${Number(progress.pct) || 0}%;"></div></div>`;
  }
  html += `<div class="challenge-item-input-row"><input class="challenge-item-input" data-k="ch-item-${cid}" data-enter="ch-item-add" data-cid="${cid}" type="${hasNumeric ? "number" : "text"}"${
    hasNumeric ? ` inputmode="numeric"` : ""
  } placeholder="${hasNumeric ? "현재 수치 (예: 250)" : "완료한 항목 (예: 5장 문법)"}"><button type="button" class="challenge-add-btn" data-action="ch-item-add" data-cid="${cid}" aria-label="기록 추가">+</button></div>`;
  if (!hasNumeric) {
    html += `<button type="button" class="challenge-bulk-toggle" data-action="ch-bulk-toggle" data-cid="${cid}">${bulkOpen ? "닫기" : "목차 일괄입력"}</button>`;
  }
  if (!hasNumeric && bulkOpen) {
    html += `<div class="challenge-bulk"><textarea class="challenge-bulk-input" data-k="ch-bulk-${cid}" data-live="bulk" data-cid="${cid}" rows="6" placeholder="${esc(
      "한 줄에 하나씩\n[필사] 처럼 적으면 소제목으로 묶임\n\n예)\n[필사]\n1\n2\n[듣기]\n1\n2"
    )}">${esc(bulkText)}</textarea><button type="button" class="challenge-bulk-submit" data-action="ch-bulk-submit" data-cid="${cid}">${parsedBulk.length}개 등록</button></div>`;
  }
  if (complete && totalItemCount > 0) {
    html += `<button type="button" class="challenge-list-toggle" data-action="ch-list-toggle" data-cid="${cid}" aria-label="${
      listCollapsed ? "목차 펼치기" : "목차 접기"
    }"><span class="challenge-list-chevron">${listCollapsed ? "▾" : "▴"}</span>DONE<span class="challenge-list-dot">·</span><span class="challenge-list-num">${totalItemCount}</span></button>`;
  }
  if (totalItemCount > 0 && !(complete && listCollapsed)) {
    html += `<ul class="challenge-item-list">${sectionGroups
      .map(
        (group) =>
          (group.section ? `<li class="challenge-section-header">${esc(group.section)}</li>` : "") +
          group.items
            .map((it) => {
              const iid = esc(it.id);
              return `<li class="challenge-item-row ${esc(it.kind)}${it.done ? " done" : ""}" data-key="ci-${iid}">${
                hasChecklist
                  ? `<input type="checkbox" class="challenge-item-check" data-change="ch-item-toggle" data-cid="${cid}" data-iid="${iid}"${it.done ? " checked" : ""} aria-label="목차 완료">`
                  : ""
              }<span class="challenge-item-name">${
                hasNumeric && typeof it.value === "number" ? esc(`${it.value}p`) : richText(it.name)
              }</span>${
                it.doneAt
                  ? `<span class="challenge-item-date">${esc(new Date(it.doneAt).toLocaleDateString("ko-KR", { month: "numeric", day: "numeric" }))}</span>`
                  : ""
              }<button type="button" class="challenge-item-del" data-action="ch-item-delete" data-cid="${cid}" data-iid="${iid}" aria-label="기록 삭제">×</button></li>`;
            })
            .join("")
      )
      .join("")}</ul>`;
  }
  return `${html}</div>`;
}

function renderChallengeGroup(group) {
  return group.hasGoal
    ? `<div class="challenge-goal-section" data-key="cg-${esc(group.id)}"><div class="challenge-goal-heading">${esc(group.title)}</div><div class="challenge-goal-cards">${group.challenges
        .map(renderChallengeCard)
        .join("")}</div></div>`
    : group.challenges.map(renderChallengeCard).join("");
}

function renderChallengePanel(model) {
  const ui = S.ui;
  const challenges = model.challenges;
  const goalOptions = ui.goalOptions;
  const selectedGoal = goalOptions.find((o) => o.id === ui.selectedGoalId) || null;
  const activeChallenges = challenges.filter((c) => !isChallengeComplete(c));
  const doneChallenges = challenges.filter((c) => isChallengeComplete(c));
  const challengeGroups = groupChallengeCardsByGoal(activeChallenges);
  const doneGroups = groupChallengeCardsByGoal(doneChallenges);
  const coverDone = (c) => {
    if (!c.coverUrl) return false;
    const p = getChallengeProgress(c.items || [], c.goal);
    return p.hasNumeric && p.numericMax >= p.numericGoal && p.numericGoal > 0;
  };
  const books = challenges.filter(coverDone);

  const goalPicker = ui.customMode
    ? `<div class="challenge-goal-custom"><input class="challenge-goal-input" data-k="goal-custom" data-enter="goal-custom-ok" data-escape="goal-custom-cancel" placeholder="목표명"><button type="button" class="challenge-goal-ok" data-action="goal-custom-ok" aria-label="목표 저장">✓</button><button type="button" class="challenge-goal-back" data-action="goal-custom-cancel" aria-label="취소">×</button></div>`
    : `<select class="challenge-goal-select${ui.selectedGoalId ? "" : " placeholder"}" data-change="goal-select" data-value="${esc(ui.selectedGoalId)}" aria-label="목표"><option value=""${ui.selectedGoalId ? "" : " selected"}>목표</option>${goalOptions
        .map((o) => `<option value="${esc(o.id)}"${o.id === ui.selectedGoalId ? " selected" : ""}>${esc(o.label)}</option>`)
        .join("")}<option value="__new__">+ 새 목표 추가</option></select>`;

  let html = `<div class="challenge-panel"><div class="challenge-add">${goalPicker}${
    !ui.customMode && ui.selectedGoalId
      ? `<button type="button" class="challenge-goal-back" data-action="goal-delete" aria-label="목표 삭제">×</button>`
      : ""
  }<input class="challenge-title-input" data-k="ch-title" data-enter="challenge-add" placeholder="${
    selectedGoal ? "세부 제목을 적거나 바로 +" : "직접 입력 (예: 중국어 교재)"
  }"><input class="challenge-goalnum-input" data-k="ch-goalnum" data-enter="challenge-add" type="number" inputmode="numeric" min="1" placeholder="수치" aria-label="목표 수치 (선택)"><button class="challenge-add-btn" data-action="challenge-add" aria-label="챌린지 추가">+</button></div>
<p class="challenge-hint">목표를 안 고르면 누적형 · 수치 칸을 채우면 진행률 바가 생겨요</p>`;

  if (books.length > 0) {
    html += `<div class="challenge-bookshelf"><div class="challenge-bookshelf-title">📚 완독 서재 · ${books.length}권</div><div class="challenge-bookshelf-row">${books
      .map((b) => {
        const title = esc(String(b.title || "").replace(/[{}()]/g, "").trim());
        return `<div class="bookshelf-book" title="${title}" data-key="bk-${esc(b.id)}"><img src="${esc(safeCoverSrc(b.coverUrl))}" alt="" class="bookshelf-book-cover" loading="lazy"><div class="bookshelf-book-title">${title}</div></div>`;
      })
      .join("")}</div></div>`;
  }

  if (challenges.length === 0) {
    html += `<div class="empty">아직 챌린지가 없어요.</div>`;
  } else {
    html += `<div class="challenge-list">${
      activeChallenges.length === 0
        ? `<div class="empty">진행 중인 챌린지가 없어요.</div>`
        : challengeGroups.map(renderChallengeGroup).join("")
    }</div>`;
    if (doneChallenges.length > 0) {
      html += `<div class="challenge-done-section"><button type="button" class="challenge-done-toggle" data-action="done-toggle"><span class="challenge-done-chevron">${
        ui.doneCollapsed ? "▾" : "▴"
      }</span>✅ 완료 · ${doneChallenges.length}</button>${
        ui.doneCollapsed ? "" : `<div class="challenge-list challenge-done-list">${doneGroups.map(renderChallengeGroup).join("")}</div>`
      }</div>`;
    }
  }

  const others = model.displayOtherMembers.filter((m) => (m.challenges || []).length > 0);
  if (others.length > 0) {
    html += `<div class="challenge-others"><h3 class="challenge-others-title">다른 사람들</h3><div class="challenge-others-list">${others
      .map((m) => {
        const covers = (m.challenges || []).filter(coverDone);
        return `<div class="challenge-other-member" data-key="co-${esc(m.id)}"><div class="challenge-other-member-head"><span class="member-avatar small">${esc(avatarOf(m))}</span><strong>${esc(m.nickname)}</strong></div>${
          covers.length
            ? `<div class="challenge-other-covers">${covers
                .map((c) => `<img src="${esc(safeCoverSrc(c.coverUrl))}" alt="" class="challenge-other-cover" title="${esc(c.title)}" loading="lazy">`)
                .join("")}</div>`
            : ""
        }<div class="challenge-other-rows">${groupChallengesByGoal(m.challenges || [])
          .map((c) => {
            const p = getChallengeProgress(c.items || []);
            return `<div class="challenge-other-row"><span class="challenge-other-title">${richText(c.title)}</span><span class="challenge-other-count">${
              esc(p.hasChecklist ? `${p.done}/${p.total}` : `${p.done}개`)
            }</span>${
              p.hasChecklist
                ? `<div class="challenge-other-bar"><div class="challenge-other-bar-fill" style="width: ${Number(p.pct) || 0}%;"></div></div>`
                : ""
            }</div>`;
          })
          .join("")}</div></div>`;
      })
      .join("")}</div></div>`;
  }
  return `${html}</div>`;
}

/* ───────── 퀴즈: 문제은행(수 MB)이 원본 앱 번들에 들어 있어 라이트 버전에선 원본으로 보낸다 ───────── */
function renderQuiz() {
  return `<div class="history-panel"><h2>퀴즈</h2><div class="empty">퀴즈는 문제은행이 커서 라이트 버전에는 넣지 않았어요.<br><br><a href="https://todo-room-dfb69.web.app" target="_blank" rel="noopener" style="color: #fff; font-weight: 700;">원본 TO-DO ROOM에서 풀기 →</a></div></div>`;
}

/* ───────── 해빗(라이트 전용) ───────── */
function renderHabitCells(doneDays, ym, todayDay) {
  const total = daysInMonth(ym);
  const filled = new Set(arr(doneDays).map(Number));
  let cells = "";
  for (let d = 1; d <= total; d += 1) {
    let cls = "habit-cell";
    if (filled.has(d)) cls += " done";
    if (d === todayDay) cls += " today";
    else if (todayDay && d > todayDay) cls += " future";
    cells += `<span class="${cls}">${d}</span>`;
  }
  return `<div class="habit-cells" aria-hidden="true">${cells}</div>`;
}

const monthLabel = (ym) => {
  const [y, m] = ym.split("-");
  return y === S.dayKey.slice(0, 4) ? `${Number(m)}월` : `${y}년 ${Number(m)}월`;
};

function renderHabitRow(habit, monthDone, ym, todayDay, editable) {
  const id = String(habit.id);
  const days = arr(monthDone[id]);
  const total = daysInMonth(ym);
  const editing = editable && sameStr(S.ui.habitEditing, id);
  const name = editing
    ? `<input class="habit-edit-input" data-k="habit-edit-${esc(id)}" data-id="${esc(id)}" data-enter="habit-save" data-escape="habit-cancel" value="${esc(habit.name)}" aria-label="해빗 이름"><button type="button" class="btn-small" data-action="habit-save" data-id="${esc(id)}">저장</button>`
    : `<span class="habit-name">${esc(habit.name)}</span>`;
  const tools = editable && !editing
    ? `<button type="button" class="habit-icon-btn" data-action="habit-edit" data-id="${esc(id)}" aria-label="이름 고치기">✎</button><button type="button" class="todo-delete" data-action="habit-delete" data-id="${esc(id)}" aria-label="해빗 삭제">×</button>`
    : "";
  return `<div class="habit-row" data-key="hb-${esc(ym)}-${esc(id)}"><div class="habit-head">${name}<span class="habit-count">${days.length}/${total}</span>${tools}</div>${renderHabitCells(days, ym, todayDay)}</div>`;
}

function renderHabitPanel() {
  const ym = monthOf(S.dayKey);
  const value = cur("habits");
  const monthDone = value.months?.[ym]?.done || {};
  const habitNames = new Set(value.habits.map((h) => habitKey(h.name)));
  const routineNames = [];
  cur("routine").items.forEach((it) => {
    const text = String(it.text ?? "").trim();
    if (text && !routineNames.some((n) => habitKey(n) === habitKey(text))) routineNames.push(text);
  });
  const options = routineNames
    .map((n) => `<option value="${esc(n)}"${habitNames.has(habitKey(n)) ? " disabled" : ""}>${esc(n)}</option>`)
    .join("");
  let list;
  if (!own.habits.known) {
    list = `<div class="member-loading"><div class="member-loading-card"></div></div>`;
  } else if (!value.habits.length) {
    list = `<div class="empty">아직 해빗이 없어요. 루틴 항목 이름을 적거나 골라서 추가해 보세요.</div>`;
  } else {
    list = `<div class="habit-list">${value.habits.map((h) => renderHabitRow(h, monthDone, ym, dayOf(S.dayKey), true)).join("")}</div>`;
  }
  return `<div class="room-layout"><div class="todo-panel habit-panel">
<h2>해빗 <span class="count-badge">${esc(monthLabel(ym))}</span></h2>
<p class="reset-notice">그날 같은 이름의 루틴이나 오늘의 TO-DO를 완료하면 칸이 저절로 채워져요.</p>
<div class="habit-input-row"><select class="routine-section-select habit-routine-select" data-change="habit-pick" data-value="" aria-label="루틴에서 고르기"><option value="">루틴 ▾</option>${options}</select><input data-k="habit-input" data-enter="add-habit" placeholder="해빗 이름 (루틴 항목)"><button class="btn-add" data-action="add-habit">추가</button></div>
${list}
</div></div>`;
}

// 기록 탭: 지난달 해빗 칸(달이 바뀌면 이쪽으로 넘어온다)
function renderHabitHistory() {
  const currentYm = monthOf(S.dayKey);
  const months = cur("habits").months || {};
  const past = Object.keys(months)
    .filter((ym) => /^\d{4}-\d{2}$/.test(ym) && ym < currentYm && arr(months[ym]?.habits).length)
    .sort()
    .reverse();
  if (!past.length) return "";
  const open = past.includes(S.ui.habitMonth) ? S.ui.habitMonth : null;
  const chips = past
    .map((ym) => `<button class="history-date-btn ${open === ym ? "active" : ""}" data-action="habit-month" data-v="${esc(ym)}">${esc(monthLabel(ym))}</button>`)
    .join("");
  const body = open
    ? `<div class="habit-list habit-history-list">${arr(months[open].habits)
        .map((h) => renderHabitRow(h, months[open].done || {}, open, 0, false))
        .join("")}</div>`
    : "";
  return `<div class="history-panel habit-history-panel"><h2>지난 해빗</h2><div class="history-dates">${chips}</div>${body}</div>`;
}

/* ───────── 기록 ───────── */
function renderHistoryPanel() {
  const dates = arr(S.remote?.historyDates)
    .map((d) => d.date)
    .filter(Boolean)
    .sort()
    .filter((d) => d !== S.dayKey);
  const { date: selectedDate, data, weeklyData } = S.historyView;
  const map = new Map();
  (data || []).forEach((m) => {
    map.set(m.nickname || m.id, { ...m, todos: m.todos || [], weeklyTodos: [] });
  });
  (weeklyData || []).forEach((m) => {
    const key = m.nickname || m.id;
    if (map.has(key)) map.get(key).weeklyTodos = m.todos || [];
    else map.set(key, { ...m, todos: [], weeklyTodos: m.todos || [] });
  });
  const mergedMembers = Array.from(map.values()).filter((m) => m.todos.length > 0 || m.weeklyTodos.length > 0);

  let html = `<div class="history-panel"><h2>과거 기록</h2>`;
  if (dates.length === 0) {
    html += `<div class="empty">아직 과거 기록이 없어요.</div>`;
  } else {
    const byMonth = dates.reduce((acc, date) => {
      const month = date.slice(0, 7);
      (acc[month] = acc[month] || []).push(date);
      return acc;
    }, {});
    html += `<div class="history-months">${Object.entries(byMonth)
      .map(
        ([month, monthDates]) =>
          `<div class="history-month-group" data-key="hm-${esc(month)}"><div class="history-month-label">${parseInt(month.slice(5), 10)}월</div><div class="history-dates">${monthDates
            .map(
              (date) =>
                `<button class="history-date-btn ${selectedDate === date ? "active" : ""}" data-action="history-select" data-v="${esc(date)}">${parseInt(date.slice(8), 10)}일</button>`
            )
            .join("")}</div></div>`
      )
      .join("")}</div>`;
  }
  if (selectedDate) {
    const todoRows = (todos) =>
      `<div class="history-todos">${todos
        .map((t) => `<div class="history-todo ${t.done ? "done" : ""}"><span class="history-check">${t.done ? "✓" : "○"}</span>${esc(t.text)}</div>`)
        .join("")}</div>`;
    html += `<div class="history-content"><h3>${esc(selectedDate)} 기록</h3>${
      mergedMembers.length === 0
        ? `<div class="empty">${data === null ? "불러오는 중..." : "해당 날짜에 기록이 없어요."}</div>`
        : mergedMembers
            .map(
              (member) =>
                `<div class="history-member" data-key="hmb-${esc(member.id)}"><div class="history-member-name"><div class="member-avatar small">${esc(avatarOf(member))}</div><strong>${esc(member.nickname)}</strong><span class="history-count">${member.todos.filter((t) => t.done).length}/${member.todos.length} 완료</span></div>${
                  member.todos.length > 0 ? todoRows(member.todos) : ""
                }${member.weeklyTodos.length > 0 ? `<div class="history-section-label">주간</div>${todoRows(member.weeklyTodos)}` : ""}</div>`
            )
            .join("")
    }</div>`;
  }
  return `${html}</div>`;
}
