"""TO-DO ROOM 모바일 라이트 — Flask 서버.

화면 로직은 전부 index.html(원본 React 앱의 순수 로직을 그대로 옮긴 것)이 갖고,
이 서버는 Firestore REST를 대신 불러 주는 얇은 통로만 맡는다.

- POST /api/batch    : 컬렉션 목록/문서 여러 개를 병렬로 읽는다.
- POST /api/save     : 내 문서 하나를 통째로 저장한다(원본의 setDoc과 같다).
                       expect(updateTime)로 비교 후 저장해서, 그 사이 다른 기기가
                       바꿨으면 덮어쓰지 않고 최신 문서를 돌려준다(클라이언트가 다시 적용).
                       같은 닉네임의 다른 uid 문서, 주간 legacy 키, historyDates도
                       원본과 똑같이 함께 쓴다.
- POST /api/presence : 오늘 daily 문서에 "지금 와 있다"를 남긴다(todos는 건드리지 않음).
- 해빗(라이트 전용): /api/save의 kind "habits"로 habits/nick_<닉네임> 문서를 쓴다
                       (해빗 목록 + 달마다 채운 날짜). 읽기는 /api/batch의 docs로.
- POST /api/notify   : 완수 알림 한 건을 daily/<날짜>/notifications에 남긴다.
                       (원본이 9/27에 뺀 "완수 알림"을 라이트에만 되살렸다. 읽기는
                       /api/batch의 notices로 최근 3건을 받는다.)

환경 변수
- TODO_ROOM_PROJECT_ID : Firestore 프로젝트 id (기본 todo-room-dfb69)
- TODO_ROOM_FS_BASE    : Firestore REST documents 주소를 통째로 바꿀 때(테스트용)
"""

import os
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from urllib.parse import quote

import requests
from flask import Flask, Response, abort, jsonify, request, send_from_directory

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_ID = os.environ.get("TODO_ROOM_PROJECT_ID", "todo-room-dfb69")
FS_BASE = os.environ.get("TODO_ROOM_FS_BASE") or (
    f"https://firestore.googleapis.com/v1/projects/{PROJECT_ID}/databases/(default)/documents"
)
TIMEOUT = 10
HISTORY_TTL = 600  # 지난 날짜 목록은 10분 동안 다시 읽지 않는다.
MAX_PATHS = 160

app = Flask(__name__)
_pool = ThreadPoolExecutor(max_workers=16)
_local = threading.local()
_history_cache = {}
_history_lock = threading.Lock()

DATE = r"\d{4}-\d{2}-\d{2}"
COLLECTIONS = rf"(?:(?:daily|weekly)/{DATE}/users|routines|tomorrows|events|challenges|historyDates|habits)"
COLLECTION_RE = re.compile(rf"^{COLLECTIONS}$")
DOC_RE = re.compile(rf"^{COLLECTIONS}/[^/\s]{{1,300}}$")
DATE_RE = re.compile(rf"^{DATE}$")
UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.I
)
TS_RE = re.compile(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$")
PRECONDITION_STATUSES = {"FAILED_PRECONDITION", "ALREADY_EXISTS", "NOT_FOUND", "ABORTED"}
NOTICE_LIMIT = 3  # 원본 ACTIVITY 로그처럼 최근 3건만 보여 준다.
NOTICE_SUFFIX = {"daily": "", "weekly": " (주간)", "routine": " (루틴)"}
NOTICE_TEXT_MAX = 500


class Conflict(Exception):
    pass


class Timestamp(str):
    """to_fs_value가 문자열 대신 timestampValue로 보내도록 표시한 RFC3339 시각."""


def _session():
    s = getattr(_local, "session", None)
    if s is None:
        s = requests.Session()
        _local.session = s
    return s


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f") + "Z"


def ts_parts(value):
    """RFC3339 → (epoch 초, 나노초). 형식이 다르면 None."""
    m = TS_RE.match(value or "")
    if not m:
        return None
    base, frac, tz = m.groups()
    dt = datetime.strptime(base, "%Y-%m-%dT%H:%M:%S")
    if tz != "Z":
        sign = 1 if tz[0] == "+" else -1
        hours, minutes = int(tz[1:3]), int(tz[4:6])
        dt -= sign * timedelta(hours=hours, minutes=minutes)
    secs = int(dt.replace(tzinfo=timezone.utc).timestamp())
    nanos = int((frac or "0")[:9].ljust(9, "0"))
    return secs, nanos


def update_key(update_time):
    """문서 updateTime을 문자열 비교가 되는 고정 길이 키로."""
    parts = ts_parts(update_time)
    if not parts:
        return ""
    return f"{parts[0] * 1_000_000_000 + parts[1]:021d}"


def doc_url(path):
    return f"{FS_BASE}/" + "/".join(quote(seg, safe="") for seg in path.split("/"))


def from_fs_value(val):
    if not isinstance(val, dict):
        return val
    if "stringValue" in val:
        return val["stringValue"]
    if "integerValue" in val:
        return int(val["integerValue"])
    if "doubleValue" in val:
        return float(val["doubleValue"])
    if "booleanValue" in val:
        return bool(val["booleanValue"])
    if "nullValue" in val:
        return None
    if "timestampValue" in val:
        # 원본 앱의 Firestore Timestamp처럼 {seconds, nanoseconds}로 내려준다.
        parts = ts_parts(val["timestampValue"])
        if not parts:
            return None
        return {"seconds": parts[0] + parts[1] / 1e9, "nanoseconds": parts[1]}
    if "arrayValue" in val:
        return [from_fs_value(v) for v in val["arrayValue"].get("values", [])]
    if "mapValue" in val:
        return {k: from_fs_value(v) for k, v in val["mapValue"].get("fields", {}).items()}
    return None


def to_fs_value(val):
    if val is None:
        return {"nullValue": None}
    if isinstance(val, Timestamp):
        return {"timestampValue": str(val)}
    if isinstance(val, bool):
        return {"booleanValue": val}
    if isinstance(val, int):
        return {"integerValue": str(val)}
    if isinstance(val, float):
        # JS 숫자처럼: 정수 값이면 integer로 저장한다(원본 SDK와 같은 타입).
        if val.is_integer() and abs(val) < 2**53:
            return {"integerValue": str(int(val))}
        return {"doubleValue": val}
    if isinstance(val, str):
        return {"stringValue": val}
    if isinstance(val, (list, tuple)):
        return {"arrayValue": {"values": [to_fs_value(v) for v in val]}}
    if isinstance(val, dict):
        return {"mapValue": {"fields": {str(k): to_fs_value(v) for k, v in val.items()}}}
    return {"stringValue": str(val)}


def from_fs_doc(doc):
    out = {"id": doc["name"].split("/")[-1]}
    out.update({k: from_fs_value(v) for k, v in doc.get("fields", {}).items()})
    out["_ut"] = doc.get("updateTime", "")
    out["_uk"] = update_key(out["_ut"])
    return out


def fs_list(col_path):
    docs, token = [], None
    while True:
        params = {"pageSize": 300}
        if token:
            params["pageToken"] = token
        r = _session().get(doc_url(col_path), params=params, timeout=TIMEOUT)
        if r.status_code == 404:
            return docs
        r.raise_for_status()
        data = r.json()
        docs.extend(from_fs_doc(d) for d in data.get("documents", []))
        token = data.get("nextPageToken")
        if not token:
            return docs


def fs_get(doc_path):
    r = _session().get(doc_url(doc_path), timeout=TIMEOUT)
    if r.status_code == 404:
        return None
    r.raise_for_status()
    return from_fs_doc(r.json())


def fs_write(doc_path, fields, expect=None, mask=None, stamp=True):
    """문서 쓰기. mask가 없으면 문서 전체 교체(setDoc), 있으면 그 필드만 병합."""
    params = [("updateMask.fieldPaths", f) for f in (mask or [])]
    if expect is not None:
        if expect.get("exists") is False:
            params.append(("currentDocument.exists", "false"))
        elif expect.get("updateTime"):
            params.append(("currentDocument.updateTime", expect["updateTime"]))
    body = {"fields": {k: to_fs_value(v) for k, v in fields.items()}}
    if stamp:
        body["fields"]["updatedAt"] = {"timestampValue": now_iso()}
    r = _session().patch(doc_url(doc_path), params=params, json=body, timeout=TIMEOUT)
    if expect is not None and r.status_code in (400, 404, 409):
        try:
            status = r.json().get("error", {}).get("status")
        except ValueError:
            status = None
        if status in PRECONDITION_STATUSES:
            raise Conflict()
    r.raise_for_status()
    return from_fs_doc(r.json())


def fs_create(col_path, fields):
    """자동 id로 새 문서를 만든다(원본의 addDoc)."""
    r = _session().post(doc_url(col_path), json={"fields": {k: to_fs_value(v) for k, v in fields.items()}},
                        timeout=TIMEOUT)
    r.raise_for_status()
    return from_fs_doc(r.json())


def fs_recent(parent_path, collection_id, field, limit):
    """parent 아래 collection에서 field 내림차순으로 limit건(원본 orderBy desc + limit)."""
    query = {
        "structuredQuery": {
            "from": [{"collectionId": collection_id}],
            "orderBy": [{"field": {"fieldPath": field}, "direction": "DESCENDING"}],
            "limit": limit,
        }
    }
    r = _session().post(doc_url(parent_path) + ":runQuery", json=query, timeout=TIMEOUT)
    r.raise_for_status()
    return [from_fs_doc(row["document"]) for row in r.json() if isinstance(row, dict) and row.get("document")]


def notices_path(day):
    return f"daily/{day}/notifications"


def read_list(path, cached=False):
    if cached:
        with _history_lock:
            hit = _history_cache.get(path)
        if hit and hit[0] > time.time():
            return hit[1]
    docs = fs_list(path)
    if cached:
        with _history_lock:
            _history_cache[path] = (time.time() + HISTORY_TTL, docs)
            if len(_history_cache) > 400:
                for key in sorted(_history_cache, key=lambda k: _history_cache[k][0])[:100]:
                    _history_cache.pop(key, None)
    return docs


def normalize_nickname(value):
    return (value or "").strip() if isinstance(value, str) else ""


def routine_doc_id(nickname):
    # JS encodeURIComponent와 같은 결과
    n = normalize_nickname(nickname)
    return "nick_" + quote(n, safe="-_.!~*'()") if n else ""


def bad(message, code=400):
    return jsonify(ok=False, error=message), code


def valid_date(value):
    return isinstance(value, str) and bool(DATE_RE.match(value))


def valid_id(value):
    return isinstance(value, str) and 0 < len(value) <= 300 and "/" not in value and value.strip() == value


def sync_duplicates(col_path, uid, nickname, fields):
    """원본 syncDuplicateNicknameDocs — 같은 닉네임의 다른 uuid 문서도 같은 내용으로."""
    if not nickname:
        return
    for d in fs_list(col_path):
        if d["id"] != uid and UUID_RE.match(d["id"]) and d.get("nickname") == nickname:
            try:
                fs_write(f"{col_path}/{d['id']}", fields)
            except requests.RequestException:
                pass


def run_side_writes(jobs):
    futures = [_pool.submit(fn, *args) for fn, *args in jobs]
    for f in futures:
        try:
            f.result(timeout=TIMEOUT * 2)
        except Exception:  # 부수 쓰기 실패는 본 저장 결과에 영향을 주지 않는다.
            app.logger.exception("side write failed")


@app.post("/api/batch")
def batch():
    body = request.get_json(force=True, silent=True) or {}
    lists = [p for p in body.get("lists") or [] if isinstance(p, str)]
    history = [p for p in body.get("historyLists") or [] if isinstance(p, str)]
    docs = [p for p in body.get("docs") or [] if isinstance(p, str)]
    if len(lists) + len(history) + len(docs) > MAX_PATHS:
        return bad("too_many_paths")
    if any(not COLLECTION_RE.match(p) for p in lists + history) or any(not DOC_RE.match(p) for p in docs):
        return bad("bad_path")

    notices = body.get("notices")
    if notices is not None and not valid_date(notices):
        return bad("bad_path")

    tasks = [("lists", p, _pool.submit(read_list, p)) for p in lists]
    tasks += [("lists", p, _pool.submit(read_list, p, True)) for p in history]
    tasks += [("docs", p, _pool.submit(fs_get, p)) for p in docs]
    if notices is not None:
        tasks.append(("notices", notices_path(notices),
                      _pool.submit(fs_recent, f"daily/{notices}", "notifications", "createdAt", NOTICE_LIMIT)))
    out = {"ok": True, "lists": {}, "docs": {}, "errors": []}
    for group, path, fut in tasks:
        try:
            result = fut.result(timeout=TIMEOUT * 3)
            if group == "notices":
                out["notices"] = result
            else:
                out[group][path] = result
        except Exception as exc:  # 한 경로가 실패해도 나머지는 돌려준다.
            out["errors"].append({"path": path, "error": str(exc)[:200]})
    out["ok"] = not out["errors"]
    return jsonify(out)


@app.post("/api/save")
def save():
    body = request.get_json(force=True, silent=True) or {}
    kind = body.get("kind")
    uid = body.get("uid")
    nickname = normalize_nickname(body.get("nickname"))
    avatar = body.get("avatar") if isinstance(body.get("avatar"), str) else ""
    value = body.get("value")
    expect = body.get("expect") if isinstance(body.get("expect"), dict) else None
    day = body.get("day")
    if not valid_id(uid) or not nickname:
        return bad("bad_identity")
    if not valid_date(day):
        return bad("bad_day")

    side = []
    # 자동 이월/주간 리셋은 원본도 내 현재 문서(+historyDates)만 쓴다.
    primary_only = body.get("primaryOnly") is True
    if kind == "daily":
        if not isinstance(value, list):
            return bad("bad_value")
        col = f"daily/{day}/users"
        path = f"{col}/{uid}"
        fields = {"nickname": nickname, "avatar": avatar, "todos": value}
        if not primary_only:
            side.append((sync_duplicates, col, uid, nickname, fields))
        side.append((fs_write, f"historyDates/{day}", {"date": day}, None, None, False))
    elif kind == "weekly":
        week, legacy = body.get("week"), body.get("legacyWeek")
        if not valid_date(week) or not valid_date(legacy):
            return bad("bad_week")
        if not isinstance(value, list):
            return bad("bad_value")
        fields = {"nickname": nickname, "avatar": avatar, "todos": value}
        path = f"weekly/{week}/users/{uid}"
        if not primary_only:
            side.append((sync_duplicates, f"weekly/{week}/users", uid, nickname, fields))
        if legacy != week and not primary_only:
            side.append((fs_write, f"weekly/{legacy}/users/{uid}", fields))
            side.append((sync_duplicates, f"weekly/{legacy}/users", uid, nickname, fields))
    elif kind == "tomorrow":
        if not isinstance(value, dict) or not isinstance(value.get("todos"), list):
            return bad("bad_value")
        set_at = value.get("setAt") if isinstance(value.get("setAt"), str) else ""
        path = f"tomorrows/{uid}"
        fields = {"nickname": nickname, "avatar": avatar, "todos": value["todos"], "setAt": set_at}
    elif kind == "events":
        if not isinstance(value, list):
            return bad("bad_value")
        path = f"events/{uid}"
        fields = {"nickname": nickname, "avatar": avatar, "events": value}
        side.append((sync_duplicates, "events", uid, nickname, fields))
    elif kind == "challenges":
        if not isinstance(value, list):
            return bad("bad_value")
        path = f"challenges/{uid}"
        fields = {"nickname": nickname, "avatar": avatar, "challenges": value}
    elif kind == "habits":
        if not isinstance(value, dict) or not isinstance(value.get("habits"), list) \
                or not isinstance(value.get("months"), dict):
            return bad("bad_value")
        path = f"habits/{routine_doc_id(nickname)}"
        fields = {"nickname": nickname, "avatar": avatar, "habits": value["habits"], "months": value["months"]}
    elif kind == "routine":
        if not isinstance(value, dict) or not isinstance(value.get("items"), list):
            return bad("bad_value")
        done_date = value.get("doneDate") if valid_date(value.get("doneDate")) else day
        path = f"routines/{routine_doc_id(nickname)}"
        fields = {"nickname": nickname, "avatar": avatar, "items": value["items"], "doneDate": done_date}
    else:
        return bad("bad_kind")

    try:
        doc = fs_write(path, fields, expect=expect if expect is not None else None)
    except Conflict:
        try:
            current = fs_get(path)
        except requests.RequestException as exc:
            return bad(f"read_failed: {exc}"[:200], 502)
        return jsonify(ok=False, conflict=True, doc=current)
    except requests.RequestException as exc:
        return bad(f"write_failed: {exc}"[:200], 502)

    run_side_writes(side)
    return jsonify(ok=True, doc=doc)


@app.post("/api/presence")
def presence():
    """원본의 '진입 시 1회: 오늘 daily 문서를 만들어 지금 와 있다를 남긴다'."""
    body = request.get_json(force=True, silent=True) or {}
    uid, day = body.get("uid"), body.get("day")
    nickname = normalize_nickname(body.get("nickname"))
    avatar = body.get("avatar") if isinstance(body.get("avatar"), str) else ""
    todos = body.get("todos") if isinstance(body.get("todos"), list) else []
    if not valid_id(uid) or not nickname or not valid_date(day):
        return bad("bad_request")
    path = f"daily/{day}/users/{uid}"
    try:
        doc = None
        if fs_get(path) is None:
            try:
                doc = fs_write(path, {"nickname": nickname, "avatar": avatar, "todos": todos},
                               expect={"exists": False})
            except Conflict:
                doc = None  # 그 사이 생겼으면 아래에서 todos를 빼고 병합한다.
        if doc is None:
            # todos는 건드리지 않는다. 덮어쓰면 방금 적은 항목이 날아간다.
            doc = fs_write(path, {"nickname": nickname, "avatar": avatar},
                           mask=["nickname", "avatar", "updatedAt"])
        fs_write(f"historyDates/{day}", {"date": day}, stamp=False)
    except requests.RequestException as exc:
        return bad(f"presence_failed: {exc}"[:200], 502)
    return jsonify(ok=True, doc=doc)


@app.post("/api/notify")
def notify():
    """원본 완수 알림: "닉네임님이 '할 일'을(를) 완수하였습니다!" (+ (주간)/(루틴))."""
    body = request.get_json(force=True, silent=True) or {}
    uid, day, scope = body.get("uid"), body.get("day"), body.get("scope")
    nickname = normalize_nickname(body.get("nickname"))
    text = body.get("text") if isinstance(body.get("text"), str) else ""
    if not valid_id(uid) or not nickname or not valid_date(day):
        return bad("bad_request")
    if scope not in NOTICE_SUFFIX or not text.strip() or len(text) > NOTICE_TEXT_MAX:
        return bad("bad_value")
    message = f"{nickname}님이 '{text}'을(를) 완수하였습니다!{NOTICE_SUFFIX[scope]}"
    try:
        doc = fs_create(notices_path(day), {"message": message, "createdAt": Timestamp(now_iso())})
    except requests.RequestException as exc:
        return bad(f"notify_failed: {exc}"[:200], 502)
    return jsonify(ok=True, doc=doc)


@app.get("/api/load")
def load():
    return jsonify(ok=True, project=PROJECT_ID)


@app.post("/api/challenges_chunk")
def challenges_chunk():
    body = request.get_json(silent=True) or {}
    doc_idx = int(body.get("docIndex") or 0)
    offset = int(body.get("offset") or 0)
    limit = min(max(int(body.get("limit") or 8), 1), 15)
    try:
        docs = fs_list("challenges")
    except requests.RequestException as exc:
        return bad(f"challenges_failed: {exc}"[:200], 502)
    if doc_idx >= len(docs):
        return jsonify(ok=True, done=True, totalDocs=len(docs))
    d = docs[doc_idx]
    items = d.get("challenges") if isinstance(d.get("challenges"), list) else []
    slice_items = items[offset:offset + limit]
    next_offset = offset + len(slice_items)
    has_more_in_doc = next_offset < len(items)
    meta = {k: v for k, v in d.items() if k != "challenges"}
    return jsonify(
        ok=True,
        done=False,
        docIndex=doc_idx,
        totalDocs=len(docs),
        meta=meta,
        items=slice_items,
        nextOffset=next_offset,
        hasMoreInDoc=has_more_in_doc,
    )


@app.get("/api/img")
def proxy_img():
    url = (request.args.get("url") or "").strip()
    if not (url.startswith("https://") or url.startswith("http://")):
        abort(400)
    try:
        r = requests.get(url, timeout=6, headers={"User-Agent": "Mozilla/5.0"})
        r.raise_for_status()
        ctype = r.headers.get("Content-Type", "image/jpeg").split(";")[0]
        if not ctype.startswith("image/"):
            ctype = "image/jpeg"
        return Response(r.content, mimetype=ctype, headers={"Cache-Control": "public, max-age=86400"})
    except requests.RequestException:
        abort(502)


@app.get("/api/health")
def health():
    return jsonify(ok=True, project=PROJECT_ID)


@app.get("/")
@app.get("/index.html")
def index():
    return send_from_directory(BASE_DIR, "index.html", max_age=0)


@app.get("/bg.jpg")
def background():
    if not os.path.exists(os.path.join(BASE_DIR, "bg.jpg")):
        abort(404)
    return send_from_directory(BASE_DIR, "bg.jpg", max_age=86400)


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", "5000")), debug=False)
