"""TO-DO ROOM 모바일 라이트 — Flask 서버.

화면 로직은 전부 index.html(원본 React 앱의 순수 로직을 그대로 옮긴 것)이 갖고,
이 서버는 Firestore REST를 대신 불러 주는 얇은 통로만 맡는다.

- POST /api/batch    : 컬렉션 목록/문서 여러 개를 병렬로 읽는다.
- POST /api/save     : 내 문서 하나를 통째로 저장한다(원본의 setDoc과 같다).
                       expect(updateTime)로 비교 후 저장해서, 그 사이 다른 기기가
                       바꿨으면 덮어쓰지 않고 최신 문서를 돌려준다(클라이언트가 다시 적용).
                       같은 닉네임의 다른 uid 문서, 주간 legacy 키, historyDates도
                       원본처럼 함께 쓴다. 단 사본(다른 uid 문서·legacy 키 문서)은
                       클라이언트가 보낸 versions({경로: updateTime})와 지금 문서가 같을
                       때만 조건부로 덮어쓰고, 모르는 새 내용이 있으면 쓰지 않고
                       dups.newer로 돌려준다(클라이언트가 병합해서 다시 저장한다).
- POST /api/presence : 오늘 daily 문서에 "지금 와 있다"를 남긴다(todos는 건드리지 않음).
- 해빗(라이트 전용): /api/save의 kind "habits"로 habits/nick_<닉네임> 문서를 쓴다
                       (해빗 목록 + 달마다 채운 날짜). 읽기는 /api/batch의 docs로.
- POST /api/notify   : 완수 알림 한 건을 daily/<날짜>/notifications에 남긴다.
                       (원본이 9/27에 뺀 "완수 알림"을 라이트에만 되살렸다. 읽기는
                       /api/batch의 notices로 최근 3건을 받는다.)

환경 변수
- TODO_ROOM_PROJECT_ID : Firestore 프로젝트 id (기본 todo-room-dfb69)
- TODO_ROOM_FS_BASE    : Firestore REST documents 주소를 통째로 바꿀 때(테스트용)
- TODO_ROOM_API_KEY    : Firebase 웹 API 키(원본 앱의 VITE_FIREBASE_API_KEY와 같은 값).
                         주면 서버가 Firebase 익명 로그인을 하고 모든 Firestore 요청에
                         그 ID 토큰을 붙인다. 없으면 예전처럼 로그인 없이 부른다.
- TODO_ROOM_AUTH_FILE  : 익명 로그인 refresh token을 남길 파일(기본 mobile-lite/.firebase-auth.json).
                         재시작마다 새 익명 계정이 생기지 않게 한다.
"""

import json

import hashlib
import ipaddress
import os
import re
import socket
import threading
import time
from concurrent.futures import ThreadPoolExecutor, wait
from datetime import datetime, timedelta, timezone
from urllib.parse import quote, urljoin, urlsplit

import certifi
import requests
import urllib3
from flask import Flask, Response, abort, jsonify, request, send_from_directory

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_ID = os.environ.get("TODO_ROOM_PROJECT_ID", "todo-room-dfb69")
FS_BASE = os.environ.get("TODO_ROOM_FS_BASE") or (
    f"https://firestore.googleapis.com/v1/projects/{PROJECT_ID}/databases/(default)/documents"
)
TIMEOUT = 10
# requests의 timeout은 소켓 한 번 기다리는 시간이라, 조금씩 흘려 보내는 응답은 끝없이
# 이어질 수 있다. 연결/읽기 timeout과 따로 요청 전체 마감(REQUEST_DEADLINE)을 둔다.
HTTP_TIMEOUT = (3.05, TIMEOUT)
REQUEST_DEADLINE = 15
MAX_FS_BYTES = 32 * 1024 * 1024
SIDE_DEADLINE = 15  # 사본 쓰기(부수 쓰기)를 기다리는 전체 한도
HISTORY_TTL = 600  # 지난 날짜 목록은 10분 동안 다시 읽지 않는다.
CHALLENGES_TTL = 15  # challenges_chunk가 청크마다 컬렉션 전체를 다시 읽지 않게
MAX_PATHS = 160
MAX_VERSIONS = 200

API_KEY = os.environ.get("TODO_ROOM_API_KEY", "").strip()
AUTH_FILE = os.environ.get("TODO_ROOM_AUTH_FILE") or os.path.join(BASE_DIR, ".firebase-auth.json")
IDENTITY_SIGNUP_URL = "https://identitytoolkit.googleapis.com/v1/accounts:signUp"
SECURE_TOKEN_URL = "https://securetoken.googleapis.com/v1/token"

app = Flask(__name__)
# 읽기와 쓰기를 다른 풀에서 돌린다. 한 풀을 같이 쓰면 큰 batch 읽기가 풀을 채우는 동안
# 저장의 부수 쓰기가 줄을 서서 기다렸다.
_read_pool = ThreadPoolExecutor(max_workers=16, thread_name_prefix="fs-read")
_write_pool = ThreadPoolExecutor(max_workers=8, thread_name_prefix="fs-write")
_local = threading.local()
_history_cache = {}
_history_lock = threading.Lock()
_challenges_cache = {"at": 0.0, "docs": None}
_challenges_lock = threading.Lock()
# 같은 닉네임 사본 쓰기는 이 프로세스 안에서 한 줄로 세운다(동시에 두 저장이 같은 사본을
# 번갈아 쓰지 않게). 조건부 쓰기라서 프로세스가 여럿이어도 늦은 쪽은 덮어쓰지 못한다.
_copy_locks = [threading.Lock() for _ in range(64)]

# 월 01~12, 일 01~31. 실제 달력 검사(2월 30일 등)는 real_date가 한다.
DATE = r"\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])"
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


class FirebaseAuth:
    """서버의 Firebase 익명 로그인. ID 토큰(1시간)을 들고 있다가 만료 전에 refresh token으로 바꾼다.

    refresh token은 AUTH_FILE에 남겨, 재시작해도 같은 익명 계정으로 이어 간다.
    """

    REFRESH_MARGIN = 300  # 만료 5분 전에 미리 바꾼다

    def __init__(self, api_key, path):
        self.api_key = api_key
        self.path = path
        self.lock = threading.Lock()
        self.id_token = None
        self.refresh_token = None
        self.expires_at = 0.0
        self.local_id = ""

    def _load(self):
        if self.refresh_token is not None:
            return
        self.refresh_token = ""
        try:
            with open(self.path, encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict) and isinstance(data.get("refreshToken"), str):
                self.refresh_token = data["refreshToken"]
                self.local_id = data.get("localId") or ""
        except (OSError, ValueError):
            pass

    def _save(self):
        try:
            fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump({"refreshToken": self.refresh_token, "localId": self.local_id}, f)
        except OSError:
            app.logger.warning("could not store firebase refresh token at %s", self.path)

    def _post(self, url, **kwargs):
        r = requests.post(url, params={"key": self.api_key}, timeout=HTTP_TIMEOUT, **kwargs)
        r.raise_for_status()
        return r.json()

    def _refresh(self):
        data = self._post(SECURE_TOKEN_URL, data={"grant_type": "refresh_token", "refresh_token": self.refresh_token})
        self.id_token = data["id_token"]
        self.refresh_token = data["refresh_token"]
        self.local_id = data.get("user_id") or self.local_id
        self.expires_at = time.time() + int(data.get("expires_in", 3600))

    def _sign_up(self):
        data = self._post(IDENTITY_SIGNUP_URL, json={"returnSecureToken": True})
        self.id_token = data["idToken"]
        self.refresh_token = data["refreshToken"]
        self.local_id = data.get("localId") or ""
        self.expires_at = time.time() + int(data.get("expiresIn", 3600))

    def token(self, force=False):
        with self.lock:
            if not force and self.id_token and time.time() < self.expires_at - self.REFRESH_MARGIN:
                return self.id_token
            self._load()
            if self.refresh_token:
                try:
                    self._refresh()
                    self._save()
                    return self.id_token
                except requests.HTTPError as exc:
                    # refresh token이 죽었다(계정 삭제 등) → 새로 로그인한다.
                    app.logger.warning("firebase token refresh rejected (%s); signing in again", public_error(exc))
            self._sign_up()
            self._save()
            return self.id_token


_auth = FirebaseAuth(API_KEY, AUTH_FILE) if API_KEY else None


def _auth_headers(force=False):
    if _auth is None:
        return {}
    try:
        return {"Authorization": f"Bearer {_auth.token(force=force)}"}
    except (requests.RequestException, KeyError, ValueError) as exc:
        # 로그인에 실패해도 요청은 보낸다. 규칙이 아직 열려 있으면 그대로 된다.
        app.logger.warning("firebase sign-in failed: %s", public_error(exc) if isinstance(exc, requests.RequestException) else "bad_response")
        return {}


def _request(method, url, **kwargs):
    """Firestore 요청. 연결/읽기 timeout에 더해 응답 전체를 REQUEST_DEADLINE 안에 받는다.

    로그인(TODO_ROOM_API_KEY)이 켜져 있으면 ID 토큰을 붙이고, 401이면 토큰을 새로 받아 한 번 더 보낸다.
    """
    r = _request_once(method, url, _auth_headers(), **kwargs)
    if r.status_code == 401 and _auth is not None:
        r = _request_once(method, url, _auth_headers(force=True), **kwargs)
    return r


def _request_once(method, url, headers, **kwargs):
    deadline = time.monotonic() + REQUEST_DEADLINE
    r = _session().request(method, url, timeout=HTTP_TIMEOUT, stream=True, headers=headers, **kwargs)
    chunks, size = [], 0
    try:
        for chunk in r.iter_content(64 * 1024):
            size += len(chunk)
            if size > MAX_FS_BYTES:
                raise requests.RequestException("response_too_large")
            if time.monotonic() > deadline:
                raise requests.Timeout("deadline_exceeded")
            chunks.append(chunk)
    finally:
        r.close()
    r._content = b"".join(chunks)
    r._content_consumed = True
    return r


def public_error(exc):
    """밖으로 내보내는 오류 이름. Firestore 주소·프로젝트 경로는 담지 않는다."""
    if isinstance(exc, requests.HTTPError) and exc.response is not None:
        return f"http_{exc.response.status_code}"
    if isinstance(exc, requests.Timeout):
        return "timeout"
    if isinstance(exc, requests.RequestException):
        return "network"
    return "internal"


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
        r = _request("GET", doc_url(col_path), params=params)
        if r.status_code == 404:
            return docs
        r.raise_for_status()
        data = r.json()
        docs.extend(from_fs_doc(d) for d in data.get("documents", []))
        token = data.get("nextPageToken")
        if not token:
            return docs


def fs_get(doc_path):
    r = _request("GET", doc_url(doc_path))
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
    r = _request("PATCH", doc_url(doc_path), params=params, json=body)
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
    r = _request("POST", doc_url(col_path), json={"fields": {k: to_fs_value(v) for k, v in fields.items()}})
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
    r = _request("POST", doc_url(parent_path) + ":runQuery", json=query)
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


def real_date(value):
    try:
        datetime.strptime(value, "%Y-%m-%d")
    except (TypeError, ValueError):
        return False
    return True


def valid_date(value):
    return isinstance(value, str) and bool(DATE_RE.match(value)) and real_date(value)


def path_dates_ok(path):
    return all(real_date(d) for d in re.findall(DATE, path))


def int_arg(value, default, lo, hi):
    """요청 본문의 정수 값. 숫자가 아니면 ValueError, 범위 밖이면 잘라 낸다."""
    if value is None or value == "":
        return default
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        raise ValueError("not a number")
    if isinstance(value, float) and not value.is_integer():
        raise ValueError("not an integer")
    n = int(value)  # 숫자가 아닌 문자열이면 ValueError
    return min(max(n, lo), hi)


def parse_versions(value):
    """클라이언트가 아는 사본 문서 버전 {경로: updateTime}. 형식이 틀리면 None."""
    if value is None:
        return {}
    if not isinstance(value, dict) or len(value) > MAX_VERSIONS:
        return None
    out = {}
    for path, ut in value.items():
        if not isinstance(path, str) or not DOC_RE.match(path) or not isinstance(ut, str) or not TS_RE.match(ut):
            return None
        out[path] = ut
    return out


def valid_id(value):
    return isinstance(value, str) and 0 < len(value) <= 300 and "/" not in value and value.strip() == value


def empty_copy_result():
    return {"written": {}, "newer": {}, "failed": []}


def write_copies(targets, fields, versions):
    """사본 문서들을 조건부로 쓴다.

    targets: [(경로, 지금 문서 또는 None)]. 문서가 없으면 '없을 때만' 만든다.
    문서가 있으면 클라이언트가 아는 버전(versions[경로])과 지금 updateTime이 같을 때만
    그 updateTime을 조건으로 덮어쓴다. 모르는 버전이면 쓰지 않고 newer로 돌려준다
    (다른 기기가 적은 항목을 조용히 지우지 않는다).
    """
    out = empty_copy_result()
    for path, doc in targets:
        try:
            if doc is None:
                new = fs_write(path, fields, expect={"exists": False})
            elif versions.get(path) and update_key(versions[path]) == doc["_uk"]:
                new = fs_write(path, fields, expect={"updateTime": doc["_ut"]})
            else:
                out["newer"][path] = doc
                continue
            out["written"][path] = new["_ut"]
        except Conflict:
            # 목록을 읽은 뒤에 바뀌었다 → 최신 문서를 돌려준다.
            try:
                current = fs_get(path)
            except requests.RequestException:
                current = None
            if current is not None:
                out["newer"][path] = current
            else:
                out["failed"].append(path)
        except requests.RequestException:
            app.logger.exception("copy write failed: %s", path)
            out["failed"].append(path)
    return out


def _copy_lock(col_path, nickname):
    digest = hashlib.sha1(f"{col_path}|{nickname}".encode()).digest()
    return _copy_locks[digest[0] % len(_copy_locks)]


def sync_duplicates(col_path, uid, nickname, fields, versions, include_self=False):
    """원본 syncDuplicateNicknameDocs — 같은 닉네임의 다른 uuid 문서도 같은 내용으로.

    include_self: 주간 legacy 키 컬렉션처럼 내 uid 문서도 사본인 경우.
    """
    if not nickname:
        return empty_copy_result()
    with _copy_lock(col_path, nickname):
        docs = fs_list(col_path)
        targets = [
            (f"{col_path}/{d['id']}", d)
            for d in docs
            if d["id"] != uid and UUID_RE.match(d["id"]) and d.get("nickname") == nickname
        ]
        if include_self:
            mine = next((d for d in docs if d["id"] == uid), None)
            targets.insert(0, (f"{col_path}/{uid}", mine))
        return write_copies(targets, fields, versions)


def run_side_writes(jobs):
    """부수 쓰기를 쓰기 풀에서 돌리고 사본 결과를 모은다. 실패는 본 저장 결과에 영향을 주지 않는다."""
    result = empty_copy_result()
    if not jobs:
        return result
    futures = {_write_pool.submit(fn, *args): args for fn, *args in jobs}
    done, pending = wait(futures, timeout=SIDE_DEADLINE)
    for f in pending:
        f.cancel()  # 아직 시작 못 한 쓰기는 버린다(이미 도는 것은 각자 timeout으로 끝난다).
        app.logger.warning("side write timed out")
    for f in done:
        try:
            value = f.result()
        except Exception:
            app.logger.exception("side write failed")
            continue
        if isinstance(value, dict) and "written" in value:
            result["written"].update(value["written"])
            result["newer"].update(value["newer"])
            result["failed"].extend(value["failed"])
    return result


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
    if not all(path_dates_ok(p) for p in lists + history + docs):
        return bad("bad_path")

    notices = body.get("notices")
    if notices is not None and not valid_date(notices):
        return bad("bad_path")

    tasks = [("lists", p, _read_pool.submit(read_list, p)) for p in lists]
    tasks += [("lists", p, _read_pool.submit(read_list, p, True)) for p in history]
    tasks += [("docs", p, _read_pool.submit(fs_get, p)) for p in docs]
    if notices is not None:
        tasks.append(("notices", notices_path(notices),
                      _read_pool.submit(fs_recent, f"daily/{notices}", "notifications", "createdAt", NOTICE_LIMIT)))
    out = {"ok": True, "lists": {}, "docs": {}, "errors": []}
    deadline = time.monotonic() + TIMEOUT * 3
    for group, path, fut in tasks:
        try:
            result = fut.result(timeout=max(0.0, deadline - time.monotonic()))
            if group == "notices":
                out["notices"] = result
            else:
                out[group][path] = result
        except Exception as exc:  # 한 경로가 실패해도 나머지는 돌려준다.
            fut.cancel()
            if not isinstance(exc, requests.RequestException):
                app.logger.exception("batch read failed: %s", path)
            out["errors"].append({"path": path, "error": public_error(exc)})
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
    versions = parse_versions(body.get("versions"))
    if versions is None:
        return bad("bad_versions")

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
            side.append((sync_duplicates, col, uid, nickname, fields, versions))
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
            side.append((sync_duplicates, f"weekly/{week}/users", uid, nickname, fields, versions))
        if legacy != week and not primary_only:
            # legacy 키의 내 문서도 사본이다 — 같은 조건부 규칙으로(원본 앱이 거기에만 적었을 수 있다).
            side.append((sync_duplicates, f"weekly/{legacy}/users", uid, nickname, fields, versions, True))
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
        side.append((sync_duplicates, "events", uid, nickname, fields, versions))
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
        doc = fs_write(path, fields, expect=expect)
    except Conflict:
        try:
            current = fs_get(path)
        except requests.RequestException as exc:
            app.logger.warning("conflict read failed: %s", exc)
            return bad(f"read_failed: {public_error(exc)}", 502)
        return jsonify(ok=False, conflict=True, doc=current)
    except requests.RequestException as exc:
        app.logger.warning("save failed: %s", exc)
        return bad(f"write_failed: {public_error(exc)}", 502)

    if kind == "challenges":
        with _challenges_lock:
            _challenges_cache["at"] = 0.0
    dups = run_side_writes(side)
    return jsonify(ok=True, doc=doc, dups=dups)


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
        app.logger.warning("presence failed: %s", exc)
        return bad(f"presence_failed: {public_error(exc)}", 502)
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
        app.logger.warning("notify failed: %s", exc)
        return bad(f"notify_failed: {public_error(exc)}", 502)
    return jsonify(ok=True, doc=doc)


@app.get("/api/load")
def load():
    return jsonify(ok=True, project=PROJECT_ID)


def challenges_snapshot():
    """청크 요청이 연달아 와도 컬렉션은 CHALLENGES_TTL 동안 한 번만 읽는다(같은 순서도 보장)."""
    with _challenges_lock:
        if _challenges_cache["docs"] is not None and time.time() - _challenges_cache["at"] < CHALLENGES_TTL:
            return _challenges_cache["docs"]
    docs = fs_list("challenges")
    with _challenges_lock:
        _challenges_cache.update(at=time.time(), docs=docs)
    return docs


@app.post("/api/challenges_chunk")
def challenges_chunk():
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        body = {}
    try:
        doc_idx = int_arg(body.get("docIndex"), 0, 0, 100_000)
        offset = int_arg(body.get("offset"), 0, 0, 1_000_000)
        limit = int_arg(body.get("limit"), 8, 1, 15)
    except (TypeError, ValueError):
        return bad("bad_value")
    try:
        docs = challenges_snapshot()
    except requests.RequestException as exc:
        app.logger.warning("challenges list failed: %s", exc)
        return bad(f"challenges_failed: {public_error(exc)}", 502)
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


# ───────── 표지 이미지 프록시 ─────────
# 아무 주소나 대신 받아 주면 서버 안쪽(사설망·클라우드 메타데이터 등)을 들여다보는 통로가
# 된다(SSRF). 그래서: http/https·기본 포트만, 이름을 풀어 공인 IP일 때만, 확인한 그 IP로
# 직접 연결(DNS 바꿔치기 방지), 리다이렉트는 매번 같은 검사를 다시 하며 최대 3번,
# image/*(SVG 제외)만, 크기와 전체 시간에 한도를 둔다.
# TODO_ROOM_IMG_HOSTS(쉼표 목록)를 주면 그 호스트(와 하위 도메인)만 허용한다.
IMG_MAX_BYTES = 5 * 1024 * 1024
IMG_DEADLINE = 8
IMG_MAX_REDIRECTS = 3
IMG_TIMEOUT = urllib3.Timeout(connect=3.0, read=5.0)
IMG_ALLOWED_HOSTS = tuple(
    h.strip().lower().lstrip(".") for h in os.environ.get("TODO_ROOM_IMG_HOSTS", "").split(",") if h.strip()
)
IMG_DEFAULT_PORTS = {"http": 80, "https": 443}


class ImageRejected(Exception):
    def __init__(self, status):
        super().__init__(status)
        self.status = status


def img_host_allowed(host):
    if not IMG_ALLOWED_HOSTS:
        return True
    return any(host == h or host.endswith("." + h) for h in IMG_ALLOWED_HOSTS)


def ip_is_public(ip):
    ip = ipaddress.ip_address(ip)
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return ip.is_global and not ip.is_multicast


def resolve_public(host, port):
    """host의 IP 하나. 풀린 주소 중 하나라도 공인 IP가 아니면 거절한다."""
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except (socket.gaierror, UnicodeError):
        raise ImageRejected(502)
    ips = [info[4][0] for info in infos]
    if not ips or not all(ip_is_public(ip) for ip in ips):
        raise ImageRejected(403)
    return ips[0]


def check_image_url(url):
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        raise ImageRejected(400)
    scheme = parts.scheme.lower()
    host = (parts.hostname or "").lower()
    if scheme not in IMG_DEFAULT_PORTS or not host or parts.username or parts.password:
        raise ImageRejected(400)
    if port not in (None, IMG_DEFAULT_PORTS[scheme]):
        raise ImageRejected(400)
    if not img_host_allowed(host):
        raise ImageRejected(403)
    return scheme, host, IMG_DEFAULT_PORTS[scheme], (parts.path or "/") + (f"?{parts.query}" if parts.query else "")


def _image_pool(scheme, ip, port, host):
    if scheme == "https":
        return urllib3.HTTPSConnectionPool(
            ip, port, timeout=IMG_TIMEOUT, retries=False, maxsize=1,
            cert_reqs="CERT_REQUIRED", ca_certs=certifi.where(),
            server_hostname=host, assert_hostname=host,
        )
    return urllib3.HTTPConnectionPool(ip, port, timeout=IMG_TIMEOUT, retries=False, maxsize=1)


def fetch_image(url):
    """(bytes, content-type). 거절하면 ImageRejected(상태 코드)."""
    deadline = time.monotonic() + IMG_DEADLINE
    for _ in range(IMG_MAX_REDIRECTS + 1):
        scheme, host, port, target = check_image_url(url)
        ip = resolve_public(host, port)
        pool = _image_pool(scheme, ip, port, host)
        try:
            r = pool.urlopen(
                "GET", target, redirect=False, retries=False, preload_content=False,
                headers={"Host": host, "User-Agent": "Mozilla/5.0", "Accept": "image/*"},
            )
        except urllib3.exceptions.HTTPError:
            pool.close()
            raise ImageRejected(502)
        try:
            if r.status in (301, 302, 303, 307, 308):
                location = r.headers.get("Location")
                if not location:
                    raise ImageRejected(502)
                url = urljoin(url, location)
                continue
            if r.status != 200:
                raise ImageRejected(502)
            ctype = (r.headers.get("Content-Type") or "").split(";")[0].strip().lower()
            # SVG는 스크립트를 담을 수 있다. 우리 주소로 내보내면 그 스크립트가 우리 출처에서 돈다.
            if not ctype.startswith("image/") or ctype == "image/svg+xml":
                raise ImageRejected(415)
            length = r.headers.get("Content-Length")
            if length and length.isdigit() and int(length) > IMG_MAX_BYTES:
                raise ImageRejected(413)
            chunks, size = [], 0
            for chunk in r.stream(64 * 1024):
                size += len(chunk)
                if size > IMG_MAX_BYTES:
                    raise ImageRejected(413)
                if time.monotonic() > deadline:
                    raise ImageRejected(504)
                chunks.append(chunk)
            return b"".join(chunks), ctype
        except urllib3.exceptions.HTTPError:
            raise ImageRejected(502)
        finally:
            r.release_conn()
            pool.close()
    raise ImageRejected(502)  # 리다이렉트가 너무 많다


@app.get("/api/img")
def proxy_img():
    url = (request.args.get("url") or "").strip()
    if len(url) > 2048:
        abort(400)
    try:
        content, ctype = fetch_image(url)
    except ImageRejected as exc:
        abort(exc.status)
    return Response(content, mimetype=ctype, headers={
        "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
    })


@app.get("/api/health")
def health():
    return jsonify(ok=True, project=PROJECT_ID, auth=_auth is not None)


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
