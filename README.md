# 가면의 무대

참가자 4명의 토너먼트를 관객 투표로 진행하는 프로토타입입니다. 진행 상태와 투표 기록은 한 대의 Node.js 서버가 관리합니다.

## Vercel 배포

1. Supabase `bmgw` 프로젝트에 이 저장소의 `supabase/migrations` 스키마를 적용합니다. 기존 `bmgw` 프로젝트에는 이미 적용되어 있습니다. 새 프로젝트를 만드는 경우 SQL Editor에서 마이그레이션 파일을 실행합니다.
2. Vercel에서 GitHub 저장소 `Gungmean/bmgw`를 가져옵니다. 빌드 명령과 출력 폴더, 서울 리전, 화면 경로는 `vercel.json`에 설정되어 있습니다.
3. Vercel 프로젝트의 Production 환경에 아래 서버 변수를 추가하고 배포합니다.

| 변수 | 값 |
| --- | --- |
| `SUPABASE_DB_URL` | Supabase **Connect → Transaction pooler**의 연결 문자열. 데이터베이스 비밀번호를 포함합니다. |
| `SUPABASE_DB_CA_BASE64` | Supabase **Database Settings**에서 내려받은 루트 인증서(PEM)를 Base64로 인코딩한 값 |
| `SUPABASE_URL` | Supabase 프로젝트의 HTTPS API 주소 |
| `SUPABASE_PUBLISHABLE_KEY` | Supabase 프로젝트의 publishable 키 |
| `SUPABASE_BALLOT_GATEWAY_KEY` | 투표 서버 전용 64자 랜덤 16진수 키. Supabase의 `bmgw.ballot_gateway_auth`에는 키의 SHA-256 해시만 등록합니다. |
| `ADMIN_CODE` | 쿠키 서명용 16자 이상의 랜덤 비밀키 |
| `ADMIN_LOGIN_CODE` | 관리자 로그인 코드. 비워 두면 ADMIN_CODE를 사용합니다. |
| `PUBLIC_ORIGIN` | 배포받은 공개 HTTPS 주소. 예를 들어 `https://bmgw.example.com` |

같은 공개 주소에서 `/display`, `/admin`, `/vote`를 엽니다. 투표 QR은 `PUBLIC_ORIGIN`의 `/vote`를 가리킵니다. 데이터베이스 연결 정보와 관리자 코드는 Vercel 서버 변수로만 사용합니다.

Vercel Functions는 Supabase Data API를 통해 투표를 저장합니다. 강당 화면은 짧은 간격으로 집계를 읽고, 관객 화면은 캐시되는 대결 상태를 주기적으로 읽습니다. Supabase Realtime 구독은 필요 없습니다.

[Vercel 프로젝트 가져오기](https://vercel.com/docs/git/vercel-for-github) · [Supabase 연결 문자열](https://supabase.com/docs/guides/database/connecting-to-postgres)

## 로컬 실행

Node.js 24 이상에서 실행합니다.

```powershell
npm.cmd install
npm.cmd run build
npm.cmd start
```

브라우저에서는 아래 `http://localhost:5173` 주소로 접속합니다. `index.html`을 더블클릭하면 접속 안내가 표시됩니다.

| 주소 | 용도 |
| --- | --- |
| http://localhost:5173/display | 강당 화면. 투표 QR 버튼과 전체 화면 버튼 제공 |
| http://localhost:5173/admin | 운영 화면. 실행 터미널의 관리자 코드로 로그인 |
| http://localhost:5173/vote | 관객 화면. 휴대폰에서는 강당 화면의 QR로 접속 |

QR에는 기본적으로 서버 PC의 로컬 네트워크 주소가 들어갑니다. 휴대폰에서 해당 PC로 접속 가능한 네트워크에서 사용합니다. 다른 주소를 QR에 넣으려면 서버를 실행하기 전에 `$env:PUBLIC_ORIGIN = 'https://example.com'`처럼 설정합니다. 포트는 `PORT`, 관리자 코드는 `ADMIN_CODE`로 지정할 수 있습니다.

## 리허설

1. 관리자 화면에서 시간을 지정하고 준결승 1 투표를 시작합니다. 새 대회의 기본값은 40초입니다. 기존 대회의 설정은 유지됩니다. [현장 운영 안내](EVENT.md)를 참고하세요.
2. 관객 화면에서 후보 한 명을 선택하고 제출합니다. 같은 브라우저의 제출 내역은 새로고침 후에도 유지됩니다.
3. 카운트다운이 끝나면 자동 마감합니다. 관리자는 일찍 마감할 수 있습니다. 투표 중에는 결과 공개와 전체 초기화가 차단됩니다.
4. 마감한 득표수를 공개하고 다음 대결로 넘어갑니다. 동점이거나 접수된 표가 없으면 재투표하세요. 승자가 있어도 다음 대결로 넘어가기 전에 **재투표 준비**를 누르고 확인하면 현재 대결만 다시 진행할 수 있습니다. 예시가 표시 중이면 먼저 **예시 종료**를 누르세요.
5. 준결승 승자 두 명이 결승에 자동 배정됩니다.

관리자 화면의 **예시 투표수**에서 두 후보의 숫자를 입력하고 **예시 투표수 공개**를 누르면 강당 화면에서 공개 연출을 볼 수 있습니다. 예시 투표수는 실제 집계 및 대진표에 반영되지 않으며, **예시 종료**로 표시를 끌 수 있습니다.

강당 화면에서 **소리 켜기**를 눌러 **소리 켜짐**을 확인하세요. 예시와 실제 투표수 공개 모두 제목이 뜬 뒤 1.183초에 원본 음원 재생을 시작하고 10초에 최종 득표수를 표시합니다. **막판 집계 속도**는 앞선 후보만 올라가는 구간에 적용됩니다. 최종 공개 시점과 음원 재생 속도는 고정됩니다.

강당 화면은 접수된 한 표마다 흰 불을 하나 켭니다. 결과를 공개하면 득표수가 올라가는 순서에 맞춰 왼쪽 후보의 표는 빨강, 오른쪽 후보의 표는 파랑으로 바뀝니다.

참가자 이름은 `candidates.js`에서 수정합니다. 투표 데이터는 기본값으로 `.data/stage.sqlite`에 저장됩니다.

화면에는 KBL 점프체와 코트체를 사용합니다. 업로드된 TTF를 웹용 WOFF2로 변환해 `public/fonts`에 두었습니다. [KBL 공식 서체 안내](https://m.kbl.or.kr/intro/font)

관객 인증은 쿠키 기반이므로 1인 1표 확인 범위는 같은 브라우저입니다. 다른 기기나 브라우저의 동일 사용자를 식별하려면 별도의 투표권 발급이 필요합니다. 로컬 실행 시에는 관리 PC가 서버이고, 배포 버전은 Vercel과 Supabase를 사용합니다. 행사 전에는 강당 인터넷과 방화벽 설정을 확인하고 실제 좌석에서 QR 접속과 동시 투표를 리허설하세요.
