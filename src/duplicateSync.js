// 같은 닉네임의 다른 uid 문서(사본)에 내 목록을 맞출 때, 이 기기가 한 번도 본 적 없는 항목은
// 지우지 않는다. 예전엔 사본을 통째로 덮어써서, 다른 기기가 그 사본(자기 문서)에 막 적은
// 항목이 조용히 사라질 수 있었다.
//
//  - 사본에만 있고 이 기기가 본 적 없는 항목 → 다른 기기가 적은 것: 남긴다.
//  - 사본에만 있고 이 기기가 본 적 있는 항목 → 이 기기에서 지운 것: 뺀다.
// "본 적 있는" = 이 기기가 그 컬렉션에 내 목록으로 저장한 적이 있는 항목.

export const duplicateItemKey = (item) =>
  item && item.id != null ? `id:${String(item.id)}` : `j:${JSON.stringify(item)}`;

export function listFieldOf(payload) {
  if (payload && Array.isArray(payload.todos)) return "todos";
  if (payload && Array.isArray(payload.events)) return "events";
  return null;
}

// mine: 저장하려는 내 목록, theirs: 사본의 지금 목록, known: 이 기기가 저장한 적 있는 항목 키
export function mergeDuplicateList(mine, theirs, known) {
  const list = Array.isArray(mine) ? mine : [];
  const mineKeys = new Set(list.map(duplicateItemKey));
  const extra = (Array.isArray(theirs) ? theirs : []).filter((item) => {
    const key = duplicateItemKey(item);
    return !mineKeys.has(key) && !(known && known.has(key));
  });
  return extra.length ? [...list, ...extra] : list;
}

// 컬렉션 경로별로 "이 기기가 저장한 적 있는 항목 키"를 모은다.
export function createKnownItems() {
  const byPath = new Map();
  return {
    get(path) {
      return byPath.get(path) || new Set();
    },
    remember(path, items) {
      let set = byPath.get(path);
      if (!set) {
        set = new Set();
        byPath.set(path, set);
      }
      (Array.isArray(items) ? items : []).forEach((item) => set.add(duplicateItemKey(item)));
    },
  };
}
