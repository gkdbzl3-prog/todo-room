import assert from "node:assert/strict";
import {
  pickFresherState,
  reconcileItemStates,
  sameItemState,
  stampItemState,
  stateStampOf,
} from "./itemState.js";

// stateAt이 없는 옛 항목은 가장 오래된 것으로 친다.
assert.equal(stateStampOf({}), 0);
assert.equal(stateStampOf({ stateAt: 7 }), 7);
assert.equal(stateStampOf(null), 0);
assert.equal(stateStampOf({ stateAt: "7" }), 0);

// 상태 비교는 started·done만 본다(글·📌·📅 같은 다른 필드는 상태가 아니다).
assert.equal(sameItemState({ done: true }, { done: true, text: "다름" }), true);
assert.equal(sameItemState({ started: true }, { done: true }), false);
assert.equal(sameItemState({}, { started: true }), false);
// undefined와 false는 같은 상태다(Firestore에서 빠져 돌아오는 필드가 있다).
assert.equal(sameItemState({ done: false, started: false }, {}), true);

assert.equal(stampItemState({ id: 1 }, 123).stateAt, 123);

// 상태가 같으면 쓰는 쪽을 그대로 둔다 — 그 사이 고친 글이 되돌아가면 안 된다.
assert.deepEqual(
  pickFresherState({ id: 1, text: "고친 글", done: true, stateAt: 1 }, { id: 1, text: "옛 글", done: true, stateAt: 99 }),
  { id: 1, text: "고친 글", done: true, stateAt: 1 }
);

// 상태가 엇갈리면 나중에 누른 쪽의 상태만 가져온다. 나머지 필드는 내 것을 지킨다.
assert.deepEqual(
  pickFresherState(
    { id: 1, text: "A", done: false, started: false, countedAt: "2026-12-19" },
    { id: 1, text: "A", done: true, started: true, completedAt: 500, stateAt: 900 }
  ),
  {
    id: 1,
    text: "A",
    done: true,
    started: true,
    completedAt: 500,
    stateAt: 900,
    countedAt: "2026-12-19",
  }
);

// 내 쪽이 더 나중이면 내 것이 이긴다. 같아도 내 것이 이긴다(기존 규칙).
assert.equal(
  pickFresherState({ id: 1, done: true, stateAt: 900 }, { id: 1, done: false, stateAt: 900 }).done,
  true
);
assert.equal(
  pickFresherState({ id: 1, done: true, stateAt: 901 }, { id: 1, done: false, stateAt: 900 }).done,
  true
);

// 상대가 없으면 그대로 둔다.
assert.deepEqual(pickFresherState({ id: 1 }, undefined), { id: 1 });

// 루틴 항목은 noteState(조각별 상태)도 같이 따라와야 루틴 칸과 오늘 목록이 안 어긋난다.
assert.deepEqual(
  pickFresherState(
    { id: 1, note: "a, b", noteState: { a: "doing" }, started: true, done: false },
    { id: 1, note: "a, b", noteState: { a: "done", b: "done" }, started: true, done: true, stateAt: 900 }
  ),
  {
    id: 1,
    note: "a, b",
    noteState: { a: "done", b: "done" },
    started: true,
    done: true,
    completedAt: null,
    stateAt: 900,
  }
);

// noteState가 없는 평범한 투두에는 그 필드를 만들지 않는다(쓸데없는 필드를 안 늘린다).
assert.equal(
  "noteState" in pickFresherState({ id: 1, done: false }, { id: 1, done: true, stateAt: 5 }),
  false
);

// 같은 닉네임 문서 두 벌을 한 벌로 접을 때: 담을 항목은 그대로 두고 상태만 최신으로.
{
  const chosen = [
    { id: 1, text: "A", done: false, started: false },
    { id: 2, text: "B", done: false, started: false },
  ];
  const other = [{ id: 1, text: "A", done: true, started: true, stateAt: 900 }];
  const out = reconcileItemStates(chosen, other);
  assert.deepEqual(out.map((t) => t.id), [1, 2], "항목 구성은 안 바뀐다");
  assert.equal(out[0].done, true, "더 나중에 누른 쪽 상태를 받는다");
  assert.equal(out[1].done, false, "상대에 없는 항목은 그대로");
}

// 바꿀 게 없으면 같은 배열을 그대로 돌려준다(쓸데없는 재렌더를 안 만든다).
{
  const chosen = [{ id: 1, done: true, stateAt: 900 }];
  assert.equal(reconcileItemStates(chosen, [{ id: 1, done: false, stateAt: 100 }]), chosen);
  assert.equal(reconcileItemStates(chosen, []), chosen);
  assert.equal(reconcileItemStates(chosen, null), chosen);
  assert.deepEqual(reconcileItemStates(null, [{ id: 1 }]), []);
}

console.log("itemState 테스트 통과");
