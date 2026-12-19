import assert from "node:assert/strict";
import { createKnownItems, listFieldOf, mergeDuplicateList } from "./duplicateSync.js";

// 다른 기기가 사본에 적은 항목(9)은 남기고, 내가 지운 항목(1)은 뺀다.
{
  const known = createKnownItems();
  known.remember("daily/x/users", [{ id: 1, text: "a" }, { id: 2, text: "b" }]);
  const merged = mergeDuplicateList(
    [{ id: 2, text: "b" }, { id: 3, text: "c" }],
    [{ id: 1, text: "a" }, { id: 2, text: "b" }, { id: 9, text: "other device" }],
    known.get("daily/x/users"),
  );
  assert.deepEqual(merged.map((t) => t.id), [2, 3, 9]);
}

// 내 쪽에 있는 항목은 내 내용이 이긴다(사본 내용으로 바꾸지 않는다).
{
  const merged = mergeDuplicateList([{ id: 2, done: true }], [{ id: 2, done: false }], new Set());
  assert.deepEqual(merged, [{ id: 2, done: true }]);
}

// 아무것도 본 적 없으면(새로고침 직후) 사본의 모든 낯선 항목을 남긴다. 경로마다 따로 센다.
{
  const known = createKnownItems();
  known.remember("events", [{ id: 5 }]);
  assert.deepEqual(mergeDuplicateList([], [{ id: 5 }], known.get("daily/y/users")), [{ id: 5 }]);
  assert.deepEqual(mergeDuplicateList([], [{ id: 5 }], known.get("events")), []);
}

// 백그라운드에 떠 있던 다른 기기(폰 미니앱)가 자기 낡은 목록을 저장해도, 이 문서에서
// 이미 완료된 항목을 미완료로 되돌리지 않는다. 2026-12-19에 실제로 PC에서 체크가
// 풀리던 경로 — 같은 id면 "쓴 기기"가 무조건 이기던 게 원인이었다.
{
  const merged = mergeDuplicateList(
    [{ id: 2, text: "a", done: false, started: false }],          // 폰이 쓰는 낡은 목록
    [{ id: 2, text: "a", done: true, started: true, stateAt: 500 }], // 이 문서: PC가 방금 완료
    new Set(["id:2"]),
  );
  assert.deepEqual(merged, [
    { id: 2, text: "a", done: true, started: true, completedAt: null, stateAt: 500 },
  ]);
}

// 반대로 그 기기가 더 나중에 눌렀으면 그 기기의 되돌리기가 이긴다.
{
  const merged = mergeDuplicateList(
    [{ id: 2, text: "a", done: false, started: false, stateAt: 900 }],
    [{ id: 2, text: "a", done: true, started: true, stateAt: 500 }],
    new Set(["id:2"]),
  );
  assert.deepEqual(merged, [{ id: 2, text: "a", done: false, started: false, stateAt: 900 }]);
}

// 상태가 같으면 다른 필드는 쓰는 쪽을 따른다(기존 규칙 유지).
{
  const merged = mergeDuplicateList(
    [{ id: 2, text: "고친 글", done: true, stateAt: 100 }],
    [{ id: 2, text: "옛 글", done: true, stateAt: 900 }],
    new Set(["id:2"]),
  );
  assert.deepEqual(merged, [{ id: 2, text: "고친 글", done: true, stateAt: 100 }]);
}

assert.equal(listFieldOf({ todos: [] }), "todos");
assert.equal(listFieldOf({ events: [] }), "events");
assert.equal(listFieldOf({ setAt: "" }), null);

console.log("duplicateSync tests passed");
