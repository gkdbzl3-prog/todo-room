// 내 문서(todos·items)를 저장할 때 쓰는 3-way 병합.
//
// 예전엔 저장이 조건 없는 setDoc이라, 웹 탭이 자거나 끊긴 사이 폰(피클)에서 적은 항목이
// 통째로 덮여 조용히 사라졌다. 이제 트랜잭션 안에서 세 벌을 비교해 합친다.
//
//   base   = 이 기기가 마지막으로 본 서버 목록(못 봤으면 null)
//   mine   = 지금 저장하려는 내 목록
//   theirs = 트랜잭션이 방금 읽은 서버의 현재 목록
//
// 규칙(항목 id 기준):
//   - 내가 건드린 항목      → 내 것이 이긴다(방금 체크/해제한 게 내 쪽이므로)
//   - 내가 안 건드린 항목   → 서버 쪽을 받는다(남이 바꾼 off·완료가 되살아난다)
//   - 서버에만 있고 base에도 없던 항목 → 남이 새로 적은 것: 남긴다
//   - 서버에만 있고 base에는 있던 항목 → 내가 지운 것: 뺀다
//   - 내게만 있고 base에 있던 항목(내가 안 건드림) → 남이 지운 것: 뺀다
//
// base를 모르면(새로고침 직후) 지우기를 분간할 수 없으므로 아무것도 지우지 않는다 —
// 양쪽을 합치고 겹치는 항목만 내 것으로 둔다.

import { pickFresherState } from "./itemState.js";

const toArray = (value) => (Array.isArray(value) ? value : []);

export const itemKey = (item) =>
  item && item.id != null ? `id:${String(item.id)}` : `j:${stable(item)}`;

// 키 순서가 달라도 같은 값이면 같다고 본다(서버가 돌려주는 맵 순서가 제각각이다).
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

const same = (a, b) => stable(a) === stable(b);

export function mergeThreeWay({ base, mine, theirs }) {
  const mineList = toArray(mine);
  const theirsList = toArray(theirs);
  const knownBase = Array.isArray(base);
  const baseMap = new Map(toArray(base).map((it) => [itemKey(it), it]));
  const theirsMap = new Map(theirsList.map((it) => [itemKey(it), it]));
  const mineKeys = new Set(mineList.map(itemKey));

  const out = [];

  mineList.forEach((item) => {
    const key = itemKey(item);
    const baseItem = baseMap.get(key);
    const theirItem = theirsMap.get(key);
    const iTouched = !baseItem || !same(item, baseItem);

    if (!theirsMap.has(key)) {
      // 서버에서 사라졌다. 내가 안 건드린 항목이면 남이 지운 것 — 따른다.
      if (knownBase && baseItem && !iTouched) return;
      out.push(item);
      return;
    }

    // 내가 건드린 항목이어도, 서버 쪽 상태가 더 나중에 눌린 것이면 그 상태를 따른다.
    // "내가 건드렸다"는 base와 다르다는 뜻일 뿐이라, 화면이 낡은 채로 저장되는 기기에선
    // 안 누른 항목까지 건드린 것으로 보인다(itemState.js 참고).
    out.push(iTouched ? pickFresherState(item, theirItem) : theirItem);
  });

  theirsList.forEach((item) => {
    const key = itemKey(item);
    if (mineKeys.has(key)) return;
    // base에 있던 항목이 내 목록에 없다 = 내가 지웠다.
    if (knownBase && baseMap.has(key)) return;
    out.push(item);
  });

  return out;
}

// 저장 payload의 목록 필드 이름. 없으면 null(병합할 게 없는 문서).
export function listFieldOfPayload(payload) {
  if (!payload) return null;
  if (Array.isArray(payload.todos)) return "todos";
  if (Array.isArray(payload.items)) return "items";
  if (Array.isArray(payload.events)) return "events";
  return null;
}

// 트랜잭션 안에서 쓸 최종 payload. 바뀐 게 없으면 원래 payload를 그대로 돌려준다.
export function mergeOwnPayload(payload, remoteData, base) {
  const field = listFieldOfPayload(payload);
  if (!field) return payload;
  const merged = mergeThreeWay({
    base,
    mine: payload[field],
    theirs: remoteData?.[field],
  });
  if (same(merged, payload[field])) return payload;
  return { ...payload, [field]: merged };
}
