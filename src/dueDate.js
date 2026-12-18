// 월간 TO-DO의 날짜 문법 — "[25] 카드값 정리"로 적으면 이달 25일까지 할 일이 된다.
//
// 대괄호 안이 숫자 하나뿐일 때만 날짜로 본다. 그 외("[집안일] 설거지")는 글자
// 그대로 둔다 — 오늘의 TO-DO의 루틴 조각 문법과 생김새가 같아서, "숫자일 때만"이
// 둘이 서로를 안 건드리는 유일한 선이다.
//
// 날짜는 "이달 며칠"만 담는다(1~31). 연·월을 같이 적지 않는 이유는 월간 투두가
// 달이 바뀌면 이어받기 때문이다 — [25]를 적은 항목이 다음 달로 넘어가면 그 달의
// 25일이 된다. 월세·카드값처럼 매달 같은 날 오는 일에 맞는 동작이다.

const DUE_RE = /^\s*\[\s*(\d{1,2})\s*\]\s*([\s\S]*)$/;

// "[25] 카드값" -> { text: "카드값", dueDay: 25 }, 아니면 { text: 원문, dueDay: null }
export function parseDueDay(raw) {
  const input = typeof raw === "string" ? raw : "";
  const match = DUE_RE.exec(input);
  if (!match) return { text: input.trim(), dueDay: null };
  const day = Number(match[1]);
  const rest = match[2].trim();
  // 1~31을 벗어나거나 뒤에 할 일이 안 적혔으면 날짜로 안 본다.
  if (!Number.isInteger(day) || day < 1 || day > 31 || !rest) {
    return { text: input.trim(), dueDay: null };
  }
  return { text: rest, dueDay: day };
}

// 2월에 적은 [31]은 2월 말일로 본다. 없는 날짜로 영영 안 오는 기한을 만들지 않는다.
export function dueDayInMonth(dueDay, date) {
  if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31) return null;
  const lastDay = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
  return Math.min(dueDay, lastDay);
}

// 오늘부터 기한까지 며칠. 0이면 오늘이 기한, 음수면 지났다.
export function dueDayDiff(dueDay, date) {
  const day = dueDayInMonth(dueDay, date);
  if (day === null) return null;
  return day - date.getDate();
}

// 꼬리표 글: 평소엔 "25일"만, 일주일 안으로 들어오거나 지나면 D-day를 붙인다.
// 항상 붙이면 줄이 길어지고, 안 붙이면 급한 걸 모른다.
export function dueTagText(dueDay, date) {
  const day = dueDayInMonth(dueDay, date);
  if (day === null) return "";
  const diff = dueDayDiff(dueDay, date);
  if (diff === 0) return `${day}일 D-DAY`;
  if (diff < 0) return `${day}일 D+${-diff}`;
  if (diff <= 7) return `${day}일 D-${diff}`;
  return `${day}일`;
}

// 꼬리표 색 상태 — 지남/오늘/임박(일주일 이내, 글에 D-day가 붙는 구간)/그 외
export function dueState(dueDay, date) {
  const diff = dueDayDiff(dueDay, date);
  if (diff === null) return "";
  if (diff < 0) return "over";
  if (diff === 0) return "today";
  if (diff <= 7) return "soon";
  return "later";
}
