// 투두 한 항목의 "3단계 상태"(진행 전 → 진행중 → 완료)가 양쪽에서 엇갈릴 때 어느 쪽을
// 따를지 가르는 규칙. 목록 병합 두 곳(내 문서의 3-way 병합, 같은 닉네임 사본 맞추기)이
// 함께 쓴다.
//
// 왜 필요한가 (2026-12-19, PC에서 체크가 자꾸 풀리던 사고):
//   PC에서 완료를 누르면 내 문서에 done이 쓰이고, 그 쓰기가 돌아오는 순간 로컬
//   보호막(pendingDailyTodosRef)이 풀린다. 그 뒤 백그라운드에 떠 있던 폰 미니앱이
//   자기 목록을 저장하면, 두 병합 모두 같은 id를 "쓰는 쪽이 이긴다"로 풀어서 폰의
//   낡은 미완료가 방금 누른 완료를 그대로 덮었다. 화면은 진행중을 건너뛰고 빈
//   동그라미로 돌아갔다 — 되돌아간 게 아니라 낡은 상태가 덮인 것이다.
//
// 규칙: 충돌은 "누가 나중에 썼나"가 아니라 "누가 나중에 눌렀나"로 가른다. 그래서 상태를
// 바꾸는 핸들러가 stateAt(누른 시각, ms)을 찍고, 병합은 그 값을 비교한다.
//   - 상태가 같으면      → 쓰는 쪽을 그대로 둔다(글·📌·📅 같은 다른 필드 편집을 지킨다).
//   - 상태가 엇갈리면    → stateAt이 큰 쪽의 상태만 가져온다. 나머지 필드는 건드리지 않는다.
//   - stateAt이 없으면 0 → 찍기 전에 저장된 옛 항목은 가장 오래된 것으로 친다. 덕분에
//                          아직 업데이트 안 된 기기가 쓴 목록이 새 기기의 체크를 못 이긴다.
//   - 같은 값이면        → 쓰는 쪽이 이긴다(기존 규칙 그대로).

export function stateStampOf(item) {
  return typeof item?.stateAt === "number" ? item.stateAt : 0;
}

export function sameItemState(a, b) {
  return !!a?.done === !!b?.done && !!a?.started === !!b?.started;
}

// 상태를 바꾸는 핸들러가 쓴다. 누른 시각을 찍어야 병합이 최신을 가릴 수 있다.
export function stampItemState(item, now = Date.now()) {
  return { ...item, stateAt: now };
}

// 고른 목록의 항목 상태만 다른 목록 쪽 최신으로 맞춘다. 어느 항목을 담을지(멤버십)는
// 건드리지 않는다 — 같은 닉네임 문서 두 벌을 한 벌로 접을 때 쓴다. 통째로 한 쪽을 고르면
// 낡은 쪽이 최신 체크를 덮으므로, 고르는 건 그대로 두고 상태만 고친다.
export function reconcileItemStates(list, other, keyOf = (item) => item?.id) {
  if (!Array.isArray(list) || !Array.isArray(other) || !other.length) {
    return Array.isArray(list) ? list : [];
  }
  const otherByKey = new Map(other.map((item) => [keyOf(item), item]));
  let changed = false;
  const out = list.map((item) => {
    const picked = pickFresherState(item, otherByKey.get(keyOf(item)));
    if (picked !== item) changed = true;
    return picked;
  });
  return changed ? out : list;
}

// mine = 지금 저장하려는 쪽의 항목, theirs = 그 문서에 이미 있는 같은 id의 항목.
export function pickFresherState(mine, theirs) {
  if (!theirs || !mine) return mine;
  if (sameItemState(mine, theirs)) return mine;
  if (stateStampOf(theirs) <= stateStampOf(mine)) return mine;
  return {
    ...mine,
    started: !!theirs.started,
    done: !!theirs.done,
    completedAt: theirs.completedAt ?? null,
    stateAt: stateStampOf(theirs),
    // 루틴 항목은 noteState(조각별 상태)가 started/done의 근거다. 상태만 가져오고
    // noteState를 두고 오면 루틴 칸과 오늘 목록이 서로 다른 상태를 보여준다.
    ...(theirs.noteState || mine.noteState
      ? { noteState: theirs.noteState || {} }
      : {}),
  };
}
