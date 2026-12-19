import assert from "node:assert/strict";
import { mergeThreeWay, mergeOwnPayload, listFieldOfPayload } from "./listMerge.js";

// 1. 실제 사고: 웹 탭이 자는 사이 피클이 투두를 추가했다.
//    웹이 낡은 목록으로 저장해도 '편지 드리기'가 사라지면 안 된다.
{
  const base = [{ id: 1, text: "A", done: false }];
  const mine = [{ id: 1, text: "A", done: true }]; // 웹에서 A를 체크
  const theirs = [
    { id: 1, text: "A", done: false },
    { id: 2, text: "편지 드리기", done: false }, // 피클이 그 사이 추가
  ];
  const merged = mergeThreeWay({ base, mine, theirs });
  assert.deepEqual(merged, [
    { id: 1, text: "A", done: true }, // 내 체크가 이긴다
    { id: 2, text: "편지 드리기", done: false }, // 남이 적은 건 남는다
  ]);
}

// 2. 오늘 겪은 '독서 on'이 되돌아가는 사고.
//    피클이 off를 풀었고 웹은 아직 off:true인 줄 안다. 내가 안 건드린 항목이니 서버가 이긴다.
{
  const base = [{ id: 9, text: "독서", off: true }];
  const mine = [{ id: 9, text: "독서", off: true }];
  const theirs = [{ id: 9, text: "독서", off: false }];
  assert.deepEqual(mergeThreeWay({ base, mine, theirs }), [
    { id: 9, text: "독서", off: false },
  ]);
}

// 3. 내가 방금 끈 항목은 서버 값으로 되돌아가지 않는다(2번의 반대 방향).
{
  const base = [{ id: 9, text: "독서", off: false }];
  const mine = [{ id: 9, text: "독서", off: true }];
  const theirs = [{ id: 9, text: "독서", off: false }];
  assert.deepEqual(mergeThreeWay({ base, mine, theirs }), [
    { id: 9, text: "독서", off: true },
  ]);
}

// 4. 내가 지운 항목은 서버에 남아 있어도 되살아나지 않는다.
{
  const base = [{ id: 1 }, { id: 2 }];
  assert.deepEqual(mergeThreeWay({ base, mine: [{ id: 1 }], theirs: [{ id: 1 }, { id: 2 }] }), [
    { id: 1 },
  ]);
}

// 5. 남이 지운 항목은 내가 안 건드렸으면 따라서 빠진다.
{
  const base = [{ id: 1 }, { id: 2 }];
  assert.deepEqual(mergeThreeWay({ base, mine: [{ id: 1 }, { id: 2 }], theirs: [{ id: 1 }] }), [
    { id: 1 },
  ]);
}

// 6. 남이 지웠어도 내가 그 사이 고쳤으면 내 것을 남긴다(작업을 잃지 않는 쪽으로).
{
  const base = [{ id: 1 }, { id: 2, done: false }];
  const merged = mergeThreeWay({
    base,
    mine: [{ id: 1 }, { id: 2, done: true }],
    theirs: [{ id: 1 }],
  });
  assert.deepEqual(merged, [{ id: 1 }, { id: 2, done: true }]);
}

// 7. base를 모르면(새로고침 직후) 아무것도 지우지 않고 합친다.
{
  const merged = mergeThreeWay({ base: null, mine: [{ id: 1, done: true }], theirs: [{ id: 1, done: false }, { id: 5 }] });
  assert.deepEqual(merged, [{ id: 1, done: true }, { id: 5 }]);
}

// 8. 키 순서만 다른 항목은 "내가 건드렸다"로 치지 않는다(서버 맵 순서가 제각각이다).
{
  const base = [{ id: 1, done: false, text: "A" }];
  const mine = [{ text: "A", id: 1, done: false }];
  const theirs = [{ id: 1, done: true, text: "A" }];
  assert.deepEqual(mergeThreeWay({ base, mine, theirs }), [{ id: 1, done: true, text: "A" }]);
}

// 9. 빈 목록으로 남의 목록을 지우지 않는다(이월 전 빈 상태로 저장되는 순간).
{
  assert.deepEqual(mergeThreeWay({ base: null, mine: [], theirs: [{ id: 7 }] }), [{ id: 7 }]);
}

// 10. payload 병합: 목록 필드를 찾아 갈아 끼우고, 나머지 필드는 그대로 둔다.
{
  const payload = { nickname: "날", todos: [{ id: 1 }], updatedAt: "T" };
  const merged = mergeOwnPayload(payload, { todos: [{ id: 1 }, { id: 2 }] }, [{ id: 1 }, { id: 2 }]);
  assert.deepEqual(merged.todos, [{ id: 1 }]); // base에 있던 2가 내 목록에 없다 = 내가 지운 것
  assert.equal(merged.nickname, "날");
  assert.equal(merged.updatedAt, "T");
}

// 11. 바뀐 게 없으면 payload 객체를 그대로 돌려준다(쓸데없는 쓰기를 안 만든다).
{
  const payload = { todos: [{ id: 1 }] };
  assert.equal(mergeOwnPayload(payload, { todos: [{ id: 1 }] }, [{ id: 1 }]), payload);
}

// 12. 루틴 문서는 items, 이벤트 문서는 events를 본다.
{
  assert.equal(listFieldOfPayload({ todos: [] }), "todos");
  assert.equal(listFieldOfPayload({ items: [] }), "items");
  assert.equal(listFieldOfPayload({ events: [] }), "events");
  assert.equal(listFieldOfPayload({ nickname: "날" }), null);
  // 목록이 없는 payload는 병합 없이 그대로.
  const p = { nickname: "날", doneDate: "2026-12-15" };
  assert.equal(mergeOwnPayload(p, { items: [{ id: 1 }] }, null), p);
}

// 13. 백그라운드의 다른 기기가 낡은 목록으로 자기 문서를 저장할 때, 그 사이 이 항목을
//     완료해 둔 서버 상태를 미완료로 되돌리지 않는다. 그 기기 입장에선 base와 달라
//     "내가 건드렸다"로 보이지만, 실제로 나중에 누른 쪽은 서버다.
{
  const base = [{ id: 1, text: "A", done: true, started: true, stateAt: 500 }];
  const mine = [{ id: 1, text: "A", done: false, started: false }];
  const theirs = [{ id: 1, text: "A", done: true, started: true, stateAt: 500 }];
  assert.deepEqual(mergeThreeWay({ base, mine, theirs }), [
    { id: 1, text: "A", done: true, started: true, completedAt: null, stateAt: 500 },
  ]);
}

// 14. 내가 더 나중에 눌렀으면 내 것이 이긴다(13의 반대 방향).
{
  const base = [{ id: 1, text: "A", done: false, started: false, stateAt: 100 }];
  const mine = [{ id: 1, text: "A", done: true, started: true, stateAt: 900 }];
  const theirs = [{ id: 1, text: "A", done: false, started: true, stateAt: 500 }];
  assert.deepEqual(mergeThreeWay({ base, mine, theirs }), [
    { id: 1, text: "A", done: true, started: true, stateAt: 900 },
  ]);
}

console.log("listMerge 테스트 14개 통과");
