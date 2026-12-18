import { getUpdatedAtMillis, isMemberRecentlyActive, normalizeNickname } from "./displayMembers.js";
import { resetTodosForNewDay } from "./dailyCarry.js";
import { mergeWeeklyForNewWeek } from "./weeklyKeep.js";

const identity = (record) => {
  const nickname = normalizeNickname(record.nickname);
  return nickname ? `nick:${nickname}` : `id:${record.id}`;
};

// 같은 기간에 여러 기기 문서가 있으면 최신 수정(빈 목록 포함)을 따른다.
function latestByMember(records) {
  const result = new Map();
  for (const record of records) {
    const key = identity(record);
    const previous = result.get(key);
    if (!previous || (getUpdatedAtMillis(record.updatedAt) || 0) >
      (getUpdatedAtMillis(previous.updatedAt) || 0)) result.set(key, record);
  }
  return result;
}

// 현재 문서는 그대로 두고, 현재 문서가 없는 사람만 최신 과거 문서에서 이월한다.
// 빈/완료 목록도 최신 상태다. 더 오래된 미완료를 찾으면 삭제한 일이 부활한다.
// 표시용 계산일 뿐 다른 사람의 Firestore 문서를 쓰거나 접속 시각을 갱신하지 않는다.
export function projectMemberCarry(currentRecords, history, kind, periodStart) {
  const result = latestByMember(currentRecords);
  const seen = new Set(result.keys());
  const periods = [...history].sort((a, b) => b.key.localeCompare(a.key));
  for (const period of periods) {
    for (const [key, record] of latestByMember(period.records)) {
      if (seen.has(key)) continue;
      seen.add(key);
      // 주간·월간은 같은 규칙(기간 시작 전에 끝낸 것만 버림), 데일리는 하루 리셋.
      const todos = kind === "weekly" || kind === "monthly"
        ? mergeWeeklyForNewWeek(record.todos, [], periodStart)
        : resetTodosForNewDay(record.todos);
      // 최근 접속한 날의 빈 목록도 활동 근거다. 버리면 오래된 주간·월간 투두만
      // 있는 멤버가 접속 다음 날 다시 장기미접속으로 오인된다.
      if (todos.length || isMemberRecentlyActive(record)) {
        result.set(key, { ...record, todos, fromHistory: true });
      }
    }
  }
  return [...result.values()];
}
