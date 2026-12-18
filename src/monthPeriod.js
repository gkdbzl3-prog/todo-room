// 월간 TO-DO의 기간 계산.
//
// 하루 경계가 새벽 2시라(getEffectiveDate) 월 경계도 1일 새벽 2시다. 월 키는
// "YYYY-MM"으로, 날짜 키("YYYY-MM-DD")의 앞 7글자와 같은 모양이라 날짜에서
// 월을 뽑을 때 파싱이 필요 없다.
//
// 날짜를 인자로 받는 순수 함수로 둔 이유: App.jsx의 getEffectiveDate를 쓰는
// 래퍼는 테스트하기 번거롭고, 월말·연말 경계는 꼭 테스트해야 하는 자리다.

const MONTH_KEY_RE = /^(\d{4})-(\d{2})$/;

function parseMonthKey(monthKeyValue) {
  const match = MONTH_KEY_RE.exec(String(monthKeyValue ?? ""));
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) return null;
  return { year, month };
}

function formatMonthKey(year, month) {
  return `${year}-${String(month).padStart(2, "0")}`;
}

export function monthKeyFromDate(date) {
  return formatMonthKey(date.getFullYear(), date.getMonth() + 1);
}

// "2026-12-18" → "2026-12". 모양이 아니면 빈 문자열 — 호출 측이 걸러낸다.
export function monthKeyForDateKey(dateKey) {
  const text = String(dateKey ?? "");
  return /^\d{4}-\d{2}(-\d{2})?$/.test(text) ? text.slice(0, 7) : "";
}

export function previousMonthKeyFrom(monthKeyValue) {
  const parsed = parseMonthKey(monthKeyValue);
  if (!parsed) return "";
  const { year, month } = parsed;
  return month === 1 ? formatMonthKey(year - 1, 12) : formatMonthKey(year, month - 1);
}

export function nextMonthNumberFrom(monthKeyValue) {
  const parsed = parseMonthKey(monthKeyValue);
  if (!parsed) return null;
  return parsed.month === 12 ? 1 : parsed.month + 1;
}

// 이 달이 시작되는 시각 = 1일 새벽 2시. 월간 TO-DO에서 "이번 달에 끝낸 것"과
// "지난달에 끝낸 것"을 가르는 기준이다(주간의 weekStartMsFrom과 같은 역할).
export function monthStartMsFrom(monthKeyValue) {
  if (!parseMonthKey(monthKeyValue)) return null;
  const at = new Date(`${monthKeyValue}-01T02:00:00`).getTime();
  return Number.isFinite(at) ? at : null;
}

// 이번 달이 며칠 남았는지. 마지막 날이면 0 = 오늘이 마지막 날.
// (주간의 daysLeftInWeek와 같은 규칙 — 오늘은 세지 않는다.)
export function daysLeftInMonth(date) {
  const lastDay = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
  return lastDay - date.getDate();
}

// 월간 TO-DO 머리에 늘 띄우는 남은 기간 안내.
// 마지막 날엔 "0일 남았습니다" 대신 그 날을 그대로 말한다.
export function monthCountdownText(date) {
  const left = daysLeftInMonth(date);
  const thisMonth = date.getMonth() + 1;
  if (left === 0) return `오늘이 ${thisMonth}월 마지막 날입니다`;
  const nextMonth = thisMonth === 12 ? 1 : thisMonth + 1;
  return `${nextMonth}월까지 ${left}일 남았습니다`;
}

// 기록이 있는 모든 달 + 월 인덱스가 없던 옛 문서를 위한 최근 3개월.
// 3개월을 넘겼다는 이유로 기록이 있는 미완료 목록을 버리지 않는다
// (historicalWeekKeys와 같은 생각, 기간만 월 단위).
export function historicalMonthKeys(dates, currentMonth) {
  const keys = new Set(
    (Array.isArray(dates) ? dates : [])
      .map((date) => monthKeyForDateKey(date))
      .filter(Boolean)
  );
  let previous = currentMonth;
  for (let i = 0; i < 3; i += 1) {
    previous = previousMonthKeyFrom(previous);
    if (!previous) break;
    keys.add(previous);
  }
  // 이번 달과 그 뒤는 뺀다 — 이어받기는 "지난 달"에서만 출발한다.
  return [...keys].filter((key) => key < currentMonth).sort().reverse();
}
