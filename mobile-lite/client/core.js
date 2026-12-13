/* ═══════════ 상태 · 저장 · 동기화 ═══════════
   원본 React 앱은 Firestore 실시간 구독으로 화면을 맞춘다. 라이트 버전은
   Flask 서버를 통해 주기적으로 읽어 오고(sync), 내 문서는 "조작(op) 대기열"로 쓴다.

   - 화면에 보이는 내 목록 = 서버에서 확인된 문서(base) 위에 아직 저장 안 된 조작을
     차례로 적용한 결과다.
   - 저장은 문서 통째로(원본 setDoc과 같다) 하되, 서버가 updateTime을 비교한다.
     그 사이 다른 기기(원본 앱 포함)가 문서를 바꿨으면 덮어쓰지 않고 최신 문서를
     받아서 내 조작을 그 위에 다시 적용한 뒤 저장한다. 그래서 휴대폰과 PC를 같이
     써도 서로의 변경을 지우지 않는다. */

const POLL_MS = 12000;
const HISTORY_REFRESH_MS = 10 * 60 * 1000;
const HISTORY_DAYS = 40;

const LS = {
  get(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  },
  set(key, value) {
    try { localStorage.setItem(key, value); } catch { /* 저장 공간이 막혀도 앱은 계속 쓴다 */ }
  },
  del(key) {
    try { localStorage.removeItem(key); } catch { /* 무시 */ }
  },
  json(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  },
};

function uuid4() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    try { return crypto.randomUUID(); } catch { /* http에서는 없을 수 있다 */ }
  }
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function getUid() {
  let uid = LS.get("todoRoom_uid");
  if (!isValidUid(uid)) {
    uid = uuid4();
    LS.set("todoRoom_uid", uid);
  }
  return uid;
}

function shiftDateKey(dateKey, days) {
  const d = new Date(`${dateKey}T12:00:00`);
  d.setDate(d.getDate() + days);
  return formatLocalDateKey(d);
}

const sameStr = (a, b) => a != null && b != null && String(a) === String(b);
const arr = (v) => (Array.isArray(v) ? v : []);
const jsonEq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* ───────── 전역 상태 ───────── */
const savedNickname = LS.get("todoRoom_nickname") || "";
const savedAvatar = LS.get("todoRoom_avatar") || "";

const S = {
  uid: getUid(),
  nickname: savedNickname,
  avatar: savedAvatar,
  confirmed: !!savedNickname,
  nickInput: savedNickname,
  // 닉네임 입력 대신 방에 있는 멤버 중에서 골라 들어간다(피클 안에서만 쓰는 버전).
  picker: { open: false, loading: false, error: false, members: [] },
  avatarPick: savedAvatar || AVATAR_LIST[0],
  dayKey: todayKey(),
  weekKey: weekKey(),
  legacyKey: legacyWeekKey(),
  tab: "today",
  remote: null, // 마지막으로 읽어 온 방 전체 상태
  challengesList: null,
  hist: { daily: [], weekly: [], key: "", at: 0 },
  dailyReady: false,
  membersReady: false,
  carryReady: false,
  carryFor: "",
  weeklyResetFor: "",
  presenceKey: "",
  reconnectFor: "",
  routineLoaded: false,
  routineCarry: null, // 닉네임을 바꿀 때 새 루틴 문서로 옮겨 갈 기존 루틴
  moving: false,
  historyView: { date: null, data: null, weeklyData: null, autoLoaded: false },
  notices: [], // 오늘 완수 알림 최근 3건(ACTIVITY)
  ui: {
    habitEditing: null, // 이름을 고치는 중인 해빗 id
    habitMonth: null, // 기록 탭에서 펼친 지난달(YYYY-MM)
    tomorrowOpen: false,
    eventOpen: false,
    eventPublic: false,
    routineSection: "morning",
    editingNote: null,
    focus: null,
    memberRoutineOpen: new Set(),
    memberTomorrowOpen: new Set(),
    // 챌린지
    goalOptions: loadGoalOptions(),
    selectedGoalId: "",
    customMode: false,
    doneCollapsed: true,
    bulkOpen: new Set(),
    bulkText: {},
    listExpanded: new Set(),
    celebrating: new Set(),
    celebrateTitle: null,
    prevComplete: null, // 챌린지 id → 완료 여부 (카드 축하 연출용)
    prevPanelComplete: null,
  },
};

function loadGoalOptions() {
  const parsed = LS.json("todoRoom_challengeGoalOptions", []);
  return Array.isArray(parsed) ? normalizeChallengeGoalOptions(parsed) : [];
}

function saveGoalOptions(options) {
  LS.set("todoRoom_challengeGoalOptions", JSON.stringify(normalizeChallengeGoalOptions(options)));
}

/* ───────── 서버 호출 ───────── */
async function api(path, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  let data = null;
  try { data = await res.json(); } catch { /* 본문 없음 */ }
  if (!res.ok || !data) {
    const error = new Error((data && data.error) || `HTTP ${res.status}`);
    error.status = res.status;
    throw error;
  }
  return data;
}

/* ───────── 내 문서(조작 대기열) ───────── */
const KINDS = ["daily", "weekly", "routine", "tomorrow", "events", "challenges", "habits"];
const DEFAULTS = {
  daily: () => [],
  weekly: () => [],
  routine: () => ({ items: [], doneDate: "" }),
  tomorrow: () => ({ todos: [], setAt: "" }),
  events: () => [],
  challenges: () => [],
  habits: () => ({ habits: [], months: {} }),
};

function extract(kind, doc) {
  if (!doc) return DEFAULTS[kind]();
  switch (kind) {
    case "daily":
    case "weekly":
      return arr(doc.todos);
    case "routine":
      return { items: arr(doc.items), doneDate: doc.doneDate || "" };
    case "tomorrow":
      return { todos: arr(doc.todos), setAt: typeof doc.setAt === "string" ? doc.setAt : "" };
    case "events":
      return arr(doc.events);
    case "challenges":
      return arr(doc.challenges);
    case "habits":
      return {
        habits: arr(doc.habits),
        months: doc.months && typeof doc.months === "object" && !Array.isArray(doc.months) ? doc.months : {},
      };
    default:
      return null;
  }
}

function freshOwn(kind) {
  return {
    kind, base: DEFAULTS[kind](), ut: null, uk: "", known: false, queue: [], saving: false, timer: 0,
    fails: 0, conflicts: 0, rejects: 0,
    // 사본 문서(같은 닉네임의 다른 uid 문서, 주간 legacy 키 문서) 중 내용을 이미 반영한 버전.
    // 서버는 이 버전과 지금 문서가 같을 때만 사본을 덮어쓴다. { 경로: updateTime }
    acks: {},
    copyRounds: 0,
  };
}

const own = {};
KINDS.forEach((k) => { own[k] = freshOwn(k); });

function cur(kind) {
  const o = own[kind];
  return o.queue.reduce((value, op) => op.fn(value), o.base);
}

function resetOwn(kind) {
  const prev = own[kind];
  if (prev.timer) clearTimeout(prev.timer);
  prev.queue.forEach((op) => op.resolve(false));
  own[kind] = freshOwn(kind);
}

// 서버 문서를 받아들인다. 이미 본 것보다 오래된 문서면 무시한다.
function adoptDoc(kind, doc, { force = false } = {}) {
  const o = own[kind];
  if (!doc) {
    o.base = DEFAULTS[kind]();
    o.ut = null;
    o.uk = "";
    o.known = true;
    return true;
  }
  if (!force && o.known && o.uk && (!doc._uk || doc._uk <= o.uk)) return false;
  o.base = extract(kind, doc);
  o.ut = doc._ut || null;
  o.uk = doc._uk || "";
  o.known = true;
  return true;
}

// 화면을 바꾸는 유일한 통로. fn은 값을 받아 새 값을 돌려주는 순수 함수여야 한다
// (충돌이 나면 최신 문서 위에 다시 적용된다). 저장이 확인되면 true로 풀린다.
function mutate(kind, fn, { tag = "", force = false } = {}) {
  return new Promise((resolve) => {
    own[kind].queue.push({ fn, resolve, tag, force });
    afterLocalChange(kind);
    scheduleSave(kind, 0);
  });
}

function afterLocalChange(kind) {
  if (kind === "routine") LS.set(`todoRoom:routine:${S.uid}`, JSON.stringify(cur("routine")));
  if (kind === "daily" || kind === "routine" || kind === "habits") maybeSyncHabits();
  render();
}

function scheduleSave(kind, delay) {
  const o = own[kind];
  if (o.saving || o.timer) return;
  o.timer = setTimeout(() => {
    o.timer = 0;
    void saveKind(kind);
  }, delay);
}

function canSave(kind) {
  if (!S.confirmed || !S.nickname || !S.remote) return false;
  if (!own[kind].known) return false; // 서버 문서를 한 번은 봐야 비교 저장을 할 수 있다
  if ((kind === "routine" || kind === "habits") && !routineDocIdFor(S.nickname)) return false;
  return true;
}

/* ───────── 사본 문서(같은 닉네임의 다른 uid 문서 · 주간 legacy 키) ─────────
   원본처럼 저장할 때 사본도 같은 내용으로 맞추되, 서버는 내가 아는 버전일 때만 덮어쓴다.
   모르는 내용이 있으면(다른 기기가 그 문서에 적었다) 쓰지 않고 돌려주고, 여기서 내 목록에
   병합한 뒤 다시 저장한다. 그래서 다른 기기가 적은 항목이 조용히 사라지지 않는다. */
const COPY_KINDS = new Set(["daily", "weekly", "events"]);
const MAX_COPY_ROUNDS = 4;

function copyCollections(kind) {
  if (kind === "daily") return [`daily/${S.dayKey}/users`];
  if (kind === "weekly") return S.legacyKey === S.weekKey
    ? [`weekly/${S.weekKey}/users`]
    : [`weekly/${S.weekKey}/users`, `weekly/${S.legacyKey}/users`];
  if (kind === "events") return ["events"];
  return [];
}

function remoteListFor(col) {
  const R = S.remote;
  if (!R) return [];
  if (col === `daily/${S.dayKey}/users`) return arr(R.daily);
  if (col === "events") return arr(R.events);
  const m = /^weekly\/(.+)\/users$/.exec(col);
  return m ? arr(R.weeklyByKey[m[1]]) : [];
}

const isLegacyCol = (col) => S.legacyKey !== S.weekKey && col === `weekly/${S.legacyKey}/users`;

// 서버에 알려 줄 사본 버전: 내용을 반영한 버전(acks) + 마지막으로 읽은 목록에서 내용이
// 내 확인된 문서와 똑같은 사본(덮어써도 잃을 것이 없다).
function copyVersions(kind) {
  const o = own[kind];
  if (!COPY_KINDS.has(kind)) return {};
  const versions = {};
  copyCollections(kind).forEach((col) => {
    const legacy = isLegacyCol(col);
    remoteListFor(col).forEach((d) => {
      const isCopy = legacy && d.id === S.uid
        ? true
        : d.id !== S.uid && isValidUid(d.id) && d.nickname === S.nickname;
      if (!isCopy || !d._ut) return;
      const path = `${col}/${d.id}`;
      if (jsonEq(extract(kind, d), o.base)) versions[path] = d._ut;
    });
  });
  Object.entries(o.acks).forEach(([path, ut]) => {
    if (!versions[path]) versions[path] = ut;
  });
  return versions;
}

// 3방향 병합(조상 = 이번 저장 전 확인된 내 목록). 지우기는 옮기지 않는다 — 오래된 사본이
// 내 항목을 지우는 일이 없도록, 잃는 쪽보다 남는 쪽을 택한다.
//  - 사본에만 있고 조상에도 없던 항목 → 다른 기기가 새로 적은 것: 붙인다.
//  - 사본에만 있고 조상에는 있던 항목 → 내가 지운 것: 그대로 둔다.
//  - 둘 다 있는데 내 쪽은 조상 그대로, 사본은 바뀜 → 사본 쪽을 쓴다.
const itemKey = (item) => (item && item.id != null ? `id:${String(item.id)}` : `j:${JSON.stringify(item)}`);

function mergeCopyList(mine, ancestor, theirs) {
  const anc = new Map(arr(ancestor).map((x) => [itemKey(x), x]));
  const their = new Map(arr(theirs).map((x) => [itemKey(x), x]));
  const mineKeys = new Set();
  const out = arr(mine).map((item) => {
    const k = itemKey(item);
    mineKeys.add(k);
    const t = their.get(k);
    const a = anc.get(k);
    if (t && a && jsonEq(item, a) && !jsonEq(t, a)) return t;
    return item;
  });
  their.forEach((t, k) => {
    if (!mineKeys.has(k) && !anc.has(k)) out.push(t);
  });
  return out;
}

// /api/save가 돌려준 사본 결과를 받아들인다.
function adoptCopyResult(kind, o, dups, ancestor, ancestorUk) {
  if (!dups || !COPY_KINDS.has(kind)) return;
  Object.entries(dups.written || {}).forEach(([path, ut]) => {
    if (ut) o.acks[path] = ut;
  });
  const newer = Object.entries(dups.newer || {});
  if (!newer.length) {
    o.copyRounds = 0;
    return;
  }
  o.copyRounds += 1;
  const legacyOwn = S.legacyKey !== S.weekKey ? `weekly/${S.legacyKey}/users/${S.uid}` : "";
  const theirsList = [];
  newer.forEach(([path, doc]) => {
    if (!doc) return;
    if (doc._ut) o.acks[path] = doc._ut;
    // legacy 키의 내 문서가 내 문서보다 오래됐으면 지난 내용(예: 주간 리셋 전)이다 → 병합하지 않고 덮어쓴다.
    if (path === legacyOwn && (!doc._uk || doc._uk <= ancestorUk)) {
      theirsList.push(null);
      return;
    }
    theirsList.push(extract(kind, doc));
  });
  const merge = (value) => theirsList.reduce((v, theirs) => (theirs ? mergeCopyList(v, ancestor, theirs) : v), value);
  const now = cur(kind);
  const merged = merge(now);
  const copiesDiffer = theirsList.some((theirs) => theirs === null || !jsonEq(theirs, merged));
  if (jsonEq(merged, now) && !copiesDiffer) return;
  if (o.copyRounds > MAX_COPY_ROUNDS) {
    // 다른 기기가 계속 쓰는 중이다. 병합만 하고 사본 맞추기는 다음 저장에 맡긴다.
    if (!jsonEq(merged, now)) void mutate(kind, merge, { tag: "copyMerge" });
    return;
  }
  // 병합 결과가 내 목록과 같아도 사본이 다르면 한 번 더 저장해 사본을 맞춘다(force).
  void mutate(kind, merge, { tag: "copyMerge", force: true });
}

async function saveKind(kind) {
  const o = own[kind];
  if (o.saving || !o.queue.length) return;
  if (!canSave(kind)) {
    scheduleSave(kind, 1500);
    return;
  }
  const batch = o.queue.slice();
  const value = batch.reduce((v, op) => op.fn(v), o.base);
  if (!batch.some((op) => op.force) && jsonEq(value, o.base)) {
    o.queue.splice(0, batch.length);
    batch.forEach((op) => op.resolve(true));
    render();
    return;
  }
  o.saving = true;
  let retryDelay = 0;
  const ancestor = o.base;
  const ancestorUk = o.uk;
  const primaryOnly = batch.every((op) => op.tag === "carry");
  try {
    const res = await api("api/save", {
      kind,
      uid: S.uid,
      nickname: S.nickname,
      avatar: S.avatar,
      day: S.dayKey,
      week: S.weekKey,
      legacyWeek: S.legacyKey,
      // 자동 이월/주간 리셋만 담긴 저장은 원본처럼 내 현재 문서만 쓴다
      // (같은 닉네임 중복 문서·주간 legacy 키는 다음 일반 저장 때 맞춰진다).
      primaryOnly,
      value,
      expect: o.ut ? { updateTime: o.ut } : { exists: false },
      versions: primaryOnly ? {} : copyVersions(kind),
    });
    if (own[kind] !== o) return; // 사용자/날짜가 바뀌어 대기열이 새로 시작됨
    if (res.ok) {
      adoptDoc(kind, res.doc, { force: true });
      o.queue.splice(0, batch.length);
      batch.forEach((op) => op.resolve(true));
      o.fails = 0;
      o.rejects = 0;
      o.conflicts = 0;
      if (kind === "weekly" || kind === "daily") bumpOwnRecord(kind, res.doc);
      adoptCopyResult(kind, o, res.dups, ancestor, ancestorUk);
    } else {
      // 다른 기기가 먼저 바꿨다 → 최신 문서 위에 내 조작을 다시 얹어 저장
      adoptDoc(kind, res.doc, { force: true });
      o.conflicts += 1;
      if (o.conflicts > 6) retryDelay = 3000;
    }
  } catch (error) {
    if (own[kind] !== o) return;
    const status = Number(error && error.status) || 0;
    // 400 같은 요청 오류는 몇 번을 다시 보내도 같다. 무한 재시도 대신 세 번째에 이 묶음을 버린다
    // (408 시간 초과·429 과부하는 일시적이라 계속 재시도한다).
    if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
      o.rejects += 1;
      if (o.rejects >= 3) {
        console.error("save rejected; dropping changes", kind, status, error);
        o.queue.splice(0, batch.length);
        batch.forEach((op) => op.resolve(false));
        o.rejects = 0;
        o.fails = 0;
      } else {
        retryDelay = 2000 * o.rejects;
      }
    } else {
      o.fails += 1;
      retryDelay = Math.min(30000, 1000 * 2 ** Math.min(o.fails, 5));
    }
    console.warn("save failed", kind, error);
  } finally {
    o.saving = false;
  }
  if (own[kind] !== o) return;
  if (kind === "routine") LS.set(`todoRoom:routine:${S.uid}`, JSON.stringify(cur("routine")));
  maybeSyncHabits();
  render();
  if (o.queue.length) scheduleSave(kind, retryDelay);
}

// 방 목록(멤버 계산용) 안의 내 문서도 방금 저장한 것으로 바꿔 둔다.
function bumpOwnRecord(kind, doc) {
  if (!S.remote || !doc) return;
  if (kind === "daily") {
    S.remote.daily = [...arr(S.remote.daily).filter((d) => d.id !== doc.id), doc];
  } else {
    const list = arr(S.remote.weeklyByKey[S.weekKey]);
    S.remote.weeklyByKey[S.weekKey] = [...list.filter((d) => d.id !== doc.id), doc];
  }
}

function hasUnsaved() {
  return KINDS.some((k) => own[k].queue.length > 0 || own[k].saving);
}

/* ───────── 원격 상태 받아들이기 ───────── */
function mergeWeeklyRecords(weeklyByKey) {
  const merged = new Map();
  Object.values(weeklyByKey || {}).forEach((records) => {
    arr(records).forEach((record) => {
      const existing = merged.get(record.id);
      merged.set(record.id, existing ? chooseFresherRecord(existing, record) : record);
    });
  });
  return Array.from(merged.values());
}

function adoptOwnFromRemote() {
  const R = S.remote;
  if (!R) return;
  const { uid, nickname } = S;

  // 오늘
  if (R.daily) {
    const mine = R.daily.find((d) => d.id === uid);
    if (mine) adoptDoc("daily", mine);
    else if (!own.daily.ut) {
      const { preferred } = chooseSelfRecord(mergeRecordsByNickname(R.daily), uid, nickname);
      own.daily.base = preferred ? arr(preferred.todos) : own.daily.known ? own.daily.base : [];
      own.daily.known = true;
    }
  }

  // 주간: 이번 주 키와 legacy(UTC) 키 두 문서 중 최신을 보고, 비교 저장은 이번 주 문서로
  if (R.weeklyByKey[S.weekKey] && R.weeklyByKey[S.legacyKey]) {
    const curDoc = R.weeklyByKey[S.weekKey].find((d) => d.id === uid) || null;
    const legDoc = S.legacyKey === S.weekKey ? null : R.weeklyByKey[S.legacyKey].find((d) => d.id === uid) || null;
    const o = own.weekly;
    if (curDoc || legDoc) {
      const fresher = chooseFresherRecord(curDoc, legDoc);
      const syncKey = [curDoc?._uk || "", legDoc?._uk || ""].sort().pop();
      if (!o.known || syncKey > o.uk) {
        o.base = arr(fresher.todos);
        o.ut = curDoc?._ut || null;
        o.uk = syncKey;
        o.known = true;
      }
    } else if (!o.ut) {
      const { preferred } = chooseSelfRecord(mergeWeeklyRecords(R.weeklyByKey), uid, nickname);
      o.base = preferred ? arr(preferred.todos) : o.known ? o.base : [];
      o.known = true;
    }
  }

  // 해빗(라이트 전용): 루틴처럼 닉네임 기준 문서. 루틴 날짜 넘김보다 먼저 받아 둔다.
  if (R.habitsDoc !== undefined) {
    if (R.habitsDoc) adoptDoc("habits", R.habitsDoc);
    else if (!own.habits.ut) own.habits.known = true;
  }

  // 루틴: 닉네임 기준 문서(nick_<닉네임>)
  if (R.routines) {
    const docId = routineDocIdFor(nickname);
    const mine = R.routines.find((d) => d.id === docId);
    const o = own.routine;
    if (mine) {
      adoptDoc("routine", mine);
    } else if (!o.ut && !o.known) {
      // 문서가 아직 없으면(최초/닉네임 변경) 로컬 루틴을 올려 문서를 만든다.
      const local = S.routineCarry || LS.json(`todoRoom:routine:${uid}`, null);
      o.base = { items: arr(local?.items), doneDate: local?.doneDate || "" };
      o.known = true;
      if (o.base.items.length) void mutate("routine", (r) => r, { force: true });
    }
    S.routineCarry = null;
    S.routineLoaded = true;
    ensureRoutineRollover();
  }

  // 미리 세우는 TO-DO
  if (R.tomorrows) {
    const mine = R.tomorrows.find((d) => d.id === uid);
    if (mine) adoptDoc("tomorrow", mine);
    else if (!own.tomorrow.ut) own.tomorrow.known = true;
  }

  // 이벤트: 내 문서 + 같은 닉네임의 더 많은 이벤트가 있으면 합쳐 온다(원본과 같음)
  if (R.events) {
    const mine = R.events.find((d) => d.id === uid);
    if (mine) adoptDoc("events", mine);
    else if (!own.events.ut) own.events.known = true;
    const candidates = R.events
      .filter((d) => d.id === uid || hasSameNickname(d, nickname))
      .map((d) => ({ ...d, events: arr(d.events) }));
    const preferred = candidates.reduce((best, c) => (best ? choosePreferredRecord(best, c, "events") : c), null);
    if (
      preferred &&
      preferred.id !== uid &&
      preferred.events.length > 0 &&
      (!mine || getTodoCount(mine.events) < getTodoCount(preferred.events)) &&
      !own.events.queue.some((op) => op.tag === "eventsMerge")
    ) {
      const events = preferred.events;
      void mutate("events", (current) => (current.length < events.length ? events : current), { tag: "eventsMerge" });
    }
  }

  // 챌린지
  if (R.challengeDoc !== undefined) {
    if (R.challengeDoc) adoptDoc("challenges", R.challengeDoc);
    else if (!own.challenges.ut) own.challenges.known = true;
  }
}

// 날짜가 바뀐 루틴은 체크를 풀고 못 끝낸 detail만 남긴다(원본 rolloverRoutineDone).
function ensureRoutineRollover() {
  const r = cur("routine");
  if (!r.items.length || (r.doneDate || "") === S.dayKey) return;
  if (own.routine.queue.some((op) => op.tag === "rollover")) return;
  // 체크를 풀기 전에, 지난날 끝낸 루틴을 그날 해빗 칸에 남긴다(다른 기기·원본 앱에서 끝낸 경우).
  captureRoutineDayForHabits(r);
  const day = S.dayKey;
  void mutate(
    "routine",
    (value) => {
      if ((value.doneDate || "") === day || !value.items.length) return value;
      return { items: rolloverRoutineDone(value.items, value.doneDate || "", day).items, doneDate: day };
    },
    { tag: "rollover" }
  );
}

/* ───────── 주기적 동기화 ───────── */
let syncing = false;
let syncAgain = false;
let syncCount = 0;
// 내일 예약 지우기의 결과를 모를 때(응답 유실) 판단 근거로 쓴다. 이 페이지가 서버의 예약 목록을
// 몇 번 받았는지 센다 — 요청 '뒤에' 받은 목록이어야 요청 결과를 반영하고 있다.
const PAGE_ID = uuid4();
let remoteSeq = 0;
// 예약이 그대로 남아 있어도 이만큼은 기다린다(서버가 늦게 반영하는 경우. 서버 쪽 대기 한도는 10초).
const MOVE_SETTLE_MS = 20000;

function roomRequest(withChallenges) {
  const lists = [
    `daily/${S.dayKey}/users`,
    `weekly/${S.weekKey}/users`,
    "routines",
    "tomorrows",
    "events",
    "historyDates",
  ];
  if (S.legacyKey !== S.weekKey) lists.push(`weekly/${S.legacyKey}/users`);
  const docs = [];
  const habitsId = routineDocIdFor(S.nickname);
  if (habitsId) docs.push(`habits/${habitsId}`);
  if (withChallenges) lists.push("challenges");
  else docs.push(`challenges/${S.uid}`);
  return { lists, docs, notices: S.dayKey };
}

async function sync() {
  if (!S.confirmed) return;
  if (syncing) {
    syncAgain = true;
    return;
  }
  syncing = true;
  const ctx = `${S.uid}|${S.nickname}|${S.dayKey}|${S.weekKey}|${S.legacyKey}`;
  const withChallenges = S.tab === "challenge" || !S.challengesList || syncCount % 5 === 0;
  syncCount += 1;
  try {
    const req = roomRequest(false);
    const fastReq = { lists: req.lists, docs: req.docs.filter((p) => p.startsWith("habits/")), notices: req.notices };
    const res = await api("api/batch", fastReq);
    if (ctx !== `${S.uid}|${S.nickname}|${S.dayKey}|${S.weekKey}|${S.legacyKey}`) {
      syncAgain = true;
      return;
    }
    applyRemote(res, false);
    render();
    if (withChallenges || req.docs.length) {
      fetchChallengesChunked().then((list) => {
        if (ctx === `${S.uid}|${S.nickname}|${S.dayKey}|${S.weekKey}|${S.legacyKey}`) {
          applyRemote({ lists: { challenges: list }, docs: {} }, true);
          render();
        }
      }).catch((e) => console.warn("challenges sync failed", e));
    }
    await loadMemberHistory();
  } catch (error) {
    console.warn("sync failed", error);
  } finally {
    syncing = false;
    render();
    if (syncAgain) {
      syncAgain = false;
      void sync();
    } else {
      void runFlows();
    }
  }
}

function safeCoverSrc(u) {
  if (typeof u !== "string") return "";
  const s = u.trim();
  if (/^https?:\/\//i.test(s)) return `api/img?url=${encodeURIComponent(s)}`;
  return s;
}

async function fetchChallengesChunked() {
  const byId = new Map();
  let docIndex = 0;
  let offset = 0;
  while (true) {
    const res = await api("api/challenges_chunk", { docIndex, offset, limit: 7 });
    if (res.done) break;
    const id = res.meta && res.meta.id;
    if (id) {
      let entry = byId.get(id);
      if (!entry) {
        entry = { ...res.meta, challenges: [] };
        byId.set(id, entry);
      }
      if (Array.isArray(res.items)) entry.challenges.push(...res.items);
    }
    if (res.hasMoreInDoc) {
      offset = res.nextOffset;
    } else {
      docIndex += 1;
      offset = 0;
    }
  }
  return Array.from(byId.values());
}

function applyRemote(res, withChallenges) {
  const L = (path) => (Object.prototype.hasOwnProperty.call(res.lists, path) ? res.lists[path] : undefined);
  const prev = S.remote || { weeklyByKey: {} };
  const keep = (path, old) => {
    const value = L(path);
    return value === undefined ? old : value;
  };
  const weeklyByKey = {};
  weeklyByKey[S.weekKey] = keep(`weekly/${S.weekKey}/users`, prev.weeklyByKey[S.weekKey]);
  weeklyByKey[S.legacyKey] = S.legacyKey === S.weekKey
    ? weeklyByKey[S.weekKey]
    : keep(`weekly/${S.legacyKey}/users`, prev.weeklyByKey[S.legacyKey]);
  S.remote = {
    daily: keep(`daily/${S.dayKey}/users`, prev.daily),
    weeklyByKey,
    routines: keep("routines", prev.routines),
    tomorrows: keep("tomorrows", prev.tomorrows),
    events: keep("events", prev.events),
    historyDates: keep("historyDates", prev.historyDates),
    challengeDoc: undefined,
    habitsDoc: undefined,
  };
  const habitsPath = `habits/${routineDocIdFor(S.nickname)}`;
  if (Object.prototype.hasOwnProperty.call(res.docs || {}, habitsPath)) S.remote.habitsDoc = res.docs[habitsPath];
  if (withChallenges && L("challenges") !== undefined) {
    S.challengesList = L("challenges");
    S.remote.challengeDoc = S.challengesList.find((d) => d.id === S.uid) || null;
  } else if (Object.prototype.hasOwnProperty.call(res.docs || {}, `challenges/${S.uid}`)) {
    S.remote.challengeDoc = res.docs[`challenges/${S.uid}`];
  }
  if (Array.isArray(res.notices)) S.notices = mergeNotices(res.notices, S.notices);
  if (S.remote.daily) S.dailyReady = true;
  if (S.remote.daily && weeklyByKey[S.weekKey] && weeklyByKey[S.legacyKey]) S.membersReady = true;
  adoptOwnFromRemote();
  maybeSyncHabits();
  if (L("tomorrows") !== undefined) remoteSeq += 1;
}

/* ───────── 완수 알림 ─────────
   원본이 9/27에 걷어낸 "완수 알림"을 라이트에만 되살렸다. 투두·주간·루틴을 완료로 넘기는
   순간 "닉네임님이 '할 일'을(를) 완수하였습니다!"를 daily/<날짜>/notifications에 남기고,
   멤버 목록 아래 ACTIVITY에 오늘 최근 3건을 보여 준다. */
const NOTICE_LIMIT = 3;
const noticeTime = (n) => (n && n.createdAt && typeof n.createdAt.seconds === "number" ? n.createdAt.seconds : 0);

function topNotices(list) {
  const seen = new Set();
  return arr(list)
    .filter((n) => n && n.id && typeof n.message === "string" && !seen.has(n.id) && seen.add(n.id))
    .sort((a, b) => noticeTime(b) - noticeTime(a))
    .slice(0, NOTICE_LIMIT);
}

// 서버 목록이 기준. 다만 내가 방금 남긴 알림이 읽기보다 늦게 저장됐으면(서버 목록보다 새것) 남겨 둔다.
function mergeNotices(server, local) {
  const newest = arr(server).reduce((m, n) => Math.max(m, noticeTime(n)), 0);
  return topNotices([...arr(server), ...arr(local).filter((n) => noticeTime(n) > newest)]);
}

function notifyComplete(text, scope) {
  const value = String(text ?? "").trim();
  if (!S.confirmed || !value) return;
  const day = S.dayKey;
  api("api/notify", { uid: S.uid, nickname: S.nickname, day, text: value, scope })
    .then((res) => {
      if (day !== S.dayKey || !res.doc) return;
      S.notices = topNotices([res.doc, ...S.notices]);
      render();
    })
    .catch((error) => console.warn("notify failed", error));
}

// 멤버 카드 이월(projectMemberCarry)에 쓰는 지난 목록. 30일 넘게 안 온 멤버는
// 어차피 숨겨지므로 최근 40일과 그 주들만 읽는다(서버가 10분 캐시).
async function loadMemberHistory() {
  const dates = arr(S.remote?.historyDates).map((d) => d.date).filter(Boolean);
  if (!S.remote?.historyDates) return;
  const cutoff = shiftDateKey(S.dayKey, -HISTORY_DAYS);
  const days = [...new Set(dates.filter((d) => d < S.dayKey && d >= cutoff))];
  const weekCutoff = shiftDateKey(S.dayKey, -(HISTORY_DAYS + 9));
  const weeks = historicalWeekKeys(dates, S.weekKey, S.legacyKey).filter((w) => w >= weekCutoff);
  const key = `${S.dayKey}|${days.join(",")}|${weeks.join(",")}`;
  if (key === S.hist.key && Date.now() - S.hist.at < HISTORY_REFRESH_MS) return;
  const dailyPaths = days.map((d) => `daily/${d}/users`);
  const weeklyPaths = weeks.map((w) => `weekly/${w}/users`);
  try {
    const res = await api("api/batch", { historyLists: [...dailyPaths, ...weeklyPaths] });
    if (res.errors.length) return; // 일부만 읽힌 채 반영하면 지운 일이 되살아날 수 있다
    S.hist = {
      daily: days.map((d) => ({ key: d, records: arr(res.lists[`daily/${d}/users`]) })),
      weekly: weeks.map((w) => ({ key: w, records: arr(res.lists[`weekly/${w}/users`]) })),
      key,
      at: Date.now(),
    };
  } catch (error) {
    console.warn("member history failed", error);
  }
}

/* ───────── 진입 흐름 (원본 useEffect들과 같은 순서) ───────── */
let flowBusy = false;

async function runFlows() {
  if (flowBusy || !S.confirmed || !S.remote || !S.membersReady) return;
  flowBusy = true;
  try {
    const who = `${S.uid}|${S.nickname}`;
    if (S.reconnectFor !== who) {
      S.reconnectFor = who;
      if (reconnectCheck()) return;
    }
    await runDailyCarry();
    await runWeeklyReset();
    await runPresence();
    flushPendingMove(); // 결과를 몰랐던 앞선 이동을 먼저 정리하고, 그다음 새 이동을 본다
    await runTomorrowMove();
  } catch (error) {
    console.warn("flow failed", error);
  } finally {
    flowBusy = false;
  }
}

function nicknameMatchesFromRemote(nickname, lists) {
  const same = (docs) => arr(docs).filter((d) => d.nickname === nickname);
  return collectNicknameMatches({
    dailyRecords: same(lists.daily),
    weeklyRecords: [...same(lists.weekly), ...(lists.legacy === lists.weekly ? [] : same(lists.legacy))],
    eventRecords: same(lists.events),
    recentMatch: null,
  });
}

// 같은 닉네임의 더 좋은 문서가 있으면 그 uid로 재연결 (원본 reconnectUid)
function reconnectCheck() {
  const R = S.remote;
  const nickname = normalizeNickname(S.nickname);
  if (!nickname) return false;
  const matches = nicknameMatchesFromRemote(nickname, {
    daily: R.daily,
    weekly: R.weeklyByKey[S.weekKey],
    legacy: R.weeklyByKey[S.legacyKey],
    events: R.events,
  });
  if (!matches.length) return false;
  const bestMatch = matches.reduce((best, c) => (best ? choosePreferredNicknameMatch(best, c) : c), null);
  const currentMatch = matches.find((c) => c.id === S.uid);
  const total = getNicknameMatchCurrentTotal;
  const shouldReconnect =
    bestMatch &&
    bestMatch.id !== S.uid &&
    (!currentMatch ||
      total(bestMatch) > total(currentMatch) ||
      (total(bestMatch) === total(currentMatch) &&
        getTodoCount(bestMatch.recentTodos) > getTodoCount(currentMatch.recentTodos)) ||
      (total(bestMatch) === total(currentMatch) &&
        getTodoCount(bestMatch.recentTodos) === getTodoCount(currentMatch.recentTodos) &&
        getTodoCount(bestMatch.events) > getTodoCount(currentMatch.events)) ||
      (!S.avatar && !!bestMatch.avatar));
  if (!shouldReconnect) return false;
  setIdentity({ uid: bestMatch.id, nickname: S.nickname, avatar: bestMatch.avatar || S.avatar });
  return true;
}

// uid/닉네임/아바타를 바꾼다. 경로가 바뀌는 내 문서는 대기열을 새로 시작한다.
function setIdentity({ uid, nickname, avatar }) {
  const uidChanged = uid !== S.uid;
  const nicknameChanged = nickname !== S.nickname;
  const avatarChanged = avatar !== S.avatar;
  if (nicknameChanged && !uidChanged) {
    const r = cur("routine");
    S.routineCarry = r.items.length ? r : null;
  }
  if (uidChanged) {
    KINDS.forEach(resetOwn);
    S.carryReady = false;
    S.routineLoaded = false;
  } else if (nicknameChanged) {
    resetOwn("routine");
    resetOwn("habits");
    S.routineLoaded = false;
  }
  S.uid = uid;
  S.nickname = nickname;
  S.avatar = avatar;
  S.avatarPick = avatar || AVATAR_LIST[0];
  S.nickInput = nickname;
  S.confirmed = true;
  S.picker.open = false;
  LS.set("todoRoom_uid", uid);
  LS.set("todoRoom_nickname", nickname);
  LS.set("todoRoom_avatar", avatar || "");
  if (S.remote) adoptOwnFromRemote();
  // 원본의 "프로필 변경 시 Firestore 업데이트": 비어 있지 않은 목록만 새 이름으로 다시 쓴다.
  if (!uidChanged && (nicknameChanged || avatarChanged)) {
    ["daily", "weekly", "events"].forEach((kind) => {
      if (cur(kind).length > 0) void mutate(kind, (v) => v, { force: true });
    });
  }
  render();
  void sync();
}

// 닉네임 확정/변경: 같은 닉네임이 이미 있으면 그 uid에 연결 (원본 resolveNicknameSession)
async function resolveNicknameSession(rawNickname, fallbackAvatar, fallbackUid = "") {
  const nickname = normalizeNickname(rawNickname);
  if (!nickname) return false;
  try {
    const lists = [`daily/${S.dayKey}/users`, `weekly/${S.weekKey}/users`, "events"];
    if (S.legacyKey !== S.weekKey) lists.push(`weekly/${S.legacyKey}/users`);
    const res = await api("api/batch", { lists });
    if (res.errors.length) throw new Error("nickname lookup failed");
    const matches = nicknameMatchesFromRemote(nickname, {
      daily: res.lists[`daily/${S.dayKey}/users`],
      weekly: res.lists[`weekly/${S.weekKey}/users`],
      legacy: res.lists[`weekly/${S.legacyKey}/users`] || res.lists[`weekly/${S.weekKey}/users`],
      events: res.lists.events,
    });
    const bestMatch = matches.reduce((best, c) => (best ? choosePreferredNicknameMatch(best, c) : c), null);
    setIdentity({
      uid: bestMatch?.id || fallbackUid || S.uid,
      nickname,
      avatar: bestMatch?.avatar || fallbackAvatar || S.avatar || AVATAR_LIST[0],
    });
    return true;
  } catch (error) {
    console.error("Nickname resolve failed:", error);
    setIdentity({ uid: fallbackUid || S.uid, nickname, avatar: fallbackAvatar || S.avatar || AVATAR_LIST[0] });
    return false;
  }
}

// 로컬 프로필이 비었을 때 기존 uuid로 닉네임/아바타를 찾아 설정 화면에 미리 채운다.
// 멤버 고르기 화면에 띄울 사람들: 오늘/이번 주 문서, 최근 30일 일간 기록, 최근 30일 안에
// 쓴 루틴·이벤트 문서의 닉네임. 같은 닉네임은 하나로 묶고 최근에 쓴 사람부터 보여 준다.
async function loadPickerMembers() {
  S.picker.loading = true;
  S.picker.error = false;
  render();
  try {
    const lists = [`daily/${S.dayKey}/users`, `weekly/${S.weekKey}/users`, "routines", "events"];
    if (S.legacyKey !== S.weekKey) lists.push(`weekly/${S.legacyKey}/users`);
    const res = await api("api/batch", { lists: [...lists, "historyDates"] });
    const since = shiftDateKey(S.dayKey, -30);
    const dates = arr(res.lists.historyDates).map((d) => d.date)
      .filter((d) => d && d < S.dayKey && d >= since).sort().reverse();
    let history = [];
    if (dates.length) {
      const h = await api("api/batch", { historyLists: dates.map((d) => `daily/${d}/users`) });
      history = Object.values(h.lists || {}).flatMap(arr);
    }
    S.picker.members = pickerMembersFrom([...lists.flatMap((p) => arr(res.lists[p])), ...history]);
    S.picker.error = !S.picker.members.length && res.errors.length > 0;
  } catch (error) {
    console.error("Failed to load members", error);
    S.picker.error = true;
  } finally {
    S.picker.loading = false;
    render();
  }
}

function pickerMembersFrom(docs) {
  const docMs = (d) => (typeof d?._uk === "string" && d._uk.length > 6 ? Number(d._uk.slice(0, -6)) : 0);
  const cutoff = Date.now() - 30 * 86400000;
  const byNick = new Map();
  for (const d of docs) {
    const nickname = normalizeNickname(d?.nickname || "");
    const at = docMs(d);
    if (!nickname || at < cutoff) continue;
    const m = byNick.get(nickname) || { nickname, avatar: "", avatarAt: -1, uid: "", uidAt: -1, at: 0 };
    if (d.avatar && at > m.avatarAt) { m.avatar = d.avatar; m.avatarAt = at; }
    if (isValidUid(d.id) && at > m.uidAt) { m.uid = d.id; m.uidAt = at; }
    m.at = Math.max(m.at, at);
    byNick.set(nickname, m);
  }
  return [...byNick.values()]
    .sort((a, b) => b.at - a.at || a.nickname.localeCompare(b.nickname, "ko"))
    .map(({ nickname, avatar, uid }) => ({ nickname, avatar: avatar || AVATAR_LIST[0], uid }));
}

// 새 날짜 첫 진입: 가장 최근 저장 목록의 미완료를 이어받는다 (원본 carryOverTodos)
async function runDailyCarry() {
  const who = `${S.uid}|${S.dayKey}`;
  if (S.carryFor === who) return;
  const uid = S.uid;
  const day = S.dayKey;
  const carryKey = `todoRoom_dailyCarry_${uid}_${day}`;
  if (LS.get(carryKey) === "done") {
    S.carryFor = who;
    S.carryReady = true;
    return;
  }
  if (!Array.isArray(S.remote.historyDates)) {
    // 날짜 목록을 못 읽었다. 빈 목록으로 보고 '이월 끝'으로 적으면 어제 남은 일을 영영 놓친다.
    // 다음 동기화 때 다시 본다. 원본처럼 이 실패가 뒤 흐름(접속 표시·예약 이동)까지 막지는 않는다.
    S.carryReady = true;
    return;
  }
  try {
    const dates = arr(S.remote.historyDates).map((d) => d.date).filter((d) => d && d < day).sort().reverse();
    let source = null;
    for (let i = 0; i < dates.length && !source; i += 30) {
      const paths = dates.slice(i, i + 30).map((d) => `daily/${d}/users/${uid}`);
      const res = await api("api/batch", { docs: paths });
      if (res.errors.length) throw new Error("carry source read failed");
      source = pickCarrySource(paths.map((p) => res.docs[p] || null));
    }
    if (S.uid !== uid || S.dayKey !== day) return;
    S.carryFor = who;
    const today = cur("daily");
    if (!source) {
      if (today.length > 0) LS.set(carryKey, "done");
      return;
    }
    const sourceTodos = arr(source.todos);
    const carryCandidates = resetTodosForNewDay(sourceTodos);
    const probe = buildCarryMerge({ remoteToday: today, localTodos: today, sourceTodos, carryCandidates });
    if (!probe.added) {
      if (probe.todos.length > 0) LS.set(carryKey, "done");
      return;
    }
    const mineToday = arr(S.remote.daily).find((d) => d.id === uid);
    const nextAvatar = source.avatar || mineToday?.avatar || S.avatar;
    if (nextAvatar && nextAvatar !== S.avatar) {
      S.avatar = nextAvatar;
      S.avatarPick = nextAvatar;
      LS.set("todoRoom_avatar", nextAvatar);
    }
    void mutate("daily", (todos) =>
      buildCarryMerge({ remoteToday: todos, localTodos: todos, sourceTodos, carryCandidates }).todos,
      { tag: "carry" }
    ).then((ok) => {
      if (ok) LS.set(carryKey, "done");
    });
  } catch (error) {
    console.error("Failed to carry over daily todos", error);
  } finally {
    if (S.uid === uid && S.dayKey === day) S.carryReady = true;
  }
}

// 주가 바뀌면 지난주에 끝낸 주간 투두만 정리하고 나머지는 이어받는다 (원본 carryOverWeekly)
async function runWeeklyReset() {
  const who = `${S.uid}|${S.weekKey}`;
  if (S.weeklyResetFor === who) return;
  const uid = S.uid;
  const week = S.weekKey;
  const carryKey = `todoRoom_weeklyReset_${uid}_${week}`;
  if (LS.get(carryKey) === "done") {
    S.weeklyResetFor = who;
    return;
  }
  if (!Array.isArray(S.remote.historyDates)) return; // 날짜 목록을 읽은 뒤에 한다(위 이월과 같은 이유)
  try {
    const dates = arr(S.remote.historyDates).map((d) => d.date).filter(Boolean);
    const lookupWeeks = historicalWeekKeys(dates, week, S.legacyKey);
    let sourceTodos = null;
    for (let i = 0; i < lookupWeeks.length && sourceTodos === null; i += 30) {
      const chunk = lookupWeeks.slice(i, i + 30);
      const res = await api("api/batch", { docs: chunk.map((w) => `weekly/${w}/users/${uid}`) });
      if (res.errors.length) throw new Error("weekly source read failed");
      const hit = chunk.map((w) => res.docs[`weekly/${w}/users/${uid}`]).find(Boolean);
      if (hit) sourceTodos = arr(hit.todos);
    }
    if (S.uid !== uid || S.weekKey !== week) return;
    S.weeklyResetFor = who;
    const weekStart = weekStartMsFrom(week);
    const current = cur("weekly");
    const merged = mergeWeeklyForNewWeek(sourceTodos, current, weekStart);
    if (sameWeeklyTodos(merged, current)) {
      LS.set(carryKey, "done");
      return;
    }
    void mutate("weekly", (todos) => mergeWeeklyForNewWeek(sourceTodos, todos, weekStart), { tag: "carry" }).then((ok) => {
      if (ok) LS.set(carryKey, "done");
    });
  } catch (error) {
    console.error("Failed to carry over weekly todos", error);
  }
}

// 열기만 해도 오늘 daily 문서를 남긴다 — 멤버 카드의 존재 근거 (원본 presence)
async function runPresence() {
  if (!S.carryReady || !S.nickname) return;
  const key = `${S.uid}:${S.dayKey}`;
  if (S.presenceKey === key) return;
  S.presenceKey = key;
  const o = own.daily;
  try {
    const res = await api("api/presence", {
      uid: S.uid,
      nickname: S.nickname,
      avatar: S.avatar,
      day: S.dayKey,
      todos: o.base, // 확인된 목록만. 대기 중인 조작은 이어서 저장된다.
    });
    if (own.daily === o && res.doc) {
      adoptDoc("daily", res.doc);
      bumpOwnRecord("daily", res.doc);
    }
  } catch (error) {
    S.presenceKey = "";
    console.error("Failed to mark today presence", error);
  }
}

// 어제 이전에 적은 '미리 세우는 TO-DO'를 오늘로 옮긴다 (원본 진입 시 1회 이동).
// 두 기기가 동시에 옮겨 중복되지 않게, 먼저 내일 문서를 비교 저장으로 비운 쪽만 옮긴다.
async function runTomorrowMove() {
  if (!S.carryReady || !S.routineLoaded || !S.membersReady || S.moving) return;
  const o = own.tomorrow;
  if (!o.known || o.queue.length || o.saving) return;
  if (LS.get(pendingMoveKey())) return; // 앞선 이동을 아직 정리 중이다(flushPendingMove가 끝낸다)
  const planned = o.base;
  if (!(planned.todos.length && planned.setAt && planned.setAt < S.dayKey)) return;
  S.moving = true;
  // 서버의 예약을 지우기 '전에' 옮길 내용을 기기에 적어 둔다. 지우기는 반영됐는데 응답을
  // 못 받았거나 그 사이 창이 닫혀도, 다음 동기화 때 이 기록으로 이어서 옮긴다.
  const pending = prepareMove(planned, o.ut);
  LS.set(pendingMoveKey(), JSON.stringify(pending));
  try {
    const res = await api("api/save", {
      kind: "tomorrow",
      uid: S.uid,
      nickname: S.nickname,
      avatar: S.avatar,
      day: S.dayKey,
      value: { todos: [], setAt: "" },
      expect: o.ut ? { updateTime: o.ut } : { exists: false },
    });
    if (own.tomorrow !== o) return; // 사용자가 바뀌었다 — 남은 기록은 flushPendingMove가 정리
    adoptDoc("tomorrow", res.doc, { force: true });
    if (!res.ok) {
      // 지우기가 반영되지 않았다(다른 기기가 먼저 손댔다). 옮기지 않고 다음 동기화 때 다시 본다.
      LS.del(pendingMoveKey());
      return;
    }
    pending.state = "committed";
    LS.set(pendingMoveKey(), JSON.stringify(pending));
    applyPendingMove(pending);
  } catch (error) {
    // 결과를 모른다(응답 유실 등). 기록을 남겨 두고 다음 동기화 때 서버의 예약 문서로 판단한다.
    console.error("Failed to move tomorrow into today", error);
  } finally {
    S.moving = false;
    render();
  }
}

const pendingMoveKey = () => `todoRoom_lite_pendingMove_${S.uid}`;

// 원본과 같은 규칙으로 옮길 내용을 만든다(루틴에 묶인 예약은 그 루틴 detail로, 나머지는 오늘 투두로).
function prepareMove(planned, fromUt) {
  const now = Date.now();
  const { plain, routineBound } = splitTomorrowTodos(planned.todos);
  const merged = applyTomorrowRoutineParts(cur("routine").items, routineBound);
  let nextId = now;
  const moved = [...plain, ...merged.leftovers].map((t) => {
    const item = {
      ...t,
      id: nextId++,
      text: formatRoutineTomorrowText(t) || t.text || "",
      done: false,
      started: false,
      completedAt: null,
      createdAt: now,
    };
    delete item.routineId;
    delete item.routineName;
    return item;
  });
  return {
    state: "prepared",
    page: PAGE_ID,
    seq: remoteSeq,
    at: now,
    uid: S.uid,
    day: S.dayKey,
    fromUt: fromUt || "",
    plannedIds: planned.todos.map((t) => String(t.id)),
    moved,
    routineBound: merged.changed ? routineBound : [],
  };
}

// 옮긴 항목은 저장이 확인될 때까지 기기에 적어 둔다(창을 닫아도 다음에 이어서 저장).
// id로 중복을 막으므로 두 번 적용돼도 한 번만 들어간다(루틴 detail도 같은 조각은 한 번만 붙는다).
// 결과를 몰랐던 이동(recovered)은 다른 기기가 대신 옮겼을 수도 있어, 같은 글이 이미 있으면 넣지 않는다.
function applyPendingMove(pending) {
  const jobs = [];
  if (pending.routineBound.length) {
    jobs.push(mutate("routine", (r) => {
      const m = applyTomorrowRoutineParts(r.items, pending.routineBound);
      return m.changed ? { ...r, items: m.items } : r;
    }));
  }
  if (pending.moved.length) {
    jobs.push(mutate("daily", (todos) => {
      const ids = new Set(todos.map((t) => String(t.id)));
      const texts = pending.recovered ? new Set(todos.map((t) => habitKey(t.text))) : null;
      const add = pending.moved.filter((t) => !ids.has(String(t.id)) && !(texts && texts.has(habitKey(t.text))));
      return add.length ? [...todos, ...add] : todos;
    }));
  }
  void Promise.all(jobs).then((results) => {
    if (results.every(Boolean)) LS.del(pendingMoveKey());
  });
  S.pendingMoveApplied = `${pending.uid}|${pending.day}`;
}

function flushPendingMove() {
  if (S.moving) return;
  const pending = LS.json(pendingMoveKey(), null);
  if (!pending || pending.uid !== S.uid) return;
  if (!own.daily.known || !own.routine.known) return;
  if (pending.state === "prepared") {
    // 예약 지우기의 결과를 모른다. 요청 뒤에 받은 서버의 예약 문서로 판단한다.
    if (pending.page === PAGE_ID && remoteSeq <= pending.seq) return;
    const t = own.tomorrow;
    if (!t.known || t.queue.length || t.saving) return;
    const plannedIds = new Set(arr(pending.plannedIds).map(String));
    const untouched = (t.ut || "") === (pending.fromUt || "");
    const stillThere = arr(t.base.todos).some((x) => plannedIds.has(String(x.id)));
    if (untouched || stillThere) {
      // 지워지지 않았다 → 기록을 버리고 평소 흐름(runTomorrowMove)이 다시 옮긴다.
      // 다만 문서가 그대로면 서버가 늦게 반영할 수도 있어 잠깐 더 기다린다.
      if (untouched && Date.now() - (Number(pending.at) || 0) < MOVE_SETTLE_MS) return;
      LS.del(pendingMoveKey());
      return;
    }
    // 예약이 서버에서 빠졌다 → 이 기록대로 옮긴다.
    pending.state = "committed";
    pending.recovered = true;
    LS.set(pendingMoveKey(), JSON.stringify(pending));
  }
  if (S.pendingMoveApplied === `${pending.uid}|${pending.day}`) return;
  applyPendingMove({ ...pending, moved: arr(pending.moved), routineBound: arr(pending.routineBound) });
}

/* ───────── 날짜 바뀜 / 폴링 ───────── */
function checkDayChange() {
  const nextDay = todayKey();
  const nextWeek = weekKey();
  const nextLegacy = legacyWeekKey();
  if (nextDay === S.dayKey && nextWeek === S.weekKey) {
    // legacy 키는 UTC 날짜라 한국 시간으로는 날마다 오전 9시(와 자정)에 바뀐다. 날짜·주가 그대로면
    // 주가 바뀐 게 아니다 — 대기 중인 수정을 지우지 않고 어느 legacy 문서를 같이 읽고 쓸지만 바꾼다.
    if (nextLegacy !== S.legacyKey) {
      S.legacyKey = nextLegacy;
      void sync();
    }
    return;
  }
  const weekChanged = nextWeek !== S.weekKey;
  S.dayKey = nextDay;
  S.weekKey = nextWeek;
  S.legacyKey = nextLegacy;
  resetOwn("daily");
  if (weekChanged) resetOwn("weekly");
  S.carryReady = false;
  S.dailyReady = false;
  S.membersReady = false;
  S.historyView.autoLoaded = false;
  S.hist = { daily: [], weekly: [], key: "", at: 0 };
  S.remote = null;
  S.notices = [];
  render();
  void sync();
}

/* ───────── 해빗(라이트 전용) ─────────
   해빗마다 이번 달 칸(28~31칸)을 두고, 그날 같은 이름의 루틴(또는 오늘의 TO-DO)을 완료하면
   그날 칸이 저절로 채워진다. 달이 바뀌면 지난달 칸은 기록 탭으로 가고, 해빗 목록은 그대로
   새 달의 빈 칸으로 이어진다. 문서: habits/nick_<닉네임>
     { habits: [{id, name}], months: { "YYYY-MM": { habits: [{id, name}], done: { id: [일, ...] } } } } */
// 해빗 규칙(칸 채우기·이름 비교 등)은 웹사이트와 같이 쓰는 src/habits.js에 있다.

// 오늘 완료한 항목 이름: 루틴(오늘 기준으로 넘어간 것만, off 제외) + 오늘의 TO-DO
function habitDoneNamesToday() {
  const r = cur("routine");
  return habitDoneNames({
    routineItems: (r.doneDate || "") === S.dayKey ? r.items : [],
    dailyTodos: cur("daily"),
    isRoutineDone: isRoutineItemDone,
  });
}

function habitsReady() {
  if (!S.confirmed || !own.habits.known || !own.routine.known || !S.routineLoaded) return false;
  if (!own.daily.known || !S.dailyReady) return false;
  const r = cur("routine");
  return !r.items.length || (r.doneDate || "") === S.dayKey; // 날짜 넘김이 끝난 뒤에만
}

// 오늘 칸을 실제 완료 상태에 맞춘다(채우기·비우기 모두 자동). 달이 바뀌면 새 달 칸도 여기서 생긴다.
function maybeSyncHabits() {
  if (!habitsReady()) return;
  const value = cur("habits");
  if (!value.habits.length && !Object.keys(value.months || {}).length) return;
  const opts = { ym: monthOf(S.dayKey), day: dayOf(S.dayKey), names: habitDoneNamesToday(), currentYm: monthOf(S.dayKey) };
  if (stableJson(applyHabitCells(value, opts)) === stableJson(value)) return;
  void mutate("habits", (v) => applyHabitCells(v, opts), { tag: "habitCells" });
}

// 루틴 날짜 넘김 직전: 지난날(doneDate) 끝낸 루틴을 그날 칸에 채워 둔다(비우지는 않는다).
function captureRoutineDayForHabits(r) {
  const past = r.doneDate || "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(past) || past >= S.dayKey || !own.habits.known) return;
  const names = new Set(r.items.filter((it) => !it.off && isRoutineItemDone(it)).map((it) => habitKey(it.text)));
  names.delete("");
  const value = cur("habits");
  if (!names.size || !value.habits.length) return;
  const opts = { ym: monthOf(past), day: dayOf(past), names, currentYm: monthOf(S.dayKey), fillOnly: true };
  if (stableJson(applyHabitCells(value, opts)) === stableJson(value)) return;
  void mutate("habits", (v) => applyHabitCells(v, opts), { tag: "habitCapture" });
}

// 해빗 목록을 바꾸는 조작(추가·이름 고치기·지우기): 이번 달 칸과 오늘 칸도 함께 맞춘다.
function mutateHabitList(fn) {
  const opts = { ym: monthOf(S.dayKey), day: habitsReady() ? dayOf(S.dayKey) : 0, names: habitDoneNamesToday(), currentYm: monthOf(S.dayKey) };
  return mutate("habits", (v) => applyHabitCells({ ...v, habits: fn(arr(v.habits)) }, opts));
}

function startLoops() {
  setInterval(checkDayChange, 10000);
  setInterval(() => {
    if (document.visibilityState === "visible") void sync();
  }, POLL_MS);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      checkDayChange();
      void sync();
    }
  });
  window.addEventListener("online", () => {
    KINDS.forEach((k) => { if (own[k].queue.length) scheduleSave(k, 0); });
    void sync();
  });
  window.addEventListener("beforeunload", (event) => {
    if (hasUnsaved()) {
      event.preventDefault();
      event.returnValue = "";
    }
  });
}
