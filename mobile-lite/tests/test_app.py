"""app.py 테스트 — Firestore REST를 메모리 가짜로 바꿔 돌린다.

    pip install -r mobile-lite/requirements.txt
    python -m unittest discover -s mobile-lite/tests
"""

import json
import os
import sys
import unittest
from unittest import mock
from urllib.parse import unquote

import requests

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import app as lite  # noqa: E402

UID_A = "11111111-1111-4111-8111-111111111111"
UID_B = "22222222-2222-4222-8222-222222222222"
DAY = "2026-12-14"


class FakeFirestore:
    """documents REST의 아주 작은 부분: 문서 읽기/목록/쓰기(전제 조건 포함)/만들기."""

    def __init__(self):
        self.docs = {}
        self.clock = 0
        self.writes = []

    def _ut(self):
        self.clock += 1
        return f"2026-12-14T00:00:{self.clock // 1000:02d}.{self.clock % 1000:03d}000Z"

    def put(self, path, data):
        self.docs[path] = {"name": f"projects/p/databases/(default)/documents/{path}",
                           "fields": {k: lite.to_fs_value(v) for k, v in data.items()},
                           "updateTime": self._ut()}
        return self.docs[path]["updateTime"]

    def todos(self, path):
        return lite.from_fs_doc(self.docs[path]).get("todos")

    @staticmethod
    def _resp(status, body, url):
        r = requests.Response()
        r.status_code = status
        r._content = json.dumps(body).encode()
        r._content_consumed = True
        r.url = url
        return r

    def _err(self, status, code, url):
        return self._resp(status, {"error": {"code": status, "status": code}}, url)

    def __call__(self, method, url, params=None, json=None, **_):
        path = "/".join(unquote(seg) for seg in url[len(lite.FS_BASE) + 1:].split("/"))
        params = list(params.items()) if isinstance(params, dict) else list(params or [])
        is_doc = len(path.split("/")) % 2 == 0
        if method == "GET" and is_doc:
            doc = self.docs.get(path)
            return self._resp(200, doc, url) if doc else self._err(404, "NOT_FOUND", url)
        if method == "GET":
            depth = len(path.split("/")) + 1
            docs = [d for p, d in sorted(self.docs.items())
                    if p.startswith(path + "/") and len(p.split("/")) == depth]
            return self._resp(200, {"documents": docs}, url)
        if method == "PATCH":
            pd = dict(params)
            current = self.docs.get(path)
            if pd.get("currentDocument.exists") == "false" and current:
                return self._err(409, "ALREADY_EXISTS", url)
            if "currentDocument.updateTime" in pd:
                if not current:
                    return self._err(404, "NOT_FOUND", url)
                if current["updateTime"] != pd["currentDocument.updateTime"]:
                    return self._err(400, "FAILED_PRECONDITION", url)
            mask = [v for k, v in params if k == "updateMask.fieldPaths"]
            fields = dict(current["fields"]) if (mask and current) else {}
            fields.update(json["fields"])
            self.docs[path] = {"name": f"projects/p/databases/(default)/documents/{path}",
                               "fields": fields, "updateTime": self._ut()}
            self.writes.append(path)
            return self._resp(200, self.docs[path], url)
        if method == "POST" and path.endswith(":runQuery"):
            return self._resp(200, [], url)
        if method == "POST":
            self.clock += 1
            new_path = f"{path}/auto{self.clock}"
            self.docs[new_path] = {"name": f"x/{new_path}", "fields": json["fields"], "updateTime": self._ut()}
            return self._resp(200, self.docs[new_path], url)
        raise AssertionError(method)


class SaveCopiesTest(unittest.TestCase):
    def setUp(self):
        self.fs = FakeFirestore()
        patcher = mock.patch.object(lite, "_request", self.fs)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.client = lite.app.test_client()

    def save(self, **extra):
        body = {"kind": "daily", "uid": UID_A, "nickname": "날", "avatar": "", "day": DAY,
                "value": [{"id": 1, "text": "mine"}], "expect": {"exists": False}}
        body.update(extra)
        return self.client.post("/api/save", json=body)

    def test_unknown_duplicate_is_not_overwritten(self):
        col = f"daily/{DAY}/users"
        self.fs.put(f"{col}/{UID_B}", {"nickname": "날", "todos": [{"id": 9, "text": "other device"}]})
        res = self.save().get_json()
        self.assertTrue(res["ok"])
        self.assertEqual(self.fs.todos(f"{col}/{UID_B}"), [{"id": 9, "text": "other device"}])
        self.assertIn(f"{col}/{UID_B}", res["dups"]["newer"])
        self.assertEqual(res["dups"]["written"], {})

    def test_known_duplicate_is_overwritten_conditionally(self):
        col = f"daily/{DAY}/users"
        ut = self.fs.put(f"{col}/{UID_B}", {"nickname": "날", "todos": []})
        res = self.save(versions={f"{col}/{UID_B}": ut}).get_json()
        self.assertEqual(self.fs.todos(f"{col}/{UID_B}"), [{"id": 1, "text": "mine"}])
        self.assertIn(f"{col}/{UID_B}", res["dups"]["written"])
        self.assertEqual(res["dups"]["newer"], {})

    def test_stale_version_returns_newer(self):
        col = f"daily/{DAY}/users"
        old = self.fs.put(f"{col}/{UID_B}", {"nickname": "날", "todos": []})
        self.fs.put(f"{col}/{UID_B}", {"nickname": "날", "todos": [{"id": 9, "text": "new"}]})
        res = self.save(versions={f"{col}/{UID_B}": old}).get_json()
        self.assertEqual(self.fs.todos(f"{col}/{UID_B}"), [{"id": 9, "text": "new"}])
        self.assertIn(f"{col}/{UID_B}", res["dups"]["newer"])

    def test_race_between_list_and_write_returns_newer(self):
        col = f"daily/{DAY}/users"
        ut = self.fs.put(f"{col}/{UID_B}", {"nickname": "날", "todos": []})
        real_list = lite.fs_list

        def list_then_change(path):
            docs = real_list(path)
            if path == col:
                self.fs.put(f"{col}/{UID_B}", {"nickname": "날", "todos": [{"id": 5, "text": "raced"}]})
            return docs

        with mock.patch.object(lite, "fs_list", list_then_change):
            res = self.save(versions={f"{col}/{UID_B}": ut}).get_json()
        self.assertEqual(self.fs.todos(f"{col}/{UID_B}"), [{"id": 5, "text": "raced"}])
        self.assertIn(f"{col}/{UID_B}", res["dups"]["newer"])

    def test_weekly_legacy_own_doc_follows_same_rule(self):
        week, legacy = "2026-12-14", "2026-12-13"
        own_legacy = f"weekly/{legacy}/users/{UID_A}"
        self.fs.put(own_legacy, {"nickname": "날", "todos": [{"id": 7, "text": "from main app"}]})
        body = dict(kind="weekly", week=week, legacyWeek=legacy)
        res = self.save(**body).get_json()
        self.assertIn(own_legacy, res["dups"]["newer"])
        self.assertEqual(self.fs.todos(own_legacy), [{"id": 7, "text": "from main app"}])
        ut = res["dups"]["newer"][own_legacy]["_ut"]
        res = self.save(**body, expect={"updateTime": res["doc"]["_ut"]}, versions={own_legacy: ut}).get_json()
        self.assertIn(own_legacy, res["dups"]["written"])
        self.assertEqual(self.fs.todos(own_legacy), [{"id": 1, "text": "mine"}])

    def test_weekly_legacy_own_doc_created_when_missing(self):
        res = self.save(kind="weekly", week="2026-12-14", legacyWeek="2026-12-13").get_json()
        self.assertIn(f"weekly/2026-12-13/users/{UID_A}", res["dups"]["written"])

    def test_primary_only_skips_copies(self):
        col = f"daily/{DAY}/users"
        ut = self.fs.put(f"{col}/{UID_B}", {"nickname": "날", "todos": []})
        res = self.save(primaryOnly=True, versions={f"{col}/{UID_B}": ut}).get_json()
        self.assertEqual(res["dups"]["written"], {})
        self.assertEqual(self.fs.todos(f"{col}/{UID_B}"), [])

    def test_bad_versions_rejected(self):
        self.assertEqual(self.save(versions={"../../x": "nope"}).status_code, 400)
        self.assertEqual(self.save(versions=["x"]).status_code, 400)

    def test_errors_do_not_leak_firestore_url(self):
        def boom(*_a, **_k):
            raise requests.ConnectionError(f"failed to reach {lite.FS_BASE}/daily")

        with mock.patch.object(lite, "_request", boom):
            res = self.save()
            batch = self.client.post("/api/batch", json={"lists": [f"daily/{DAY}/users"]})
        self.assertEqual(res.status_code, 502)
        self.assertNotIn("googleapis", res.get_data(as_text=True))
        self.assertNotIn("projects/", res.get_data(as_text=True))
        self.assertNotIn("googleapis", batch.get_data(as_text=True))
        self.assertEqual(batch.get_json()["errors"][0]["error"], "network")


class ValidationTest(unittest.TestCase):
    def setUp(self):
        self.fs = FakeFirestore()
        patcher = mock.patch.object(lite, "_request", self.fs)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.client = lite.app.test_client()
        lite._challenges_cache.update(at=0.0, docs=None)

    def test_dates(self):
        self.assertTrue(lite.valid_date("2026-12-14"))
        for bad in ["2026-13-45", "2026-02-30", "2026-00-10", "2026-1-01", None, 20261214]:
            self.assertFalse(lite.valid_date(bad), bad)
        res = self.client.post("/api/batch", json={"lists": ["daily/2026-13-45/users"]})
        self.assertEqual(res.status_code, 400)
        res = self.client.post("/api/batch", json={"lists": ["daily/2026-02-30/users"]})
        self.assertEqual(res.status_code, 400)

    def test_challenges_chunk_rejects_non_numbers(self):
        for body in [{"docIndex": "abc"}, {"offset": [1]}, {"limit": {"x": 1}}, {"docIndex": 1.5}, {"limit": True}]:
            self.assertEqual(self.client.post("/api/challenges_chunk", json=body).status_code, 400, body)
        self.assertEqual(self.client.post("/api/challenges_chunk", data="[1,2]",
                                          content_type="application/json").status_code, 200)

    def test_challenges_chunk_reads_collection_once(self):
        self.fs.put(f"challenges/{UID_A}", {"nickname": "a", "challenges": [{"id": i} for i in range(20)]})
        calls = []
        real = lite.fs_list

        def counting(path):
            calls.append(path)
            return real(path)

        with mock.patch.object(lite, "fs_list", counting):
            first = self.client.post("/api/challenges_chunk", json={"limit": 15}).get_json()
            second = self.client.post("/api/challenges_chunk", json={"offset": first["nextOffset"]}).get_json()
        self.assertEqual(len(first["items"]), 15)
        self.assertEqual(len(second["items"]), 5)
        self.assertEqual(calls, ["challenges"])


class ImageProxyTest(unittest.TestCase):
    def setUp(self):
        self.client = lite.app.test_client()

    def status(self, url):
        return self.client.get("/api/img", query_string={"url": url}).status_code

    def test_rejects_bad_schemes_ports_and_userinfo(self):
        for url in ["file:///etc/passwd", "ftp://x/a.png", "http://a@example.com/x.png",
                    "http://example.com:8080/x.png", "gopher://x", "", "http://"]:
            self.assertEqual(self.status(url), 400, url)

    def test_rejects_private_addresses(self):
        for ip in ["127.0.0.1", "10.0.0.5", "169.254.169.254", "192.168.1.1", "::1", "::ffff:127.0.0.1", "fd00::1"]:
            infos = [(None, None, None, "", (ip, 80))]
            with mock.patch.object(lite.socket, "getaddrinfo", return_value=infos):
                self.assertEqual(self.status("http://cover.example.com/a.jpg"), 403, ip)

    def test_rejects_if_any_resolved_address_is_private(self):
        infos = [(None, None, None, "", ("93.184.216.34", 80)), (None, None, None, "", ("10.0.0.1", 80))]
        with mock.patch.object(lite.socket, "getaddrinfo", return_value=infos):
            self.assertEqual(self.status("http://cover.example.com/a.jpg"), 403)

    def test_allowlist(self):
        with mock.patch.object(lite, "IMG_ALLOWED_HOSTS", ("example.com",)):
            self.assertTrue(lite.img_host_allowed("img.example.com"))
            self.assertFalse(lite.img_host_allowed("badexample.com"))
            self.assertEqual(self.status("https://evil.test/a.png"), 403)

    def _serve(self, responses):
        """공인 IP로 보이게 하고, 실제로는 이 테스트 안의 가짜 응답을 돌려준다."""
        infos = [(None, None, None, "", ("93.184.216.34", 80))]
        seen = []

        class FakeResp:
            def __init__(self, status, headers, body):
                self.status, self.headers, self._body = status, headers, body

            def stream(self, _n):
                yield self._body

            def release_conn(self):
                pass

        class FakePool:
            def __init__(self, *a, **k):
                pass

            def urlopen(self, method, target, **kw):
                seen.append((kw["headers"]["Host"], target, kw["redirect"]))
                return FakeResp(*responses.pop(0))

            def close(self):
                pass

        return seen, mock.patch.multiple(
            lite, _image_pool=lambda *a: FakePool(),
        ), mock.patch.object(lite.socket, "getaddrinfo", return_value=infos)

    def test_serves_image_and_follows_redirect_with_recheck(self):
        responses = [(302, {"Location": "https://cdn.example.org/b.png"}, b""),
                     (200, {"Content-Type": "image/png"}, b"\x89PNG")]
        seen, p1, p2 = self._serve(responses)
        with p1, p2:
            res = self.client.get("/api/img", query_string={"url": "http://cover.example.com/a.jpg?x=1"})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.data, b"\x89PNG")
        self.assertEqual(res.headers["X-Content-Type-Options"], "nosniff")
        self.assertEqual(seen, [("cover.example.com", "/a.jpg?x=1", False), ("cdn.example.org", "/b.png", False)])

    def test_redirect_to_private_is_rejected(self):
        responses = [(302, {"Location": "http://internal.example/x"}, b"")]
        seen, p1, _ = self._serve(responses)
        answers = iter([[(None, None, None, "", ("93.184.216.34", 80))], [(None, None, None, "", ("10.1.2.3", 80))]])
        with p1, mock.patch.object(lite.socket, "getaddrinfo", side_effect=lambda *a, **k: next(answers)):
            self.assertEqual(self.status("http://cover.example.com/a.jpg"), 403)

    def test_rejects_svg_html_and_oversize(self):
        cases = [((200, {"Content-Type": "image/svg+xml"}, b"<svg/>"), 415),
                 ((200, {"Content-Type": "text/html"}, b"<html>"), 415),
                 ((200, {"Content-Type": "image/png", "Content-Length": str(10**8)}, b""), 413),
                 ((200, {"Content-Type": "image/png"}, b"x" * (lite.IMG_MAX_BYTES + 1)), 413)]
        for response, expected in cases:
            _, p1, p2 = self._serve([response])
            with p1, p2:
                self.assertEqual(self.status("http://cover.example.com/a.jpg"), expected, response[1])

    def test_too_many_redirects(self):
        loop = [(302, {"Location": "http://cover.example.com/a.jpg"}, b"")] * 5
        _, p1, p2 = self._serve(loop)
        with p1, p2:
            self.assertEqual(self.status("http://cover.example.com/a.jpg"), 502)


class FirebaseAuthTest(unittest.TestCase):
    def setUp(self):
        import tempfile
        self.tmp = tempfile.mkdtemp()
        self.path = os.path.join(self.tmp, "auth.json")
        self.calls = []

    def fake_post(self, responses):
        def post(url, params=None, json=None, data=None, timeout=None):
            self.calls.append((url.split("/")[-1], params, json, data))
            status, body = responses.pop(0)
            r = requests.Response()
            r.status_code = status
            r._content = __import__("json").dumps(body).encode()
            r.url = url
            return r
        return post

    def test_sign_up_then_reuse_then_refresh_from_file(self):
        signup = (200, {"idToken": "id1", "refreshToken": "rt1", "localId": "u1", "expiresIn": "3600"})
        refresh = (200, {"id_token": "id2", "refresh_token": "rt2", "user_id": "u1", "expires_in": "3600"})
        with mock.patch.object(lite.requests, "post", self.fake_post([signup, refresh])):
            a = lite.FirebaseAuth("KEY", self.path)
            self.assertEqual(a.token(), "id1")
            self.assertEqual(a.token(), "id1")  # 아직 유효하면 다시 부르지 않는다
            self.assertEqual(oct(os.stat(self.path).st_mode & 0o777), "0o600")
            b = lite.FirebaseAuth("KEY", self.path)  # 재시작: 파일의 refresh token으로 이어 간다
            self.assertEqual(b.token(), "id2")
        self.assertTrue(self.calls[0][0].startswith("accounts:signUp"))
        self.assertEqual(self.calls[1][0], "token")
        self.assertEqual(self.calls[1][3]["refresh_token"], "rt1")
        self.assertEqual(self.calls[0][1], {"key": "KEY"})

    def test_dead_refresh_token_signs_up_again(self):
        with open(self.path, "w") as f:
            f.write('{"refreshToken": "dead"}')
        responses = [(400, {"error": {"message": "TOKEN_EXPIRED"}}),
                     (200, {"idToken": "id9", "refreshToken": "rt9", "localId": "u9"})]
        with mock.patch.object(lite.requests, "post", self.fake_post(responses)):
            self.assertEqual(lite.FirebaseAuth("KEY", self.path).token(), "id9")

    def test_requests_carry_token_and_retry_on_401(self):
        seen = []

        class FakeSession:
            def request(self, method, url, headers=None, **kw):
                seen.append(headers.get("Authorization"))
                r = requests.Response()
                r.status_code = 401 if len(seen) == 1 else 200
                r.raw = __import__("io").BytesIO(b"{}")
                return r

        auth = mock.Mock()
        auth.token.side_effect = lambda force=False: "fresh" if force else "stale"
        with mock.patch.object(lite, "_auth", auth), mock.patch.object(lite, "_session", lambda: FakeSession()):
            r = lite._request("GET", "https://example.invalid/x")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(seen, ["Bearer stale", "Bearer fresh"])

    def test_no_api_key_sends_no_header(self):
        with mock.patch.object(lite, "_auth", None):
            self.assertEqual(lite._auth_headers(), {})


if __name__ == "__main__":
    unittest.main()
