import {
  useEffect,
  useState,
  useCallback,
  useMemo,
  useRef,
  Fragment,
  lazy,
  Suspense,
} from "react";
import { createPortal } from "react-dom";
import {
  db,
  collection,
  doc,
  getDoc,
  setDoc,
  deleteDoc,
  onSnapshot,
  query,
  orderBy,
  addDoc,
  getDocs,
  where,
  serverTimestamp,
  limit,
  arrayUnion,
  arrayRemove,
  runTransaction,
} from "./firebase";
import "./App.css";
import { createKnownItems, listFieldOf, mergeDuplicateList } from "./duplicateSync.js";
import { listFieldOfPayload, mergeOwnPayload } from "./listMerge.js";
import {
  choosePreferredRecord,
  getTodoCount,
  getUpdatedAtValue,
  isMemberRecentlyActive,
  isMemberVisible,
  MEMBER_PRESENCE_GRACE_MS,
  mergeDisplayMembers,
  normalizeNickname,
} from "./displayMembers.js";
// 퀴즈 데이터셋(문제은행 JSON ~2MB)이 무거워, 퀴즈 탭을 열 때만 로드하도록 지연 로딩.
const QuizHome = lazy(() => import("./quiz/QuizHome"));
const QuizPlayer = lazy(() => import("./quiz/QuizPlayer"));
import {
  collectNicknameMatches,
  choosePreferredNicknameMatch,
  getNicknameMatchCurrentTotal,
} from "./memberIdentity";
import {
  appendRoutineNoteParts,
  getRoutineForStorageLoad,
  parseRoutineNoteParts,
  parseRoutineTagInput,
  recalcRoutineNoteState,
  rolloverRoutineDone,
} from "./routineState";
import {
  applyTomorrowRoutineParts,
  formatRoutineTomorrowText,
  splitTomorrowTodos,
} from "./tomorrowRoutine";
import { getOwnTodosFromRemote } from "./weeklyState";
import { reconcileItemStates, stampItemState } from "./itemState";
import { shouldShowMemberEventName } from "./eventVisibility";
import {
  addChallengeGoalOption,
  getChallengeTitle,
  normalizeChallengeGoalOptions,
  removeChallengeGoalOption,
} from "./challengeGoalOptions";
import {
  createCompletedChallengeItem,
  createPlannedChallengeItems,
  getChallengeProgress,
  groupChallengeCardsByGoal,
  groupChallengesByGoal,
  groupItemsBySection,
  isChallengeComplete,
  normalizeChallengeItem,
  parseBulkChallengeInput,
  parseChallengeTitle,
  toggleChallengeItemDone,
} from "./challengeProgress";
import { buildCarryMerge, pickCarrySource, resetTodosForNewDay } from "./dailyCarry";
import { mergeWeeklyForNewWeek, sameWeeklyTodos } from "./weeklyKeep";
import { mergeMonthlyForNewMonth, sameMonthlyTodos } from "./monthlyKeep";
import { dueState, dueTagText, parseDueDay } from "./dueDate";
import {
  historicalMonthKeys,
  monthCountdownText,
  monthKeyForDateKey,
  monthKeyFromDate,
  monthStartMsFrom,
} from "./monthPeriod";
import { buildCertList } from "./todayCertList";
import { projectMemberCarry } from "./memberCarry.js";
import {
  addHabits,
  applyHabitCells,
  cleanHabitName,
  dayOf,
  daysInMonth,
  habitDoneNames,
  habitKey,
  monthOf,
  normalizeHabitsDoc,
  pastHabitMonths,
  removeHabit,
  renameHabit,
  splitHabitNames,
  stableJson,
} from "./habits.js";
/* ── 유틸 ── */
// 새벽 2시 기준: 2시 이전이면 전날로 취급
function getEffectiveDate() {
  const now = new Date();
  const adjusted = new Date(now);
  if (now.getHours() < 2) {
    adjusted.setDate(adjusted.getDate() - 1);
  }
  return adjusted;
}

function formatLocalDateKey(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function formatUtcDateKey(date) {
  return date.toISOString().slice(0, 10);
}

const todayKey = () => formatLocalDateKey(getEffectiveDate());

function weekKey() {
  const d = getEffectiveDate();
  const day = d.getDay();
  // 월요일 기준 (일요일=0 → 전 주로)
  d.setDate(d.getDate() - ((day + 6) % 7));
  return formatLocalDateKey(d);
}

function legacyWeekKey() {
  const d = getEffectiveDate();
  const day = d.getDay();
  d.setDate(d.getDate() - ((day + 6) % 7));
  return formatUtcDateKey(d);
}

// 이번 달 키("YYYY-MM"). 하루 경계가 새벽 2시라 월 경계도 1일 새벽 2시다.
const monthKey = () => monthKeyFromDate(getEffectiveDate());

// 월간 TO-DO 머리에 띄울 남은 기간 안내 ("1월까지 13일 남았습니다").
const getMonthCountdown = () => monthCountdownText(getEffectiveDate());

// 이번 주(월~일)가 며칠 남았는지. 일요일이면 0 = 오늘이 마지막 날.
function daysLeftInWeek() {
  const day = getEffectiveDate().getDay(); // 0=일 … 6=토
  return day === 0 ? 0 : 7 - day;
}

// 주말이 다가오면 주간 TO-DO에 띄울 알림 뱃지 (그 외 기간엔 없음)
function getWeekEndNotice() {
  const left = daysLeftInWeek();
  if (left === 0) return { emoji: "💥", text: "졌잘싸" };
  if (left === 1) return { emoji: "🫪", text: "주말이 끝나갑니다^!^" };
  return null;
}

function previousDayKeyFrom(dateKey) {
  const d = new Date(`${dateKey}T00:00:00`);
  d.setDate(d.getDate() - 1);
  return formatLocalDateKey(d);
}

function previousWeekKeyFrom(weekKeyValue) {
  const d = new Date(`${weekKeyValue}T12:00:00`);
  d.setDate(d.getDate() - 7);
  return formatLocalDateKey(d);
}

// 주가 시작되는 시각 = 월요일 새벽 2시 (하루 경계가 2시라 주 경계도 같다).
// 주간 TO-DO에서 "이번 주에 끝낸 것"과 "지난주에 끝낸 것"을 가르는 기준이다.
function weekStartMsFrom(weekKeyValue) {
  const at = new Date(`${weekKeyValue}T02:00:00`).getTime();
  return Number.isFinite(at) ? at : null;
}

function weekKeyForDate(dateKey) {
  const d = new Date(`${dateKey}T12:00:00`);
  const day = d.getDay();
  d.setDate(d.getDate() - ((day + 6) % 7));
  return formatLocalDateKey(d);
}

function legacyWeekKeyForDate(dateKey) {
  const d = new Date(`${dateKey}T12:00:00`);
  const day = d.getDay();
  d.setDate(d.getDate() - ((day + 6) % 7));
  return formatUtcDateKey(d);
}

// 기록이 있는 모든 주 + 날짜 인덱스가 없는 옛 주간 문서를 위한 최근 5주.
// 5주를 넘겼다는 이유로 기록이 있는 미완료 목록을 버리지 않는다.
function historicalWeekKeys(dates, currentWeek, legacyWeek) {
  const keys = new Set(dates.flatMap((date) => [weekKeyForDate(date), legacyWeekKeyForDate(date)]));
  let previous = currentWeek;
  for (let i = 0; i < 5; i += 1) {
    previous = previousWeekKeyFrom(previous);
    keys.add(previous);
  }
  return [...keys].filter((key) => key < currentWeek && key !== legacyWeek).sort().reverse();
}

function isValidUid(uid) {
  return (
    typeof uid === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uid)
  );
}

function migrateStoredUidKeys(oldUid, nextUid) {
  if (!oldUid || oldUid === nextUid) return;

  const keyPairs = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (!key) continue;

    let nextKey = "";
    if (key.startsWith(`todoRoom_daily_${oldUid}_`)) {
      nextKey = key.replace(`todoRoom_daily_${oldUid}_`, `todoRoom_daily_${nextUid}_`);
    } else if (key.startsWith(`todoRoom_weekly_${oldUid}_`)) {
      nextKey = key.replace(`todoRoom_weekly_${oldUid}_`, `todoRoom_weekly_${nextUid}_`);
    } else if (key === `todoRoom_tomorrow_${oldUid}`) {
      nextKey = `todoRoom_tomorrow_${nextUid}`;
    } else if (key === `todoRoom:routine:${oldUid}`) {
      nextKey = `todoRoom:routine:${nextUid}`;
    }

    if (nextKey) keyPairs.push([key, nextKey]);
  }

  keyPairs.forEach(([oldKey, nextKey]) => {
    if (!localStorage.getItem(nextKey)) {
      localStorage.setItem(nextKey, localStorage.getItem(oldKey) || "");
    }
  });
}

function getUid() {
  let uid = localStorage.getItem("todoRoom_uid");
  if (!isValidUid(uid)) {
    const nextUid = crypto.randomUUID();
    migrateStoredUidKeys(uid, nextUid);
    uid = nextUid;
    localStorage.setItem("todoRoom_uid", nextUid);
  }
  return uid;
}

function isLocalDevHost() {
  if (typeof window === "undefined") return false;
  return ["localhost", "127.0.0.1", "0.0.0.0"].includes(window.location.hostname);
}

function canWriteRemote() {
  return !isLocalDevHost();
}

function writeSetDoc(...args) {
  if (!canWriteRemote()) return Promise.resolve(false);
  return setDoc(...args);
}

function writeAddDoc(...args) {
  if (!canWriteRemote()) return Promise.resolve(false);
  return addDoc(...args);
}

// 이미지 파일을 캔버스로 리사이즈해서 data URL(base64)로 반환. Firestore doc 부담 줄이기 위해.
function resizeImageFileToDataUrl(file, maxWidth = 200, maxHeight = 300, quality = 0.8) {
  return new Promise((resolve, reject) => {
    if (!file || !file.type?.startsWith("image/")) {
      reject(new Error("이미지 파일이 아님"));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error || new Error("파일 읽기 실패"));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error("이미지 디코드 실패"));
      img.onload = () => {
        const ratio = Math.min(maxWidth / img.width, maxHeight / img.height, 1);
        const w = Math.max(1, Math.round(img.width * ratio));
        const h = Math.max(1, Math.round(img.height * ratio));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          reject(new Error("canvas context 생성 실패"));
          return;
        }
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL("image/jpeg", quality));
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

function writeDeleteDoc(...args) {
  if (!canWriteRemote()) return Promise.resolve(false);
  return deleteDoc(...args);
}

function getSavedNickname() {
  return localStorage.getItem("todoRoom_nickname") || "";
}

function getSavedAvatar() {
  return localStorage.getItem("todoRoom_avatar") || "";
}

function loadStoredTodos(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    // Ignore invalid cached snapshots; live Firestore data will replace them.
    return [];
  }
}

function saveStoredTodos(key, todos) {
  localStorage.setItem(key, JSON.stringify(todos));
}

function loadStoredTomorrow(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return { todos: [], setAt: "" };
    const parsed = JSON.parse(raw);
    return {
      todos: Array.isArray(parsed?.todos) ? parsed.todos : [],
      setAt: typeof parsed?.setAt === "string" ? parsed.setAt : "",
    };
  } catch {
    return { todos: [], setAt: "" };
  }
}

function saveStoredTomorrow(key, data) {
  try {
    localStorage.setItem(
      key,
      JSON.stringify({
        todos: Array.isArray(data?.todos) ? data.todos : [],
        setAt: typeof data?.setAt === "string" ? data.setAt : "",
      })
    );
  } catch {
    // Cache only; ignore write failures.
  }
}

function loadStoredEvents(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((e) => ({
      id: e.id,
      name: typeof e.name === "string" ? e.name : "",
      date: typeof e.date === "string" ? e.date : "",
      isPublic: !!e.isPublic,
    }));
  } catch {
    return [];
  }
}

function saveStoredEvents(key, events) {
  try {
    localStorage.setItem(key, JSON.stringify(events));
  } catch {
    // Cache is only an optimization; failing to write should not block the app.
  }
}

function loadStoredChallenges(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((c) => ({
      id: c.id,
      title: typeof c.title === "string" ? c.title : "",
      goal: typeof c.goal === "number" && c.goal > 0 ? c.goal : null,
      items: Array.isArray(c.items)
        ? c.items.map(normalizeChallengeItem)
        : [],
      createdAt: typeof c.createdAt === "number" ? c.createdAt : Date.now(),
      coverUrl: typeof c.coverUrl === "string" && c.coverUrl.trim() ? c.coverUrl.trim() : null,
    }));
  } catch {
    return [];
  }
}

function saveStoredChallenges(key, challenges) {
  try {
    localStorage.setItem(key, JSON.stringify(challenges));
  } catch {
    // Ignore storage write failures.
  }
}

const CHALLENGE_GOAL_OPTIONS_KEY = "todoRoom_challengeGoalOptions";
const MEMBER_SNAPSHOT_CACHE_PREFIX = "todoRoom_memberSnapshot";

function loadChallengeGoalOptions() {
  try {
    const raw = localStorage.getItem(CHALLENGE_GOAL_OPTIONS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return normalizeChallengeGoalOptions(parsed);
  } catch {
    return [];
  }
}

function saveChallengeGoalOptions(options) {
  try {
    localStorage.setItem(
      CHALLENGE_GOAL_OPTIONS_KEY,
      JSON.stringify(normalizeChallengeGoalOptions(options))
    );
  } catch {
    // Ignore storage write failures.
  }
}

function loadCachedMemberSnapshot(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed;
  } catch {
    return [];
  }
}

function saveCachedMemberSnapshot(key, members) {
  try {
    const snapshot = (members || []).map((member) => ({
      id: member.id,
      nickname: member.nickname || "",
      avatar: member.avatar || "",
      todos: member.todos || [],
      weeklyTodos: member.weeklyTodos || [],
      monthlyTodos: member.monthlyTodos || [],
      routineItems: member.routineItems || [],
      routineDoneDate: member.routineDoneDate || "",
      events: member.events || [],
      challenges: member.challenges || [],
      isMe: false,
    }));
    localStorage.setItem(key, JSON.stringify(snapshot));
  } catch {
    // Cache is only an optimization; failing to write should not block the app.
  }
}

// {큰제목} / (소제목) 마커 파싱 — 괄호는 출력에서 제거.
function parseChallengeItemText(text) {
  const regex = /(\{[^}]+\}|\([^)]+\))/g;
  const parts = [];
  let last = 0;
  let m;
  while ((m = regex.exec(text)) !== null) {
    if (m.index > last) {
      const plain = text.slice(last, m.index);
      if (plain.trim()) parts.push({ type: "plain", text: plain });
    }
    const raw = m[0];
    const inner = raw.slice(1, -1).trim();
    if (inner) {
      parts.push({ type: raw.startsWith("{") ? "big" : "small", text: inner });
    }
    last = m.index + raw.length;
  }
  if (last < text.length) {
    const tail = text.slice(last);
    if (tail.trim()) parts.push({ type: "plain", text: tail });
  }
  return parts.length ? parts : [{ type: "plain", text }];
}

function RichChallengeText({ text }) {
  const parts = parseChallengeItemText(text || "");
  return (
    <>
      {parts.map((p, i) => (
        <span key={i} className={`ctext-${p.type}`}>{p.text}</span>
      ))}
    </>
  );
}

function computeDayDiff(dateStr) {
  if (!dateStr) return null;
  const target = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(target.getTime())) return null;
  const today = getEffectiveDate();
  today.setHours(0, 0, 0, 0);
  return Math.round((target - today) / (24 * 60 * 60 * 1000));
}

function formatDDay(diff) {
  if (diff === null || diff === undefined) return "";
  if (diff === 0) return "D-DAY";
  if (diff > 0) return `D-${diff}`;
  return `D+${-diff}`;
}

function pickClosestEvent(events) {
  let best = null;
  let bestDiff = Infinity;
  (events || []).forEach((e) => {
    const diff = computeDayDiff(e.date);
    if (diff === null) return;
    if (diff < 0) return;
    if (diff < bestDiff) {
      best = e;
      bestDiff = diff;
    }
  });
  return best ? { event: best, diff: bestDiff } : null;
}

function getMemberTodoTotal(member) {
  return (
    getTodoCount(member?.todos) +
    getTodoCount(member?.weeklyTodos) +
    getTodoCount(member?.monthlyTodos) +
    getTodoCount(member?.tomorrowTodos)
  );
}

function hasSameNickname(record, nickname) {
  const normalizedNickname = normalizeNickname(nickname);
  const recordNickname = normalizeNickname(record?.nickname);
  return !!normalizedNickname && recordNickname === normalizedNickname;
}

// 같은 id(=같은 사용자)의 주간 doc이 현재 weekKey와 legacy(UTC) weekKey 두 컬렉션에
// 나뉘어 있을 때 둘을 합치는 기준. 항목 수가 아니라 최신성(updatedAt)을 우선한다.
// choosePreferredRecord처럼 "항목 많은 쪽 우선"으로 합치면, 사용자가 완료/삭제로
// 항목이 줄어든 최신 doc보다 항목이 더 많은 오래된 doc이 이겨서 done 체크가
// 되돌아가는 버그가 생긴다. 타임스탬프가 같거나 없을 때만 항목 수로 폴백.
function chooseFresherRecord(a, b) {
  if (!a) return b;
  if (!b) return a;
  const av = getUpdatedAtValue(a.updatedAt);
  const bv = getUpdatedAtValue(b.updatedAt);
  if (av !== bv) return bv > av ? b : a;
  return choosePreferredRecord(a, b);
}

function mergeRecordsByNickname(records, todoKey = "todos") {
  const merged = new Map();

  records.forEach((record) => {
    const nicknameKey = normalizeNickname(record.nickname);
    const key = nicknameKey ? `nick:${nicknameKey}` : `id:${record.id}`;
    const existing = merged.get(key);

    if (!existing) {
      merged.set(key, {
        ...record,
        [todoKey]: Array.isArray(record[todoKey]) ? record[todoKey] : [],
      });
      return;
    }

    const preferred = choosePreferredRecord(existing, record, todoKey);
    const fallback = preferred === existing ? record : existing;

    // 어느 목록을 담을지는 예전 그대로 "항목 많은 쪽"으로 고른다(항목을 잃지 않는 쪽).
    // 다만 고른 뒤 상태는 두 문서 중 나중에 누른 쪽으로 맞춘다 — 통째로 한 쪽을 고르면
    // 백그라운드에 떠 있던 기기의 낡은 미완료가 방금 누른 완료를 덮는다(itemState.js).
    const takePreferred =
      getTodoCount(preferred[todoKey]) >= getTodoCount(fallback[todoKey]);
    const chosen = (takePreferred ? preferred[todoKey] : fallback[todoKey]) || [];
    const other = (takePreferred ? fallback[todoKey] : preferred[todoKey]) || [];

    merged.set(key, {
      ...existing,
      ...preferred,
      avatar: preferred.avatar || fallback.avatar || "",
      [todoKey]: reconcileItemStates(chosen, other),
    });
  });

  return Array.from(merged.values());
}

function getRecordIdentityKey(record) {
  const nicknameKey = normalizeNickname(record?.nickname);
  return nicknameKey ? `nick:${nicknameKey}` : `id:${record?.id}`;
}

// Attach routine data to display members by matching nickname.
// `todayKey` is used to know whether the friend's done flags are still valid today.
function attachRoutines(displayMembers, routineMembers, todayKey) {
  if (!routineMembers || !routineMembers.length) return displayMembers;
  const routineMap = new Map();
  routineMembers.forEach((rm) => {
    const key = normalizeNickname(rm.nickname);
    if (key) routineMap.set(key, rm);
  });
  return displayMembers.map((m) => {
    const key = normalizeNickname(m.nickname);
    const r = key ? routineMap.get(key) : null;
    if (!r) return m;
    const stale = (r.doneDate || "") !== todayKey;
    const items = (r.items || []).map((it) => ({
      ...it,
      done: stale ? false : !!it.done,
    }));
    return {
      ...m,
      routineItems: items,
      routineDoneDate: stale ? "" : (r.doneDate || ""),
    };
  });
}

// Attach challenge data to display members by matching nickname.
function attachChallenges(displayMembers, challengeMembers) {
  if (!challengeMembers || !challengeMembers.length) return displayMembers;
  const map = new Map();
  challengeMembers.forEach((cm) => {
    const nicknameKey = normalizeNickname(cm.nickname);
    if (nicknameKey) map.set(`nick:${nicknameKey}`, cm);
    if (cm.id) map.set(`id:${cm.id}`, cm);
  });
  const seenKeys = new Set();
  const attached = displayMembers.map((m) => {
    const keys = [];
    const nicknameKey = normalizeNickname(m.nickname);
    if (nicknameKey) keys.push(`nick:${nicknameKey}`);
    if (m.id) keys.push(`id:${m.id}`);
    keys.forEach((key) => seenKeys.add(key));
    const cm = keys.map((key) => map.get(key)).find(Boolean) || null;
    if (!cm) return m;
    return { ...m, challenges: cm.challenges || [] };
  });
  // 데일리/위클리 doc이 없어도 챌린지만 가진 멤버는 추가로 합류시킴
  const extras = challengeMembers
    .filter((cm) => {
      const keys = [];
      const nicknameKey = normalizeNickname(cm.nickname);
      if (nicknameKey) keys.push(`nick:${nicknameKey}`);
      if (cm.id) keys.push(`id:${cm.id}`);
      return (
        keys.length > 0 &&
        keys.every((key) => !seenKeys.has(key)) &&
        (cm.challenges || []).length > 0
      );
    })
    .map((cm) => ({
      id: cm.id,
      nickname: cm.nickname || "이름 없음",
      avatar: cm.avatar,
      todos: [],
      weeklyTodos: [],
      challenges: cm.challenges || [],
      isMe: false,
    }));
  return [...attached, ...extras];
}

// Attach tomorrow todos to display members by matching id/nickname.
// 멤버 카드에 내일 투두 표시.
// 이월(내일→오늘)은 그 사람이 앱을 직접 열어야만 돈다. 그래서 어제 계획을
// 써두고 오늘 아직 앱을 안 연 사람은, 예전 로직(setAt < todayKey면 숨김)에서
// 계획한 투두가 이월도 안 되고 화면에서도 사라졌다.
// 이제는 그런 "이미 그 날이 온 계획"은 숨기는 대신 그 사람의 오늘 투두로
// 합쳐서 보여준다. 본인이 앱을 열면 실제로 이월되면서 tomorrow 문서가
// 비워지고, 카드에는 진짜 오늘 투두만 남는다.
function attachTomorrows(displayMembers, tomorrowMembers, todayKey) {
  if (!tomorrowMembers || !tomorrowMembers.length) return displayMembers;
  const map = new Map();
  tomorrowMembers.forEach((tm) => {
    const nicknameKey = normalizeNickname(tm.nickname);
    if (nicknameKey) map.set(`nick:${nicknameKey}`, tm);
    if (tm.id) map.set(`id:${tm.id}`, tm);
  });
  return displayMembers.map((m) => {
    const keys = [];
    const nicknameKey = normalizeNickname(m.nickname);
    if (nicknameKey) keys.push(`nick:${nicknameKey}`);
    if (m.id) keys.push(`id:${m.id}`);
    const tm = keys.map((key) => map.get(key)).find(Boolean) || null;
    if (!tm) return m;
    const items = tm.todos || [];
    if (!items.length) return m;
    const setAt = typeof tm.setAt === "string" ? tm.setAt : "";
    // 어제 이전에 적어둔 계획인데 아직 이월이 안 됨 → 오늘 투두로 합쳐서 표시.
    if (setAt && todayKey && setAt < todayKey) {
      const planned = items.map((t) => ({
        ...t,
        id: `plan-${t.id}`,
        done: false,
        started: false,
        completedAt: null,
      }));
      return { ...m, todos: [...(m.todos || []), ...planned] };
    }
    // 오늘 적은 진짜 '내일' 계획은 내일 투두 칸에 그대로 표시.
    return { ...m, tomorrowTodos: items };
  });
}

// Attach event data to display members by matching nickname.
// 월간 문서를 이미 떠 있는 멤버 카드에 붙인다. mergeDisplayMembers를 건드리지
// 않는 이유: 월간만 있고 daily/weekly/루틴 어디에도 없는 사람은 애초에 방에서
// 활동한 근거가 없다. 월간 문서는 한 달을 이어받아 오래 남으므로, 그걸 존재
// 근거로 삼으면 떠난 사람이 한 달 내내 방에 남는다.
function attachMonthlyTodos(displayMembers, monthlyMembers) {
  if (!monthlyMembers || !monthlyMembers.length) return displayMembers;
  const map = new Map();
  monthlyMembers.forEach((mm) => {
    const nicknameKey = normalizeNickname(mm.nickname);
    if (nicknameKey) map.set(`nick:${nicknameKey}`, mm);
    if (mm.id) map.set(`id:${mm.id}`, mm);
  });
  return displayMembers.map((m) => {
    const keys = [];
    const nicknameKey = normalizeNickname(m.nickname);
    if (nicknameKey) keys.push(`nick:${nicknameKey}`);
    if (m.id) keys.push(`id:${m.id}`);
    const mm = keys.map((key) => map.get(key)).find(Boolean) || null;
    const items = mm?.todos || [];
    if (!items.length) return m;
    return { ...m, monthlyTodos: items };
  });
}

function attachEvents(displayMembers, eventMembers) {
  if (!eventMembers || !eventMembers.length) return displayMembers;
  const map = new Map();
  eventMembers.forEach((em) => {
    const key = normalizeNickname(em.nickname);
    if (key) map.set(key, em);
  });
  return displayMembers.map((m) => {
    const key = normalizeNickname(m.nickname);
    const em = key ? map.get(key) : null;
    if (!em) return m;
    return { ...m, events: em.events || [] };
  });
}


function chooseSelfRecord(records, uid, nickname, todoKey = "todos") {
  const selfCandidates = records.filter(
    (record) => record.id === uid || hasSameNickname(record, nickname)
  );
  const ownRecord = selfCandidates.find((record) => record.id === uid) || null;

  if (ownRecord) {
    return { preferred: ownRecord, selfCandidates };
  }

  const preferred = selfCandidates.reduce((best, candidate) => {
    if (!best) return candidate;
    return choosePreferredRecord(best, candidate, todoKey);
  }, null);

  return { preferred, selfCandidates };
}


// 원본은 루틴 item의 noteState — 여기서 만드는 건 투두 목록에 끼워 넣는 파생 뷰다.
function getRoutineNoteTodos(routineItems) {
  const out = [];
  (routineItems || []).forEach((it) => {
    if (it.off) return;
    const state = it.noteState && typeof it.noteState === "object" ? it.noteState : {};
    const routineName = (it.text || "").trim();
    parseRoutineNoteParts(it).forEach((part) => {
      const st = state[part];
      out.push({
        // 어느 루틴에서 올라온 항목인지 알 수 있게 루틴 이름을 앞에 붙인다.
        id: `rt-${it.id}-${part}`,
        text: routineName ? `${routineName} · ${part}` : part,
        started: st === "doing",
        done: st === "done",
        fromRoutine: it.id,
        notePart: part,
        routineName,
      });
    });
  });
  return out;
}

// detail이 투두로 올라간 루틴은 루틴 카운트에서 빼고 투두 쪽에서만 센다 (중복 방지).
function isRoutineCountable(item) {
  return !item.off && parseRoutineNoteParts(item).length === 0;
}

// 루틴 항목 하나의 완료 여부. detail(조각)이 있으면 조각이 전부 done이어야 완료.
function isRoutineItemDone(item) {
  const parts = parseRoutineNoteParts(item);
  if (parts.length > 0) {
    const st = item.noteState && typeof item.noteState === "object" ? item.noteState : {};
    return parts.every((p) => st[p] === "done");
  }
  return !!item.done;
}

// 오늘 이전의 최신 저장 목록. 접속 간격이나 항목 나이로 미완료를 버리지 않는다.
async function findCarrySourceDaily(userUid, currentDateKey) {
  const historySnap = await getDocs(
    query(collection(db, historyDatesCol()), orderBy("date", "desc"))
  );

  const candidateDates = [];
  for (const historyDoc of historySnap.docs) {
    const historyDate = historyDoc.data().date;
    if (!historyDate || historyDate >= currentDateKey) continue;
    candidateDates.push(historyDate);
  }

  // 순차로 읽으면 여러 번 왕복하므로 이월이 늦어진다. 그 사이 사용자가
  // 빈 목록을 보고 새 항목을 적으면 쓰기가 엇갈리므로, 한 번에 읽고 최근 날을 고른다.
  const snaps = await Promise.all(
    candidateDates.map((historyDate) =>
      getDoc(doc(db, dailyCol(historyDate), userUid))
    )
  );

  return pickCarrySource(snaps.map((snap) => (snap.exists() ? snap.data() : null)));
}

async function findRecentDailyMatchByNickname(targetNickname) {
  if (!targetNickname) return null;

  const historySnap = await getDocs(
    query(collection(db, historyDatesCol()), orderBy("date", "desc"))
  );

  let bestMatch = null;

  for (const historyDoc of historySnap.docs) {
    const historyDate = historyDoc.data().date;
    const matchSnap = await getDocs(
      query(
        collection(db, dailyCol(historyDate)),
        where("nickname", "==", targetNickname)
      )
    );

    const validDocs = matchSnap.docs.filter((docSnap) => isValidUid(docSnap.id));

    if (validDocs.length) {
      const bestDoc = validDocs.reduce((best, current) => {
        if (!best) return current;
        const bestData = best.data();
        const currentData = current.data();
        return choosePreferredRecord(bestData, currentData) === currentData ? current : best;
      }, null);
      const nextMatch = {
        id: bestDoc.id,
        date: historyDate,
        data: bestDoc.data(),
      };
      bestMatch = !bestMatch
        ? nextMatch
        : choosePreferredRecord(bestMatch.data, nextMatch.data) === nextMatch.data
          ? nextMatch
          : bestMatch;
    }
  }

  return bestMatch;
}

const AVATAR_LIST = [
  "🥹", "💓", "🌿", "😴", "😺", "😻", "🐱", "🐤",
  "👻", "🌙", "🐰", "🍧", "🍕", "🥚", "🐮", "🐷",
  "🐙", "🦋", "🌸", "🌻", "🍀", "⭐", "🔥", "💎",
];

function getBadge(doneCount, totalCount) {
  if (!totalCount || totalCount <= 0) return { emoji: "", label: "" };
  // 항목이 너무 적으면 시동까지만 — 1~2개로 마스터 풀리는 거 방지
  if (totalCount < 3) {
    if (doneCount >= 1) return { emoji: "🌱", label: "시동 걸림" };
    return { emoji: "", label: "" };
  }
  // 비율 뱃지가 카운트 뱃지보다 우선 — 위 조건이 맞으면 아래까지 안 내려감
  // 다 끝낸 날은 "거의"가 아니다. 나눗셈 오차를 타지 않게 개수로 바로 비교한다.
  if (doneCount >= totalCount) return { emoji: "✨", label: "완벽한 하루" };
  const pct = doneCount / totalCount;
  // ✨는 완주 차지가 됐으니 0.9는 다른 얼굴로 — 같은 이모지면 둘을 못 가린다.
  if (pct >= 0.9) return { emoji: "🌟", label: "거의 다 왔음" };
  if (pct >= 0.5) return { emoji: "🏅", label: "꾸준한 루티너" };
  if (doneCount >= 3) return { emoji: "🔥", label: "집중 루티너" };
  if (doneCount >= 1) return { emoji: "🌱", label: "시동 걸림" };
  return { emoji: "", label: "" };
}

/* ── Firestore 경로 ── */
const dailyCol = (date) => `daily/${date}/users`;
const weeklyCol = (wk) => `weekly/${wk}/users`;
const monthlyCol = (mk) => `monthly/${mk}/users`;
const historyDatesCol = () => "historyDates";
const routineCol = () => "routines";
const eventsCol = () => "events";
const challengesCol = () => "challenges";
const tomorrowCol = () => "tomorrows";
// 완수 알림(오늘 날짜 아래). mobile-lite도 같은 곳에 같은 모양으로 남긴다.
const notiCol = (date) => `daily/${date}/notifications`;
// 해빗 문서. 루틴처럼 닉네임 기준 id(nick_<닉네임>)라 mobile-lite와 같은 문서를 본다.
const habitsCol = () => "habits";

/* ── 루틴 상수 ── */
const ROUTINE_SECTIONS = [
  { id: "morning", label: "아침", emoji: "🌅" },
  { id: "lunch", label: "점심", emoji: "🌞" },
  { id: "evening", label: "저녁", emoji: "🌙" },
  { id: "anytime", label: "아무때나", emoji: "⏰" },
];

const routineStorageKeyFor = (uid) => (uid ? `todoRoom:routine:${uid}` : "");
// 루틴 문서는 닉네임 기준으로 저장해 같은 닉네임이면 기기가 달라도 같은 문서를 공유한다.
// (다른 멤버 표시는 attachRoutines가 이미 닉네임 필드로 매칭하므로 doc id 형식은 자유롭다.)
const routineDocIdFor = (nickname) => {
  const n = normalizeNickname(nickname);
  return n ? `nick_${encodeURIComponent(n)}` : "";
};
function loadStoredRoutine(key) {
  if (!key) return { items: [], doneDate: "" };
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return { items: [], doneDate: "" };
    const parsed = JSON.parse(raw);
    return {
      items: Array.isArray(parsed.items) ? parsed.items : [],
      doneDate: parsed.doneDate || "",
    };
  } catch {
    return { items: [], doneDate: "" };
  }
}
function saveStoredRoutine(key, value) {
  if (!key) return;
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {
    // 저장 공간이 막혀도 현재 세션의 루틴 편집은 유지한다.
  }
}

function clearTodoRoomBrowserStorage() {
  const prefixes = ["todoRoom_", "todoRoom:"];
  const removed = [];

  [localStorage, sessionStorage].forEach((storage) => {
    const keys = [];
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (key && prefixes.some((prefix) => key.startsWith(prefix))) {
        keys.push(key);
      }
    }

    keys.forEach((key) => {
      storage.removeItem(key);
      removed.push(key);
    });
  });

  return removed;
}

async function clearTodoRoomIndexedDb() {
  if (!window.indexedDB || typeof window.indexedDB.databases !== "function") {
    return [];
  }

  const databases = await window.indexedDB.databases();
  const names = databases
    .map((database) => database.name)
    .filter(Boolean)
    .filter((name) => /firebase|firestore|todo-room|todoRoom/i.test(name));

  await Promise.all(
    names.map(
      (name) =>
        new Promise((resolve) => {
          const request = window.indexedDB.deleteDatabase(name);
          request.onsuccess = () => resolve();
          request.onerror = () => resolve();
          request.onblocked = () => resolve();
        })
    )
  );

  return names;
}

/* ── 자동 백업 (localStorage 기반 안전망) ── */
const BACKUP_KEY = "todoRoom_backups_v1";
const BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24h
const MAX_BACKUPS = 7;

function loadBackups() {
  try {
    const raw = localStorage.getItem(BACKUP_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch { return {}; }
}
function saveBackups(backups) {
  try { localStorage.setItem(BACKUP_KEY, JSON.stringify(backups)); }
  catch (err) { console.warn("backup save failed (storage full?)", err); }
}
async function captureBackupSnapshot(currentDayKey, currentWeekKey, currentMonthKey) {
  const cols = [
    ["routines", routineCol()],
    ["daily", dailyCol(currentDayKey)],
    ["weekly", weeklyCol(currentWeekKey)],
    ["monthly", monthlyCol(currentMonthKey)],
    ["tomorrows", tomorrowCol()],
  ];
  const data = {};
  for (const [tag, path] of cols) {
    try {
      const snap = await getDocs(collection(db, path));
      const rows = [];
      snap.forEach((d) => rows.push({ id: d.id, ...d.data() }));
      data[tag] = rows;
    } catch (err) {
      console.warn("backup read failed:", path, err);
      data[tag] = [];
    }
  }
  return { timestamp: Date.now(), iso: new Date().toISOString(), data };
}

/* ─────────────────────────────── App ─────────────────────────────── */
export default function App() {
  const profileRef = useRef({
    nickname: getSavedNickname(),
    avatar: getSavedAvatar(),
  });

  const [uid, setUid] = useState(() => getUid());
  const [currentDayKey, setCurrentDayKey] = useState(() => todayKey());
  // 인터벌 콜백(빈 deps)에서 최신 day key를 비교하기 위한 ref. setCurrentDayKey와 동기 유지.
  const dayKeyRef = useRef(currentDayKey);
  const [currentWeekKey, setCurrentWeekKey] = useState(() => weekKey());
  const [currentMonthKey, setCurrentMonthKey] = useState(() => monthKey());
  const [nickname, setNickname] = useState(getSavedNickname);
  const [avatar, setAvatar] = useState(getSavedAvatar);
  const [nicknameConfirmed, setNicknameConfirmed] = useState(!!getSavedNickname());

  const dailyStorageKey = `todoRoom_daily_${uid}_${currentDayKey}`;
  const weeklyStorageKey = `todoRoom_weekly_${uid}_${currentWeekKey}`;
  const monthlyStorageKey = `todoRoom_monthly_${uid}_${currentMonthKey}`;
  // 지난달에서 이어받은 개수를 적어두는 자리. 이어받기는 기기당 달마다 한 번만
  // 도니까, 새로고침해도 알림이 남아 있으려면 결과를 따로 남겨야 한다.
  const monthlyCarryKey = `todoRoom_monthlyCarry_${uid}_${currentMonthKey}`;
  const tomorrowStorageKey = `todoRoom_tomorrow_${uid}`;
  const routineStorageKey = routineStorageKeyFor(uid);
  // Firestore 루틴 문서 id (닉네임 기준 — 같은 닉네임이면 기기 간 동기화됨)
  const routineDocId = routineDocIdFor(nickname);
  const eventsStorageKey = `todoRoom_events_${uid}`;
  const challengesStorageKey = `todoRoom_challenges_${uid}`;
  const [profileRecoveryChecked, setProfileRecoveryChecked] = useState(
    !!getSavedNickname()
  );
  const [nickInput, setNickInput] = useState(getSavedNickname());
  const [avatarPick, setAvatarPick] = useState(getSavedAvatar() || AVATAR_LIST[0]);

  // 투두
  const [todoText, setTodoText] = useState("");
  const [weeklyTodoText, setWeeklyTodoText] = useState("");
  const [monthlyTodoText, setMonthlyTodoText] = useState("");
  const [tomorrowText, setTomorrowText] = useState("");
  const [myDaily, setMyDaily] = useState(() => loadStoredTodos(dailyStorageKey));
  const [myWeekly, setMyWeekly] = useState(() => loadStoredTodos(weeklyStorageKey));
  const [myMonthly, setMyMonthly] = useState(() => loadStoredTodos(monthlyStorageKey));
  const [monthlyCarryCount, setMonthlyCarryCount] = useState(0);
  const [myTomorrow, setMyTomorrow] = useState(
    () => loadStoredTomorrow(tomorrowStorageKey).todos
  );
  const [tomorrowOpen, setTomorrowOpen] = useState(false);

  // 이벤트 (D-day)
  const [events, setEvents] = useState(() => loadStoredEvents(eventsStorageKey));
  const [eventPopoverOpen, setEventPopoverOpen] = useState(false);

  // 챌린지 (장기 누적 진도)
  const [challenges, setChallenges] = useState(() =>
    loadStoredChallenges(challengesStorageKey)
  );

  // 루틴 (반복되는 매일 습관 — 매일 자정에 done만 리셋, 항목은 영구)
  const [myRoutine, setMyRoutine] = useState({ items: [], doneDate: "" });
  // 루틴 문서가 도착하기 전에는 예약을 붙일 대상을 찾을 수 없다. 그 상태로 롤오버하면
  // 전부 "루틴 없음"으로 판정돼 일반 투두로 떨어지므로, 도착할 때까지 미룬다.
  const [routineDocLoaded, setRoutineDocLoaded] = useState(false);
  // 구독하지 않는 경로(로컬 개발, 닉네임 문서 id 없음)에서는 로컬 루틴이 곧 진실이다.
  // 여기서 열어주지 않으면 미리 세운 루틴 예약이 영영 내려오지 못한다.
  const routineReady = !routineDocId || isLocalDevHost() || routineDocLoaded;
  const myRoutineRef = useRef(myRoutine);
  // 오늘 목록의 "지금 이 순간" 값. 이월은 Firestore 왕복이 여러 번이라 수 초가
  // 걸리는데, 그 사이 사용자가 새 항목을 적으면 렌더 클로저의 myDaily는 이미
  // 낡아 있다. 낡은 배열로 문서를 통째로 덮어쓰면 서로의 항목을 지운다.
  // 목록을 바꾸는 쪽은 모두 이 ref를 먼저 갱신하고, 쓰는 쪽은 이 ref를 읽는다.
  const myDailyRef = useRef(myDaily);
  const previousRoutineStorageKeyRef = useRef(routineStorageKey);
  const pendingWeeklyTodosRef = useRef(null);
  const pendingMonthlyTodosRef = useRef(null);
  // 아직 원격에서 되돌아오지 않은 오늘 목록. 주간 목록이 쓰던 보호를 오늘에도 건다.
  const pendingDailyTodosRef = useRef(null);
  const [routineText, setRoutineText] = useState("");
  const [routineSection, setRoutineSection] = useState("morning");
  const [routineCelebrated, setRoutineCelebrated] = useState(false);

  // 다른 멤버
  const [members, setMembers] = useState([]);
  const [weeklyMembers, setWeeklyMembers] = useState([]);
  const [monthlyMembers, setMonthlyMembers] = useState([]);
  const [routineMembers, setRoutineMembers] = useState([]);
  const [eventMembers, setEventMembers] = useState([]);
  const [challengeMembers, setChallengeMembers] = useState([]);
  const [tomorrowMembers, setTomorrowMembers] = useState([]);
  const [dailyCarryReady, setDailyCarryReady] = useState(false);
  const [tab, setTab] = useState("today"); // today | history
  const [historyDates, setHistoryDates] = useState([]);
  const [historyData, setHistoryData] = useState(null);
  const [historyWeeklyData, setHistoryWeeklyData] = useState(null);
  const [historyMonthlyData, setHistoryMonthlyData] = useState(null);
  const [selectedDate, setSelectedDate] = useState(null);
  const ghostSweepRef = useRef("");
  const presenceRef = useRef("");
  const [membersReadyKey, setMembersReadyKey] = useState("");
  // 데일리 리스너만 도착하면 true. 스켈레톤은 이걸 기준으로 걷어내
  // 위클리까지 안 기다리고 멤버 카드를 먼저 보여준다. (membersReady는 위클리 포함 완전 준비 상태)
  const [dailyReadyKey, setDailyReadyKey] = useState("");
  const skipDailyStorageSaveRef = useRef(false);
  const skipWeeklyStorageSaveRef = useRef(false);
  const skipMonthlyStorageSaveRef = useRef(false);
  const memberSnapshotSavedRef = useRef("");
  const legacyWeekKeyValue = legacyWeekKey();
  const currentMembersReadyKey = `${uid}:${nickname}:${currentDayKey}:${currentWeekKey}:${legacyWeekKeyValue}`;
  const membersReady = membersReadyKey === currentMembersReadyKey;
  const dailyReady = dailyReadyKey === currentMembersReadyKey;
  const memberSnapshotCacheKey = `${MEMBER_SNAPSHOT_CACHE_PREFIX}_${currentDayKey}_${currentWeekKey}`;
  // 폴백은 "오늘" 스냅샷만. 전날·마지막본 스냅샷까지 쓰면 한참 전에 떠난 사람이
  // 다시 뜬다 — 스냅샷은 그 사람이 활동하던 때의 todos를 그대로 안고 있고
  // updatedAt은 저장되지도 않아서, 어떤 "오늘 활동했나" 검사도 통과해 버린다.
  const cachedOtherMembers = useMemo(
    () => loadCachedMemberSnapshot(memberSnapshotCacheKey),
    [memberSnapshotCacheKey]
  );
  const [quizConfig, setQuizConfig] = useState(null);
  // 완수 알림: 오늘 최근 3건. 날짜가 바뀌면 이전 날 것은 보이지 않게 날짜와 함께 둔다.
  const [notices, setNotices] = useState({ day: "", list: [] });
  // 해빗 문서(닉네임 기준). 다른 닉네임의 값이 잠깐이라도 섞이지 않게 문서 id와 함께 둔다.
  const [habitsState, setHabitsState] = useState({ docId: "", value: null });
  // 루틴 날짜 넘김 때 잡아 둔 '지난날 끝낸 루틴'(그날 칸을 채우기만 한다).
  const pendingHabitCaptureRef = useRef([]);
  const habitsServerRef = useRef({ docId: "", value: null });
  const habitsSaveChainRef = useRef(Promise.resolve());
  const myHabits = habitsState.docId === routineDocId ? habitsState.value : null;
  const [habitInput, setHabitInput] = useState("");
  const [habitEditing, setHabitEditing] = useState(null); // { id, name }
  const [habitHistoryMonth, setHabitHistoryMonth] = useState(null);

  // 루틴 날짜 넘김 직전: 지난날 끝낸 루틴을 그날 해빗 칸에 남기려고 잡아 둔다
  // (다른 기기·라이트에서 끝낸 경우 포함). 해빗 문서가 도착하면 아래 효과가 채운다.
  const captureHabitDay = (items, doneDate) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(doneDate || "") || doneDate >= currentDayKey) return;
    const names = habitDoneNames({ routineItems: items, isRoutineDone: isRoutineItemDone });
    if (names.size) pendingHabitCaptureRef.current.push({ dayKey: doneDate, names });
  };

  // (위클리 항상 표시)

  useEffect(() => {
    myRoutineRef.current = myRoutine;
  }, [myRoutine]);

  // 원격 스냅샷·로컬 캐시 등 commitMyDaily를 거치지 않는 경로까지 ref를 맞춘다.
  useEffect(() => {
    myDailyRef.current = myDaily;
  }, [myDaily]);

  // 오늘 목록을 바꾸는 표준 경로. state보다 먼저 ref를 갱신해서, 같은 틱에
  // 이어지는 원격 쓰기가 항상 최신 목록을 보게 한다.
  const commitMyDaily = useCallback((next) => {
    myDailyRef.current = next;
    // 같은 내용이 원격에서 돌아올 때까지는 로컬이 진실이다. 이게 없으면 조금 늦게
    // 도착한 옛 스냅샷이 방금 적은 항목을 지운 목록으로 화면을 되돌린다.
    pendingDailyTodosRef.current = next;
    setMyDaily(next);
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => {
      const nextDayKey = todayKey();
      const nextWeekKey = weekKey();
      const nextMonthKey = monthKey();

      if (nextDayKey !== dayKeyRef.current) {
        dayKeyRef.current = nextDayKey;
        setCurrentDayKey(nextDayKey);
      }
      setCurrentWeekKey((prev) => (prev === nextWeekKey ? prev : nextWeekKey));
      setCurrentMonthKey((prev) => (prev === nextMonthKey ? prev : nextMonthKey));
    }, 10000);

    return () => {
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    skipDailyStorageSaveRef.current = true;
    // 날짜나 사용자가 바뀌면 이전 목록에 걸어둔 보호를 푼다. 안 그러면 어제 목록이
    // 오늘 스냅샷을 계속 이긴다.
    pendingDailyTodosRef.current = null;
    const timer = window.setTimeout(() => {
      const stored = loadStoredTodos(dailyStorageKey);
      myDailyRef.current = stored;
      setMyDaily(stored);
    }, 0);

    return () => {
      window.clearTimeout(timer);
    };
  }, [dailyStorageKey]);

  useEffect(() => {
    skipWeeklyStorageSaveRef.current = true;
    const timer = window.setTimeout(() => {
      setMyWeekly(loadStoredTodos(weeklyStorageKey));
    }, 0);

    return () => {
      window.clearTimeout(timer);
    };
  }, [weeklyStorageKey]);

  useEffect(() => {
    skipMonthlyStorageSaveRef.current = true;
    // 달이 바뀌면 지난달 목록에 걸어둔 보호를 푼다 — 안 그러면 지난달 목록이
    // 이번 달 스냅샷을 계속 이긴다(주간과 같은 이유).
    pendingMonthlyTodosRef.current = null;
    const timer = window.setTimeout(() => {
      setMyMonthly(loadStoredTodos(monthlyStorageKey));
    }, 0);

    return () => {
      window.clearTimeout(timer);
    };
  }, [monthlyStorageKey]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMonthlyCarryCount(Number(localStorage.getItem(monthlyCarryKey)) || 0);
  }, [monthlyCarryKey]);

  useEffect(() => {
    // 저장소 키가 바뀌면 해당 사용자의 로컬 이벤트로 즉시 전환한다.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setEvents(loadStoredEvents(eventsStorageKey));
  }, [eventsStorageKey]);

  useEffect(() => {
    saveStoredEvents(eventsStorageKey, events);
  }, [eventsStorageKey, events]);

  useEffect(() => {
    // 저장소 키가 바뀌면 해당 사용자의 로컬 챌린지로 즉시 전환한다.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setChallenges(loadStoredChallenges(challengesStorageKey));
  }, [challengesStorageKey]);

  useEffect(() => {
    saveStoredChallenges(challengesStorageKey, challenges);
  }, [challengesStorageKey, challenges]);

  // 이 기기가 컬렉션별로 저장한 적 있는 항목 키(사본에서 "내가 지운 것"과 "남이 적은 것"을 가른다).
  const duplicateKnownRef = useRef(null);
  if (!duplicateKnownRef.current) duplicateKnownRef.current = createKnownItems();

  // 이 기기가 마지막으로 본 서버 목록(문서별). 3-way 병합의 기준이 된다.
  // 구독이 끊긴 동안 화면 값이 낡아도, 이 기준이 있어야 "내가 바꾼 것"과
  // "남이 바꾼 것"을 가를 수 있다. 없으면(새로고침 직후) 아무것도 지우지 않는다.
  const remoteBaseRef = useRef(null);
  if (!remoteBaseRef.current) remoteBaseRef.current = new Map();
  const baseKeyOf = (collectionPath, docId) => `${collectionPath}/${docId}`;
  const rememberRemoteBase = useCallback((collectionPath, docId, list) => {
    if (!docId) return;
    remoteBaseRef.current.set(
      baseKeyOf(collectionPath, docId),
      Array.isArray(list) ? list : []
    );
  }, []);

  // 내 문서도 사본처럼 트랜잭션으로 읽고 쓴다. 예전엔 조건 없는 setDoc이라, 웹 탭이 자는
  // 사이 폰(피클)에서 적은 항목이 통째로 덮여 사라졌다.
  const writeOwnListDoc = useCallback(
    (collectionPath, docId, payload) => {
      if (!canWriteRemote()) return Promise.resolve(false);
      const ref = doc(db, collectionPath, docId);
      const field = listFieldOfPayload(payload);
      if (!field) return setDoc(ref, payload);

      const baseKey = baseKeyOf(collectionPath, docId);
      const base = remoteBaseRef.current.get(baseKey) ?? null;
      duplicateKnownRef.current.remember(collectionPath, payload[field]);

      return runTransaction(db, async (tx) => {
        const snap = await tx.get(ref);
        const next = snap.exists() ? mergeOwnPayload(payload, snap.data(), base) : payload;
        tx.set(ref, next);
        return next[field];
      }).then((writtenList) => {
        // 방금 쓴 내용이 곧 서버 상태다 — 구독이 끊겨 있어도 다음 저장의 기준이 된다.
        remoteBaseRef.current.set(baseKey, Array.isArray(writtenList) ? writtenList : []);
        return true;
      });
    },
    []
  );

  const syncDuplicateNicknameDocs = useCallback(
    async (collectionPath, nextNickname, payload) => {
      const normalizedNickname = normalizeNickname(nextNickname);
      if (!normalizedNickname) return;
      const field = listFieldOf(payload);
      const known = duplicateKnownRef.current;
      if (field) known.remember(collectionPath, payload[field]);

      const sameNicknameSnap = await getDocs(
        query(collection(db, collectionPath), where("nickname", "==", normalizedNickname))
      );

      // 사본마다 트랜잭션으로 읽고 쓴다. 이 기기가 본 적 없는 항목(다른 기기가 그 문서에 막
      // 적은 것)은 지우지 않고 남긴다 — 예전엔 통째로 덮어써서 조용히 사라질 수 있었다.
      await Promise.all(
        sameNicknameSnap.docs
          .filter((docSnap) => docSnap.id !== uid && isValidUid(docSnap.id))
          .map((docSnap) => {
            const ref = doc(db, collectionPath, docSnap.id);
            if (!field) return writeSetDoc(ref, payload);
            if (!canWriteRemote()) return Promise.resolve(false);
            return runTransaction(db, async (tx) => {
              const snap = await tx.get(ref);
              if (!snap.exists()) return false; // 그 사이 지워졌으면 되살리지 않는다
              const theirs = snap.data()?.[field];
              const merged = mergeDuplicateList(payload[field], theirs, known.get(collectionPath));
              tx.set(ref, { ...payload, [field]: merged });
              return true;
            });
          })
      );
    },
    [uid]
  );

  const loadNicknameMatches = useCallback(async (rawNickname) => {
    const normalizedNickname = normalizeNickname(rawNickname);
    if (!normalizedNickname) return [];
    if (isLocalDevHost()) return [];
    const weeklyKeys =
      currentWeekKey === legacyWeekKeyValue
        ? [currentWeekKey]
        : [currentWeekKey, legacyWeekKeyValue];

    const [dailyMatches, weeklyMatchGroups, monthlyMatches, eventMatches] =
      await Promise.all([
        getDocs(
          query(
            collection(db, dailyCol(currentDayKey)),
            where("nickname", "==", normalizedNickname)
          )
        ),
        Promise.all(
          weeklyKeys.map((wk) =>
            getDocs(
              query(
                collection(db, weeklyCol(wk)),
                where("nickname", "==", normalizedNickname)
              )
            )
          )
        ),
        getDocs(
          query(
            collection(db, monthlyCol(currentMonthKey)),
            where("nickname", "==", normalizedNickname)
          )
        ),
        getDocs(
          query(
            collection(db, eventsCol()),
            where("nickname", "==", normalizedNickname)
          )
        ),
      ]);

    const dailyRecords = dailyMatches.docs.map((docSnap) => ({
      id: docSnap.id,
      ...docSnap.data(),
    }));
    const weeklyRecords = weeklyMatchGroups.flatMap((weeklyMatches) =>
      weeklyMatches.docs.map((docSnap) => ({
        id: docSnap.id,
        ...docSnap.data(),
      }))
    );
    const monthlyRecords = monthlyMatches.docs.map((docSnap) => ({
      id: docSnap.id,
      ...docSnap.data(),
    }));
    const eventRecords = eventMatches.docs.map((docSnap) => ({
      id: docSnap.id,
      ...docSnap.data(),
    }));

    return collectNicknameMatches({
      dailyRecords,
      weeklyRecords,
      monthlyRecords,
      eventRecords,
      recentMatch: null,
    });
  }, [currentDayKey, currentWeekKey, currentMonthKey, legacyWeekKeyValue]);

  const resolveNicknameSession = useCallback(
    async (rawNickname, fallbackAvatar = avatarPick) => {
      const normalizedNickname = normalizeNickname(rawNickname);
      if (!normalizedNickname) return false;

      try {
        const matches = await loadNicknameMatches(normalizedNickname);
        const bestMatch = matches.reduce((best, candidate) => {
          if (!best) return candidate;
          return choosePreferredNicknameMatch(best, candidate);
        }, null);

        const nextUid = bestMatch?.id || uid;
        const nextAvatar =
          bestMatch?.avatar || fallbackAvatar || avatar || AVATAR_LIST[0];

        if (nextUid !== uid) {
          localStorage.setItem("todoRoom_uid", nextUid);
          setUid(nextUid);
        }

        if (bestMatch) {
          pendingDailyTodosRef.current = null;
          pendingMonthlyTodosRef.current = null;
          setMyDaily(bestMatch.hasDailyDoc ? bestMatch.dailyTodos : []);
          setMyWeekly(bestMatch.hasWeeklyDoc ? bestMatch.weeklyTodos : []);
          setMyMonthly(bestMatch.hasMonthlyDoc ? bestMatch.monthlyTodos : []);
          if (bestMatch.hasEventsDoc) setEvents(bestMatch.events || []);
        }

        setNickname(normalizedNickname);
        setNickInput(normalizedNickname);
        setAvatar(nextAvatar);
        setAvatarPick(nextAvatar || AVATAR_LIST[0]);
        setNicknameConfirmed(true);
        localStorage.setItem("todoRoom_nickname", normalizedNickname);
        localStorage.setItem("todoRoom_avatar", nextAvatar || "");
        return true;
      } catch (error) {
        console.error("Nickname resolve failed:", error);
        const nextAvatar = fallbackAvatar || avatar || AVATAR_LIST[0];

        setNickname(normalizedNickname);
        setNickInput(normalizedNickname);
        setAvatar(nextAvatar);
        setAvatarPick(nextAvatar || AVATAR_LIST[0]);
        setNicknameConfirmed(true);
        localStorage.setItem("todoRoom_nickname", normalizedNickname);
        localStorage.setItem("todoRoom_avatar", nextAvatar || "");
        return false;
      }
    },
    [avatar, avatarPick, loadNicknameMatches, uid]
  );

  /* ── 닉네임 확정: 같은 닉네임이면 기존 uid에 연결 ── */
  const confirmNickname = async () => {
    const normalizedNickname = normalizeNickname(nickInput);
    if (!normalizedNickname) return;

    await resolveNicknameSession(normalizedNickname, avatarPick);
  };

  /* ── Firestore 데일리 동기화 ── */
  const syncMyDaily = useCallback(
    (todos) => {
      if (!nicknameConfirmed || !uid) return;
      const date = currentDayKey;
      const payload = {
        nickname,
        avatar,
        todos,
        updatedAt: serverTimestamp(),
      };

      void writeOwnListDoc(dailyCol(date), uid, payload).catch((error) => {
        console.error("Failed to sync daily todos", error);
      });
      void syncDuplicateNicknameDocs(dailyCol(date), nickname, payload).catch((error) => {
        console.error("Failed to sync duplicate daily todos", error);
      });
      // 날짜 기록
      void writeSetDoc(doc(db, historyDatesCol(), date), { date }).catch((error) => {
        console.error("Failed to sync history date", error);
      });
    },
    [
      uid,
      nickname,
      avatar,
      nicknameConfirmed,
      currentDayKey,
      syncDuplicateNicknameDocs,
      writeOwnListDoc,
    ]
  );

  const syncMyWeekly = useCallback(
    (todos) => {
      if (!nicknameConfirmed || !uid) return;
      const weeklyKeys = Array.from(new Set([currentWeekKey, legacyWeekKeyValue]));
      const payload = {
        nickname,
        avatar,
        todos,
        updatedAt: serverTimestamp(),
      };

      weeklyKeys.forEach((wk) => {
        void writeOwnListDoc(weeklyCol(wk), uid, payload).catch((error) => {
          console.error("Failed to sync weekly todos", error);
        });
        void syncDuplicateNicknameDocs(weeklyCol(wk), nickname, payload).catch((error) => {
          console.error("Failed to sync duplicate weekly todos", error);
        });
      });
    },
    [
      uid,
      nickname,
      avatar,
      nicknameConfirmed,
      currentWeekKey,
      legacyWeekKeyValue,
      syncDuplicateNicknameDocs,
      writeOwnListDoc,
    ]
  );

  const syncMyMonthly = useCallback(
    (todos) => {
      if (!nicknameConfirmed || !uid) return;
      const payload = {
        nickname,
        avatar,
        todos,
        updatedAt: serverTimestamp(),
      };

      void writeOwnListDoc(monthlyCol(currentMonthKey), uid, payload).catch((error) => {
        console.error("Failed to sync monthly todos", error);
      });
      void syncDuplicateNicknameDocs(monthlyCol(currentMonthKey), nickname, payload).catch(
        (error) => {
          console.error("Failed to sync duplicate monthly todos", error);
        }
      );
    },
    [
      uid,
      nickname,
      avatar,
      nicknameConfirmed,
      currentMonthKey,
      syncDuplicateNicknameDocs,
      writeOwnListDoc,
    ]
  );

  const syncMyTomorrow = useCallback(
    (todos, setAt) => {
      if (!nicknameConfirmed || !uid) return;
      const payload = {
        nickname,
        avatar,
        todos: Array.isArray(todos) ? todos : [],
        setAt: typeof setAt === "string" ? setAt : "",
        updatedAt: serverTimestamp(),
      };
      void writeSetDoc(doc(db, tomorrowCol(), uid), payload).catch((error) => {
        console.error("Failed to sync tomorrow todos", error);
      });
    },
    [uid, nickname, avatar, nicknameConfirmed]
  );

  /* ── Firestore 이벤트(D-day) 동기화 ── */
  const syncMyEvents = useCallback(
    (eventsArr) => {
      if (!nicknameConfirmed || !uid) return;
      const payload = {
        nickname,
        avatar,
        events: eventsArr || [],
        updatedAt: serverTimestamp(),
      };
      void writeSetDoc(doc(db, eventsCol(), uid), payload).catch((error) => {
        console.error("Failed to sync events", error);
      });
      void syncDuplicateNicknameDocs(eventsCol(), nickname, payload).catch((error) => {
        console.error("Failed to sync duplicate events", error);
      });
    },
    [uid, nickname, avatar, nicknameConfirmed, syncDuplicateNicknameDocs]
  );

  useEffect(() => {
    if (!nicknameConfirmed) return;
    const unsub = onSnapshot(collection(db, eventsCol()), (snap) => {
      const all = [];
      snap.forEach((d) => {
        const data = d.data() || {};
        all.push({
          id: d.id,
          nickname: data.nickname || "",
          avatar: data.avatar || "",
          events: Array.isArray(data.events) ? data.events : [],
        });
      });

      const selfEventCandidates = all.filter(
        (m) => m.id === uid || hasSameNickname(m, nickname)
      );
      const preferredSelfEvent = selfEventCandidates.reduce((best, candidate) => {
        if (!best) return candidate;
        return choosePreferredRecord(best, candidate, "events");
      }, null);

      if (preferredSelfEvent?.events?.length) {
        setEvents((current) => {
          if (JSON.stringify(current) === JSON.stringify(preferredSelfEvent.events)) {
            return current;
          }
          return preferredSelfEvent.events;
        });

        const currentEventRecord = all.find((m) => m.id === uid);
        if (
          preferredSelfEvent.id !== uid &&
          (!currentEventRecord ||
            getTodoCount(currentEventRecord.events) < getTodoCount(preferredSelfEvent.events))
        ) {
          void writeSetDoc(doc(db, eventsCol(), uid), {
            nickname,
            avatar: avatar || preferredSelfEvent.avatar || "",
            events: preferredSelfEvent.events,
            updatedAt: serverTimestamp(),
          }).catch((error) => {
            console.error("Failed to merge duplicate events", error);
          });
        }
      }

      setEventMembers(all.filter((m) => m.id !== uid && !hasSameNickname(m, nickname)));
    }, (error) => {
      console.error("Failed to subscribe event members", error);
    });
    return () => unsub();
  }, [uid, nickname, avatar, nicknameConfirmed]);

  useEffect(() => {
    if (!nicknameConfirmed || !uid) return;
    if (isLocalDevHost()) return;
    const unsub = onSnapshot(doc(db, eventsCol(), uid), (snap) => {
      if (!snap.exists()) return;
      const data = snap.data() || {};
      const remote = Array.isArray(data.events) ? data.events : [];
      setEvents(remote);
    }, (error) => {
      console.error("Failed to subscribe own events", error);
    });
    return () => unsub();
  }, [uid, nicknameConfirmed]);

  /* ── Firestore 챌린지 동기화 ── */
  const syncMyChallenges = useCallback(
    (next) => {
      if (!nicknameConfirmed || !uid) return;
      const payload = {
        nickname,
        avatar,
        challenges: next || [],
        updatedAt: serverTimestamp(),
      };
      void writeSetDoc(doc(db, challengesCol(), uid), payload).catch((error) => {
        console.error("Failed to sync challenges", error);
      });
    },
    [uid, nickname, avatar, nicknameConfirmed]
  );

  useEffect(() => {
    if (!nicknameConfirmed || !uid) return;
    if (isLocalDevHost()) return;
    const unsub = onSnapshot(doc(db, challengesCol(), uid), (snap) => {
      if (!snap.exists()) return;
      const data = snap.data() || {};
      const remote = Array.isArray(data.challenges) ? data.challenges : [];
      setChallenges(remote);
    }, (error) => {
      console.error("Failed to subscribe own challenges", error);
    });
    return () => unsub();
  }, [uid, nicknameConfirmed]);

  useEffect(() => {
    if (!nicknameConfirmed) return;
    const unsub = onSnapshot(collection(db, challengesCol()), (snap) => {
      const all = [];
      snap.forEach((d) => {
        const data = d.data() || {};
        all.push({
          id: d.id,
          nickname: data.nickname || "",
          avatar: data.avatar || "",
          challenges: Array.isArray(data.challenges) ? data.challenges : [],
        });
      });
      setChallengeMembers(all.filter((m) => m.id !== uid));
    }, (error) => {
      console.error("Failed to subscribe challenge members", error);
    });
    return () => unsub();
  }, [uid, nicknameConfirmed]);


  /* ── Firestore 루틴 동기화 ── */
  // 실패를 호출자가 알아야 하는 경로(미리 세운 예약을 루틴에 넣는 롤오버)가 있어서
  // 쓰기 자체는 Promise를 돌려주고, 뒷정리성 호출만 아래 syncMyRoutine으로 삼킨다.
  const writeRoutineDoc = useCallback(
    (next) => {
      if (!nicknameConfirmed || !routineDocId) return Promise.resolve();
      const payload = {
        nickname,
        avatar,
        items: next.items || [],
        doneDate: next.doneDate || currentDayKey,
        updatedAt: serverTimestamp(),
      };
      return writeOwnListDoc(routineCol(), routineDocId, payload);
    },
    [routineDocId, nickname, avatar, nicknameConfirmed, currentDayKey, writeOwnListDoc]
  );

  const syncMyRoutine = useCallback(
    (next) => {
      void writeRoutineDoc(next).catch((error) => {
        console.error("Failed to sync routine", error);
      });
    },
    [writeRoutineDoc]
  );

  // Load own routine from localStorage on uid change, with daily rollover applied
  useEffect(() => {
    if (!routineStorageKey) return;
    const stored = loadStoredRoutine(routineStorageKey);
    if (stored.doneDate && stored.doneDate !== currentDayKey) captureHabitDay(stored.items, stored.doneDate);
    const sameStorageKey = previousRoutineStorageKeyRef.current === routineStorageKey;
    const next = getRoutineForStorageLoad({
      stored,
      current: myRoutineRef.current,
      sameStorageKey,
      currentDayKey,
    });
    previousRoutineStorageKeyRef.current = routineStorageKey;
    setMyRoutine(next);
    setRoutineCelebrated(false);
    const changed =
      stored.doneDate !== currentDayKey ||
      (sameStorageKey &&
        (!stored.items || stored.items.length === 0) &&
        (myRoutineRef.current.items || []).length > 0);
    if (changed) {
      saveStoredRoutine(routineStorageKey, next);
    }
  }, [routineStorageKey, currentDayKey]);

  // Subscribe to ALL routine docs (other members) so we can show their summaries
  useEffect(() => {
    if (!nicknameConfirmed) return;
    const unsub = onSnapshot(collection(db, routineCol()), (snap) => {
      const all = [];
      snap.forEach((d) => {
        const data = d.data() || {};
        all.push({
          id: d.id,
          nickname: data.nickname || "",
          avatar: data.avatar || "",
          items: Array.isArray(data.items) ? data.items : [],
          doneDate: data.doneDate || "",
          // mergeDisplayMembers가 루틴을 세 번째 존재 근거로 쓴다. 이 필드를
          // 흘리면 grace가 영구히 false가 되어 넓힌 의미가 없어진다.
          updatedAt: data.updatedAt || null,
        });
      });
      // 내 문서는 닉네임 기준으로 제외 (doc id가 더 이상 uid가 아님)
      const myKey = normalizeNickname(nickname);
      setRoutineMembers(
        all.filter((m) => normalizeNickname(m.nickname) !== myKey)
      );
    }, (error) => {
      console.error("Failed to subscribe routine members", error);
    });
    return () => unsub();
  }, [uid, nickname, nicknameConfirmed]);

  // 다른 멤버들의 tomorrow 투두 구독
  useEffect(() => {
    if (!nicknameConfirmed) return;
    const unsub = onSnapshot(collection(db, tomorrowCol()), (snap) => {
      const all = [];
      snap.forEach((d) => {
        const data = d.data() || {};
        all.push({
          id: d.id,
          nickname: data.nickname || "",
          avatar: data.avatar || "",
          todos: Array.isArray(data.todos) ? data.todos : [],
          setAt: typeof data.setAt === "string" ? data.setAt : "",
        });
      });
      setTomorrowMembers(all.filter((m) => m.id !== uid));
    }, (error) => {
      console.error("Failed to subscribe tomorrow members", error);
    });
    return () => unsub();
  }, [uid, nicknameConfirmed]);

  // 본인 tomorrow doc 구독 (다른 기기에서 적은 게 흐르도록)
  useEffect(() => {
    if (!nicknameConfirmed || !uid) return;
    if (isLocalDevHost()) return;
    const unsub = onSnapshot(doc(db, tomorrowCol(), uid), (snap) => {
      if (!snap.exists()) return;
      const data = snap.data() || {};
      const remoteTodos = Array.isArray(data.todos) ? data.todos : [];
      const remoteSetAt = typeof data.setAt === "string" ? data.setAt : "";
      setMyTomorrow(remoteTodos);
      saveStoredTomorrow(tomorrowStorageKey, { todos: remoteTodos, setAt: remoteSetAt });
    }, (error) => {
      console.error("Failed to subscribe own tomorrow", error);
    });
    return () => unsub();
  }, [uid, nicknameConfirmed, tomorrowStorageKey]);

  // Subscribe to own routine doc in Firestore (so multi-device stays in sync)
  // 닉네임 기준 문서를 구독 — 같은 닉네임이면 PC/모바일이 같은 문서를 본다.
  useEffect(() => {
    if (!nicknameConfirmed || !routineDocId) return;
    if (isLocalDevHost()) return;
    const unsub = onSnapshot(doc(db, routineCol(), routineDocId), (snap) => {
      if (!snap.exists()) {
        // 닉네임 문서가 아직 없으면(최초/uid→닉네임 마이그레이션) 로컬 루틴을 올려 문서를 만든다.
        const localItems = myRoutineRef.current?.items || [];
        if (localItems.length > 0) syncMyRoutine(myRoutineRef.current);
        setRoutineDocLoaded(true);
        return;
      }
      const data = snap.data() || {};
      const items = Array.isArray(data.items) ? data.items : [];
      // 롤오버로 손보기 전, 서버에 있는 그대로를 병합 기준으로 둔다.
      rememberRemoteBase(routineCol(), routineDocId, items);
      if ((data.doneDate || "") !== currentDayKey) captureHabitDay(items, data.doneDate || "");
      const { items: rolled, changed } = rolloverRoutineDone(items, data.doneDate || "", currentDayKey);
      const next = { items: rolled, doneDate: currentDayKey };
      setMyRoutine(next);
      setRoutineCelebrated(false);
      setRoutineDocLoaded(true);
      saveStoredRoutine(routineStorageKey, next);
      // Never write back an empty payload — would wipe a legit doc that has items elsewhere
      if (changed && rolled.length > 0) syncMyRoutine(next);
    });
    return () => unsub();
  }, [routineDocId, nicknameConfirmed, currentDayKey, routineStorageKey, syncMyRoutine]);

  useEffect(() => {
    if (!routineStorageKey) return;
    saveStoredRoutine(routineStorageKey, myRoutine);
  }, [routineStorageKey, myRoutine]);

  /* ── 완수 알림: 오늘 최근 3건 구독 ── */
  useEffect(() => {
    if (!nicknameConfirmed) return;
    const day = currentDayKey;
    const unsub = onSnapshot(
      query(collection(db, notiCol(day)), orderBy("createdAt", "desc"), limit(3)),
      (snap) => {
        const list = [];
        snap.forEach((d) => list.push({ id: d.id, ...d.data() }));
        setNotices({ day, list });
      },
      (error) => {
        console.error("Failed to subscribe notifications", error);
      }
    );
    return () => unsub();
  }, [nicknameConfirmed, currentDayKey]);

  const notifyComplete = (text, suffix = "") => {
    if (!nicknameConfirmed || !text) return;
    void Promise.resolve(
      writeAddDoc(collection(db, notiCol(currentDayKey)), {
        message: `${nickname}님이 '${text}'을(를) 완수하였습니다!${suffix}`,
        createdAt: serverTimestamp(),
      })
    ).catch((error) => {
      console.error("Failed to write notification", error);
    });
  };

  /* ── 해빗 문서 구독(라이트와 같은 문서) ── */
  useEffect(() => {
    if (!nicknameConfirmed || !routineDocId) return;
    const docId = routineDocId;
    const unsub = onSnapshot(
      doc(db, habitsCol(), docId),
      (snap) => {
        const value = normalizeHabitsDoc(snap.exists() ? snap.data() : null);
        habitsServerRef.current = { docId, value };
        setHabitsState({ docId, value });
      },
      (error) => {
        console.error("Failed to subscribe habits", error);
      }
    );
    return () => unsub();
  }, [routineDocId, nicknameConfirmed]);

  // 해빗 저장: 서버의 최신 문서를 읽어 그 위에 fn을 적용한다(트랜잭션). 라이트나 다른 기기가
  // 그 사이 바꿨어도 그 변경을 덮지 않는다. 화면에는 바로 반영하고, 실패하면 서버 값으로 되돌린다.
  const updateHabits = (fn) => {
    const docId = routineDocId;
    if (!nicknameConfirmed || !docId || habitsState.docId !== docId || !habitsState.value) {
      return Promise.resolve(false);
    }
    setHabitsState((prev) => (prev.docId === docId && prev.value ? { docId, value: fn(prev.value) } : prev));
    if (!canWriteRemote()) return Promise.resolve(true);
    const ref = doc(db, habitsCol(), docId);
    const profile = { nickname, avatar };
    const run = () =>
      runTransaction(db, async (tx) => {
        const snap = await tx.get(ref);
        const current = normalizeHabitsDoc(snap.exists() ? snap.data() : null);
        const next = fn(current);
        if (stableJson(next) === stableJson(current)) return false;
        tx.set(ref, {
          ...profile,
          habits: next.habits,
          months: next.months,
          updatedAt: serverTimestamp(),
        });
        return true;
      });
    const job = habitsSaveChainRef.current.then(run, run).catch((error) => {
      console.error("Failed to save habits", error);
      const server = habitsServerRef.current;
      if (server.docId === docId && server.value) setHabitsState(server);
      return false;
    });
    habitsSaveChainRef.current = job;
    return job;
  };

  // 오늘 완료한 항목 이름(루틴은 오늘 기준으로 넘어간 뒤에만)
  const habitTodayNames = useMemo(
    () =>
      habitDoneNames({
        routineItems: myRoutine.doneDate === currentDayKey ? myRoutine.items : [],
        dailyTodos: myDaily,
        isRoutineDone: isRoutineItemDone,
      }),
    [myRoutine, myDaily, currentDayKey]
  );
  // 칸을 저절로 맞춰도 되는 때: 해빗·루틴·오늘 목록이 모두 도착했고 루틴 날짜 넘김이 끝났다.
  const habitsAutoReady =
    !!myHabits &&
    routineReady &&
    dailyReady &&
    (!(myRoutine.items || []).length || myRoutine.doneDate === currentDayKey);

  const habitTodayOptions = (ready = habitsAutoReady) => ({
    ym: monthOf(currentDayKey),
    day: ready ? dayOf(currentDayKey) : 0,
    names: habitTodayNames,
    currentYm: monthOf(currentDayKey),
  });

  // 오늘 칸을 실제 완료 상태에 맞춘다(채우기·비우기 모두 자동). 달이 바뀌면 새 달 칸도 여기서 생긴다.
  useEffect(() => {
    if (!habitsAutoReady) return;
    const captures = pendingHabitCaptureRef.current;
    pendingHabitCaptureRef.current = [];
    if (!myHabits.habits.length && !Object.keys(myHabits.months).length) return;
    captures.forEach(({ dayKey, names }) => {
      const opts = { ym: monthOf(dayKey), day: dayOf(dayKey), names, currentYm: monthOf(currentDayKey), fillOnly: true };
      if (stableJson(applyHabitCells(myHabits, opts)) !== stableJson(myHabits)) {
        void updateHabits((v) => applyHabitCells(v, opts));
      }
    });
    const opts = habitTodayOptions(true);
    if (stableJson(applyHabitCells(myHabits, opts)) === stableJson(myHabits)) return;
    // 서버 문서를 고치는 게 본래 일이고, 화면 값도 같은 결과로 바로 맞춰 둔다(값이 같아지면 멈춘다).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void updateHabits((v) => applyHabitCells(v, opts));
  }, [habitsAutoReady, myHabits, habitTodayNames, currentDayKey]);

  // 해빗 목록을 바꾸는 조작(추가·이름 고치기·지우기): 이번 달 칸과 오늘 칸도 함께 맞춘다.
  const changeHabitList = (fn) => {
    const opts = habitTodayOptions();
    return updateHabits((v) => applyHabitCells({ ...v, habits: fn(v.habits) }, opts));
  };

  // "[외국어] 일본어, 영어"처럼 쉼표로 적으면 세부 항목마다 해빗을 하나씩 만든다.
  const addHabitByName = (raw) => {
    const names = splitHabitNames(raw);
    if (!names.length) return;
    const idBase = Date.now();
    const entries = names.map((name, i) => ({ id: `h${idBase + i}`, name }));
    setHabitInput("");
    void changeHabitList((habits) => addHabits(habits, entries));
  };

  const saveHabitEdit = () => {
    if (!habitEditing) return;
    const { id } = habitEditing;
    const name = cleanHabitName(habitEditing.name);
    setHabitEditing(null);
    if (!name) return;
    void changeHabitList((habits) => renameHabit(habits, id, name));
  };

  const deleteHabit = (habit) => {
    if (!window.confirm(`'${habit.name}' 해빗을 지울까요? 이번 달 칸도 함께 지워져요.`)) return;
    if (habitEditing && String(habitEditing.id) === String(habit.id)) setHabitEditing(null);
    void changeHabitList((habits) => removeHabit(habits, habit.id));
  };

  const addRoutine = () => {
    const text = routineText.trim();
    if (!text) return;
    const next = {
      items: [
        ...(myRoutine.items || []),
        {
          id: Date.now(),
          text,
          section: routineSection,
          done: false,
          createdAt: Date.now(),
        },
      ],
      doneDate: currentDayKey,
    };
    setMyRoutine(next);
    syncMyRoutine(next);
    setRoutineText("");
  };

  // 3-state cycle (matches TodoItem): 진행 전 → 진행중 → 완료 → (다시 진행 전)
  const cycleRoutine = (id) => {
    let completedItem = null;
    const next = {
      ...myRoutine,
      doneDate: currentDayKey,
      items: (myRoutine.items || []).map((it) => {
        if (it.id !== id) return it;
        // detail이 투두로 올라간 루틴은 부모를 누르면 하위 조각이 전부 같이 완료/해제된다.
        const parts = parseRoutineNoteParts(it);
        if (parts.length) {
          const state = it.noteState || {};
          const allDone = parts.every((p) => state[p] === "done");
          if (allDone) {
            return stampItemState({ ...it, noteState: {}, started: false, done: false, completedAt: null });
          }
          const nextState = {};
          parts.forEach((p) => {
            nextState[p] = "done";
          });
          completedItem = it;
          return stampItemState({ ...it, noteState: nextState, started: true, done: true, completedAt: Date.now() });
        }
        // 진행 전 → 진행중
        if (!it.started && !it.done) return stampItemState({ ...it, started: true });
        // 진행중 → 완료
        if (it.started && !it.done) {
          completedItem = it;
          return stampItemState({ ...it, done: true, completedAt: Date.now() });
        }
        // 완료 → 진행 전 (되돌리기)
        return stampItemState({ ...it, started: false, done: false, completedAt: null });
      }),
    };
    if (completedItem) notifyComplete(completedItem.text, " (루틴)");
    setMyRoutine(next);
    syncMyRoutine(next);
  };

  /* ── detail에서 올라온 투두 ── 원본은 루틴의 noteState라, 어느 쪽에서 눌러도 같이 움직인다. */
  const cycleRoutineNoteTodo = (routineId, part) => {
    let completedText = null;
    const next = {
      ...myRoutine,
      doneDate: currentDayKey,
      items: (myRoutine.items || []).map((it) => {
        if (it.id !== routineId) return it;
        const parts = parseRoutineNoteParts(it);
        const state = { ...(it.noteState || {}) };
        const cur = state[part];
        if (!cur) state[part] = "doing";
        else if (cur === "doing") {
          state[part] = "done";
          completedText = part;
        } else delete state[part];
        // 부모 루틴은 조각이 전부 완료됐을 때만 완료.
        const allDone = parts.length > 0 && parts.every((p) => state[p] === "done");
        return stampItemState({
          ...it,
          noteState: state,
          started: allDone || parts.some((p) => state[p]),
          done: allDone,
          completedAt: allDone ? Date.now() : null,
        });
      }),
    };
    if (completedText) notifyComplete(completedText, " (루틴)");
    setMyRoutine(next);
    syncMyRoutine(next);
  };

  // 투두에서 지우면 detail에서도 빠진다. detail이 다 비면 그 루틴은 다시 일반 루틴으로 카운트된다.
  const deleteRoutineNoteTodo = (routineId, part) => {
    const next = {
      ...myRoutine,
      items: (myRoutine.items || []).map((it) => {
        if (it.id !== routineId) return it;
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
      }),
    };
    setMyRoutine(next);
    syncMyRoutine(next);
  };

  // off 토글: 잠시 쉬는 루틴. 삭제하지 않고 뱃지/완벽한 하루 카운트에서만 뺀다.
  const toggleRoutineOff = (id) => {
    const next = {
      ...myRoutine,
      items: (myRoutine.items || []).map((it) =>
        it.id === id
          ? // off로 끌 땐 진행 상태도 같이 정리해 카운트 잔상이 남지 않게 한다.
            it.off
            ? { ...it, off: false }
            : { ...it, off: true, started: false, done: false, completedAt: null }
          : it
      ),
    };
    setMyRoutine(next);
    syncMyRoutine(next);
  };

  const deleteRoutine = (id) => {
    const next = {
      ...myRoutine,
      items: (myRoutine.items || []).filter((it) => it.id !== id),
    };
    setMyRoutine(next);
    syncMyRoutine(next);
  };

  // 항목별 "한마디" 메모 — 매일 바꿔 달 수 있는 상세 (예: 외국어 → "영어 듣기")
  const updateRoutineNote = (id, note) => {
    const next = {
      ...myRoutine,
      items: (myRoutine.items || []).map((it) => {
        if (it.id !== id) return it;
        // note를 편집하면 옛 조각의 noteState 키가 잔여물로 남는다(예: "05 풀기"→"05 50개 풀기"로
        // 바꿔도 옛 키가 남음). recalcRoutineNoteState가 현재 조각의 키만 남기고 정리한다.
        // parts가 비면 allDone도 false다. 조각을 다 끝낸 뒤 detail을 통째로 지우면
        // 루틴이 미완료로 돌아가 루틴 카운트에 다시 잡히고, 그만큼 진행률이 뒤로 간다.
        // 버그가 아니라 의도된 동작 — detail을 지운 루틴은 오늘 안 한 것으로 보고
        // 처음부터 다시 체크한다. (2026-08-03 날 확인)
        return recalcRoutineNoteState(it, parseRoutineNoteParts({ ...it, note }));
      }),
    };
    setMyRoutine(next);
    syncMyRoutine(next);
  };

  /* 오늘의 TO-DO 입력에 "[집안일] 설거지"로 적은 조각 — 저장은 루틴의 detail 쪽에만 된다.
     detail은 그대로 오늘 목록에 올라오므로 보이는 결과는 평범한 투두와 같고,
     체크하면 부모 루틴도 같이 움직인다. (미리 세우는 TO-DO와 같은 통로) */
  const addRoutineNotePart = (routineId, text) => {
    const base = myRoutineRef.current || { items: [], doneDate: "" };
    let added = false;
    const items = (base.items || []).map((it) => {
      // Firestore를 거치면 id가 숫자로도 문자열로도 돌아온다.
      if (String(it?.id) !== String(routineId)) return it;
      const appended = appendRoutineNoteParts(it, text);
      if (appended.added) added = true;
      return appended.item;
    });
    // 이미 같은 조각이 있으면 아무것도 쓰지 않는다 — 끝낸 루틴을 되돌리지 않기 위해.
    if (!added) return;
    const next = { ...base, items, doneDate: currentDayKey };
    setMyRoutine(next);
    syncMyRoutine(next);
  };

  // Celebration pulse fires once when the LAST item is checked off
  // off로 꺼둔 루틴, 그리고 detail이 투두로 올라간 루틴은 카운트에서 제외
  // (후자는 올라간 투두 쪽에서 세므로 — 뱃지/완벽한 하루 계산에도 그대로 반영됨)
  const routineActiveItems = (myRoutine.items || []).filter(isRoutineCountable);
  const routineDoneCount = routineActiveItems.filter((i) => i.done).length;
  const routineTotalCount = routineActiveItems.length;
  // detail(TODAY로 올라간) 루틴까지 모두 done이어야 완료 축하가 뜬다.
  const routineNoteTodosMine = getRoutineNoteTodos(myRoutine.items || []);
  const routineAllDone =
    routineTotalCount + routineNoteTodosMine.length > 0 &&
    routineDoneCount === routineTotalCount &&
    routineNoteTodosMine.every((t) => t.done);
  useEffect(() => {
    // 완료 여부에서 파생되지만 축하 애니메이션의 재생 상태는 별도로 보존한다.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (routineAllDone) setRoutineCelebrated(true);
    else setRoutineCelebrated(false);
  }, [routineAllDone]);

  useEffect(() => {
    if (!dailyStorageKey) return;
    if (skipDailyStorageSaveRef.current) {
      skipDailyStorageSaveRef.current = false;
      return;
    }
    saveStoredTodos(dailyStorageKey, myDaily);
  }, [dailyStorageKey, myDaily]);

  useEffect(() => {
    if (!weeklyStorageKey) return;
    if (skipWeeklyStorageSaveRef.current) {
      skipWeeklyStorageSaveRef.current = false;
      return;
    }
    saveStoredTodos(weeklyStorageKey, myWeekly);
  }, [weeklyStorageKey, myWeekly]);

  useEffect(() => {
    if (!monthlyStorageKey) return;
    if (skipMonthlyStorageSaveRef.current) {
      skipMonthlyStorageSaveRef.current = false;
      return;
    }
    saveStoredTodos(monthlyStorageKey, myMonthly);
  }, [monthlyStorageKey, myMonthly]);

  /* ── 로컬 프로필이 비었을 때 기존 uuid로 Firestore 복구 ── */
  useEffect(() => {
    if (nicknameConfirmed) return;
    if (isLocalDevHost()) {
      // 로컬 개발 환경에는 복구할 원격 프로필이 없다.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setProfileRecoveryChecked(true);
      return;
    }

    const oldUid = uid;
    if (!oldUid) return;

    let cancelled = false;

    // 8초 안전망: Firebase 요청이 끝없이 걸려도 로딩 화면을 빠져나오게 함
    const safetyTimer = setTimeout(() => {
      if (!cancelled) setProfileRecoveryChecked(true);
    }, 8000);

    const recoverProfile = async () => {
      try {
        const weeklyKeys =
          currentWeekKey === legacyWeekKeyValue
            ? [currentWeekKey]
            : [currentWeekKey, legacyWeekKeyValue];
        const [dailySnap, weeklySnaps] = await Promise.all([
          getDoc(doc(db, dailyCol(currentDayKey), oldUid)),
          Promise.all(
            weeklyKeys.map((wk) => getDoc(doc(db, weeklyCol(wk), oldUid)))
          ),
        ]);

        if (cancelled) return;

        const dailyData = dailySnap.exists() ? dailySnap.data() : null;
        const weeklyData = weeklySnaps.reduce((best, snap) => {
          if (!snap.exists()) return best;
          const candidate = snap.data();
          if (!best) return candidate;
          return choosePreferredRecord(
            { ...best, todos: best.todos || [] },
            { ...candidate, todos: candidate.todos || [] }
          ) === candidate
            ? candidate
            : best;
        }, null);
        let profileData = dailyData || weeklyData;

        if (!profileData) {
          const historySnap = await getDocs(
            query(collection(db, historyDatesCol()), orderBy("date", "desc"))
          );

          for (const historyDoc of historySnap.docs) {
            const historyDate = historyDoc.data().date;
            const historyUserSnap = await getDoc(doc(db, dailyCol(historyDate), oldUid));

            if (historyUserSnap.exists()) {
              profileData = historyUserSnap.data();
              break;
            }
          }
        }

        if (cancelled) return;

        const recoveredNickname = profileData?.nickname?.trim();
        const recoveredAvatar =
          dailyData?.avatar || weeklyData?.avatar || profileData?.avatar || "";

        if (!recoveredNickname) return;

        // 닉네임/아바타를 설정 화면에 미리 채움 (확인 버튼 누르면 마이그레이션)
        setNickInput(recoveredNickname);
        setAvatarPick(recoveredAvatar || AVATAR_LIST[0]);
      } catch (error) {
        console.error("Failed to recover profile", error);
      } finally {
        clearTimeout(safetyTimer);
        if (!cancelled) {
          setProfileRecoveryChecked(true);
        }
      }
    };

    void recoverProfile();

    return () => {
      cancelled = true;
      clearTimeout(safetyTimer);
    };
  }, [nicknameConfirmed, uid, currentDayKey, currentWeekKey, legacyWeekKeyValue]);

  /* ── 같은 닉네임의 더 좋은 문서가 있으면 그 uid로 재연결 ── */
  useEffect(() => {
    if (!nicknameConfirmed || !nickname.trim()) return;
    if (isLocalDevHost()) return;

    let cancelled = false;

    const reconnectUid = async () => {
      try {
        const matches = await loadNicknameMatches(nickname);

        if (cancelled || !matches.length) return;

        const bestMatch = matches.reduce((best, candidate) => {
          if (!best) return candidate;
          return choosePreferredNicknameMatch(best, candidate);
        }, null);
        const currentMatch = matches.find((candidate) => candidate.id === uid);
        const shouldReconnect =
          bestMatch &&
          bestMatch.id !== uid &&
          (
            !currentMatch ||
            getNicknameMatchCurrentTotal(bestMatch) >
            getNicknameMatchCurrentTotal(currentMatch) ||
            (
              getNicknameMatchCurrentTotal(bestMatch) ===
              getNicknameMatchCurrentTotal(currentMatch) &&
              getTodoCount(bestMatch.recentTodos) >
              getTodoCount(currentMatch.recentTodos)
            ) ||
            (
              getNicknameMatchCurrentTotal(bestMatch) ===
              getNicknameMatchCurrentTotal(currentMatch) &&
              getTodoCount(bestMatch.recentTodos) ===
              getTodoCount(currentMatch.recentTodos) &&
              getTodoCount(bestMatch.events) >
              getTodoCount(currentMatch.events)
            ) ||
            (!avatar && !!bestMatch.avatar)
          );

        if (!shouldReconnect) return;

        localStorage.setItem("todoRoom_uid", bestMatch.id);
        if (bestMatch.avatar) {
          localStorage.setItem("todoRoom_avatar", bestMatch.avatar);
          setAvatar(bestMatch.avatar);
          setAvatarPick(bestMatch.avatar);
        }

        setUid(bestMatch.id);
        pendingDailyTodosRef.current = null;
        pendingMonthlyTodosRef.current = null;
        setMyDaily(bestMatch.hasDailyDoc ? bestMatch.dailyTodos : []);
        setMyWeekly(bestMatch.hasWeeklyDoc ? bestMatch.weeklyTodos : []);
        setMyMonthly(bestMatch.hasMonthlyDoc ? bestMatch.monthlyTodos : []);
        if (bestMatch.hasEventsDoc) setEvents(bestMatch.events || []);
      } catch (err) {
        console.error("Nickname reconnect failed:", err);
      }
    };

    void reconnectUid();
    return () => { cancelled = true; };
  }, [uid, nicknameConfirmed, nickname, avatar, loadNicknameMatches]);

  /* ── 새 날짜 첫 진입 시 어제 미완료 투두 이어받기 ── */
  useEffect(() => {
    if (!nicknameConfirmed || !uid) return;

    // 사용자나 날짜가 바뀌면 새 이월 작업이 끝날 때까지 준비 상태를 초기화한다.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDailyCarryReady(false);

    let cancelled = false;

    if (isLocalDevHost()) {
      // 로컬 개발 환경에서는 원격 이월 없이 즉시 준비된다.
      setDailyCarryReady(true);
      return () => {
        cancelled = true;
      };
    }

    const carryKey = `todoRoom_dailyCarry_${uid}_${currentDayKey}`;

    if (localStorage.getItem(carryKey) === "done") {
      setDailyCarryReady(true);
      return () => {
        cancelled = true;
      };
    }

    const carryOverTodos = async () => {
      try {
        const today = currentDayKey;
        const todayRef = doc(db, dailyCol(today), uid);
        const todaySnap = await getDoc(todayRef);
        const todayData = todaySnap.exists() ? todaySnap.data() : null;
        const todayTodos = todayData?.todos || [];

        if (cancelled) return;

        // uid 문서가 있는 가장 최근 날에서 이월. 빈 목록도 최신 저장 상태다.
        const sourceData = await findCarrySourceDaily(uid, today);

        if (cancelled) return;

        if (!sourceData) {
          if (todayTodos.length > 0) localStorage.setItem(carryKey, "done");
          return;
        }

        const carryCandidates = resetTodosForNewDay(sourceData.todos || []);

        // all-or-nothing이 아니라 병합: 이미 있는 항목(id 기준)은 빼고 어제 미완료
        // 항목만 이어붙인다. 여기까지 오는 데 원격 왕복이 여러 번 걸리므로, 그 사이
        // 사용자가 적은 항목(todayTodos엔 없고 화면엔 있는 것)도 함께 살린다.
        // 낡은 배열로 덮어쓰면 그 입력이 그대로 사라진다.
        const { todos: mergedTodos, added } = buildCarryMerge({
          remoteToday: todayTodos,
          localTodos: myDailyRef.current,
          sourceTodos: sourceData.todos,
          carryCandidates,
        });

        if (!added) {
          if (mergedTodos.length > 0) localStorage.setItem(carryKey, "done");
          return;
        }

        const nextAvatar = sourceData.avatar || todayData?.avatar || avatar;

        if (nextAvatar && nextAvatar !== avatar) {
          setAvatar(nextAvatar);
          setAvatarPick(nextAvatar);
          localStorage.setItem("todoRoom_avatar", nextAvatar);
        }

        commitMyDaily(mergedTodos);
        await writeSetDoc(todayRef, {
          nickname: todayData?.nickname || sourceData.nickname || nickname,
          avatar: nextAvatar,
          todos: mergedTodos,
          updatedAt: serverTimestamp(),
        });
        await writeSetDoc(doc(db, historyDatesCol(), today), { date: today });
        localStorage.setItem(carryKey, "done");
      } catch (error) {
        console.error("Failed to carry over daily todos", error);
      } finally {
        if (!cancelled) setDailyCarryReady(true);
      }
    };

    void carryOverTodos();

    return () => {
      cancelled = true;
    };
  }, [uid, nicknameConfirmed, nickname, avatar, currentDayKey]);

  /* ── 주가 바뀌면 완수한 주간 투두만 정리하고 나머지는 이어받기 ── */
  useEffect(() => {
    if (!nicknameConfirmed || !uid) return;
    if (isLocalDevHost()) return;

    // 키 이름이 바뀌면 이번 주에 한 번 더 돈다. 규칙을 바꿀 때마다 새 이름을 쓴다 —
    // 2026-10-05: 아무것도 안 버리던 동안 쌓인 완수 항목을 이 통로로 정리한다.
    const carryKey = `todoRoom_weeklyReset_${uid}_${currentWeekKey}`;
    if (localStorage.getItem(carryKey) === "done") return;

    let cancelled = false;

    const carryOverWeekly = async () => {
      try {
        const thisRef = doc(db, weeklyCol(currentWeekKey), uid);
        const thisSnap = await getDoc(thisRef);
        const thisData = thisSnap.exists() ? thisSnap.data() : null;
        const thisTodos = thisData?.todos || [];

        if (cancelled) return;

        // 이번 주에 항목이 이미 있어도 멈추지 않는다 — 이어받기가 돌기 전에
        // 사용자가 적은 항목이 있을 수 있고, 지난주 완수 항목 정리도 해야 한다.
        let sourceTodos = null;
        const historySnap = await getDocs(collection(db, historyDatesCol()));
        if (cancelled) return;
        const lookupWeeks = historicalWeekKeys(
          historySnap.docs.map((d) => d.data().date).filter(Boolean),
          currentWeekKey,
          legacyWeekKeyValue
        );
        for (const lookupWeek of lookupWeeks) {
          const snap = await getDoc(doc(db, weeklyCol(lookupWeek), uid));
          if (cancelled) return;
          if (snap.exists()) {
            sourceTodos = snap.data().todos || [];
            break;
          }
        }

        // 지난주에 끝낸 항목은 여기서 빠진다. 이번 주에 체크한 건 남는다.
        const merged = mergeWeeklyForNewWeek(
          sourceTodos,
          thisTodos,
          weekStartMsFrom(currentWeekKey)
        );
        if (sameWeeklyTodos(merged, thisTodos)) {
          localStorage.setItem(carryKey, "done");
          return;
        }

        pendingWeeklyTodosRef.current = merged;
        setMyWeekly(merged);
        await writeSetDoc(thisRef, {
          nickname: thisData?.nickname || nickname,
          avatar: thisData?.avatar || avatar,
          todos: merged,
          updatedAt: serverTimestamp(),
        });
        localStorage.setItem(carryKey, "done");
      } catch (error) {
        console.error("Failed to carry over weekly todos", error);
      }
    };

    void carryOverWeekly();

    return () => {
      cancelled = true;
    };
  }, [uid, nicknameConfirmed, nickname, avatar, currentWeekKey, legacyWeekKeyValue]);

  /* ── 달이 바뀌면 완수한 월간 투두만 정리하고 나머지는 이어받기 ── */
  // 주간과 같은 규칙·같은 흐름이다(weeklyReset 참고). 다른 건 기간뿐 —
  // "이번 달 시작(1일 새벽 2시) 전에 끝낸 것"만 버리고 미완수는 넘어온다.
  useEffect(() => {
    if (!nicknameConfirmed || !uid) return;
    if (isLocalDevHost()) return;

    const carryKey = `todoRoom_monthlyReset_${uid}_${currentMonthKey}`;
    if (localStorage.getItem(carryKey) === "done") return;

    let cancelled = false;

    const carryOverMonthly = async () => {
      try {
        const thisRef = doc(db, monthlyCol(currentMonthKey), uid);
        const thisSnap = await getDoc(thisRef);
        const thisData = thisSnap.exists() ? thisSnap.data() : null;
        const thisTodos = thisData?.todos || [];

        if (cancelled) return;

        let sourceTodos = null;
        const historySnap = await getDocs(collection(db, historyDatesCol()));
        if (cancelled) return;
        const lookupMonths = historicalMonthKeys(
          historySnap.docs.map((d) => d.data().date).filter(Boolean),
          currentMonthKey
        );
        for (const lookupMonth of lookupMonths) {
          const snap = await getDoc(doc(db, monthlyCol(lookupMonth), uid));
          if (cancelled) return;
          if (snap.exists()) {
            sourceTodos = snap.data().todos || [];
            break;
          }
        }

        const merged = mergeMonthlyForNewMonth(
          sourceTodos,
          thisTodos,
          monthStartMsFrom(currentMonthKey)
        );
        if (sameMonthlyTodos(merged, thisTodos)) {
          localStorage.setItem(carryKey, "done");
          return;
        }

        // 이번 달 문서에 없던 것만 "이어받은 것"이다. 이미 이번 달에 적은 항목은
        // 병합 결과에 그대로 들어 있지만 넘어온 게 아니다.
        const thisIds = new Set(thisTodos.map((todo) => todo?.id));
        const carriedCount = merged.filter((todo) => !thisIds.has(todo?.id)).length;

        pendingMonthlyTodosRef.current = merged;
        setMyMonthly(merged);
        await writeSetDoc(thisRef, {
          nickname: thisData?.nickname || nickname,
          avatar: thisData?.avatar || avatar,
          todos: merged,
          updatedAt: serverTimestamp(),
        });
        localStorage.setItem(carryKey, "done");
        if (carriedCount > 0) {
          localStorage.setItem(
            `todoRoom_monthlyCarry_${uid}_${currentMonthKey}`,
            String(carriedCount)
          );
          setMonthlyCarryCount(carriedCount);
        }
      } catch (error) {
        console.error("Failed to carry over monthly todos", error);
      }
    };

    void carryOverMonthly();

    return () => {
      cancelled = true;
    };
  }, [uid, nicknameConfirmed, nickname, avatar, currentMonthKey]);

  /* ── 진입 시 1회: 내일 투두 자동 이동 ── */
  useEffect(() => {
    if (!nicknameConfirmed || !uid) return;
    if (!membersReady) return;
    if (!dailyCarryReady) return;
    // 루틴이 도착하기 전에 옮기면 루틴 예약이 전부 일반 투두로 떨어진다.
    if (!routineReady) return;

    const now = Date.now();
    // 렌더 클로저가 아니라 최신 목록에서 출발한다. 이월이 방금 붙여 넣은 항목을
    // 한 박자 전의 배열로 되돌려 쓰면 그대로 사라진다.
    let nextDaily = myDailyRef.current;
    let dailyChanged = false;
    let movedTomorrow = false;
    let nextRoutine = null;

    // 1) 내일 투두가 어제 이전에 적힌 거면 오늘로 이동
    const stored = loadStoredTomorrow(tomorrowStorageKey);
    if (stored.todos.length && stored.setAt && stored.setAt < currentDayKey) {
      // 루틴에 묶인 예약은 오늘 투두가 아니라 그 루틴의 detail로 들어간다. 붙일 루틴이
      // 없거나 쉬는 중이면 leftovers로 돌아와 아래에서 평범한 투두가 된다.
      const { plain, routineBound } = splitTomorrowTodos(stored.todos);
      const merged = applyTomorrowRoutineParts(myRoutineRef.current?.items, routineBound);
      if (merged.changed) {
        nextRoutine = { ...myRoutineRef.current, items: merged.items };
      }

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
        // 루틴 꼬리표는 예약에만 쓰는 필드다. 오늘 투두가 된 뒤엔 지운다 —
        // Firestore는 undefined 필드를 거부하므로 덮어쓰기가 아니라 delete여야 한다.
        delete item.routineId;
        delete item.routineName;
        return item;
      });
      nextDaily = [...nextDaily, ...moved];
      dailyChanged = moved.length > 0;
      movedTomorrow = true;
    }

    // 예약이 전부 루틴으로 들어가면 오늘 목록은 그대로다. 그래도 tomorrow를 비우고
    // 루틴을 써야 하므로 dailyChanged만 보고 판단하면 안 된다.
    if (dailyChanged || movedTomorrow) {
      if (movedTomorrow) {
        // 핵심: 로컬(localStorage + state)을 commitMyDaily 전에 즉시 비움.
        // 안 그러면 setMyDaily → 재렌더 → effect 재실행 → loadStoredTomorrow가 같은 데이터 반환 → 무한 중복.
        // Firestore 쓰기 실패 시 tomorrow 데이터 복구해서 다음 진입에 재시도 가능.
        const restore = { todos: stored.todos, setAt: stored.setAt };
        saveStoredTomorrow(tomorrowStorageKey, { todos: [], setAt: "" });
        // 저장소의 예약 이동을 즉시 화면에도 반영해 effect 재진입 시 중복 이동을 막는다.
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setMyTomorrow([]);
        if (dailyChanged) commitMyDaily(nextDaily);
        if (nextRoutine) setMyRoutine(nextRoutine);
        void (async () => {
          try {
            const date = currentDayKey;
            // 예약이 전부 루틴으로 들어가 오늘 목록이 그대로면 오늘 문서는 건드리지
            // 않는다. 예전엔 여기서 항상 덮어써서, 아직 목록이 비어 있는 순간에
            // 진입하면 오늘 문서가 통째로 빈 배열이 됐다.
            if (dailyChanged) {
              const payload = {
                nickname,
                avatar,
                todos: nextDaily,
                updatedAt: serverTimestamp(),
              };
              await writeSetDoc(doc(db, dailyCol(date), uid), payload);
              void syncDuplicateNicknameDocs(dailyCol(date), nickname, payload).catch(
                (error) => console.error("Failed to sync duplicate daily todos", error)
              );
              void writeSetDoc(doc(db, historyDatesCol(), date), { date }).catch(
                (error) => console.error("Failed to sync history date", error)
              );
            }
            // 루틴 쓰기도 같은 try 안에 둔다. 실패하면 예약을 되돌려 다음 진입에 다시 시도한다.
            if (nextRoutine) await writeRoutineDoc(nextRoutine);
            syncMyTomorrow([], "");
          } catch (error) {
            console.error("Failed to move tomorrow into today", error);
            saveStoredTomorrow(tomorrowStorageKey, restore);
            setMyTomorrow(restore.todos);
          }
        })();
      } else {
        commitMyDaily(nextDaily);
        syncMyDaily(nextDaily);
      }
    }
  }, [
    membersReady,
    dailyCarryReady,
    routineReady,
    nicknameConfirmed,
    uid,
    nickname,
    avatar,
    currentDayKey,
    tomorrowStorageKey,
    myDaily,
    myWeekly,
    myTomorrow,
    syncMyDaily,
    syncMyWeekly,
    syncMyTomorrow,
    writeRoutineDoc,
    syncDuplicateNicknameDocs,
  ]);

  /* ── 진입 시 1회: 오늘 daily 문서를 만들어 "지금 와 있다"를 남긴다 ── */
  // 멤버 카드의 존재 근거는 오늘 daily 문서다(6426759). 그런데 그 문서는 투두를
  // 건드릴 때(syncMyDaily)나 이월할 게 있을 때(carryOverTodos)만 쓰였다. 그래서
  // 어제 전부 완료한 사람이 오늘 앱을 열고 가만히 있으면 문서가 안 생겨, 본인도
  // 남들 화면에도 카드가 안 떴다. 열기만 해도 문서를 남겨 그 구멍을 막는다.
  useEffect(() => {
    if (!nicknameConfirmed || !uid || !nickname) return;
    // 이월이 끝난 뒤에 쓴다. 먼저 쓰면 carryOverTodos가 보는 todayTodos가
    // 빈 배열로 보여 이월 판단이 틀어진다.
    if (!dailyCarryReady) return;
    if (isLocalDevHost()) return;

    const presenceKey = `${uid}:${currentDayKey}`;
    if (presenceRef.current === presenceKey) return;
    presenceRef.current = presenceKey;

    let cancelled = false;

    void (async () => {
      try {
        const todayRef = doc(db, dailyCol(currentDayKey), uid);
        const snap = await getDoc(todayRef);
        if (cancelled) return;

        if (snap.exists()) {
          // todos는 건드리지 않는다. 여기서 배열을 덮어쓰면 방금 적은 항목이 날아간다.
          await writeSetDoc(
            todayRef,
            { nickname, avatar, updatedAt: serverTimestamp() },
            { merge: true }
          );
        } else {
          await writeSetDoc(todayRef, {
            nickname,
            avatar,
            todos: myDailyRef.current || [],
            updatedAt: serverTimestamp(),
          });
        }

        await writeSetDoc(doc(db, historyDatesCol(), currentDayKey), {
          date: currentDayKey,
        });
      } catch (error) {
        // 다음 진입에 다시 시도할 수 있게 가드를 푼다.
        presenceRef.current = "";
        console.error("Failed to mark today presence", error);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [nicknameConfirmed, uid, nickname, avatar, currentDayKey, dailyCarryReady]);

  /* ── 실시간 리스너 ── */
  useEffect(() => {
    if (!nicknameConfirmed || !uid) return;
    if (isLocalDevHost()) {
      // 로컬 환경에는 원격 구독이 없으므로 현재 키를 곧바로 준비 완료로 표시한다.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setDailyReadyKey(currentMembersReadyKey);
      setMembersReadyKey(currentMembersReadyKey);
      return;
    }

    const date = currentDayKey;
    const weeklyKeys =
      currentWeekKey === legacyWeekKeyValue
        ? [currentWeekKey]
        : [currentWeekKey, legacyWeekKeyValue];

    // 데일리 멤버 리스너
    const dailyDocsBySource = new Map();
    let historicalDaily = [];
    let historicalWeekly = [];
    let historicalMonthly = [];
    let historyGeneration = 0;
    const historyReads = new Map();
    let cancelled = false;
    let dailyLoaded = false;
    const weeklyLoadedKeys = new Set();

    const finalizeMembersReady = () => {
      if (cancelled) return;
      if (
        dailyLoaded &&
        weeklyLoadedKeys.size === weeklyKeys.length
      ) {
        setMembersReadyKey(currentMembersReadyKey);
      }
    };

    const applyDailyMembers = () => {
      // 내 입력 동기화에는 현재 문서만 쓴다. 과거 이월은 남의 표시 목록에만 적용한다.
      const all = mergeRecordsByNickname(dailyDocsBySource.get("today") || []);

      const { preferred: preferredSelf, selfCandidates } = chooseSelfRecord(
        all,
        uid,
        nickname
      );

      // pending은 updater 밖에서 읽는다 — StrictMode가 updater를 두 번 부를 때
      // 두 번째 호출이 이미 비워진 pending을 보고 다른 결과를 내면 안 된다.
      const pendingDaily = pendingDailyTodosRef.current;
      setMyDaily((current) => {
        const next = getOwnTodosFromRemote(current, preferredSelf, pendingDaily);
        pendingDailyTodosRef.current = next.pendingTodos;
        myDailyRef.current = next.todos;
        return next.todos;
      });

      setMembers(
        projectMemberCarry(dailyDocsBySource.get("today") || [], historicalDaily, "daily")
          .filter((member) => member.id !== uid && !hasSameNickname(member, nickname) &&
            !selfCandidates.some((self) => self.id === member.id))
      );
    };

    const unsubDaily = onSnapshot(
      collection(db, dailyCol(date)),
      (snap) => {
        const all = [];
        snap.forEach((d) => {
          all.push({ id: d.id, ...d.data() });
        });
        dailyDocsBySource.set("today", all);
        // 내 문서의 지금 서버 목록 = 다음 저장의 병합 기준.
        const selfDoc = all.find((record) => record.id === uid);
        if (selfDoc) rememberRemoteBase(dailyCol(date), uid, selfDoc.todos);
        dailyLoaded = true;
        applyDailyMembers();
        if (!cancelled) setDailyReadyKey(currentMembersReadyKey);
        finalizeMembersReady();
      },
      (error) => {
        console.error("Failed to subscribe daily todos", error);
        dailyLoaded = true;
        if (!cancelled) setDailyReadyKey(currentMembersReadyKey);
        finalizeMembersReady();
      }
    );

    // 위클리 멤버 리스너
    const weeklyDocsByKey = new Map();
    const applyWeeklyMembers = () => {
      const mergedWeeklyRecords = new Map();

      weeklyDocsByKey.forEach((records) => {
        records.forEach((record) => {
          const existing = mergedWeeklyRecords.get(record.id);
          if (!existing) {
            mergedWeeklyRecords.set(record.id, record);
            return;
          }

          mergedWeeklyRecords.set(
            record.id,
            chooseFresherRecord(existing, record)
          );
        });
      });

      const all = Array.from(mergedWeeklyRecords.values());
      const { preferred: preferredSelf, selfCandidates } = chooseSelfRecord(
        all,
        uid,
        nickname
      );

      setMyWeekly((current) => {
        const next = getOwnTodosFromRemote(
          current,
          preferredSelf,
          pendingWeeklyTodosRef.current
        );
        pendingWeeklyTodosRef.current = next.pendingTodos;
        return next.todos;
      });

      setWeeklyMembers(
        projectMemberCarry(all, historicalWeekly, "weekly", weekStartMsFrom(currentWeekKey))
          .filter((member) => member.id !== uid && !hasSameNickname(member, nickname) &&
            !selfCandidates.some((self) => self.id === member.id))
      );
    };

    const weeklyUnsubs = weeklyKeys.map((weeklyKey) =>
      onSnapshot(
        collection(db, weeklyCol(weeklyKey)),
        (snap) => {
          const all = [];
          snap.forEach((d) => {
            all.push({ id: d.id, ...d.data() });
          });
          weeklyDocsByKey.set(weeklyKey, all);
          const selfWeekly = all.find((record) => record.id === uid);
          if (selfWeekly) rememberRemoteBase(weeklyCol(weeklyKey), uid, selfWeekly.todos);
          weeklyLoadedKeys.add(weeklyKey);
          applyWeeklyMembers();
          finalizeMembersReady();
        },
        (error) => {
          console.error("Failed to subscribe weekly todos", error);
          weeklyLoadedKeys.add(weeklyKey);
          finalizeMembersReady();
        }
      )
    );

    // 월간 멤버 리스너. membersReady 게이트에는 넣지 않는다 — 내일 투두 이월 등
    // 준비 상태를 기다리는 흐름은 월간과 무관하고, 끼워 넣으면 월간 구독이
    // 늦거나 막혔을 때 그 흐름까지 멈춘다.
    const applyMonthlyMembers = (records) => {
      const { preferred: preferredSelf, selfCandidates } = chooseSelfRecord(
        records,
        uid,
        nickname
      );

      const pendingMonthly = pendingMonthlyTodosRef.current;
      setMyMonthly((current) => {
        const next = getOwnTodosFromRemote(current, preferredSelf, pendingMonthly);
        pendingMonthlyTodosRef.current = next.pendingTodos;
        return next.todos;
      });

      setMonthlyMembers(
        projectMemberCarry(
          records,
          historicalMonthly,
          "monthly",
          monthStartMsFrom(currentMonthKey)
        ).filter(
          (member) =>
            member.id !== uid &&
            !hasSameNickname(member, nickname) &&
            !selfCandidates.some((self) => self.id === member.id)
        )
      );
    };

    let monthlyRecords = [];
    const unsubMonthly = onSnapshot(
      collection(db, monthlyCol(currentMonthKey)),
      (snap) => {
        const all = [];
        snap.forEach((d) => {
          all.push({ id: d.id, ...d.data() });
        });
        monthlyRecords = mergeRecordsByNickname(all);
        const selfMonthly = all.find((record) => record.id === uid);
        if (selfMonthly) rememberRemoteBase(monthlyCol(currentMonthKey), uid, selfMonthly.todos);
        applyMonthlyMembers(monthlyRecords);
      },
      (error) => {
        console.error("Failed to subscribe monthly todos", error);
      }
    );

    // 과거 목록은 날짜당 한 번 읽고, 현재 목록은 위 실시간 구독을 따른다.
    // 전부 읽힌 뒤 한꺼번에 반영해야 늦게 도착한 최신 삭제가 옛 미완료에 가려지지 않는다.
    const readHistoryPeriod = (path, key) => {
      if (!historyReads.has(path)) {
        historyReads.set(path, getDocs(collection(db, path)).then((snap) => ({
          key,
          records: snap.docs.map((d) => ({ id: d.id, ...d.data() })),
        })).catch((error) => {
          historyReads.delete(path);
          throw error;
        }));
      }
      return historyReads.get(path);
    };
    const loadMemberHistory = async (dates) => {
      const generation = ++historyGeneration;
      const days = [...new Set(dates.filter((d) => d < currentDayKey))];
      const weeks = historicalWeekKeys(dates, currentWeekKey, legacyWeekKeyValue);
      const months = historicalMonthKeys(dates, currentMonthKey);
      try {
        const [daily, weekly, monthly] = await Promise.all([
          Promise.all(days.map((key) => readHistoryPeriod(dailyCol(key), key))),
          Promise.all(weeks.map((key) => readHistoryPeriod(weeklyCol(key), key))),
          Promise.all(months.map((key) => readHistoryPeriod(monthlyCol(key), key))),
        ]);
        if (cancelled || generation !== historyGeneration) return;
        historicalDaily = daily;
        historicalWeekly = weekly;
        historicalMonthly = monthly;
        applyDailyMembers();
        applyWeeklyMembers();
        applyMonthlyMembers(monthlyRecords);
      } catch (error) {
        if (!cancelled) console.error("Failed to load member carry history", error);
      }
    };

    // 히스토리 날짜 리스너 (과거순 정렬)
    let historyAutoLoaded = false;
    const unsubHistory = onSnapshot(
      query(collection(db, historyDatesCol()), orderBy("date", "asc")),
      (snap) => {
        const dates = [];
        snap.forEach((d) => dates.push(d.data().date));
        const filtered = dates.filter((d) => d !== currentDayKey);
        setHistoryDates(filtered);
        void loadMemberHistory(dates);

        // 어제 기록 자동 로드 (최초 1회)
        if (!historyAutoLoaded && filtered.length > 0) {
          historyAutoLoaded = true;
          const yesterday = filtered[filtered.length - 1];
          loadHistory(yesterday);
        }
      },
      (error) => {
        console.error("Failed to subscribe history dates", error);
      }
    );

    return () => {
      cancelled = true;
      unsubDaily();
      weeklyUnsubs.forEach((unsubscribe) => unsubscribe());
      unsubMonthly();
      unsubHistory();
    };
  }, [
    uid,
    nicknameConfirmed,
    nickname,
    currentDayKey,
    currentWeekKey,
    currentMonthKey,
    legacyWeekKeyValue,
    currentMembersReadyKey,
  ]);

  /* ── 프로필 변경 시 Firestore 업데이트 ── */
  useEffect(() => {
    if (!nicknameConfirmed) return;
    const prevProfile = profileRef.current;
    const profileChanged =
      prevProfile.nickname !== nickname || prevProfile.avatar !== avatar;

    if (!profileChanged) return;

    profileRef.current = { nickname, avatar };
    // 로컬 상태가 아직 로드되지 않은(빈 배열) 시점에 프로필이 바뀌면
    // 빈 값으로 원격 데이터를 덮어써 투두/이벤트가 통째로 날아갈 수 있다.
    // 실제로 사용자가 비운 경우는 add/update/delete 핸들러가 이미 원격에 반영하므로,
    // 여기서는 비어 있지 않을 때만 동기화한다.
    if (myDailyRef.current.length > 0) syncMyDaily(myDailyRef.current);
    if (myWeekly.length > 0) syncMyWeekly(myWeekly);
    if (myMonthly.length > 0) syncMyMonthly(myMonthly);
    if (events.length > 0) syncMyEvents(events);
  }, [
    nickname,
    avatar,
    nicknameConfirmed,
    myDaily,
    myWeekly,
    myMonthly,
    events,
    syncMyDaily,
    syncMyWeekly,
    syncMyMonthly,
    syncMyEvents,
  ]);

  /* ── 투두 추가 ── */
  // 목록을 건드리는 핸들러는 렌더 클로저의 myDaily가 아니라 myDailyRef를 읽는다.
  // 이월이 늦게 도착한 항목을 렌더 한 박자 전의 배열로 덮어써 지우는 걸 막는다.
  const addDaily = () => {
    const text = todoText.trim();
    if (!text) return;
    // "[집안일] 설거지"처럼 적으면 평범한 투두가 아니라 그 루틴의 detail로 들어간다.
    // 이름이 어느 루틴과도 안 맞거나 쉬는 중이면 적은 그대로 투두가 된다.
    const tagged = parseRoutineTagInput(text, myRoutineRef.current?.items);
    if (tagged.routineId != null) {
      addRoutineNotePart(tagged.routineId, tagged.text);
      setTodoText("");
      return;
    }
    const next = [
      ...myDailyRef.current,
      { id: Date.now(), text, done: false, started: false, createdAt: Date.now() },
    ];
    commitMyDaily(next);
    syncMyDaily(next);
    setTodoText("");
  };

  const addWeekly = () => {
    const text = weeklyTodoText.trim();
    if (!text) return;
    const next = [
      ...myWeekly,
      { id: Date.now(), text, done: false, started: false, createdAt: Date.now() },
    ];
    pendingWeeklyTodosRef.current = next;
    setMyWeekly(next);
    syncMyWeekly(next);
    setWeeklyTodoText("");
  };

  const addTomorrow = () => {
    // "[집안일] 빨래"처럼 적으면 그 루틴에 예약된다. 이름이 안 맞으면 평범한 투두다.
    // routineName은 표시용 스냅샷 — 나중에 루틴이 사라져도 뭘 가리켰는지는 남는다.
    // 쉬는 중인 루틴에도 걸 수 있다(allowOff) — 날짜가 바뀌어 예약이 들어갈 때 쉼이 풀린다.
    const parsed = parseRoutineTagInput(tomorrowText, myRoutine.items, { allowOff: true });
    if (!parsed.text) return;
    const item = {
      ...parsed,
      id: Date.now(),
      done: false,
      started: false,
      createdAt: Date.now(),
    };
    const next = [...myTomorrow, item];
    setMyTomorrow(next);
    saveStoredTomorrow(tomorrowStorageKey, { todos: next, setAt: currentDayKey });
    syncMyTomorrow(next, currentDayKey);
    setTomorrowText("");
  };

  const deleteTomorrow = (id) => {
    const next = myTomorrow.filter((t) => t.id !== id);
    setMyTomorrow(next);
    saveStoredTomorrow(tomorrowStorageKey, { todos: next, setAt: currentDayKey });
    syncMyTomorrow(next, currentDayKey);
  };

  /* ── 투두 3단계 순환: 진행 전 → 진행중 → 완료 ── */
  const cycleDaily = (id) => {
    const target = myDailyRef.current.find((t) => t.id === id);
    if (target && target.started && !target.done) notifyComplete(target.text);
    const next = myDailyRef.current.map((t) => {
      if (t.id !== id) return t;
      // 진행 전 → 진행중
      if (!t.started && !t.done) return stampItemState({ ...t, started: true });
      // 진행중 → 완료
      if (t.started && !t.done) {
        return stampItemState({ ...t, done: true, completedAt: Date.now() });
      }
      // 완료 → 진행 전 (되돌리기)
      return stampItemState({ ...t, started: false, done: false, completedAt: null });
    });
    commitMyDaily(next);
    syncMyDaily(next);
  };

  const deleteDaily = (id) => {
    const next = myDailyRef.current.filter((t) => t.id !== id);
    commitMyDaily(next);
    syncMyDaily(next);
  };

  // "오늘만" 토글: 켜두면 미완료여도 다음 날로 이월되지 않음
  const toggleDailyOneOff = (id) => {
    const next = myDailyRef.current.map((t) =>
      t.id === id ? { ...t, oneOff: !t.oneOff } : t
    );
    commitMyDaily(next);
    syncMyDaily(next);
  };

  /* ── 이벤트(D-day) ── */
  const addEvent = ({ name, date, isPublic }) => {
    const trimmed = (name || "").trim();
    if (!trimmed || !date) return;
    const next = [
      ...events,
      { id: Date.now(), name: trimmed, date, isPublic: !!isPublic },
    ];
    setEvents(next);
    syncMyEvents(next);
  };

  const updateEvent = (id, patch) => {
    const next = events.map((e) => (e.id === id ? { ...e, ...patch } : e));
    setEvents(next);
    syncMyEvents(next);
  };

  const deleteEvent = (id) => {
    const next = events.filter((e) => e.id !== id);
    setEvents(next);
    syncMyEvents(next);
  };

  /* ── 챌린지(장기 누적 진도) ── */
  const addChallenge = ({ title, goal }) => {
    const trimmed = (title || "").trim();
    if (!trimmed) return;
    const goalNum = Number.isFinite(goal) && goal > 0 ? Math.floor(goal) : null;
    const next = [
      ...challenges,
      {
        id: Date.now(),
        title: trimmed,
        goal: goalNum,
        items: [],
        createdAt: Date.now(),
      },
    ];
    setChallenges(next);
    syncMyChallenges(next);
  };

  const deleteChallenge = (id) => {
    const next = challenges.filter((c) => c.id !== id);
    setChallenges(next);
    syncMyChallenges(next);
  };

  const setChallengeCover = (id, coverUrl) => {
    const url = typeof coverUrl === "string" && coverUrl.trim() ? coverUrl.trim() : null;
    const next = challenges.map((c) =>
      c.id === id ? { ...c, coverUrl: url } : c
    );
    setChallenges(next);
    syncMyChallenges(next);
  };

  const addChallengeItem = (challengeId, name) => {
    const trimmed = (name || "").trim();
    if (!trimmed) return;
    const now = Date.now();
    const next = challenges.map((c) =>
      c.id === challengeId
        ? {
          ...c,
          items: [
            ...c.items,
            createCompletedChallengeItem(trimmed, now),
          ],
        }
        : c
    );
    setChallenges(next);
    syncMyChallenges(next);
  };

  // entries: 문자열 배열 또는 {name, section}[] (parseBulkChallengeInput 결과)
  const addChallengeItemsBulk = (challengeId, entries) => {
    const normalized = (entries || [])
      .map((entry) => {
        if (typeof entry === "string") {
          const name = entry.trim();
          return name ? { name, section: null } : null;
        }
        const name = String(entry?.name ?? "").trim();
        if (!name) return null;
        const section =
          typeof entry?.section === "string" && entry.section.trim()
            ? entry.section.trim()
            : null;
        return { name, section };
      })
      .filter(Boolean);
    if (normalized.length === 0) return;
    const now = Date.now();
    const newItems = createPlannedChallengeItems(normalized, now);
    const next = challenges.map((c) =>
      c.id === challengeId
        ? { ...c, items: [...c.items, ...newItems] }
        : c
    );
    setChallenges(next);
    syncMyChallenges(next);
  };

  const toggleChallengeItem = (challengeId, itemId) => {
    const now = Date.now();
    const next = challenges.map((c) =>
      c.id === challengeId
        ? {
          ...c,
          items: c.items.map((it) =>
            it.id === itemId ? toggleChallengeItemDone(it, now) : it
          ),
        }
        : c
    );
    setChallenges(next);
    syncMyChallenges(next);
  };

  const deleteChallengeItem = (challengeId, itemId) => {
    const next = challenges.map((c) =>
      c.id === challengeId
        ? { ...c, items: c.items.filter((it) => it.id !== itemId) }
        : c
    );
    setChallenges(next);
    syncMyChallenges(next);
  };

  const cycleWeekly = (id) => {
    const target = myWeekly.find((t) => t.id === id);
    if (target && target.started && !target.done) notifyComplete(target.text, " (주간)");
    const next = myWeekly.map((t) => {
      if (t.id !== id) return t;
      if (!t.started && !t.done) return stampItemState({ ...t, started: true });
      if (t.started && !t.done) {
        return stampItemState({ ...t, done: true, completedAt: Date.now() });
      }
      return stampItemState({ ...t, started: false, done: false, completedAt: null });
    });
    pendingWeeklyTodosRef.current = next;
    setMyWeekly(next);
    syncMyWeekly(next);
  };

  const deleteWeekly = (id) => {
    const next = myWeekly.filter((t) => t.id !== id);
    pendingWeeklyTodosRef.current = next;
    setMyWeekly(next);
    syncMyWeekly(next);
  };

  // 주간 항목을 "오늘 카운트"로 토글 — 뱃지/카운트에 오늘 daily/routine과 함께 합산됨.
  // done 상태는 그대로 유지, countedAt 메타만 변경.
  const toggleWeeklyCountedToday = (id) => {
    const next = myWeekly.map((t) => {
      if (t.id !== id) return t;
      const isCountedToday = t.countedAt === currentDayKey;
      return { ...t, countedAt: isCountedToday ? null : currentDayKey };
    });
    pendingWeeklyTodosRef.current = next;
    setMyWeekly(next);
    syncMyWeekly(next);
  };

  /* ── 월간 투두: 주간과 같은 동작, 기간만 한 달 ── */
  const commitMyMonthly = (next) => {
    pendingMonthlyTodosRef.current = next;
    setMyMonthly(next);
    syncMyMonthly(next);
  };

  const addMonthly = () => {
    // "[25] 카드값 정리" -> 25일까지 할 일. 숫자가 아닌 대괄호는 글자 그대로 남는다.
    const { text, dueDay } = parseDueDay(monthlyTodoText);
    if (!text) return;
    commitMyMonthly([
      ...myMonthly,
      {
        id: Date.now(),
        text,
        done: false,
        started: false,
        createdAt: Date.now(),
        ...(dueDay ? { dueDay } : {}),
      },
    ]);
    setMonthlyTodoText("");
  };

  // 이어받기 알림은 한 줄짜리 소식이라 누르면 닫고 그 달엔 다시 안 띄운다.
  const dismissMonthlyCarry = () => {
    localStorage.removeItem(monthlyCarryKey);
    setMonthlyCarryCount(0);
  };

  const cycleMonthly = (id) => {
    const target = myMonthly.find((t) => t.id === id);
    if (target && target.started && !target.done) notifyComplete(target.text, " (월간)");
    commitMyMonthly(
      myMonthly.map((t) => {
        if (t.id !== id) return t;
        if (!t.started && !t.done) return stampItemState({ ...t, started: true });
        if (t.started && !t.done) {
          return stampItemState({ ...t, done: true, completedAt: Date.now() });
        }
        return stampItemState({ ...t, started: false, done: false, completedAt: null });
      })
    );
  };

  const deleteMonthly = (id) => {
    commitMyMonthly(myMonthly.filter((t) => t.id !== id));
  };

  // 월간 항목을 "오늘 카운트"로 토글 — 인증 목록과 뱃지에 오늘치로 합산된다.
  const toggleMonthlyCountedToday = (id) => {
    commitMyMonthly(
      myMonthly.map((t) => {
        if (t.id !== id) return t;
        const isCountedToday = t.countedAt === currentDayKey;
        return { ...t, countedAt: isCountedToday ? null : currentDayKey };
      })
    );
  };

  /* ── 히스토리 조회 ── */
  async function loadHistory(date) {
    setSelectedDate(date);
    const wk = weekKeyForDate(date);
    const legacyWk = legacyWeekKeyForDate(date);
    const weeklyKeys = Array.from(new Set([wk, legacyWk]));

    const [dailySnap, monthlySnap, ...weeklySnaps] = await Promise.all([
      getDocs(collection(db, dailyCol(date))),
      getDocs(collection(db, monthlyCol(monthKeyForDateKey(date)))),
      ...weeklyKeys.map((k) => getDocs(collection(db, weeklyCol(k)))),
    ]);

    const dailyData = [];
    dailySnap.forEach((d) => dailyData.push({ id: d.id, ...d.data() }));
    setHistoryData(mergeRecordsByNickname(dailyData));

    const allWeeklyRecords = weeklySnaps.flatMap((snap) => {
      const records = [];
      snap.forEach((d) => records.push({ id: d.id, ...d.data() }));
      return records;
    });
    setHistoryWeeklyData(mergeRecordsByNickname(allWeeklyRecords));

    const monthlyData = [];
    monthlySnap.forEach((d) => monthlyData.push({ id: d.id, ...d.data() }));
    setHistoryMonthlyData(mergeRecordsByNickname(monthlyData));
  }

  /* ── 합산 ── */
  const visibleWeekly = myWeekly;
  const visibleMonthly = myMonthly;
  // 날짜가 바뀌면(currentDayKey) 다시 계산되어 토/일에 뱃지가 뜬다.
  const weekEndNotice = useMemo(() => getWeekEndNotice(), [currentDayKey]);
  // 월간 안내도 같은 이유로 날짜에 매단다 — 하루가 지나면 남은 날이 하나 줄어든다.
  const monthCountdown = useMemo(() => getMonthCountdown(), [currentDayKey]);
  // 날짜 꼬리표(D-day)의 기준일. 날짜가 바뀌면 같이 다시 센다.
  const dueBaseDate = useMemo(() => getEffectiveDate(), [currentDayKey]);
  // 루틴 detail에서 올라온 투두 — 저장은 루틴 쪽에만 되고, 목록/카운트에만 합류한다.
  const routineNoteTodos = useMemo(
    () => getRoutineNoteTodos(myRoutine.items),
    [myRoutine.items]
  );
  const effectiveDaily = useMemo(
    () => [...myDaily, ...routineNoteTodos],
    [myDaily, routineNoteTodos]
  );
  // 인증용 모아보기 — 오늘의 TO-DO + 주간 📌 + 월간 📌 + 루틴을 한 목록으로.
  // 읽기 전용이다.
  const certRows = useMemo(
    () =>
      buildCertList({
        dailyTodos: effectiveDaily,
        weeklyTodos: visibleWeekly,
        monthlyTodos: visibleMonthly,
        routineItems: routineActiveItems,
        dayKey: currentDayKey,
      }),
    [effectiveDaily, visibleWeekly, visibleMonthly, routineActiveItems, currentDayKey]
  );

  const dailyDoneCount = effectiveDaily.filter((t) => t.done).length;
  const weeklyDoneCount = visibleWeekly.filter((t) => t.done).length;
  const totalDoneCount = dailyDoneCount + weeklyDoneCount + routineDoneCount;
  const totalCount =
    effectiveDaily.length + visibleWeekly.length + routineTotalCount;
  // "오늘 카운트"로 표시한 주간·월간 항목만 뱃지 계산에 합류 — done이면 done에,
  // 미완이면 total만. 찍지 않은 항목은 오늘 하루의 점수와 무관하다.
  const weeklyCountedToday = visibleWeekly.filter((t) => t.countedAt === currentDayKey);
  const weeklyCountedDoneToday = weeklyCountedToday.filter((t) => t.done).length;
  const monthlyCountedToday = visibleMonthly.filter((t) => t.countedAt === currentDayKey);
  const monthlyCountedDoneToday = monthlyCountedToday.filter((t) => t.done).length;
  const badge = getBadge(
    dailyDoneCount + routineDoneCount + weeklyCountedDoneToday + monthlyCountedDoneToday,
    effectiveDaily.length +
      routineTotalCount +
      weeklyCountedToday.length +
      monthlyCountedToday.length
  );
  const closestEvent = pickClosestEvent(events);


  // 전체 멤버 (나 포함) 카드 데이터
  // Expose admin helpers on window so you can list/delete ghost users from the dev console.
  // Usage:
  //   __listGhosts()                         → 같은 닉네임 가진 다른 uid 문서 모두 출력
  //   __deleteGhost('UID')                   → 해당 uid의 daily/weekly/routine 문서 삭제
  //   __deleteAllGhosts()                    → 본인 제외 같은 닉네임 모두 삭제 (확인 prompt 포함)
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!uid || !nickname) return;
    const myKey = normalizeNickname(nickname);
    const collectGhosts = async () => {
      const cols = [
        ["daily", dailyCol(currentDayKey)],
        ["weekly", weeklyCol(currentWeekKey)],
        ["monthly", monthlyCol(currentMonthKey)],
        ["routines", routineCol()],
      ];
      const map = new Map();
      await Promise.all(
        cols.map(async ([tag, path]) => {
          try {
            const snap = await getDocs(collection(db, path));
            snap.forEach((d) => {
              const data = d.data() || {};
              if (d.id === uid) return;
              // 닉네임 기준 루틴 문서는 내 정상 문서이므로 ghost로 보지 않음
              if (d.id === routineDocId) return;
              if (normalizeNickname(data.nickname) !== myKey) return;
              const entry = map.get(d.id) || { id: d.id, nickname: data.nickname, in: [] };
              entry.in.push(tag);
              map.set(d.id, entry);
            });
          } catch (err) {
            console.warn("listGhosts read failed", path, err);
          }
        })
      );
      return Array.from(map.values());
    };
    window.__listGhosts = async () => {
      const list = await collectGhosts();
      console.table(list.map((g) => ({ uid: g.id, nickname: g.nickname, in: g.in.join(",") })));
      return list;
    };
    window.__deleteGhost = async (ghostUid) => {
      if (!ghostUid) return console.error("ghostUid 필요");
      if (ghostUid === uid) return console.error("자신은 못 지움");
      const paths = [
        dailyCol(currentDayKey),
        weeklyCol(currentWeekKey),
        routineCol(),
      ];
      for (const path of paths) {
        try {
          await writeDeleteDoc(doc(db, path, ghostUid));
          console.log("deleted", path, ghostUid);
        } catch (err) {
          console.warn("delete failed", path, err);
        }
      }
    };
    window.__deleteAllGhosts = async () => {
      const list = await collectGhosts();
      if (!list.length) return console.log("지울 ghost 없음");
      console.table(list.map((g) => ({ uid: g.id, nickname: g.nickname, in: g.in.join(",") })));
      if (!confirm(`${list.length}개 ghost uid 삭제할까요?`)) return;
      for (const g of list) {
        await window.__deleteGhost(g.id);
      }
      alert("완료. 새로고침");
      location.reload();
    };

    // 오늘 daily 투두 중복 제거. target은 "me" | uid | "@닉네임".
    // 같은 text는 1개로 합치고 done/started 상태가 있으면 그쪽으로 살림.
    // dryRun=true면 결과만 보여주고 실제로 안 씀.
    window.__dedupeDailyTodos = async (target = "me", dryRun = false) => {
      let targetUid = uid;
      if (target !== "me") {
        if (typeof target === "string" && target.startsWith("@")) {
          const wanted = normalizeNickname(target.slice(1));
          const snap = await getDocs(collection(db, dailyCol(currentDayKey)));
          const match = snap.docs.find(
            (d) => normalizeNickname(d.data().nickname) === wanted
          );
          if (!match) return console.error("닉네임 매치 없음:", target.slice(1));
          targetUid = match.id;
        } else {
          targetUid = target;
        }
      }
      const ref = doc(db, dailyCol(currentDayKey), targetUid);
      const snap = await getDoc(ref);
      if (!snap.exists()) return console.error("today doc 없음:", targetUid);
      const data = snap.data();
      const todos = Array.isArray(data.todos) ? data.todos : [];

      const seen = new Map();
      for (const t of todos) {
        const key = t.text;
        const existing = seen.get(key);
        if (!existing) {
          seen.set(key, { ...t });
          continue;
        }
        const merged = { ...existing };
        if (t.done && !existing.done) {
          merged.done = true;
          merged.completedAt = t.completedAt || existing.completedAt || Date.now();
          merged.started = true;
        }
        if (t.started && !existing.started) merged.started = true;
        if (
          typeof t.createdAt === "number" &&
          (!existing.createdAt || t.createdAt < existing.createdAt)
        ) {
          merged.createdAt = t.createdAt;
          merged.id = t.id;
        }
        seen.set(key, merged);
      }
      const deduped = Array.from(seen.values());
      console.log(`${targetUid}: ${todos.length} → ${deduped.length}`);
      if (dryRun) {
        console.log("DRY RUN — 안 씀. 미리보기:", deduped);
        return deduped;
      }
      await setDoc(
        ref,
        { ...data, todos: deduped, updatedAt: serverTimestamp() },
        { merge: true }
      );
      console.log("완료. 새로고침하세요.");
      return deduped;
    };

    // 닉네임으로 uid 역추적. challenges, routines, tomorrows, events, daily(today) 순으로 뒤짐.
    window.__findUid = async (target) => {
      if (!target) return null;
      if (typeof target !== "string" || !target.startsWith("@")) {
        return { uid: String(target), nickname: "", avatar: "" };
      }
      const wanted = normalizeNickname(target.slice(1));
      if (!wanted) return null;
      const sources = [
        ["challenges", challengesCol()],
        ["routines", routineCol()],
        ["tomorrows", tomorrowCol()],
        ["events", eventsCol()],
        ["daily(today)", dailyCol(currentDayKey)],
      ];
      for (const [tag, path] of sources) {
        try {
          const snap = await getDocs(collection(db, path));
          for (const d of snap.docs) {
            const data = d.data() || {};
            if (normalizeNickname(data.nickname) === wanted) {
              console.log(`찾음 (${tag}): ${data.nickname} / uid: ${d.id}`);
              return {
                uid: d.id,
                nickname: data.nickname,
                avatar: data.avatar || "",
              };
            }
          }
        } catch (err) {
          console.warn(`${tag} 읽기 실패`, err);
        }
      }
      console.error("uid 찾을 수 없음:", target);
      return null;
    };

    // 다른 유저에게 새 챌린지 만들기 (표지 포함). 수치형 + markComplete=true (기본) 면
    // 자동으로 value=goal인 완료 항목 하나 넣어서 카드의 표지 슬롯이 즉시 노출되게 함.
    // 사용 예:
    //   const f = await __pickCoverFile()
    //   await __createUserChallenge("@능솨", { title: "{독서}(蜘蛛の糸)", goal: 230, coverUrl: f })
    window.__createUserChallenge = async (target, opts = {}) => {
      const { title, goal, coverUrl, markComplete = true } = opts;
      if (!target || !title) {
        return console.error(
          "사용법: __createUserChallenge('@닉네임', { title, goal, coverUrl })"
        );
      }
      const found = await window.__findUid(target);
      if (!found) return;
      const targetUid = found.uid;
      const ref = doc(db, challengesCol(), targetUid);
      const snap = await getDoc(ref);
      const existing = snap.exists() ? snap.data() : {};
      const list = Array.isArray(existing.challenges) ? existing.challenges : [];
      const goalNum =
        Number.isFinite(goal) && goal > 0 ? Math.floor(goal) : null;
      const now = Date.now();
      const items = [];
      if (goalNum && markComplete) {
        items.push({
          id: now,
          name: String(goalNum),
          kind: "completed",
          done: true,
          doneAt: now,
          createdAt: now,
          value: goalNum,
        });
      }
      const url =
        typeof coverUrl === "string" && coverUrl.trim()
          ? coverUrl.trim()
          : null;
      const newChallenge = {
        id: now,
        title: String(title).trim(),
        goal: goalNum,
        items,
        createdAt: now,
        coverUrl: url,
      };
      const updated = [...list, newChallenge];
      await setDoc(
        ref,
        {
          nickname: existing.nickname || found.nickname,
          avatar: existing.avatar || found.avatar,
          challenges: updated,
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      );
      console.log(
        `완료: '${newChallenge.title}' 추가됨${url ? " (표지 포함)" : ""}${markComplete && goalNum ? " (자동 완료 처리)" : ""}`
      );
    };

    // 파일 picker 열고 리사이즈된 data URL 반환. __setUserCover/__createUserChallenge와 조합해서 씀.
    window.__pickCoverFile = () =>
      new Promise((resolve) => {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = "image/*";
        input.onchange = async () => {
          const file = input.files?.[0];
          if (!file) return resolve(null);
          try {
            const dataUrl = await resizeImageFileToDataUrl(file);
            resolve(dataUrl);
          } catch (err) {
            console.error("표지 처리 실패", err);
            resolve(null);
          }
        };
        input.click();
      });

    // 다른 유저 challenge에 표지 박기.
    //   target: uid 또는 "@닉네임"
    //   titleMatch: challenge.title의 부분 문자열 (예: "蜘蛛" → "{땡큐일본어}(蜘蛛の糸)" 매치)
    //   coverUrlOrDataUrl: URL 문자열 또는 base64 data URL. null/빈문자열이면 표지 삭제.
    // 사용 예:
    //   await __setUserCover("@능솨", "蜘蛛", "https://...book.jpg")
    //   const f = await __pickCoverFile(); await __setUserCover("@능솨", "蜘蛛", f)
    window.__setUserCover = async (target, titleMatch, coverUrlOrDataUrl) => {
      if (!target || !titleMatch) {
        return console.error("사용법: __setUserCover('@닉네임', '제목조각', 'URL')");
      }
      const found = await window.__findUid(target);
      if (!found) return;
      const targetUid = found.uid;
      const ref = doc(db, challengesCol(), targetUid);
      const snap = await getDoc(ref);
      if (!snap.exists()) {
        return console.error(
          "challenges doc 없음. 챌린지 먼저 만드세요: __createUserChallenge(target, { title, goal, coverUrl })"
        );
      }
      const data = snap.data();
      const list = Array.isArray(data.challenges) ? data.challenges : [];
      const idx = list.findIndex((c) =>
        typeof c.title === "string" && c.title.includes(titleMatch)
      );
      if (idx === -1) {
        console.error("챌린지 매치 없음:", titleMatch);
        console.log("후보:", list.map((c) => c.title));
        return;
      }
      const url =
        typeof coverUrlOrDataUrl === "string" && coverUrlOrDataUrl.trim()
          ? coverUrlOrDataUrl.trim()
          : null;
      const updated = [...list];
      updated[idx] = { ...updated[idx], coverUrl: url };
      await setDoc(
        ref,
        { ...data, challenges: updated, updatedAt: serverTimestamp() },
        { merge: true }
      );
      console.log(`완료: ${updated[idx].title} → ${url ? "표지 설정됨" : "표지 제거됨"}`);
    };
    // List every member document so you can spot ghosts even when nickname spelling differs.
    window.__listAll = async () => {
      console.log("내 uid:", uid, "/ 내 닉네임:", JSON.stringify(nickname));
      const cols = [
        ["daily", dailyCol(currentDayKey)],
        ["weekly", weeklyCol(currentWeekKey)],
        ["monthly", monthlyCol(currentMonthKey)],
        ["routines", routineCol()],
      ];
      const result = {};
      for (const [tag, path] of cols) {
        try {
          const snap = await getDocs(collection(db, path));
          const rows = [];
          snap.forEach((d) => {
            const data = d.data() || {};
            rows.push({
              uid: d.id,
              nickname: JSON.stringify(data.nickname || ""),
              isMe: d.id === uid ? "✓" : "",
              count: Array.isArray(data.todos) ? data.todos.length : (Array.isArray(data.items) ? data.items.length : 0),
            });
          });
          result[tag] = rows;
          console.log(`\n=== ${tag} (${rows.length}) ===`);
          console.table(rows);
        } catch (err) {
          console.warn(tag, "read failed", err);
        }
      }
      return result;
    };
    // --- 자동 백업 helpers (anyone can run from console) ---
    window.__listBackups = () => {
      const backups = loadBackups();
      const rows = Object.entries(backups).map(([key, b]) => ({
        date: key,
        savedAt: b.iso,
        routines: (b.data?.routines || []).length,
        daily: (b.data?.daily || []).length,
        weekly: (b.data?.weekly || []).length,
        monthly: (b.data?.monthly || []).length,
      }));
      console.table(rows);
      return rows;
    };
    window.__viewBackup = (key) => {
      const backups = loadBackups();
      const b = backups[key];
      if (!b) return console.error("백업 없음:", key);
      console.log(b);
      return b;
    };
    window.__backupNow = async () => {
      const snapshot = await captureBackupSnapshot(
        currentDayKey,
        currentWeekKey,
        currentMonthKey
      );
      const backups = loadBackups();
      const key = snapshot.iso.slice(0, 10);
      backups[key] = snapshot;
      const keys = Object.keys(backups).sort();
      while (keys.length > MAX_BACKUPS) { delete backups[keys.shift()]; }
      saveBackups(backups);
      console.log("✓ 백업 저장됨:", key, "(routines:", snapshot.data.routines.length, ")");
      return snapshot;
    };
    window.__downloadBackup = (key) => {
      const backups = loadBackups();
      const b = key ? backups[key] : Object.values(backups).sort((a, b) => b.timestamp - a.timestamp)[0];
      if (!b) return console.error("백업 없음");
      const blob = new Blob([JSON.stringify(b, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `todoRoom-backup-${b.iso.slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
    };
    window.__restoreBackup = async (key) => {
      const backups = loadBackups();
      const b = backups[key];
      if (!b) return console.error("백업 없음:", key);
      if (!confirm(`${key} 백업으로 모든 멤버 데이터를 복원할까요? (현재 Firestore 데이터 덮어씀)`)) return;
      const cols = {
        routines: routineCol(),
        daily: dailyCol(currentDayKey),
        weekly: weeklyCol(currentWeekKey),
        monthly: monthlyCol(currentMonthKey),
      };
      let restored = 0;
      for (const [tag, path] of Object.entries(cols)) {
        const rows = b.data[tag] || [];
        for (const row of rows) {
          const { id, ...payload } = row;
          try {
            await setDoc(doc(db, path, id), payload);
            restored++;
          } catch (err) { console.warn("restore failed:", tag, id, err); }
        }
      }
      alert(`복원 완료 (${restored}개 문서). 새로고침합니다.`);
      location.reload();
    };

    window.__resetTodoRoomLocal = async () => {
      const removedStorageKeys = clearTodoRoomBrowserStorage();
      const removedDatabases = await clearTodoRoomIndexedDb();
      console.table({
        removedStorageKeys: removedStorageKeys.length,
        removedDatabases: removedDatabases.join(", ") || "(none)",
      });
      alert("todo-room 로컬 데이터 삭제 완료. 새로고침합니다.");
      location.reload();
    };

    // --- 멤버 루틴 직접 편집 (복구용 admin) ---
    // __viewMemberRoutine('UID')                   → 해당 uid의 현재 루틴 상태 출력
    // __addMemberRoutine('UID', '텍스트', 'morning')→ 새 루틴 항목 추가
    // __setMemberRoutine('UID', [items배열])       → items 통째로 교체
    // __clearMemberRoutine('UID')                  → 그 멤버 루틴 비우기
    window.__viewMemberRoutine = async (targetUid) => {
      if (!targetUid) return console.error("uid 필요");
      const snap = await getDoc(doc(db, routineCol(), targetUid));
      if (!snap.exists()) { console.log("문서 없음"); return null; }
      const data = snap.data();
      console.log("nickname:", data.nickname, "doneDate:", data.doneDate);
      console.table((data.items || []).map((it, i) => ({
        i, text: it.text, section: it.section, done: !!it.done, started: !!it.started,
      })));
      return data;
    };
    window.__setMemberRoutine = async (targetUid, items, opts = {}) => {
      if (!targetUid) return console.error("uid 필요");
      const snap = await getDoc(doc(db, routineCol(), targetUid));
      const current = snap.exists() ? snap.data() : {};
      const payload = {
        nickname: opts.nickname || current.nickname || "",
        avatar: opts.avatar || current.avatar || "",
        items: Array.isArray(items) ? items : [],
        doneDate: opts.doneDate || current.doneDate || currentDayKey,
        updatedAt: serverTimestamp(),
      };
      await setDoc(doc(db, routineCol(), targetUid), payload);
      console.log("✓ updated", targetUid, "items:", payload.items.length);
      return payload;
    };
    window.__addMemberRoutine = async (targetUid, text, section = "anytime") => {
      if (!targetUid || !text) return console.error("uid 와 text 필요");
      const snap = await getDoc(doc(db, routineCol(), targetUid));
      const current = snap.exists() ? snap.data() : {};
      const items = Array.isArray(current.items) ? current.items.slice() : [];
      items.push({
        id: Date.now() + Math.floor(Math.random() * 1000),
        text,
        section,
        done: false,
        started: false,
        createdAt: Date.now(),
      });
      await window.__setMemberRoutine(targetUid, items, current);
    };
    window.__clearMemberRoutine = async (targetUid) => {
      if (!targetUid) return console.error("uid 필요");
      if (!confirm(`${targetUid} 루틴 다 지울까요?`)) return;
      await window.__setMemberRoutine(targetUid, []);
    };
  }, [uid, nickname, routineDocId, currentDayKey, currentWeekKey]);

  // 앱 로드시 자동 백업 — 마지막 백업이 24시간보다 오래되면 새 스냅샷 저장
  useEffect(() => {
    if (!nicknameConfirmed || !uid) return;
    if (typeof window === "undefined") return;
    const tryAutoBackup = async () => {
      const backups = loadBackups();
      const lastTs = Math.max(0, ...Object.values(backups).map((b) => b.timestamp || 0));
      if (Date.now() - lastTs < BACKUP_INTERVAL_MS) return;
      console.log("[auto-backup] 24h 경과 → 새 스냅샷 저장 중...");
      try {
        const snapshot = await captureBackupSnapshot(currentDayKey, currentWeekKey);
        const key = snapshot.iso.slice(0, 10);
        backups[key] = snapshot;
        const keys = Object.keys(backups).sort();
        while (keys.length > MAX_BACKUPS) { delete backups[keys.shift()]; }
        saveBackups(backups);
        console.log(
          `[auto-backup] ✓ ${key} 저장 (routines: ${snapshot.data.routines.length}, daily: ${snapshot.data.daily.length}, weekly: ${snapshot.data.weekly.length})`
        );
      } catch (err) {
        console.warn("[auto-backup] failed:", err);
      }
    };
    // 페이지 로드 직후엔 다른 구독들 정착 후 살짝 늦게 실행
    const t = setTimeout(tryAutoBackup, 3000);
    return () => clearTimeout(t);
  }, [uid, nicknameConfirmed, currentDayKey, currentWeekKey]);

  // Strip out anything that represents me — either my uid directly, or a "ghost" member
  // sharing my nickname. The self card injection above is the single source of truth for self.
  const myNicknameKey = normalizeNickname(nickname);
  const isSelfMember = (m) =>
    (uid && m.id === uid) ||
    (myNicknameKey && normalizeNickname(m.nickname) === myNicknameKey);
  const otherMembers = attachChallenges(
      attachTomorrows(
        attachEvents(
          attachMonthlyTodos(
          attachRoutines(
            // 루틴을 세 번째 인자로도 넘긴다. attachRoutines(바로 아래 인자)는
            // 이미 있는 멤버에 루틴을 붙이기만 해서, daily/weekly 어디에도 없는
            // 사람은 애초에 목록에 없었다. merge 쪽에서 들여와야 카드가 뜬다.
            mergeDisplayMembers(
              members,
              weeklyMembers,
              routineMembers.filter((m) => !isSelfMember(m))
            ).filter((m) => !isSelfMember(m)),
            routineMembers.filter((m) => !isSelfMember(m)),
            currentDayKey
          ),
            monthlyMembers.filter((m) => !isSelfMember(m))
          ),
          eventMembers.filter((m) => !isSelfMember(m))
        ),
        tomorrowMembers.filter((m) => !isSelfMember(m)),
        currentDayKey
      ),
    challengeMembers.filter((m) => !isSelfMember(m))
  );
  const fallbackOtherMembers = cachedOtherMembers.filter((m) => !isSelfMember(m));
  const displayOtherMembers =
    otherMembers.length > 0 || dailyReady ? otherMembers : fallbackOtherMembers;
  const allMembers = [
    {
      id: uid,
      nickname,
      avatar,
      todos: myDaily,
      weeklyTodos: myWeekly,
      monthlyTodos: myMonthly,
      tomorrowTodos: myTomorrow,
      routineItems: (myRoutine.items || []).map((it) => ({ ...it })),
      routineDoneDate: myRoutine.doneDate || currentDayKey,
      events,
      challenges,
      isMe: true,
    },
    ...displayOtherMembers,
  ].sort((a, b) => {
    if (a.isMe !== b.isMe) return a.isMe ? -1 : 1;
    // 투두 있는 멤버 우선
    const aTodos = getMemberTodoTotal(a);
    const bTodos = getMemberTodoTotal(b);
    if (aTodos > 0 && bTodos === 0) return -1;
    if (aTodos === 0 && bTodos > 0) return 1;
    return 0;
  });
  const hasRoutineItems = (m) => (m?.routineItems?.length || 0) > 0;
  const isRecentlyActive = (m) => isMemberRecentlyActive(m);
  // 미완료는 계속 이월하되, 30일 미접속 멤버의 카드는 숨긴다.
  const visibleMembers = allMembers.filter((member) => isMemberVisible(member));
  const ghostCandidates = allMembers.filter(
    (member) =>
      !member.isMe &&
      member.id &&
      member.id !== uid &&
      // 루틴 문서만 근거로 들어온 멤버는 id가 uid가 아니라 `nick_<닉네임>`이다.
      // 아래 정리 루틴은 그 id로 daily/weekly/routines/events/challenges 문서를
      // 지우므로, 넣으면 남의 루틴 문서를 지운다.
      !member.fromRoutineOnly &&
      !member.fromHistory &&
      getMemberTodoTotal(member) === 0 &&
      !hasRoutineItems(member) &&
      !isRecentlyActive(member)
  );

  /* ── ghost 멤버 정리 (투두 0 + 루틴 없음): 진입 시 1회 ── */
  const ghostIdsKey = ghostCandidates.map((m) => m.id).sort().join(",");
  useEffect(() => {
    if (!nicknameConfirmed || !uid) return;
    if (!membersReady) return;
    if (isLocalDevHost()) return;
    if (!ghostIdsKey) return;

    const sweepKey = `${uid}:${currentDayKey}:${ghostIdsKey}`;
    if (ghostSweepRef.current === sweepKey) return;
    ghostSweepRef.current = sweepKey;

    const ids = ghostIdsKey.split(",");
    const weekKeys =
      currentWeekKey === legacyWeekKeyValue
        ? [currentWeekKey]
        : [currentWeekKey, legacyWeekKeyValue];

    void (async () => {
      for (const ghostId of ids) {
        if (!ghostId || ghostId === uid) continue;
        try {
          // 한 번에 병렬로 모든 doc 읽어서: (1) routine/tomorrow 재확인, (2) 최근 활동 체크.
          const [
            dailySnap,
            tomSnap,
            evSnap,
            chSnap,
            routineSnap,
            monthlySnap,
            ...weeklySnaps
          ] = await Promise.all([
            getDoc(doc(db, dailyCol(currentDayKey), ghostId)),
            getDoc(doc(db, tomorrowCol(), ghostId)),
            getDoc(doc(db, eventsCol(), ghostId)),
            getDoc(doc(db, challengesCol(), ghostId)),
            getDoc(doc(db, routineCol(), ghostId)),
            getDoc(doc(db, monthlyCol(currentMonthKey), ghostId)),
            ...weekKeys.map((wk) => getDoc(doc(db, weeklyCol(wk), ghostId))),
          ]);

          if (routineSnap.exists() && (routineSnap.data().items || []).length > 0) continue;
          if (tomSnap.exists() && (tomSnap.data().todos || []).length > 0) continue;
          // 챌린지·이벤트도 내용이 있으면 지우지 않는다. getMemberTodoTotal은 이 둘을
          // 세지 않아서 ghostCandidates를 통과해 버린다. 앱을 열기만 해도 오늘 daily
          // 문서가 생기게 바뀐 뒤로는, 책장만 채워두고 투두는 안 쓰는 사람이 이 경로로
          // 들어올 수 있다. 그 사람의 챌린지를 지우면 복구할 길이 없다.
          if (chSnap.exists() && (chSnap.data().challenges || []).length > 0) continue;
          if (evSnap.exists() && (evSnap.data().events || []).length > 0) continue;

          // 보호 기간(1주일) 안에 업데이트된 doc이 하나라도 있으면 → skip
          let lastActivity = 0;
          for (const snap of [
            dailySnap,
            tomSnap,
            evSnap,
            chSnap,
            routineSnap,
            monthlySnap,
            ...weeklySnaps,
          ]) {
            if (!snap.exists()) continue;
            const ts = snap.data().updatedAt;
            const millis = typeof ts?.toMillis === "function" ? ts.toMillis() : null;
            if (millis && millis > lastActivity) lastActivity = millis;
          }
          if (lastActivity && Date.now() - lastActivity < MEMBER_PRESENCE_GRACE_MS)
            continue;
        } catch (err) {
          console.warn("ghost verify failed", ghostId, err);
          continue;
        }

        const paths = [
          dailyCol(currentDayKey),
          ...weekKeys.map(weeklyCol),
          monthlyCol(currentMonthKey),
          routineCol(),
          eventsCol(),
          challengesCol(),
          tomorrowCol(),
        ];
        for (const path of paths) {
          try {
            await writeDeleteDoc(doc(db, path, ghostId));
          } catch (err) {
            console.warn("ghost delete failed", path, ghostId, err);
          }
        }
      }
    })();
  }, [
    membersReady,
    nicknameConfirmed,
    uid,
    currentDayKey,
    currentWeekKey,
    legacyWeekKeyValue,
    ghostIdsKey,
  ]);

  useEffect(() => {
    if (!membersReady || otherMembers.length === 0) return;
    const signature = `${memberSnapshotCacheKey}:${JSON.stringify(
      otherMembers.map((member) => ({
        id: member.id,
        nickname: member.nickname,
        todos: member.todos,
        weeklyTodos: member.weeklyTodos,
        monthlyTodos: member.monthlyTodos,
        tomorrowTodos: member.tomorrowTodos,
        routineItems: member.routineItems,
        events: member.events,
        challenges: member.challenges,
      }))
    )}`;
    if (memberSnapshotSavedRef.current === signature) return;
    memberSnapshotSavedRef.current = signature;
    saveCachedMemberSnapshot(memberSnapshotCacheKey, otherMembers);
  }, [memberSnapshotCacheKey, membersReady, otherMembers]);

  if (!nicknameConfirmed && !profileRecoveryChecked) {
    return (
      <main className="room">
        <div className="nickname-setup">
          <h1>TO-DO ROOM</h1>
          <p className="setup-desc">기존 데이터 찾는 중...</p>
        </div>
      </main>
    );
  }

  /* ── 닉네임 미설정 화면 ── */
  if (!nicknameConfirmed) {
    return (
      <main className="room">
        <div className="nickname-setup">
          <h1>TO-DO ROOM</h1>
          <p className="setup-desc">아바타와 닉네임을 설정하세요</p>

          <div className="avatar-preview">{avatarPick}</div>

          <div className="avatar-grid">
            {AVATAR_LIST.map((em) => (
              <button
                key={em}
                className={`avatar-option ${avatarPick === em ? "selected" : ""}`}
                onClick={() => setAvatarPick(em)}
              >
                {em}
              </button>
            ))}
          </div>

          <input
            value={nickInput}
            onChange={(e) => setNickInput(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && confirmNickname()}
            placeholder="닉네임 입력"
            autoFocus
            className="nickname-input"
          />
          <button className="btn-primary" onClick={confirmNickname}>
            입장하기
          </button>
        </div>
      </main>
    );
  }

  /* ── 메인 렌더 ── */
  return (
    <main className="room">
      <header className="room-header">
        <h1>TO-DO ROOM</h1>
        <p>{currentDayKey}</p>
        <div className="my-info">
          <span className="my-avatar-header">{avatar}</span>
          <span className="my-nickname">{nickname}</span>
          {badge.emoji && (
            <span className="my-badge">
              {badge.emoji} {badge.label}
            </span>
          )}
        </div>
      </header>

      {/* 탭 */}
      <div className="tab-bar">
        <button
          className={`tab-btn ${tab === "today" ? "active" : ""}`}
          onClick={() => setTab("today")}
        >
          오늘
        </button>



        <button
          className={`tab-btn ${tab === "habit" ? "active" : ""}`}
          onClick={() => setTab("habit")}
        >
          해빗
        </button>
        <button
          className={`tab-btn ${tab === "challenge" ? "active" : ""}`}
          onClick={() => setTab("challenge")}
        >
          챌린지
        </button>
        <button
          className={`tab-btn ${tab === "quiz" ? "active" : ""}`}
          onClick={() => setTab("quiz")}
        >
          퀴즈
        </button>
        <button
          className={`tab-btn ${tab === "history" ? "active" : ""}`}
          onClick={() => setTab("history")}
        >
          기록
        </button>
      </div>

      {tab === "today" ? (
        <div className="room-layout">
          {/* 투두 입력 (모바일에서 최상단) */}
          <section className="my-panel my-panel-input">
            <div className="me-card">
              <div className="me-card-header">
                <span className="me-label">내 프로필</span>
                <button
                  className="btn-small"
                  onClick={async () => {
                    const n = prompt("닉네임 변경", nickname);
                    if (!n?.trim() || n.trim() === nickname) return;
                    await resolveNicknameSession(n.trim(), avatar || avatarPick);
                  }}
                >
                  닉네임 변경
                </button>
              </div>
              <div className="me-nickname-display">
                <span className="me-avatar-inline">{avatar}</span>
                {nickname}
              </div>

              <div className="todo-input-row">
                <input
                  value={todoText}
                  onChange={(e) => setTodoText(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && addDaily()}
                  placeholder="오늘 할일 입력 (예: [집안일] 빨래)"
                />
                <button className="btn-add" onClick={addDaily}>
                  추가
                </button>
              </div>
            </div>
          </section>

          {/* 멤버 패널 */}
          <section className="member-panel">
            <h2>MEMBERS</h2>
            {/* 내 카드는 로딩 게이트 밖에 둔다. 예전엔 원격이 정착할 때까지 패널
                전체를 스켈레톤으로 덮어, 데이터가 이미 로컬에 있는 본인 카드까지
                안 보였다. 새 기기·캐시 지운 직후 다시 들어온 사람은 리스너가
                늦거나 실패하면 자기 카드를 아예 못 본다. 남의 카드 자리만 기다린다. */}
            <div className="member-list">
              {visibleMembers.map((m) => (
                <MemberCard key={m.id} member={m} currentDayKey={currentDayKey} />
              ))}
              {!dailyReady && fallbackOtherMembers.length === 0 && (
                <>
                  <div className="member-loading-card" />
                  <div className="member-loading-card" />
                </>
              )}
            </div>
            {notices.day === currentDayKey && notices.list.length > 0 && (
              <div className="noti-log">
                <div className="noti-log-title">ACTIVITY</div>
                {notices.list.map((note) => (
                  <div key={note.id} className="noti-log-item">
                    <span className="noti-log-icon">🎉</span>
                    <span className="noti-log-msg">{note.message}</span>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* 내 투두 목록 */}
          <section className="my-panel my-panel-todos">
            {/* 데일리 투두 */}
            <div className="todo-panel todo-panel-daily">
              <button
                type="button"
                className="todo-panel-star"
                onClick={() => setEventPopoverOpen(true)}
                aria-label="이벤트 편집"
              >
                ✴︎
              </button>
              <h2>
                오늘의 TO-DO{" "}
                <span className="count-badge">
                  {dailyDoneCount}/{effectiveDaily.length}
                </span>
              </h2>
              {closestEvent && (
                <div className="event-dday-line">
                  <span className="event-dday-name">{closestEvent.event.name}</span>
                  <span className="event-dday-tag">{formatDDay(closestEvent.diff)}</span>
                </div>
              )}

              <p className="reset-notice">매일 새벽 2시에 초기화됩니다</p>

              {effectiveDaily.length === 0 ? (
                <div className="empty">아직 투두가 없어요.</div>
              ) : (
                <div className="todo-list">
                  {effectiveDaily.map((todo) =>
                    todo.fromRoutine ? (
                      // 루틴 detail에서 올라온 항목 — 체크/삭제가 루틴 원본으로 간다.
                      <TodoItem
                        key={todo.id}
                        todo={todo}
                        fromRoutine
                        onCycle={() => cycleRoutineNoteTodo(todo.fromRoutine, todo.notePart)}
                        onDelete={() => deleteRoutineNoteTodo(todo.fromRoutine, todo.notePart)}
                      />
                    ) : (
                      <TodoItem
                        key={todo.id}
                        todo={todo}
                        onCycle={cycleDaily}
                        onDelete={deleteDaily}
                        onToggleOneOff={toggleDailyOneOff}
                      />
                    )
                  )}
                </div>
              )}

              <div className="tomorrow-section">
                <button
                  type="button"
                  className="tomorrow-toggle-btn"
                  aria-expanded={tomorrowOpen}
                  onClick={() => setTomorrowOpen((prev) => !prev)}
                >
                  <span>
                    미리 세우는 TO-DO
                    {myTomorrow.length > 0 && (
                      <span className="tomorrow-count">{myTomorrow.length}</span>
                    )}
                  </span>
                  <span className="tomorrow-chevron">{tomorrowOpen ? "▴" : "▾"}</span>
                </button>
                {tomorrowOpen && (
                  <div className="tomorrow-panel">
                    <p className="tomorrow-hint">
                      날짜가 바뀌면 오늘 TO-DO로 자동 이동합니다.
                      <br />
                      <span className="tomorrow-hint-routine">
                        [집안일] 빨래 처럼 적으면 그 루틴에 예약됩니다.
                      </span>
                    </p>
                    <div className="todo-input-row">
                      <input
                        value={tomorrowText}
                        onChange={(e) => setTomorrowText(e.target.value)}
                        onKeyDown={(e) => e.key === "Enter" && addTomorrow()}
                        placeholder="내일 할일 미리 입력"
                      />
                      <button className="btn-add" onClick={addTomorrow}>
                        추가
                      </button>
                    </div>
                    {myTomorrow.length === 0 ? (
                      <div className="empty">내일 투두가 없어요.</div>
                    ) : (
                      <div className="todo-list tomorrow-list">
                        {myTomorrow.map((todo) => (
                          <div key={todo.id} className="todo-item ready tomorrow-item">
                            <span className="todo-cycle-btn ready tomorrow-disabled" aria-hidden />
                            <div className="todo-text">
                              {todo.routineName && (
                                <span className="tomorrow-routine-tag">{todo.routineName}</span>
                              )}
                              {todo.text}
                            </div>
                            <button
                              className="todo-delete"
                              onClick={() => deleteTomorrow(todo.id)}
                              aria-label="삭제"
                            >
                              ×
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {eventPopoverOpen && (
                <EventPopover
                  events={events}
                  onAddEvent={addEvent}
                  onUpdateEvent={updateEvent}
                  onDeleteEvent={deleteEvent}
                  onClose={() => setEventPopoverOpen(false)}
                />
              )}
            </div>

            {/* 위클리 투두 (항상 표시) */}
            <div className="todo-panel weekly">
              <h2>
                주간 TO-DO{" "}
                <span className="count-badge">
                  {visibleWeekly.filter((t) => t.done).length}/{visibleWeekly.length}
                </span>
                {weekEndNotice && (
                  <span className="week-end-badge">
                    {weekEndNotice.emoji} {weekEndNotice.text}
                  </span>
                )}
              </h2>
              <div className="todo-input-row">
                <input
                  value={weeklyTodoText}
                  onChange={(e) => setWeeklyTodoText(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && addWeekly()}
                  placeholder="이번 주 할일 입력"
                />
                <button className="btn-add" onClick={addWeekly}>
                  추가
                </button>
              </div>

              {visibleWeekly.length === 0 ? (
                <div className="empty">주간 투두가 없어요.</div>
              ) : (
                <div className="todo-list">
                  {visibleWeekly.map((todo) => (
                    <TodoItem
                      key={todo.id}
                      todo={todo}
                      onCycle={cycleWeekly}
                      onDelete={deleteWeekly}
                      countedToday={todo.countedAt === currentDayKey}
                      onToggleCounted={toggleWeeklyCountedToday}
                    />
                  ))}
                </div>
              )}
            </div>

            {/* 루틴 (매일 자정에 체크 풀림) */}
            <RoutineCard
              routine={myRoutine}
              routineText={routineText}
              routineSection={routineSection}
              setRoutineText={setRoutineText}
              setRoutineSection={setRoutineSection}
              addRoutine={addRoutine}
              cycleRoutine={cycleRoutine}
              deleteRoutine={deleteRoutine}
              updateRoutineNote={updateRoutineNote}
              toggleRoutineOff={toggleRoutineOff}
              celebrated={routineCelebrated}
            />
          </section>

          {/* 가운데 열 — 데스크탑에선 인증 목록(위) + 월간 TO-DO(아래)가 한 칸에
              들어간다. 모바일에선 이 래퍼가 display:contents로 사라져서 두 칸이
              바깥 순서(order)를 그대로 쓴다. */}
          <div className="my-column-center">
          {/* 월간 TO-DO — 이번 달 안에 할 일. 자리는 모바일에선 인증 목록 위,
              데스크탑에선 인증 목록 아래(가운데 열)다 — CSS에서 정한다. */}
          <section className="my-panel my-panel-monthly">
            <div className="todo-panel monthly">
              <h2>
                월간 TO-DO{" "}
                <span className="count-badge">
                  {visibleMonthly.filter((t) => t.done).length}/{visibleMonthly.length}
                </span>
              </h2>
              <div className="month-countdown">{monthCountdown}</div>
              {monthlyCarryCount > 0 && (
                <button
                  type="button"
                  className="month-carry-notice"
                  onClick={dismissMonthlyCarry}
                  title="눌러서 닫기"
                >
                  지난달에서 {monthlyCarryCount}개 이어받았어요 ×
                </button>
              )}
              <div className="todo-input-row">
                <input
                  value={monthlyTodoText}
                  onChange={(e) => setMonthlyTodoText(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && addMonthly()}
                  placeholder="이번 달 할일 ([25] 카드값)"
                />
                <button className="btn-add" onClick={addMonthly}>
                  추가
                </button>
              </div>

              {visibleMonthly.length === 0 ? (
                <div className="empty">월간 투두가 없어요.</div>
              ) : (
                <div className="todo-list">
                  {visibleMonthly.map((todo) => (
                    <TodoItem
                      key={todo.id}
                      todo={todo}
                      onCycle={cycleMonthly}
                      onDelete={deleteMonthly}
                      countedToday={todo.countedAt === currentDayKey}
                      onToggleCounted={toggleMonthlyCountedToday}
                      dueTag={todo.dueDay ? dueTagText(todo.dueDay, dueBaseDate) : ""}
                      dueTagState={todo.dueDay ? dueState(todo.dueDay, dueBaseDate) : ""}
                    />
                  ))}
                </div>
              )}
            </div>
          </section>

          {/* 인증 목록 — 오늘 찍을 것만 한자리에 모은 읽기 전용 요약 */}
          <section className="my-panel my-panel-cert">
            <div className="todo-panel cert-panel">
              <h2>
                인증 목록{" "}
                <span className="cert-count">
                  {certRows.filter((r) => r.status === "done").length}/{certRows.length}
                </span>
              </h2>
              {certRows.length === 0 ? (
                <div className="cert-empty">오늘 인증할 항목이 없음</div>
              ) : (
                <div className="cert-list">
                  {certRows.map((row) => (
                    <div key={row.key} className={`cert-item ${row.status}`}>
                      <span className={`cert-mark ${row.status}`} aria-hidden="true">·</span>
                      <span className="cert-text">{row.text}</span>
                      <span className={`cert-source ${row.source}`}>
                        {CERT_SOURCE_LABEL[row.source]}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>
          </div>
        </div>
      ) : tab === "challenge" ? (
        <ChallengePanel
          challenges={challenges}
          otherMembers={displayOtherMembers}
          nickname={nickname}
          avatar={avatar}
          onAddChallenge={addChallenge}
          onDeleteChallenge={deleteChallenge}
          onAddItem={addChallengeItem}
          onAddItemsBulk={addChallengeItemsBulk}
          onToggleItem={toggleChallengeItem}
          onDeleteItem={deleteChallengeItem}
          onSetCover={setChallengeCover}
        />
      ) : tab === "habit" ? (
        <HabitPanel
          habits={myHabits}
          currentDayKey={currentDayKey}
          routineItems={myRoutine.items || []}
          input={habitInput}
          onInput={setHabitInput}
          onAdd={addHabitByName}
          editing={habitEditing}
          onEditStart={(habit) => setHabitEditing({ id: habit.id, name: habit.name })}
          onEditChange={(name) => setHabitEditing((cur) => (cur ? { ...cur, name } : cur))}
          onEditSave={saveHabitEdit}
          onEditCancel={() => setHabitEditing(null)}
          onDelete={deleteHabit}
        />
      ) : tab === "quiz" ? (
        <Suspense
          fallback={
            <div className="member-loading">
              <div className="member-loading-card" />
              <div className="member-loading-card" />
            </div>
          }
        >
          {quizConfig ? (
            <QuizPlayer
              subject={quizConfig.subject}
              level={quizConfig.level}
              mode={quizConfig.mode}
              uid={uid}
              nickname={nickname}
              onExit={() => setQuizConfig(null)}
            />
          ) : (
            <QuizHome
              uid={uid}
              onStart={(subject, level) => {
                setQuizConfig({ subject, level, mode: "level" });
              }}
              onStartReview={() => {
                // 오답 노트 기록은 과목 진도율의 분모가 없는 자리에 쌓아야 같은
                // 문제를 다시 풀었다고 원래 과목의 진도율이 올라가지 않는다.
                setQuizConfig({
                  subject: { id: "review", emoji: "📕", title: "오답 노트" },
                  level: null,
                  mode: "review",
                });
              }}
            />
          )}
        </Suspense>
      ) : (
        <>
          <HabitHistory
            habits={myHabits}
            currentDayKey={currentDayKey}
            openMonth={habitHistoryMonth}
            onToggleMonth={(ym) => setHabitHistoryMonth((cur) => (cur === ym ? null : ym))}
          />
          <HistoryPanel
            dates={historyDates}
            selectedDate={selectedDate}
            data={historyData}
            weeklyData={historyWeeklyData}
            monthlyData={historyMonthlyData}
            onSelect={loadHistory}
          />
        </>
      )}

    </main >
  );
}

/* ─────────────── RoutineDonut ─────────────── */
function RoutineDonut({ done, total, isComplete }) {
  const radius = 14;
  const circumference = 2 * Math.PI * radius;
  const progress = total ? done / total : 0;
  const offset = circumference * (1 - progress);
  return (
    <svg
      className={`routine-donut${isComplete ? " complete" : ""}`}
      viewBox="0 0 36 36"
      width="32"
      height="32"
      aria-label={`${done}/${total}`}
    >
      <circle cx="18" cy="18" r={radius} fill="none" stroke="var(--routine-track, #e8eadf)" strokeWidth="3.5" />
      <circle
        cx="18"
        cy="18"
        r={radius}
        fill="none"
        stroke="var(--routine-fill, #6bb38a)"
        strokeWidth="3.5"
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={offset}
        transform="rotate(-90 18 18)"
        style={{ transition: "stroke-dashoffset 0.4s ease" }}
      />
      <text x="18" y="21" textAnchor="middle" fontSize="8.5" fontWeight="700" fill="currentColor">
        {isComplete ? "✓" : `${done}/${total}`}
      </text>
    </svg>
  );
}

/* ─────────────── RoutineItem ─────────────── */
function RoutineItem({ item, onCycle, onDelete, onNote, onToggleOff }) {
  // 3-state cycle: 진행 전 → 진행중 → 완료 (TodoItem과 동일)
  const isOff = !!item.off;
  const status = isOff ? "off" : item.done ? "done" : item.started ? "doing" : "ready";
  // off일 땐 상태 배지를 아예 띄우지 않는다. 바로 옆 off 버튼이 이미 그 말을
  // 하고 있어 "off"가 두 번 보이고, 그렇다고 "진행 전"을 쓰면 꺼둔 루틴이
  // 살아 있는 것처럼 읽힌다.
  const statusLabel = { ready: "진행 전", doing: "진행중", done: "완료" };
  const [note, setNote] = useState(item.note || "");
  const [editingNote, setEditingNote] = useState(false);
  // 다른 기기에서 바뀌면(동기화) 로컬 입력값도 따라가되, 편집 중이 아닐 때만 반영
  useEffect(() => {
    // 편집 중이 아닐 때만 원격 note 변경을 로컬 입력값에 반영한다.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (!editingNote) setNote(item.note || "");
  }, [item.note, editingNote]);
  const commitNote = () => {
    const v = note.trim();
    if (v !== (item.note || "")) onNote(item.id, v);
    setEditingNote(false);
  };
  const hasNote = Boolean((item.note || "").trim());
  return (
    <div className={`routine-item ${status}`}>
      <div className="routine-item-main">
        <button
          type="button"
          className={`todo-cycle-btn routine-cycle ${status}`}
          onClick={() => onCycle(item.id)}
          aria-label={isOff ? "off — 오늘 카운트에서 빠짐" : statusLabel[status]}
          disabled={isOff}
        />
        <span className="routine-text">{item.text}</span>
        {statusLabel[status] && (
          <span className={`todo-status-label ${status}`}>{statusLabel[status]}</span>
        )}
        <button
          type="button"
          className={`routine-off-btn${isOff ? " active" : ""}`}
          onClick={() => onToggleOff(item.id)}
          aria-label={isOff ? "off 해제 (다시 카운트)" : "off — 카운트에서 빼기"}
          title={isOff ? "off 해제 — 다시 카운트에 포함" : "off — 오늘 카운트에서 빼기"}
        >
          off
        </button>
        <button
          type="button"
          className={`routine-note-btn${hasNote ? " has-note" : ""}`}
          onClick={() => setEditingNote((v) => !v)}
          aria-label="Detail"
          title="Detail"
        >
          ✎
        </button>
        <button
          type="button"
          className="routine-del"
          onClick={() => onDelete(item.id)}
          aria-label="삭제"
        >
          ×
        </button>
      </div>
      {editingNote ? (
        <input
          className="routine-note-input"
          value={note}
          autoFocus
          onChange={(e) => setNote(e.target.value)}
          onBlur={commitNote}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              commitNote();
              e.currentTarget.blur();
            } else if (e.key === "Escape") {
              setNote(item.note || "");
              setEditingNote(false);
            }
          }}
          placeholder="Detail"
        />
      ) : hasNote ? (
        <button
          type="button"
          className="routine-note-text"
          onClick={() => setEditingNote(true)}
        >
          {item.note}
        </button>
      ) : null}
    </div>
  );
}

/* ─────────────── RoutineCard ─────────────── */
function RoutineCard({
  routine,
  routineText,
  routineSection,
  setRoutineText,
  setRoutineSection,
  addRoutine,
  cycleRoutine,
  deleteRoutine,
  updateRoutineNote,
  toggleRoutineOff,
  celebrated,
}) {
  const items = routine.items || [];
  // off로 꺼둔 루틴은 진행 링/카운트에서 제외 (목록에는 그대로 보임)
  const activeItems = items.filter((i) => !i.off);
  const done = activeItems.filter((i) => i.done).length;
  const total = activeItems.length;
  const isComplete = total > 0 && done === total;
  return (
    <div className={`todo-panel routine${celebrated ? " celebrated" : ""}`}>
      <div className="routine-donut-anchor">
        <RoutineDonut done={done} total={total} isComplete={isComplete} />
      </div>
      <h2>
        루틴
        {isComplete && <span className="routine-finish-badge">🌿 완료!</span>}
      </h2>
      <p className="reset-notice">매일 자정에 체크가 자동으로 풀려요.</p>

      <div className="routine-input-row">
        <select
          className="routine-section-select"
          value={routineSection}
          onChange={(e) => setRoutineSection(e.target.value)}
          aria-label="시간대"
        >
          {ROUTINE_SECTIONS.map((s) => (
            <option key={s.id} value={s.id}>
              {s.emoji} {s.label}
            </option>
          ))}
        </select>
        <input
          value={routineText}
          onChange={(e) => setRoutineText(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && addRoutine()}
          placeholder="반복할 습관 입력"
        />
        <button className="btn-add" onClick={addRoutine}>추가</button>
      </div>

      {total === 0 ? (
        <div className="empty">아직 등록한 루틴이 없어요.</div>
      ) : (
        ROUTINE_SECTIONS.map((s) => {
          const sectionItems = items.filter((i) => (i.section || "anytime") === s.id);
          if (sectionItems.length === 0) return null;
          return (
            <div key={s.id} className="routine-section">
              <div className="routine-section-divider">
                <span>{s.emoji} {s.label}</span>
              </div>
              <div className="routine-list">
                {sectionItems.map((item) => (
                  <RoutineItem
                    key={item.id}
                    item={item}
                    onCycle={cycleRoutine}
                    onDelete={deleteRoutine}
                    onNote={updateRoutineNote}
                    onToggleOff={toggleRoutineOff}
                  />
                ))}
              </div>
            </div>
          );
        })
      )}
    </div>
  );
}

/* ─────────────── EventPopover ─────────────── */
function EventPopover({
  events,
  onAddEvent,
  onUpdateEvent,
  onDeleteEvent,
  onClose,
}) {
  const [name, setName] = useState("");
  const [date, setDate] = useState("");
  const [isPublic, setIsPublic] = useState(false);

  const submit = () => {
    if (!name.trim() || !date) return;
    onAddEvent({ name: name.trim(), date, isPublic });
    setName("");
    setDate("");
    setIsPublic(false);
  };

  const sortedEvents = [...events].sort((a, b) => (a.date || "").localeCompare(b.date || ""));

  // body로 portal — 부모 .todo-panel의 backdrop-filter가 position:fixed를 가두는 문제 회피.
  return createPortal(
    <div className="event-popover-overlay" onClick={onClose}>
      <div
        className="event-popover"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="이벤트 편집"
      >
        <div className="event-popover-head">
          <span>이벤트</span>
          <button className="event-popover-close" onClick={onClose} aria-label="닫기">
            ×
          </button>
        </div>

        <div className="event-form">
          <label className="event-public-toggle">
            <input
              type="checkbox"
              checked={isPublic}
              onChange={(e) => setIsPublic(e.target.checked)}
            />
            <span>공개</span>
          </label>
          <div className="event-form-row">
            <input
              className="event-name-input"
              placeholder="이벤트 이름"
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && submit()}
            />
            <input
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
            />
            <button className="event-add-btn" onClick={submit} aria-label="추가">
              +
            </button>
          </div>

        </div>

        {sortedEvents.length === 0 ? (
          <div className="empty">등록된 이벤트가 없어요.</div>
        ) : (
          <div className="event-list">
            {sortedEvents.map((e) => {
              const diff = computeDayDiff(e.date);
              return (
                <div key={e.id} className="event-row">
                  <span className="event-row-name">{e.name}</span>
                  <span className="event-row-date">{e.date}</span>
                  <span className="event-row-dday">{formatDDay(diff)}</span>
                  <button
                    type="button"
                    className={`event-row-visibility ${e.isPublic ? "public" : "private"}`}
                    onClick={() => onUpdateEvent(e.id, { isPublic: !e.isPublic })}
                    aria-label="공개 여부 전환"
                  >
                    {e.isPublic ? "공개" : "비공개"}
                  </button>
                  <button
                    type="button"
                    className="event-row-del"
                    onClick={() => onDeleteEvent(e.id)}
                    aria-label="이벤트 삭제"
                  >
                    ×
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>,
    document.body
  );
}

/* ─────────────── ChallengePanel ─────────────── */
function ChallengePanel({
  challenges,
  otherMembers,
  nickname,
  avatar,
  onAddChallenge,
  onDeleteChallenge,
  onAddItem,
  onAddItemsBulk,
  onToggleItem,
  onDeleteItem,
  onSetCover,
}) {
  const [title, setTitle] = useState("");
  const [goalOptions, setGoalOptions] = useState(loadChallengeGoalOptions);
  const [selectedGoalId, setSelectedGoalId] = useState(""); // "" = 누적형
  const [customMode, setCustomMode] = useState(false);
  const [customGoalName, setCustomGoalName] = useState("");
  const [goalNumber, setGoalNumber] = useState("");
  const selectedGoal = goalOptions.find((option) => option.id === selectedGoalId) || null;
  const [doneCollapsed, setDoneCollapsed] = useState(true);
  // 진행 중 / 완료 분리 — 완료된 챌린지는 아래 별도 카테고리로 뺀다.
  const activeChallenges = challenges.filter((c) => !isChallengeComplete(c));
  const doneChallenges = challenges.filter((c) => isChallengeComplete(c));
  const challengeGroups = groupChallengeCardsByGoal(activeChallenges);
  const doneGroups = groupChallengeCardsByGoal(doneChallenges);

  // 챌린지가 새로 '완료'로 넘어가는 순간 화면 중앙에 축하 팝업.
  // 카드는 곧바로 완료 그룹으로 이동(리마운트)하므로 축하 연출은 카드와 분리해 여기서 띄운다.
  const prevCompleteIdsRef = useRef(null);
  const celebrateTimerRef = useRef(null);
  const [celebrateTitle, setCelebrateTitle] = useState(null);

  useEffect(() => {
    const completeNow = new Set(
      challenges.filter((c) => isChallengeComplete(c)).map((c) => c.id)
    );
    const prev = prevCompleteIdsRef.current;
    prevCompleteIdsRef.current = completeNow;
    // 첫 렌더: 이미 완료돼 있던 챌린지는 축하하지 않음
    if (prev === null) return;
    const newlyDone = challenges.find(
      (c) => completeNow.has(c.id) && !prev.has(c.id)
    );
    if (!newlyDone) return;
    const parsed = parseChallengeTitle(newlyDone.title);
    setCelebrateTitle(parsed.detailLabel || parsed.goalLabel || newlyDone.title);
    if (celebrateTimerRef.current) clearTimeout(celebrateTimerRef.current);
    celebrateTimerRef.current = setTimeout(() => setCelebrateTitle(null), 2800);
  }, [challenges]);

  useEffect(
    () => () => {
      if (celebrateTimerRef.current) clearTimeout(celebrateTimerRef.current);
    },
    []
  );

  const isCompleted = (c) => {
    if (!c.coverUrl) return false;
    const p = getChallengeProgress(c.items || [], c.goal);
    return p.hasNumeric && p.numericMax >= p.numericGoal && p.numericGoal > 0;
  };

  const allCompletedBooks = challenges.filter(isCompleted).map((c) => ({
    key: `me-${c.id}`,
    coverUrl: c.coverUrl,
    title: c.title,
  }));

  const submit = () => {
    const challengeTitle = getChallengeTitle(selectedGoal?.label, title);
    if (!challengeTitle) return;
    const parsedGoal = Number(goalNumber);
    const goalValue =
      Number.isFinite(parsedGoal) && parsedGoal > 0 ? Math.floor(parsedGoal) : null;
    onAddChallenge({
      title: challengeTitle,
      goal: goalValue,
    });
    setTitle("");
    setSelectedGoalId("");
    setGoalNumber("");
  };

  const confirmCustom = () => {
    const nextLabel = customGoalName.trim();
    if (!nextLabel) return;
    const next = addChallengeGoalOption(goalOptions, nextLabel);
    const added = next.find((option) => option.label === nextLabel);
    setGoalOptions(next);
    saveChallengeGoalOptions(next);
    setSelectedGoalId(added?.id || "");
    setCustomMode(false);
    setCustomGoalName("");
  };

  const deleteSelectedGoal = () => {
    if (!selectedGoalId) return;
    const next = removeChallengeGoalOption(goalOptions, selectedGoalId);
    setGoalOptions(next);
    saveChallengeGoalOptions(next);
    setSelectedGoalId("");
  };

  const cancelCustom = () => {
    setCustomMode(false);
    setCustomGoalName("");
  };

  const renderCard = (c) => (
    <ChallengeCard
      key={c.id}
      challenge={c}
      displayTitle={c.displayTitle}
      onDelete={() => onDeleteChallenge(c.id)}
      onAddItem={(name) => onAddItem(c.id, name)}
      onAddItemsBulk={(names) => onAddItemsBulk(c.id, names)}
      onToggleItem={(itemId) => onToggleItem(c.id, itemId)}
      onDeleteItem={(itemId) => onDeleteItem(c.id, itemId)}
      onSetCover={(url) => onSetCover && onSetCover(c.id, url)}
    />
  );

  const renderGroup = (group) =>
    group.hasGoal ? (
      <div key={group.id} className="challenge-goal-section">
        <div className="challenge-goal-heading">{group.title}</div>
        <div className="challenge-goal-cards">
          {group.challenges.map(renderCard)}
        </div>
      </div>
    ) : (
      group.challenges.map(renderCard)
    );

  return (
    <div className="challenge-panel">
      {celebrateTitle &&
        createPortal(
          <div className="challenge-celebrate-pop" role="status" aria-live="polite">
            <div className="challenge-celebrate-pop-card">
              <div className="challenge-celebrate-pop-emoji">🎉</div>
              <div className="challenge-celebrate-pop-title">목표 달성!</div>
              <div className="challenge-celebrate-pop-sub">
                ‘{celebrateTitle}’ 챌린지 완료
              </div>
            </div>
          </div>,
          document.body
        )}
      <div className="challenge-add">
        {customMode ? (
          <div className="challenge-goal-custom">
            <input
              className="challenge-goal-input"
              placeholder="목표명"
              value={customGoalName}
              onChange={(e) => setCustomGoalName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") confirmCustom();
                if (e.key === "Escape") cancelCustom();
              }}
              autoFocus
            />
            <button
              type="button"
              className="challenge-goal-ok"
              onClick={confirmCustom}
              aria-label="목표 저장"
            >
              ✓
            </button>
            <button
              type="button"
              className="challenge-goal-back"
              onClick={cancelCustom}
              aria-label="취소"
            >
              ×
            </button>
          </div>
        ) : (
          <select
            className={`challenge-goal-select${selectedGoalId ? "" : " placeholder"}`}
            value={selectedGoalId}
            onChange={(e) => {
              const v = e.target.value;
              if (v === "__new__") {
                setCustomMode(true);
              } else {
                setSelectedGoalId(v);
              }
            }}
            aria-label="목표"
          >
            <option value="">목표</option>
            {goalOptions.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
            <option value="__new__">+ 새 목표 추가</option>
          </select>
        )}
        {!customMode && selectedGoalId && (
          <button
            type="button"
            className="challenge-goal-back"
            onClick={deleteSelectedGoal}
            aria-label="목표 삭제"
          >
            ×
          </button>
        )}
        <input
          className="challenge-title-input"
          placeholder={selectedGoal ? "세부 제목을 적거나 바로 +" : "직접 입력 (예: 중국어 교재)"}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && submit()}
        />
        <input
          className="challenge-goalnum-input"
          type="number"
          inputMode="numeric"
          min="1"
          placeholder="수치"
          value={goalNumber}
          onChange={(e) => setGoalNumber(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && submit()}
          aria-label="목표 수치 (선택)"
        />
        <button
          className="challenge-add-btn"
          onClick={submit}
          aria-label="챌린지 추가"
        >
          +
        </button>
      </div>
      <p className="challenge-hint">
        목표를 안 고르면 누적형 · 수치 칸을 채우면 진행률 바가 생겨요
      </p>

      {allCompletedBooks.length > 0 && (
        <div className="challenge-bookshelf">
          <div className="challenge-bookshelf-title">📚 완독 서재 · {allCompletedBooks.length}권</div>
          <div className="challenge-bookshelf-row">
            {allCompletedBooks.map((book) => (
              <div key={book.key} className="bookshelf-book" title={book.title.replace(/[{}()]/g, "").trim()}>
                <img src={book.coverUrl} alt="" className="bookshelf-book-cover" loading="lazy" />
                <div className="bookshelf-book-title">{book.title.replace(/[{}()]/g, "").trim()}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {challenges.length === 0 ? (
        <div className="empty">아직 챌린지가 없어요.</div>
      ) : (
        <>
          <div className="challenge-list">
            {activeChallenges.length === 0 ? (
              <div className="empty">진행 중인 챌린지가 없어요.</div>
            ) : (
              challengeGroups.map(renderGroup)
            )}
          </div>

          {doneChallenges.length > 0 && (
            <div className="challenge-done-section">
              <button
                type="button"
                className="challenge-done-toggle"
                onClick={() => setDoneCollapsed((v) => !v)}
              >
                <span className="challenge-done-chevron">
                  {doneCollapsed ? "▾" : "▴"}
                </span>
                ✅ 완료 · {doneChallenges.length}
              </button>
              {!doneCollapsed && (
                <div className="challenge-list challenge-done-list">
                  {doneGroups.map(renderGroup)}
                </div>
              )}
            </div>
          )}
        </>
      )}

      {otherMembers && otherMembers.some((m) => (m.challenges || []).length > 0) && (
        <div className="challenge-others">
          <h3 className="challenge-others-title">다른 사람들</h3>
          <div className="challenge-others-list">
            {otherMembers
              .filter((m) => (m.challenges || []).length > 0)
              .map((m) => {
                const completedCovers = (m.challenges || []).filter((c) => {
                  if (!c.coverUrl) return false;
                  const p = getChallengeProgress(c.items || [], c.goal);
                  return (
                    p.hasNumeric &&
                    p.numericMax >= p.numericGoal &&
                    p.numericGoal > 0
                  );
                });
                return (
                  <div key={m.id} className="challenge-other-member">
                    <div className="challenge-other-member-head">
                      <span className="member-avatar small">
                        {m.avatar || m.nickname?.charAt(0)?.toUpperCase() || "?"}
                      </span>
                      <strong>{m.nickname}</strong>
                    </div>
                    {completedCovers.length > 0 && (
                      <div className="challenge-other-covers">
                        {completedCovers.map((c) => (
                          <img
                            key={c.id}
                            src={c.coverUrl}
                            alt=""
                            className="challenge-other-cover"
                            title={c.title}
                            loading="lazy"
                          />
                        ))}
                      </div>
                    )}
                    <div className="challenge-other-rows">
                      {groupChallengesByGoal(m.challenges || []).map((c) => {
                        const progress = getChallengeProgress(c.items || []);
                        return (
                          <div key={c.id} className="challenge-other-row">
                            <span className="challenge-other-title">
                              <RichChallengeText text={c.title} />
                            </span>
                            <span className="challenge-other-count">
                              {progress.hasChecklist
                                ? `${progress.done}/${progress.total}`
                                : `${progress.done}개`}
                            </span>
                            {progress.hasChecklist && (
                              <div className="challenge-other-bar">
                                <div
                                  className="challenge-other-bar-fill"
                                  style={{ width: `${progress.pct}%` }}
                                />
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
          </div>
        </div>
      )}
    </div>
  );
}

/* ─────────────── ChallengeCard ─────────────── */
function ChallengeCard({
  challenge,
  displayTitle,
  onDelete,
  onAddItem,
  onAddItemsBulk,
  onToggleItem,
  onDeleteItem,
  onSetCover,
}) {
  const [text, setText] = useState("");
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkText, setBulkText] = useState("");
  const [celebrating, setCelebrating] = useState(false);
  const collapseKey = `todoRoom:chCollapsed:${challenge.id}`;
  const [listCollapsed, setListCollapsed] = useState(true);
  const items = (challenge.items || []).map(normalizeChallengeItem);
  const progress = getChallengeProgress(items, challenge.goal);
  const hasChecklist = progress.hasChecklist;
  const hasNumeric = progress.hasNumeric;
  const showProgressBar = hasChecklist || hasNumeric;
  const checklistComplete =
    hasChecklist && progress.total > 0 && progress.done >= progress.total;
  const complete =
    checklistComplete ||
    (hasNumeric && progress.numericMax >= progress.numericGoal && progress.numericGoal > 0);
  const prevCompleteRef = useRef(complete);
  const prevCompleteForCollapseRef = useRef(complete);

  useEffect(() => {
    if (!prevCompleteRef.current && complete) {
      setCelebrating(true);
      const t = setTimeout(() => setCelebrating(false), 3200);
      prevCompleteRef.current = complete;
      return () => clearTimeout(t);
    }
    prevCompleteRef.current = complete;
  }, [complete]);

  // 수치형 챌린지 완주 시 책표지(또는 메모리얼 이미지) 슬롯 노출
  const showCoverSlot = hasNumeric && complete;
  const coverFileInputRef = useRef(null);

  const handleCoverFile = async (file) => {
    if (!onSetCover || !file) return;
    try {
      const dataUrl = await resizeImageFileToDataUrl(file);
      onSetCover(dataUrl);
    } catch (err) {
      console.error("표지 업로드 실패", err);
      alert("이미지 처리 실패 — 다른 파일로 다시 시도해주세요.");
    }
  };

  const handleCoverFileChange = (e) => {
    const file = e.target.files?.[0];
    if (file) void handleCoverFile(file);
    e.target.value = "";
  };

  const handleCoverDrop = (e) => {
    e.preventDefault();
    const file = e.dataTransfer?.files?.[0];
    if (file) void handleCoverFile(file);
  };

  const handleCoverPickFile = () => {
    coverFileInputRef.current?.click();
  };

  const handleCoverPickUrl = () => {
    if (!onSetCover) return;
    const current = challenge.coverUrl || "";
    const input = window.prompt(
      "표지 이미지 URL (빈 칸으로 제출하면 삭제)",
      current
    );
    if (input === null) return;
    onSetCover(input.trim());
  };

  const handleCoverRemove = () => {
    if (!onSetCover) return;
    onSetCover(null);
  };

  // 챌린지 완주 시 자동으로 접기
  useEffect(() => {
    if (!prevCompleteForCollapseRef.current && complete) {
      setListCollapsed(true);
    }
    prevCompleteForCollapseRef.current = complete;
  }, [complete]);

  const submit = () => {
    if (!text.trim()) return;
    onAddItem(text);
    setText("");
  };

  const parsedBulk = parseBulkChallengeInput(bulkText);

  const submitBulk = () => {
    if (parsedBulk.length === 0) return;
    onAddItemsBulk(parsedBulk);
    setBulkText("");
    setBulkOpen(false);
  };

  const sectionGroups = groupItemsBySection(items);
  const totalItemCount = sectionGroups.reduce((sum, g) => sum + g.items.length, 0);

  return (
    <div
      className={`challenge-card${complete ? " complete" : ""}${celebrating ? " celebrating" : ""
        }`}
    >
      {celebrating && (
        <div className="challenge-celebrate" aria-live="polite">
          🎉 목표 달성!
        </div>
      )}
      {showCoverSlot && (
        <div className="challenge-cover-wrap">
          {challenge.coverUrl ? (
            <div className="challenge-cover-frame">
              <button
                type="button"
                className="challenge-cover"
                onClick={handleCoverPickFile}
                onDragOver={(e) => e.preventDefault()}
                onDrop={handleCoverDrop}
                aria-label="표지 변경 (클릭 또는 드롭)"
              >
                <img src={challenge.coverUrl} alt="" />
              </button>
              <button
                type="button"
                className="challenge-cover-remove"
                onClick={handleCoverRemove}
                aria-label="표지 삭제"
              >
                ×
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="challenge-cover challenge-cover-empty"
              onClick={handleCoverPickFile}
              onDragOver={(e) => e.preventDefault()}
              onDrop={handleCoverDrop}
              aria-label="표지 추가 (클릭 또는 드롭)"
            >
              + 표지
              <span className="challenge-cover-hint">드롭/클릭</span>
            </button>
          )}
          <input
            ref={coverFileInputRef}
            type="file"
            accept="image/*"
            onChange={handleCoverFileChange}
            style={{ display: "none" }}
          />
          <button
            type="button"
            className="challenge-cover-url"
            onClick={handleCoverPickUrl}
          >
            URL로
          </button>
        </div>
      )}
      <div className="challenge-card-head">
        <span className="challenge-card-title">
          <RichChallengeText text={displayTitle || challenge.title} />
        </span>
        <span className="challenge-card-count">
          {hasNumeric
            ? `${progress.numericMax}/${progress.numericGoal}`
            : hasChecklist
              ? `${progress.done}/${progress.total}`
              : `${progress.done}개`}
        </span>
        <button
          type="button"
          className="challenge-card-del"
          onClick={onDelete}
          aria-label="챌린지 삭제"
        >
          ×
        </button>
      </div>

      {showProgressBar && (
        <div className="challenge-progress">
          <div
            className="challenge-progress-fill"
            style={{ width: `${progress.pct}%` }}
          />
        </div>
      )}

      <div className="challenge-item-input-row">
        <input
          className="challenge-item-input"
          type={hasNumeric ? "number" : "text"}
          inputMode={hasNumeric ? "numeric" : undefined}
          placeholder={hasNumeric ? "현재 수치 (예: 250)" : "완료한 항목 (예: 5장 문법)"}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && submit()}
        />
        <button
          type="button"
          className="challenge-add-btn"
          onClick={submit}
          aria-label="기록 추가"
        >
          +
        </button>
      </div>

      {!hasNumeric && (
        <button
          type="button"
          className="challenge-bulk-toggle"
          onClick={() => setBulkOpen((v) => !v)}
        >
          {bulkOpen ? "닫기" : "목차 일괄입력"}
        </button>
      )}

      {!hasNumeric && bulkOpen && (
        <div className="challenge-bulk">
          <textarea
            className="challenge-bulk-input"
            placeholder={"한 줄에 하나씩\n[필사] 처럼 적으면 소제목으로 묶임\n\n예)\n[필사]\n1\n2\n[듣기]\n1\n2"}
            value={bulkText}
            onChange={(e) => setBulkText(e.target.value)}
            rows={6}
          />
          <button
            type="button"
            className="challenge-bulk-submit"
            onClick={submitBulk}
          >
            {parsedBulk.length}개 등록
          </button>
        </div>
      )}

      {complete && totalItemCount > 0 && (
        <button
          type="button"
          className="challenge-list-toggle"
          onClick={() => setListCollapsed((v) => !v)}
          aria-label={listCollapsed ? "목차 펼치기" : "목차 접기"}
        >
          <span className="challenge-list-chevron">{listCollapsed ? "▾" : "▴"}</span>
          DONE
          <span className="challenge-list-dot">·</span>
          <span className="challenge-list-num">{totalItemCount}</span>
        </button>
      )}

      {totalItemCount > 0 && !(complete && listCollapsed) && (
        <ul className="challenge-item-list">
          {sectionGroups.map((group) => (
            <Fragment key={group.section || "_default"}>
              {group.section && (
                <li className="challenge-section-header">{group.section}</li>
              )}
              {group.items.map((it) => (
                <li
                  key={it.id}
                  className={`challenge-item-row ${it.kind}${it.done ? " done" : ""}`}
                >
                  {hasChecklist && (
                    <input
                      type="checkbox"
                      className="challenge-item-check"
                      checked={!!it.done}
                      onChange={() => onToggleItem(it.id)}
                      aria-label="목차 완료"
                    />
                  )}
                  <span className="challenge-item-name">
                    {hasNumeric && typeof it.value === "number" ? (
                      `${it.value}p`
                    ) : (
                      <RichChallengeText text={it.name} />
                    )}
                  </span>
                  {it.doneAt && (
                    <span className="challenge-item-date">
                      {new Date(it.doneAt).toLocaleDateString("ko-KR", {
                        month: "numeric",
                        day: "numeric",
                      })}
                    </span>
                  )}
                  <button
                    type="button"
                    className="challenge-item-del"
                    onClick={() => onDeleteItem(it.id)}
                    aria-label="기록 삭제"
                  >
                    ×
                  </button>
                </li>
              ))}
            </Fragment>
          ))}
        </ul>
      )}
    </div>
  );
}

const CERT_SOURCE_LABEL = {
  daily: "오늘",
  weekly: "주간 📌",
  monthly: "월간 📌",
  routine: "루틴",
};

/* ─────────────── TodoItem ─────────────── */
function TodoItem({ todo, onCycle, onDelete, countedToday, onToggleCounted, onToggleOneOff, fromRoutine = false, dueTag = "", dueTagState = "" }) {
  // 상태: 진행 전 → 진행중 → 완료
  const status = todo.done ? "done" : todo.started ? "doing" : "ready";
  const statusLabel = { ready: "진행 전", doing: "진행중", done: "완료" };

  return (
    <div className={`todo-item ${status}${countedToday ? " counted-today" : ""}${todo.oneOff ? " one-off" : ""}${fromRoutine ? " from-routine" : ""}`}>
      <button
        className={`todo-cycle-btn ${status}`}
        onClick={() => onCycle(todo.id)}
      />

      <div className="todo-text">{todo.text}</div>

      {dueTag && (
        <span className={`todo-due-tag ${dueTagState}`} title="이달 안 기한">
          {dueTag}
        </span>
      )}

      {fromRoutine && (
        <span className="todo-routine-tag" title="루틴 detail에서 올라온 항목">
          루틴
        </span>
      )}

      <span className={`todo-status-label ${status}`}>
        {statusLabel[status]}
      </span>

      {onToggleCounted && (
        <button
          type="button"
          className={`todo-count-btn${countedToday ? " active" : ""}`}
          onClick={() => onToggleCounted(todo.id)}
          aria-label={countedToday ? "오늘 카운트 해제" : "오늘 카운트로 표시"}
          title={countedToday ? "오늘 카운트 해제" : "오늘 뱃지 카운트에 포함"}
        >
          📌
        </button>
      )}

      {onToggleOneOff && (
        <button
          type="button"
          className={`todo-oneoff-btn${todo.oneOff ? " active" : ""}`}
          onClick={() => onToggleOneOff(todo.id)}
          aria-label={todo.oneOff ? "이월 켜기" : "오늘만 (이월 안 함)"}
          title={
            todo.oneOff
              ? "daily — 내일로 이월 안 됨 (클릭하면 이월)"
              : "오늘만 — 내일로 이월 안 함으로 표시"
          }
        >
          📅
        </button>
      )}

      <button className="todo-delete" onClick={() => onDelete(todo.id)}>
        ×
      </button>
    </div>
  );
}

/* ─────────────── MemberCard ─────────────── */
function MemberCard({ member, currentDayKey }) {
  const visibleWeeklyTodos = member.weeklyTodos || [];
  const visibleMonthlyTodos = member.monthlyTodos || [];
  const visibleTomorrowTodos = member.tomorrowTodos || [];
  // 본인 화면과 같은 규칙: off 루틴은 제외하고, detail이 투두로 올라간 루틴도
  // 루틴 카운트에서 빼고 투두 쪽(memberDailyTodos)에서 센다.
  const routineItems = (member.routineItems || []).filter(isRoutineCountable);
  const routineNoteTodos = getRoutineNoteTodos(member.routineItems);
  // 루틴 칸 표시/카운트용: off만 제외하고 detail 루틴도 포함(전체 루틴 진행률).
  // detail은 부모 1개 단위로 세고, 조각 전부 done이면 완료로 친다.
  const routineDisplayItems = (member.routineItems || []).filter((it) => !it.off);
  const memberDailyTodos = [
    ...(member.todos || []),
    ...routineNoteTodos,
  ];
  const dailyDone = memberDailyTodos.filter((t) => t.done).length;
  const weeklyCountedToday = visibleWeeklyTodos.filter(
    (t) => t.countedAt === currentDayKey
  );
  const weeklyCountedDoneToday = weeklyCountedToday.filter((t) => t.done).length;
  const monthlyCountedToday = visibleMonthlyTodos.filter(
    (t) => t.countedAt === currentDayKey
  );
  const monthlyCountedDoneToday = monthlyCountedToday.filter((t) => t.done).length;

  // Per-section counts for routine summary (detail 포함, off 제외)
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
  // "완료"는 순수 루틴뿐 아니라 detail(TODAY로 올라간) 루틴까지 모두 done이어야 한다.
  // 예전엔 순수 루틴만 봐서, detail 항목이 미완료여도 완료로 잘못 표시됐다.
  const routineAllDone =
    routineTotal + routineNoteTodos.length > 0 &&
    routineDoneSum === routineTotal &&
    routineNoteTodos.every((t) => t.done);

  const countedDoneToday = weeklyCountedDoneToday + monthlyCountedDoneToday;
  const countedTotalToday = weeklyCountedToday.length + monthlyCountedToday.length;
  const totalDone = dailyDone + routineDoneSum + countedDoneToday;
  const totalCount = memberDailyTodos.length + routineTotal + countedTotalToday;
  // 뱃지 = 오늘 daily + 루틴 + "오늘 카운트" 표시된 주간·월간만
  const badge = getBadge(
    dailyDone + routineDoneSum + countedDoneToday,
    memberDailyTodos.length + routineTotal + countedTotalToday
  );
  const [routineExpanded, setRoutineExpanded] = useState(false);
  const [tomorrowExpanded, setTomorrowExpanded] = useState(false);
  const closestEvent = pickClosestEvent(member.events || []);
  const showEventName = closestEvent && shouldShowMemberEventName(closestEvent.event);

  return (
    <div className={`member-card ${member.isMe ? "is-me" : ""}`}>
      <div className="member-head">
        <div className="member-name-row">
          <div className="member-avatar">
            {member.avatar || member.nickname?.charAt(0)?.toUpperCase() || "?"}
          </div>
          <div>
            <strong>
              {member.nickname}
              {member.isMe && <span className="me-tag">나</span>}
            </strong>
            {badge.emoji && (
              <span className="badge">
                {badge.emoji} {badge.label}
              </span>
            )}

          </div>
        </div>

        <div className="member-count">
          {totalDone}/{totalCount}
        </div>
      </div>

      {closestEvent && (
        <div className="member-event-line">
          {showEventName && (
            <span className="member-event-name">{closestEvent.event.name}</span>
          )}
          <span className="member-event-dday">{formatDDay(closestEvent.diff)}</span>
        </div>
      )}

      <div className="member-todo-title">TODAY</div>
      <MiniTodoList todos={memberDailyTodos} />

      <div className="member-todo-title">WEEKLY</div>
      <MiniTodoList todos={visibleWeeklyTodos} />

      <div className="member-todo-title">MONTHLY</div>
      <MiniTodoList todos={visibleMonthlyTodos} />

      {visibleTomorrowTodos.length > 0 && (
        <>
          <button
            type="button"
            className="member-tomorrow-toggle"
            onClick={() => setTomorrowExpanded((v) => !v)}
            aria-label={tomorrowExpanded ? "내일 투두 접기" : "내일 투두 펼치기"}
          >
            <span className="member-tomorrow-chevron">{tomorrowExpanded ? "▴" : "▾"}</span>
            TOMORROW
            <span className="member-tomorrow-dot">·</span>
            <span className="member-tomorrow-num">{visibleTomorrowTodos.length}</span>
          </button>
          {tomorrowExpanded && (
            <div className="member-tomorrow-list">
              <MiniTodoList todos={visibleTomorrowTodos} />
            </div>
          )}
        </>
      )}

      {routineDisplayItems.length > 0 && (
        <>
          <div className="member-todo-title member-routine-title">
            ROUTINE
            {routineAllDone && <span className="member-routine-complete"> · 🌿 완료</span>}
          </div>
          <button
            type="button"
            className={`member-routine-summary${routineExpanded ? " expanded" : ""}`}
            onClick={() => setRoutineExpanded((v) => !v)}
            aria-label={routineExpanded ? "루틴 접기" : "루틴 펼치기"}
          >
            <span className="member-routine-counts">
              {ROUTINE_SECTIONS.map((s) => {
                const c = routineCounts[s.id];
                if (c.total === 0) return null;
                return (
                  <span key={s.id} className="member-routine-chip">
                    {s.emoji} {c.done}/{c.total}
                  </span>
                );
              })}
            </span>
            <span className="member-routine-toggle">{routineExpanded ? "▴" : "▾"}</span>
          </button>
          {routineExpanded && (
            <div className="member-routine-list">
              {ROUTINE_SECTIONS.map((s) => {
                const sItems = routineDisplayItems.filter((i) => (i.section || "anytime") === s.id);
                if (!sItems.length) return null;
                return (
                  <div key={s.id} className="member-routine-group">
                    <div className="member-routine-group-label">
                      {s.emoji} {s.label}
                    </div>
                    {sItems.map((it) => {
                      const st = isRoutineItemDone(it) ? "done" : it.started ? "doing" : "ready";
                      return (
                        <div key={it.id} className={`mini-todo ${st}`}>
                          <span className={`todo-dot ${st}`} />
                          <span className={st === "done" ? "mini-text done" : "mini-text"}>
                            {it.text}
                            {it.note ? (
                              <span className="mini-note"> · {it.note}</span>
                            ) : null}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

    </div>
  );
}


/* ─────────────── MiniTodoList ─────────────── */
function MiniTodoList({ todos }) {
  if (!todos.length) {
    return <div className="mini-empty">투두 없음</div>;
  }
  return (
    <div className="member-mini-todos">
      {todos.map((todo) => (
        <div className="mini-todo" key={todo.id}>
          <span
            className={`todo-dot ${todo.done ? "done" : todo.started ? "doing" : "ready"
              }`}
          />
          <span className={todo.done ? "mini-text done" : "mini-text"}>
            {todo.text}
          </span>
          {todo.dueDay ? <span className="mini-due">{todo.dueDay}일</span> : null}
        </div>
      ))}
    </div>
  );
}

/* ─────────────── HistoryPanel ─────────────── */
/* ── 해빗: 해빗마다 한 달 칸 ── */
function habitMonthLabel(ym, currentDayKey) {
  const [y, m] = ym.split("-");
  return y === currentDayKey.slice(0, 4) ? `${Number(m)}월` : `${y}년 ${Number(m)}월`;
}

function HabitCells({ doneDays, ym, todayDay }) {
  const total = daysInMonth(ym);
  const filled = new Set((doneDays || []).map(Number));
  const cells = [];
  for (let d = 1; d <= total; d += 1) {
    let cls = "habit-cell";
    if (filled.has(d)) cls += " done";
    if (d === todayDay) cls += " today";
    else if (todayDay && d > todayDay) cls += " future";
    cells.push(
      <span key={d} className={cls}>
        {d}
      </span>
    );
  }
  return (
    <div className="habit-cells" aria-hidden="true">
      {cells}
    </div>
  );
}

function HabitRow({ habit, monthDone, ym, todayDay, editable, editing, onEditStart, onEditChange, onEditSave, onEditCancel, onDelete }) {
  const id = String(habit.id);
  const days = Array.isArray(monthDone[id]) ? monthDone[id] : [];
  const isEditing = editable && editing && String(editing.id) === id;
  return (
    <div className="habit-row">
      <div className="habit-head">
        {isEditing ? (
          <>
            <input
              className="habit-edit-input"
              value={editing.name}
              autoFocus
              aria-label="해빗 이름"
              onChange={(e) => onEditChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Enter") onEditSave();
                if (e.key === "Escape") onEditCancel();
              }}
            />
            <button type="button" className="btn-small" onClick={onEditSave}>
              저장
            </button>
          </>
        ) : (
          <span className="habit-name">{habit.name}</span>
        )}
        <span className="habit-count">
          {days.length}/{daysInMonth(ym)}
        </span>
        {editable && !isEditing && (
          <>
            <button type="button" className="habit-icon-btn" onClick={() => onEditStart(habit)} aria-label="이름 고치기">
              ✎
            </button>
            <button type="button" className="todo-delete" onClick={() => onDelete(habit)} aria-label="해빗 삭제">
              ×
            </button>
          </>
        )}
      </div>
      <HabitCells doneDays={days} ym={ym} todayDay={todayDay} />
    </div>
  );
}

function HabitPanel({
  habits,
  currentDayKey,
  routineItems,
  input,
  onInput,
  onAdd,
  editing,
  onEditStart,
  onEditChange,
  onEditSave,
  onEditCancel,
  onDelete,
}) {
  const ym = monthOf(currentDayKey);
  const list = habits?.habits || [];
  const monthDone = habits?.months?.[ym]?.done || {};
  const inputRef = useRef(null);
  const routineNames = [];
  routineItems.forEach((it) => {
    const text = String(it?.text ?? "").trim();
    if (text && !routineNames.some((n) => habitKey(n) === habitKey(text))) routineNames.push(text);
  });
  return (
    <div className="habit-page">
      <div className="todo-panel habit-panel">
        <h2>
          해빗 <span className="count-badge">{habitMonthLabel(ym, currentDayKey)}</span>
        </h2>
        <p className="reset-notice">
          그날 같은 이름의 루틴이나 오늘의 TO-DO를 완료하면 칸이 저절로 채워져요. [외국어] 일본어처럼 적으면 그
          루틴의 세부 항목을 따라가요.
        </p>
        <div className="habit-input-row">
          <select
            className="routine-section-select habit-routine-select"
            value=""
            aria-label="루틴에서 고르기"
            onChange={(e) => {
              if (!e.target.value) return;
              // 고른 루틴을 [루틴] 꼴로 넣어 두고, 바로 이어서 세부 항목을 적을 수 있게 한다.
              const next = `[${e.target.value}] `;
              onInput(next);
              requestAnimationFrame(() => {
                const el = inputRef.current;
                if (!el) return;
                el.focus();
                el.setSelectionRange(next.length, next.length);
              });
            }}
          >
            <option value="">루틴</option>
            {routineNames.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
          <input
            ref={inputRef}
            value={input}
            placeholder="해빗 이름 (루틴 항목)"
            onChange={(e) => onInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter") onAdd(input);
            }}
          />
          <button className="btn-add" onClick={() => onAdd(input)}>
            추가
          </button>
        </div>
        {!habits ? (
          <div className="member-loading">
            <div className="member-loading-card" />
          </div>
        ) : list.length === 0 ? (
          <div className="empty">아직 해빗이 없어요. 루틴 항목 이름을 적거나 골라서 추가해 보세요.</div>
        ) : (
          <div className="habit-list">
            {list.map((h) => (
              <HabitRow
                key={`${ym}-${h.id}`}
                habit={h}
                monthDone={monthDone}
                ym={ym}
                todayDay={dayOf(currentDayKey)}
                editable
                editing={editing}
                onEditStart={onEditStart}
                onEditChange={onEditChange}
                onEditSave={onEditSave}
                onEditCancel={onEditCancel}
                onDelete={onDelete}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// 기록 탭: 지난달 해빗 칸(달이 바뀌면 이쪽으로 넘어온다). 읽기만 한다.
function HabitHistory({ habits, currentDayKey, openMonth, onToggleMonth }) {
  const months = habits?.months || {};
  const past = pastHabitMonths(months, monthOf(currentDayKey));
  if (!past.length) return null;
  const open = past.includes(openMonth) ? openMonth : null;
  return (
    <div className="history-panel habit-history-panel">
      <h2>지난 해빗</h2>
      <div className="history-dates">
        {past.map((ym) => (
          <button
            key={ym}
            className={`history-date-btn ${open === ym ? "active" : ""}`}
            onClick={() => onToggleMonth(ym)}
          >
            {habitMonthLabel(ym, currentDayKey)}
          </button>
        ))}
      </div>
      {open && (
        <div className="habit-list habit-history-list">
          {(months[open].habits || []).map((h) => (
            <HabitRow key={`${open}-${h.id}`} habit={h} monthDone={months[open].done || {}} ym={open} todayDay={0} editable={false} />
          ))}
        </div>
      )}
    </div>
  );
}

function HistoryPanel({ dates, selectedDate, data, weeklyData, monthlyData, onSelect }) {
  const mergedMembers = (() => {
    const map = new Map();
    (data || []).forEach((m) => {
      const key = m.nickname || m.id;
      map.set(key, { ...m, todos: m.todos || [], weeklyTodos: [], monthlyTodos: [] });
    });
    (weeklyData || []).forEach((m) => {
      const key = m.nickname || m.id;
      if (map.has(key)) {
        map.get(key).weeklyTodos = m.todos || [];
      } else {
        map.set(key, { ...m, todos: [], weeklyTodos: m.todos || [], monthlyTodos: [] });
      }
    });
    (monthlyData || []).forEach((m) => {
      const key = m.nickname || m.id;
      if (map.has(key)) {
        map.get(key).monthlyTodos = m.todos || [];
      } else {
        map.set(key, { ...m, todos: [], weeklyTodos: [], monthlyTodos: m.todos || [] });
      }
    });
    return Array.from(map.values()).filter(
      (m) => m.todos.length > 0 || m.weeklyTodos.length > 0 || m.monthlyTodos.length > 0
    );
  })();

  return (
    <div className="history-panel">
      <h2>과거 기록</h2>

      {dates.length === 0 ? (
        <div className="empty">아직 과거 기록이 없어요.</div>
      ) : (
        <div className="history-months">
          {Object.entries(
            dates.reduce((acc, date) => {
              const month = date.slice(0, 7);
              if (!acc[month]) acc[month] = [];
              acc[month].push(date);
              return acc;
            }, {})
          ).map(([month, monthDates]) => (
            <div key={month} className="history-month-group">
              <div className="history-month-label">
                {parseInt(month.slice(5))}월
              </div>
              <div className="history-dates">
                {monthDates.map((date) => (
                  <button
                    key={date}
                    className={`history-date-btn ${selectedDate === date ? "active" : ""}`}
                    onClick={() => onSelect(date)}
                  >
                    {parseInt(date.slice(8))}일
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {selectedDate && (
        <div className="history-content">
          <h3>{selectedDate} 기록</h3>
          {mergedMembers.length === 0 ? (
            <div className="empty">해당 날짜에 기록이 없어요.</div>
          ) : (
            mergedMembers.map((member) => (
              <div key={member.id} className="history-member">
                <div className="history-member-name">
                  <div className="member-avatar small">
                    {member.avatar || member.nickname?.charAt(0)?.toUpperCase() || "?"}
                  </div>
                  <strong>{member.nickname}</strong>
                  <span className="history-count">
                    {member.todos.filter((t) => t.done).length}/
                    {member.todos.length} 완료
                  </span>
                </div>
                {member.todos.length > 0 && (
                  <div className="history-todos">
                    {member.todos.map((t) => (
                      <div
                        key={t.id}
                        className={`history-todo ${t.done ? "done" : ""}`}
                      >
                        <span className="history-check">{t.done ? "✓" : "○"}</span>
                        {t.text}
                      </div>
                    ))}
                  </div>
                )}
                {member.weeklyTodos.length > 0 && (
                  <>
                    <div className="history-section-label">주간</div>
                    <div className="history-todos">
                      {member.weeklyTodos.map((t) => (
                        <div
                          key={t.id}
                          className={`history-todo ${t.done ? "done" : ""}`}
                        >
                          <span className="history-check">{t.done ? "✓" : "○"}</span>
                          {t.text}
                        </div>
                      ))}
                    </div>
                  </>
                )}
                {member.monthlyTodos.length > 0 && (
                  <>
                    <div className="history-section-label">월간</div>
                    <div className="history-todos">
                      {member.monthlyTodos.map((t) => (
                        <div
                          key={t.id}
                          className={`history-todo ${t.done ? "done" : ""}`}
                        >
                          <span className="history-check">{t.done ? "✓" : "○"}</span>
                          {t.text}
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
