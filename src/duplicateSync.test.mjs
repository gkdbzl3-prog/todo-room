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

assert.equal(listFieldOf({ todos: [] }), "todos");
assert.equal(listFieldOf({ events: [] }), "events");
assert.equal(listFieldOf({ setAt: "" }), null);

console.log("duplicateSync tests passed");
