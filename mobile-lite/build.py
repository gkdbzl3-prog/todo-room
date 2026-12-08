#!/usr/bin/env python3
"""mobile-lite/index.html 생성기.

원본 React 앱(../src)의 순수 로직 모듈과 App.jsx의 순수 함수, App.css를 그대로
가져와 client/*.js와 함께 index.html 한 파일로 묶는다. 원본 규칙이 바뀌면 이
스크립트만 다시 돌리면 라이트 버전도 같은 규칙을 따른다.

    python3 mobile-lite/build.py
"""

import pathlib
import re
import shutil
import sys

HERE = pathlib.Path(__file__).resolve().parent
SRC = HERE.parent / "src"
OUT = HERE / "index.html"

# 의존 순서대로(앞의 모듈을 뒤의 모듈이 import 한다).
MODULES = [
    "displayMembers",
    "dailyCarry",
    "weeklyKeep",
    "memberCarry",
    "todayCertList",
    "eventVisibility",
    "weeklyState",
    "routineState",
    "tomorrowRoutine",
    "memberIdentity",
    "challengeProgress",
    "challengeGoalOptions",
]

# App.jsx에서 그대로 가져오는 순수 함수/상수 (JSX 없음).
APP_NAMES = [
    "getEffectiveDate",
    "formatLocalDateKey",
    "formatUtcDateKey",
    "todayKey",
    "weekKey",
    "legacyWeekKey",
    "daysLeftInWeek",
    "getWeekEndNotice",
    "previousWeekKeyFrom",
    "weekStartMsFrom",
    "weekKeyForDate",
    "legacyWeekKeyForDate",
    "historicalWeekKeys",
    "isValidUid",
    "resizeImageFileToDataUrl",
    "parseChallengeItemText",
    "computeDayDiff",
    "formatDDay",
    "pickClosestEvent",
    "getMemberTodoTotal",
    "hasSameNickname",
    "chooseFresherRecord",
    "mergeRecordsByNickname",
    "attachRoutines",
    "attachChallenges",
    "attachTomorrows",
    "attachEvents",
    "chooseSelfRecord",
    "getRoutineNoteTodos",
    "isRoutineCountable",
    "isRoutineItemDone",
    "AVATAR_LIST",
    "getBadge",
    "ROUTINE_SECTIONS",
    "routineDocIdFor",
    "CERT_SOURCE_LABEL",
]

CLIENT_FILES = ["core.js", "view.js", "events.js"]

IMPORT_RE = re.compile(r'^import\s*\{([^}]*)\}\s*from\s*"\./(\w+)(?:\.js)?";[ \t]*$', re.M)
EXPORT_RE = re.compile(r"^export\s+(?:async\s+)?(?:const|let|function)\s+([A-Za-z_$][\w$]*)", re.M)


def wrap_module(name):
    text = (SRC / f"{name}.js").read_text(encoding="utf-8")

    def repl_import(m):
        dep = m.group(2)
        if dep not in MODULES[: MODULES.index(name)]:
            sys.exit(f"{name}: '{dep}' 모듈이 먼저 와야 합니다")
        names = " ".join(m.group(1).split())
        return f"const {{ {names} }} = __m.{dep};"

    text = IMPORT_RE.sub(repl_import, text)
    if re.search(r"^\s*import\b", text, re.M):
        sys.exit(f"{name}: 처리할 수 없는 import 문")
    exports = EXPORT_RE.findall(text)
    text = re.sub(r"^export\s+", "", text, flags=re.M)
    if re.search(r"^\s*export\b", text, re.M):
        sys.exit(f"{name}: 처리할 수 없는 export 문")
    return f"__m.{name} = (() => {{\n{text}\nreturn {{ {', '.join(exports)} }};\n}})();", exports


def extract_app_parts():
    lines = (SRC / "App.jsx").read_text(encoding="utf-8").splitlines()
    parts = []
    for name in APP_NAMES:
        start = re.compile(rf"^(?:async\s+)?function {re.escape(name)}\(|^const {re.escape(name)}\b")
        idx = next((i for i, line in enumerate(lines) if start.match(line)), None)
        if idx is None:
            sys.exit(f"App.jsx에서 {name}을(를) 찾지 못했습니다")
        first = lines[idx]
        if first.startswith("const ") and first.rstrip().endswith(";"):
            parts.append(first)
            continue
        end = idx + 1
        while end < len(lines) and not re.match(r"^[}\]]\)?;?\s*$", lines[end]):
            end += 1
        block = "\n".join(lines[idx : end + 1])
        if re.search(r"<[A-Za-z][^>]*/?>", block) and name != "resizeImageFileToDataUrl":
            sys.exit(f"{name}에 JSX가 섞여 있습니다")
        parts.append(block)
    return "\n\n".join(parts)


def strip_block(css, start_pattern):
    """start_pattern으로 시작하는 @media 블록을 중괄호 짝을 맞춰 통째로 지운다."""
    while True:
        m = re.search(start_pattern, css)
        if not m:
            return css
        i = css.index("{", m.end() - 1)
        depth = 0
        for j in range(i, len(css)):
            if css[j] == "{":
                depth += 1
            elif css[j] == "}":
                depth -= 1
                if depth == 0:
                    break
        css = css[: m.start()] + css[j + 1 :]


def build_css():
    css = (SRC / "App.css").read_text(encoding="utf-8")
    quiz_start = css.index("/* ─── 퀴즈 ─── */")
    quiz_end = css.index("/* ─── 루틴 카드 ─── */")
    css = css[:quiz_start] + css[quiz_end:]
    # 모바일 화면만 재현한다: 768px 이상 데스크탑 그리드 규칙은 뺀다.
    css = strip_block(css, r"(?:/\*[^*]*\*/\s*)?@media \(min-width: (?:768|1100)px\)\s*\{")
    css = css.replace('url("/bg.jpg")', 'url("bg.jpg")')
    for old, new in LITE_CSS_PATCHES:
        if css.count(old) != 1:
            sys.exit(f"App.css에서 라이트 보정 위치를 찾지 못했습니다: {old.strip().splitlines()[0]}")
        css = css.replace(old, new)
    return css


# 라이트에서 손본 모바일 보정(iOS에서 고정 배경·blur 카드가 깜빡이거나 사라지는 문제 등).
LITE_CSS_PATCHES = [
    (
        """  background-image: url("bg.jpg");
  background-size: cover;
  background-position: center;
  background-repeat: no-repeat;
  background-attachment: fixed;
  min-height: 100dvh;
}
""",
        """  min-height: 100dvh;
}

body::before {
  content: "";
  position: fixed;
  inset: 0;
  z-index: -1;
  background-image: url("bg.jpg");
  background-size: cover;
  background-position: center;
  background-repeat: no-repeat;
  pointer-events: none;
}
""",
    ),
    (
        """.history-panel {
  background: rgba(249, 131, 108, 0.521);
  border: 1px solid rgba(255, 255, 255, 0.12);
  backdrop-filter: blur(12px);
""",
        """.history-panel {
  position: relative;
  isolation: isolate;
  transform: translateZ(0);
  background: rgba(249, 131, 108, 0.521);
  border: 1px solid rgba(255, 255, 255, 0.12);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
""",
    ),
    (
        """  border-radius: 10px;
  cursor: pointer;
  font-family: inherit;
  color: var(--text, #f3f4f6);
""",
        """  border-radius: 10px;
  cursor: pointer;
  touch-action: manipulation;
  font-family: inherit;
  color: var(--text, #f3f4f6);
""",
    ),
]


HEAD = """<!doctype html>
<html lang="ko">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
  <meta name="mobile-web-app-capable" content="yes" />
  <meta name="theme-color" content="#15111f" />
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Noto+Sans+KR:wght@400;700&display=swap" rel="stylesheet" media="print" onload="this.media='all'">
  <title>TO-DO ROOM</title>
  <!-- 이 파일은 build.py가 만든다. 직접 고치지 말고 client/*.js 또는 원본 src를 고친 뒤 다시 빌드한다. -->
  <style>
    html, body { margin: 0; }
    #boot { min-height: 100dvh; padding: 20px 16px 40px; box-sizing: border-box; }
    #boot .boot-title { text-align: center; letter-spacing: 4px; font-size: 20px; font-weight: 700; opacity: 0.85; margin: 6px 0 22px; }
    #boot .boot-cards { display: flex; flex-direction: column; gap: 10px; max-width: 560px; margin: 0 auto; }
    #boot .boot-card { height: 84px; border-radius: 16px; background: linear-gradient(90deg, rgba(255,255,255,0.05), rgba(255,255,255,0.11), rgba(255,255,255,0.05)); background-size: 200% 100%; animation: bootShimmer 1.1s linear infinite; }
    @keyframes bootShimmer { from { background-position: 200% 0; } to { background-position: -200% 0; } }
  </style>
  <style>
__CSS__
  </style>
  <style>
    /* 라이트 전용: 닉네임 입력 대신 멤버를 골라 들어가는 첫 화면 */
    .member-pick-list { display: flex; flex-direction: column; gap: 8px; width: 100%; max-width: 300px; }
    .member-pick { display: flex; align-items: center; gap: 12px; width: 100%; padding: 12px 16px; border-radius: 14px; border: 2px solid transparent; background: #fce5e5; color: #1f1a24; font-size: 16px; font-weight: 700; text-align: left; cursor: pointer; box-shadow: 0 6px 18px rgba(0, 0, 0, 0.18); transition: transform 0.1s; }
    .member-pick:active { transform: scale(0.97); }
    .member-pick.current { border-color: #db3f24; }
    .member-pick-avatar { font-size: 24px; line-height: 1; }
    .member-pick-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    /* 라이트 전용: 완수 알림 ACTIVITY 로그(원본이 9/27에 지운 App.css 그대로) */
    .noti-log { margin-top: 14px; padding-top: 12px; border-top: 1px solid rgba(255, 255, 255, 0.08); }
    .noti-log-title { font-size: 10px; letter-spacing: 1.5px; font-weight: 800; opacity: 0.45; margin-bottom: 8px; }
    .noti-log-item { display: flex; align-items: flex-start; gap: 6px; padding: 6px 0; font-size: 12px; opacity: 0.75; border-bottom: 1px solid rgba(255, 255, 255, 0.04); animation: logFadeIn 0.3s ease; }
    .noti-log-item:last-child { border-bottom: none; }
    .noti-log-icon { font-size: 13px; flex: 0 0 auto; line-height: 1.3; }
    .noti-log-msg { line-height: 1.4; }
    @keyframes logFadeIn { from { opacity: 0; transform: translateY(-4px); } to { opacity: 0.75; transform: translateY(0); } }
    /* 라이트 전용: 해빗 탭(한 달 칸) */
    .habit-input-row { display: flex; gap: 6px; margin-bottom: 14px; }
    .habit-input-row input { flex: 1 1 0; min-width: 0; }
    .habit-routine-select { width: 84px; }
    .habit-list { display: flex; flex-direction: column; gap: 12px; }
    .habit-row { padding-bottom: 12px; border-bottom: 1px solid rgba(255, 255, 255, 0.06); }
    .habit-row:last-child { padding-bottom: 0; border-bottom: none; }
    .habit-head { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; min-height: 26px; }
    .habit-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; font-weight: 700; }
    .habit-count { flex: 0 0 auto; font-size: 12px; opacity: 0.7; font-variant-numeric: tabular-nums; }
    .habit-icon-btn { flex: 0 0 auto; border: none; background: transparent; color: rgba(255, 255, 255, 0.45); font-size: 13px; padding: 2px 4px; cursor: pointer; line-height: 1; }
    .habit-edit-input { flex: 1 1 0; min-width: 0; padding: 6px 10px; font-size: 13px; border-radius: 10px; }
    .habit-cells { display: grid; grid-template-columns: repeat(16, minmax(0, 1fr)); gap: 3px; }
    .habit-cell { aspect-ratio: 1; display: flex; align-items: center; justify-content: center; border-radius: 5px; background: rgba(255, 255, 255, 0.1); color: rgba(255, 255, 255, 0.45); font-size: 9px; font-variant-numeric: tabular-nums; }
    .habit-cell.done { background: var(--routine-fill); color: #173326; font-weight: 700; box-shadow: 0 0 6px rgba(107, 208, 166, 0.35); }
    .habit-cell.today { outline: 1.5px solid rgba(255, 255, 255, 0.85); outline-offset: -1.5px; color: #fff; }
    .habit-cell.today.done { color: #173326; }
    .habit-cell.future { opacity: 0.4; }
    .habit-history-panel { margin-bottom: 16px; }
    .habit-history-list { margin-top: 14px; }
  </style>
</head>
<body>
  <div id="root">
    <div id="boot">
      <div class="boot-title">TO-DO ROOM</div>
      <div class="boot-cards"><div class="boot-card"></div><div class="boot-card"></div><div class="boot-card"></div></div>
    </div>
  </div>
  <div id="portal"></div>
  <script>
"use strict";
(() => {
const __m = {};
__MODULES__
__GLOBALS__
/* ───────── App.jsx에서 그대로 가져온 순수 함수 ───────── */
__APP__
/* ───────── 라이트 버전 화면/동기화 ───────── */
__CLIENT__
})();
  </script>
</body>
</html>
"""


def main():
    modules, globals_ = [], []
    for name in MODULES:
        code, exports = wrap_module(name)
        modules.append(f"/* ── src/{name}.js ── */\n{code}")
        globals_.append(f"const {{ {', '.join(exports)} }} = __m.{name};")
    client = "\n".join((HERE / "client" / f).read_text(encoding="utf-8") for f in CLIENT_FILES)
    html = (
        HEAD.replace("__CSS__", build_css())
        .replace("__MODULES__", "\n".join(modules))
        .replace("__GLOBALS__", "\n".join(globals_))
        .replace("__APP__", extract_app_parts())
        .replace("__CLIENT__", client)
    )
    OUT.write_text(html, encoding="utf-8")
    print(f"wrote {OUT.relative_to(HERE.parent)} ({len(html.encode('utf-8')) // 1024} KB)")
    # 배경도 원본(public/bg.jpg)과 맞춘다. CSS는 index.html 옆의 bg.jpg를 읽는다.
    bg_src, bg_out = HERE.parent / "public" / "bg.jpg", HERE / "bg.jpg"
    if bg_src.exists() and (not bg_out.exists() or bg_src.read_bytes() != bg_out.read_bytes()):
        shutil.copyfile(bg_src, bg_out)
        print(f"copied {bg_out.relative_to(HERE.parent)}")


if __name__ == "__main__":
    main()
