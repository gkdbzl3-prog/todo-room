// 월간 TO-DO의 달 넘김 규칙 — 주간과 똑같다: 완수한 것만 버리고 나머지는 이어받는다.
//
// mergeWeeklyForNewWeek/sameWeeklyTodos는 기간 시작 시각을 인자로 받아 "그 전에
// 끝낸 항목만 버린다"만 하므로 주/월을 가리지 않는다. 같은 규칙을 두 벌로 적지
// 않으려고 그대로 쓰고, 부르는 쪽에서 읽히도록 이름만 월간으로 둔다.
// (규칙이 주간과 갈라져야 할 날이 오면 여기서 떼어내면 된다.)
import { mergeWeeklyForNewWeek, sameWeeklyTodos } from "./weeklyKeep.js";

export const mergeMonthlyForNewMonth = mergeWeeklyForNewWeek;
export const sameMonthlyTodos = sameWeeklyTodos;
