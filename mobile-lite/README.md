# TO-DO ROOM 모바일 라이트 (Flask)

원본 React 앱(`../src`)의 **모바일 화면과 동작을 그대로** 옮긴 가벼운 버전이다.
Firebase SDK 없이 Flask 서버가 Firestore REST를 대신 불러 주고, 화면은 `index.html`
한 파일(외부 라이브러리 없음)이 그린다. 같은 Firestore 문서를 읽고 쓰므로 원본 앱과
섞어 써도 된다.

## 파일

| 파일 | 역할 |
| --- | --- |
| `app.py` | Firestore REST 통로. `/api/batch`(읽기), `/api/save`(내 문서 저장), `/api/presence`(오늘 접속 표시), `/api/notify`(완수 알림) |
| `index.html` | **빌드 결과물.** 직접 고치지 말 것 |
| `build.py` | `index.html` 생성기. 원본 `src/*.js` 로직 모듈, `App.jsx`의 순수 함수, `App.css`를 그대로 가져와 `client/*.js`와 묶는다 |
| `client/core.js` | 상태·동기화(저장 대기열, 충돌 시 재적용, 이월/주간 리셋/내일 예약 이동 등 원본 흐름) |
| `client/view.js` | 화면 그리기(원본과 같은 마크업·클래스) |
| `client/events.js` | 버튼/입력 처리(원본 핸들러와 같은 동작) |
| `bg.jpg` | 배경 이미지(`index.html` 옆에 있어야 한다) |

## 실행

```bash
pip install -r requirements.txt
python app.py            # http://localhost:5000  (PORT 환경 변수로 바꿀 수 있다)
```

`index.html`/`bg.jpg`를 정적 호스팅에 두고 `/api/*`만 Flask로 보내는 구성도 된다
(화면은 `api/...` 상대 경로로 호출한다).

환경 변수

- `PORT` — 기본 5000
- `TODO_ROOM_PROJECT_ID` — Firestore 프로젝트 id (기본 `todo-room-dfb69`)
- `TODO_ROOM_FS_BASE` — Firestore REST documents 주소 전체를 바꿀 때(테스트용 가짜 서버 등)
- `TODO_ROOM_API_KEY` — Firebase 웹 API 키(원본 앱의 `VITE_FIREBASE_API_KEY`와 같은 값). 주면 서버가
  Firebase 익명 로그인을 하고 모든 Firestore 요청에 ID 토큰을 붙인다(401이면 새 토큰으로 한 번 더).
  Firestore 규칙을 "로그인한 요청만"으로 바꾸기 **전에** 꼭 넣어야 한다. `/api/health`의 `auth`로 확인.
- `TODO_ROOM_AUTH_FILE` — 익명 로그인 refresh token을 남길 파일(기본 `mobile-lite/.firebase-auth.json`,
  권한 600, git 제외). 재시작해도 같은 익명 계정으로 이어 간다.
- `TODO_ROOM_IMG_HOSTS` — 표지 프록시(`/api/img`)가 받아 올 호스트를 쉼표로 제한할 때(하위 도메인 포함).
  비워 두면 어느 호스트든 받되, 공인 IP·http/https 기본 포트·`image/*`(SVG 제외)·5MB·8초 안쪽만 허용한다.

## 테스트

```bash
python -m unittest discover -s mobile-lite/tests   # Firestore는 메모리 가짜로 대신한다
```

## 원본이 바뀌었을 때

```bash
python3 mobile-lite/build.py
```

원본 로직 모듈과 `App.jsx`의 순수 함수(날짜 키, 멤버 병합, 배지 등), `App.css`를 다시
가져오므로 규칙 변경이 그대로 따라온다. 함수 이름이 바뀌거나 JSX가 섞이면 빌드가
멈추고 이유를 알려 준다.

## 원본과 다른 점

- 화면은 모바일 한 줄 배치만 쓴다(데스크톱 넓은 화면 그리드 규칙은 뺐다).
- 퀴즈 탭은 원본 앱 링크로 대신한다.
- 실시간 구독 대신 12초마다 새로 읽는다. 저장은 문서의 updateTime을 확인한 뒤에만
  쓰고, 그 사이 다른 기기가 바꿨으면 최신 문서 위에 내 조작을 다시 얹어 저장한다.
- 같은 닉네임의 다른 uid 문서와 주간 legacy 키 문서(사본)도 원본처럼 함께 맞추지만, 원본과 달리
  덮어쓰기 전에 버전을 확인한다. 클라이언트가 아는 버전(`versions`)일 때만 조건부로 쓰고, 모르는
  내용이 있으면 쓰지 않고 돌려준다(`dups.newer`). 클라이언트는 그 내용을 내 목록에 병합(새 항목은
  붙이고, 지우기는 옮기지 않는다)한 뒤 다시 저장해 사본을 맞춘다.
- 멤버 카드의 지난 기록은 최근 40일만 읽는다. 관리자용 유령 계정 정리·자동 백업은 없다.
- 원본이 9/27에 뺀 **완수 알림**을 되살렸다(웹사이트도 같이). 오늘·주간·루틴(detail 포함)을 완료로
  넘기면 `daily/<날짜>/notifications`에 예전과 같은 문구로 남기고, MEMBERS 아래 ACTIVITY에
  오늘 최근 3건을 보여 준다.
- **해빗 탭**(웹사이트와 같은 문서·같은 규칙, 규칙은 `src/habits.js`): 해빗마다 이번 달 칸(28~31칸)을 두고, 그날 같은 이름의 루틴이나
  오늘의 TO-DO를 완료하면 그날 칸이 저절로 채워진다(되돌리면 비워진다). 해빗은 루틴 항목을
  드롭다운으로 고르거나 이름을 적어 추가한다. 달이 바뀌면 지난달 칸은 기록 탭 "지난 해빗"으로
  가고, 해빗 목록은 새 달의 빈 칸으로 이어진다. 문서는 `habits/nick_<닉네임>`.
