# 럭키밀 자동 예약 시스템 인수인계서 (Handover Document)

> 최종 갱신: 2026-04-29 — Windows Task Scheduler + 헤드리스 백그라운드 운영 전환, 위치 필터 UI 변경(슬라이더) 대응, 모든 시각 표기 KST 로컬 통일.

## ⚠️ 운영 정책 (2026-05-12~)
- **스케줄 사이클은 절대 자동 카카오 로그인하지 않음** (`autoLogin: false`). 자동 로그인 시도가 kakao OAuth를 매번 재시작 → 사용자가 manual-login으로 저장한 세션을 무효화시키는 자체-파괴 루프 발생했음
- 사이클이 `/customer` 진입 후 헤더 못 찾으면 → Discord 알림 (6시간 rate-limit) + 사이클 종료. 사용자가 직접 재로그인:
  ```
  npm run login:a    # 계정 A 카카오 수동 로그인 + 보안검증 (캡차/2FA) 통과
  ```
- `manual-login.js` 와 scheduler 의 chromium 옵션은 **동일** (viewport 1440×900, userAgent 동일) → fingerprint 일치로 세션 안정성 확보
- Task Scheduler 가 비활성 (Disabled) 상태일 때: 수동 로그인 완료 후 `Enable-ScheduledTask -TaskName LuckyMealAuto_A` 로 재개

## 1. 프로젝트 개요
- **목표:** `luckymeal.io`에서 우선순위 가게의 잔여 슬롯을 픽업 가능 시간대 매칭하여 자동 예약~결제 + 스케줄링. 멀티 계정 인프라는 유지하지만 현재 단일 계정 A 운영.
- **계정 구성** (`index.js` 의 `ACCOUNT_CONFIGS`):
  | ACCOUNT_ID | 타겟 가게 | userDataDir | state | log |
  |------------|----------|-------------|-------|-----|
  | A | 레밍스, 세련 | `.user-data-A` | `state-A.json` | `hunt.log` |

  > 2026-05-12: 계정 B(보키베이크/페이북) 완전 제거. 페이북 결제 시 nProtect 키보드보안 검증을 playwright Chromium 에서 통과 못 해 자동화 불가. 보키베이크 슬롯은 사용자가 수동으로 잡아야 함.

- **결제 수단 (`ACCOUNT_CONFIGS.paymentMethod`)**
  | 계정 | 결제 | PIN env |
  |------|------|---------|
  | A | 신한 SOL Pay (nProtect 이미지 키패드 OCR) | `SOL_PAY_PIN_A` |

- **주요 파일:** `index.js` (단일 사이클 자동화 + 계정 분기) / `scheduler.js` (cron + 로깅 + 락 사이클 래퍼) / `state.js` (영속 상태, 계정별 파일 자동 분기) / `crypto.js` / `eng.traineddata` (5MB OCR 모델) / `run-silent.vbs` (Task Scheduler 호출, 계정 ID 인자 받음) / `register-task.ps1` (`LuckyMealAuto_A` 태스크 등록)
- **실행 (운영 권장):** Windows Task Scheduler `LuckyMealAuto_A` (10분 간격, 매일 09:00~21:50). 자세한 등록은 §3 참조.
- **실행 (수동/디버깅):**
  - 단일 사이클 1회 (CLI): `node index.js`
  - 스케줄러 즉시 1회 실행: `node scheduler.js --once`
  - 상태 조회: `node state.js show`
  - 사용자 수동 취소 반영: `node state.js cancel <weekKey>`
- **의존성:** playwright/playwright-extra/stealth, axios, dotenv, tesseract.js, jimp, node-cron

## 2. 자동화 흐름 (Step 1~9)
1. **로그인 (Step 1~2):** 카카오 ID/PW + 2FA 회피, `.user-data` 세션 재사용. **현재는 헤드리스로 동작** (run-silent.vbs가 `SCHEDULER_HEADLESS=true` 주입). 단, `.user-data` 가 비었거나 손상되면 비-headless로 한 번 생성한 뒤 헤드리스 전환해야 함. 헤드리스 사이클은 약 12~18초.
2. **필터 (Step 3~4):** 위치(집 +3km), 정렬(리뷰 많은 순), "예약 가능만" OFF. 위치 필터 UI는 2026-04-29부터 슬라이더 방식: 위치 헤더 → "수정" 버튼 → `/customer/location?mode=edit` 지도 페이지에서 `input[aria-label="검색 반경"]` (range, min=1/max=30) → "완료". React onChange 발화는 native `value` setter + `input`/`change` dispatchEvent. 현재값이 이미 3일 때 dirty 상태 강제용 4→3 라운드트립.
3. **주문내역 동기화 (Step 4.5):** 별도 탭(`auxPage`)에서 `/customer/order-history` 파싱 → "확정 대기중" 모든 주문을 `state.weeklySlots[weekKey]` 에 반영. 메인 페이지는 절대 navigate 안 함 (필터 보존).
4. **가게 탐색 (Step 5):** 우선순위 순회 (레밍스 → 세련). 각 가게마다:
   - 마우스 휠 스크롤 + scrollHeight 변화 감지로 즉시 발견
   - 예약 불가 뱃지 (`오늘 재고 없음` / `N분/시간 전 예약마감` / `N분 전 매진` / `매진` / `다음 픽업 M/D(요일) 예정` / `오늘/내일 HH:MM 픽업 예정` / `오픈 준비중`) 통합 감지 → 가게 페이지 미진입 + 다음 가게로
   - **픽업 시간 매칭** (PICKUP_WINDOWS): 결제일+1일(내일) 또는 당일(오늘) 기준으로 ISO 요일 + 사용자 윈도우(start 고정 / end+30분) 겹침 검사
   - **skipShop 정책**: 같은 가게 + 같은 픽업일 중복만 차단
   - 발견 시 5단계 클릭 폴백 (li / 카드 내부 / 마우스 좌표 / 가게명 / cursor 영역) + 네비게이션 검증
5. **예약 진행 (Step 6~7):** 동적 폴링으로 다음(1/3) → (2/3) → 결제하기 → orderConfirm 페이지의 결제하기. **쿠폰 자동 선택**: "사용가능한 쿠폰 없음" / 이미 적용 / 첫 라디오 선택 + 적용하기 자동 처리.
6. **토스 페이먼츠 (Step 8):** frame 동적 탐색 → 신한카드 선택 → Radix UI 약관 체크박스 (4단계 폴백) → 다음 → SOL Pay 클릭.
7. **결제 (Step 8~9):** `paymentMethod: 'solpay'` (신한 SOL Pay) — `<img class="kpd-image-button">` + `<div class="kpd-data">` nProtect 이미지 키패드. OCR(Jimp 전처리 + Tesseract 양 polarity) 로 숫자-위치 맵 → 좌표 클릭. PIN 입력 후 `#app_pwd.value` 길이 폴링. 멀티 결제 수단 분기 인프라(`ACCOUNT_CONFIGS.paymentMethod`)는 유지(향후 확장 대비).

## 3. 스케줄링 — Windows Task Scheduler + VBS (백그라운드 실행)
- **현재 권장**: Windows Task Scheduler가 10분마다 `run-silent.vbs` → `node scheduler.js --once` 호출. 콘솔 창 없음, 사용자 로그인 시 자동 동작.
  - 등록: `powershell -ExecutionPolicy Bypass -File register-task.ps1`
  - 트리거: 매일 09:00 시작 → 10분 간격 → 13시간 (마지막 fire 21:50). 주말(토/일) 픽업 슬롯도 잡기 위해 2026-04-30부터 7일제로 전환, 동일 시점에 야간 픽업 윈도우(21:00~22:00) 커버를 위해 13시간으로 확대
  - 확인: `Get-ScheduledTask -TaskName LuckyMealAuto | Get-ScheduledTaskInfo`
  - 수동: `Start-ScheduledTask -TaskName LuckyMealAuto`
  - 제거: `Unregister-ScheduledTask -TaskName LuckyMealAuto -Confirm:$false`
- **(레거시) node-cron**: `scheduler.js`를 콘솔로 띄워두는 방식 — 콘솔 종료 시 죽음. Task Scheduler가 더 안정적이라 비권장.
- **주간 요약**: `0 18 * * 5` 금요일 18시 — node-cron 모드에서만 동작. Task Scheduler 모드에서는 별도 처리 필요(아직 미구현 → npm run summary 수동).
- **운영 시간 가드**: scheduler.js 내부 `inOperatingHours()` — Task Scheduler가 잘못 발화해도 차단.
- **락 메커니즘**: `state.json`의 `lock = { pid, since }`. 5분 stale 만료. 동시 실행 방지.
- **--once 옵션**: 시작 즉시 1회 실행 후 종료. Task Scheduler/VBS 경유 호출 시 항상 사용.
- **로그**: `logs/hunt.log` (2026-05-04부터 단일 누적 파일, songpa/volunteer와 통일). 포맷:
  - 사이클 배너 = `=== [Cycle] YY-MM-DD(요일) HH:MM:SS 시작 (mode=cycle) ===`
  - 사이클 내부 라인 prefix = `[HH:MM:SS]` (날짜는 배너에서만 식별)
  - `[LOG]`/`[ERR]` 레벨 태그, `[Scheduler] 시작/등록 완료/...` 스타트업 배너, `[Cycle:cycle] 결과: {JSON}` 중복 라인은 노이즈 회피로 제거 (콘솔만)
  - **자동 정리** — 매 사이클 시작 시 hunt.log mtime이 자정 이전이면 truncate (당일만 보존). 기존 `scheduler-*.log` (이전 날짜 포맷 잔존) 일괄 삭제.
- **state.json 시각 필드**(`paidAt`, `history.at`, `lock.since`)는 Date 파싱 호환을 위해 `YYYY-MM-DD HH:MM:SS` 유지.
- **Discord 알림 정책 (silence)**:
  - 결제 완료 ✅: 가게명/픽업시간/state 갱신 정보 발송
  - 결제 실패 ❌: 사유 발송
  - 슬롯 없음/스킵: 무알림
  - 주간 요약: 금 18시 자동
  - 자동화 에러: 발송 (uncaughtException 포함)

## 4. 상태 관리 (`state.js` + `state.json`)
```json
{
  "weeklySlots": {
    "2026-W18": [
      {
        "shop": "레밍스",
        "pickupDate": "2026-04-28",
        "pickupTime": "21:00 ~ 21:30",
        "paidAt": "2026-04-27 16:30:00"
      },
      {
        "shop": "세련",
        "pickupDate": "2026-04-30",
        "pickupTime": "18:30 ~ 19:00",
        "paidAt": "2026-04-29 14:00:00"
      }
    ]
  },
  "history": [
    { "event": "paid", "shop": "...", "pickupDate": "...", "pickupTime": "...", "weekKey": "...", "at": "2026-04-29 14:00:00" },
    { "event": "failed", "shop": "...", "reason": "...", "at": "2026-04-29 16:11:56" },
    { "event": "cancelled", ... }
  ],
  "lock": { "pid": 12345, "since": "2026-04-29 16:11:55" },
  "lastRunAt": null
}
```
- **`weeklySlots[weekKey]` = 슬롯 배열** (2026-04-30~). 한 주에 다수의 결제(다른 가게/다른 픽업일) 가능. 동일 `shop+pickupDate` 중복은 멱등(중복 추가 안 됨). 기존 단일 객체 형식의 state.json은 read 시점에 자동으로 `[obj]` 배열로 마이그레이션.
- **모든 시각 필드** (`paidAt`, `history.at`, `lock.since`, 로그 prefix `[YYYY-MM-DD HH:mm:ss]`, 로그 파일명 `scheduler-YYYY-MM-DD.log`, 디버그 스크린샷 파일명) = KST 로컬 시각. 2026-04-29 통일.
- **weekKey** = 픽업일 기준 ISO 주차 (월~일 그 주)
- **pickupDate** = 로컬 시간 기준 `YYYY-MM-DD` (UTC 변환 시 자정이 전날로 밀리는 버그 회피 → `toLocalDateStr()` / `localDateStr()` 헬퍼)
- **pickupTime** = 시간 범위만 (`"15:00 ~ 21:30"`, 날짜 prefix 미포함)
- **API 변화**: `getWeekSlots(weekKey)` = 배열 반환(권장) / `getWeekSlot(weekKey)` = 첫 번째 슬롯만 반환(레거시 호환).
- **사용자 수동 취소**:
  - 그 주 전체: `node state.js cancel 2026-W18` → 배열 통째로 삭제 + history에 cancelled 이벤트 N건 기록
  - 1건만: `node state.js cancel 2026-W18 레밍스 2026-04-28` → 매칭 슬롯만 splice + history 1건

## 5. 픽업 가능 윈도우 (`PICKUP_WINDOWS`)
| 요일 | 시작 | 종료 |
|------|------|------|
| 월/수/금 | 21:00 | 22:00 |
| 화/목 | 18:30 | 22:00 |
| 토/일 | 00:00 | 23:59 (시간 무관) |

가게 픽업 시간이 윈도우와 **부분이라도 겹치면** 매칭 OK. 화/목 종료시간은 2026-05-07부터 19:30 → 22:00 확장 (저녁 시간대 슬롯 매칭 폭 확대).

**공휴일 처리 (2026-04-30~)**: 평일(월~금)이 공공데이터 특일 API 기준 공휴일이면 자동으로 주말(00:00~23:59) 윈도우로 분류. 공휴일 Set은 runOnce 시작 직후 (오늘+내일 월) 1회 fetch + 프로세스 캐시. `HOLIDAY_API_KEY` 미설정/API 오류 시 fallback = 요일 기반만 사용.

## 6. 환경 변수 (`.env`)
- `KAKAO_ID` / `KAKAO_PW` — 계정 A 카카오 자격 (crypto.js로 암호화)
- `SOL_PAY_PIN_A` — 신한 SOL Pay PIN (**plain text**). .env는 gitignored. 소스 하드코딩 금지(2026-05-11~)
- `DISCORD_WEBHOOK` — Discord 알림 webhook URL
- `ACCOUNT_ID` — `A` 또는 `B`. Task Scheduler가 run-silent.vbs를 통해 주입. 미설정 시 기본 `A`
- `HEADLESS` — `false` 면 비-headless (기본 true, CLI용)
- `SCHEDULER_HEADLESS` — `true` 일 때 스케줄러도 헤드리스. **현재 run-silent.vbs가 자동으로 true 주입** (Task Scheduler 경유). 세션 깨지면 false로 원복하고 .user-data 재생성.
- `FORCE_LOCATION_SETUP` — `1` 이면 Step 3에서 위치가 이미 +3km여도 setupLocationFilter 강제 실행 (디버깅용)
- `HOLIDAY_API_KEY` — 공공데이터포털 특일정보 API 서비스키. 평일이 공휴일이면 주말 윈도우로 자동 전환 (§5 참조). 미설정 시 요일 기반 분류로 fallback
- `HOME_LAT`, `HOME_LON` — 위치 좌표 (기본 서울)

## 7. 주요 트러블슈팅 이력
- **Step 9 OCR 실패** → invert + inner crop + 6x scale + binarize + 흰 패딩 + 양 polarity → 첫 시도 100% 성공
- **Step 3 위치 헤더 timeout** → 셀렉터 다중 폴백 + 로그인 후 1.5초 안정화 대기
- **OrderHistory 0건 (실제 1건)** → "확정 대기중" 헤더 파서가 children 있는 요소도 인식하도록 수정
- **Step 2.5 sync가 메인 페이지 필터 리셋** → Step 4.5로 이동 + auxPage 사용 (메인 페이지 보존)
- **단일 모드만 실행되어 미스틱 누락** → cron 통합으로 한 사이클에서 3개 가게 모두 시도
- **pickupDate가 하루 밀림 (UTC 변환)** → `toLocalDateStr()` 헬퍼로 로컬 시간 기준 `YYYY-MM-DD` 생성
- **Discord 알림 과다** → 중간 진행 알림 silence, 결제 완료/실패만 발송
- **위치 필터 UI 변경 (2026-04-29)** → 드롭다운 → "수정" 버튼 + `/customer/location?mode=edit` 지도 페이지 + range slider 슬라이더로 변경. setupLocationFilter를 `input[aria-label="검색 반경"]` native setter + `input`/`change` 디스패치 + "완료" 클릭 + `/customer` 복귀 대기로 재작성
- **node-cron 콘솔 죽으면 스케줄러 정지 (2026-04-29)** → Windows Task Scheduler `LuckyMealAuto` + `run-silent.vbs` (wscript, 콘솔 창 없음) + `register-task.ps1` 등록 스크립트로 전환. 10분 간격 fire & exit
- **헤드리스 모드 검증 (2026-04-29)** → `.user-data` 가 비-headless로 한 번 생성되어 있으면 `SCHEDULER_HEADLESS=true` 로 카카오 세션 그대로 사용 가능. 헤드리스 사이클 12~18초로 더 빠름. `run-silent.vbs` 가 자동으로 env 주입
- **Step 1 networkidle 30초 timeout (2026-04-29)** → 럭키밀이 분석/long-poll 요청을 띄워둬서 networkidle 도달 못 함 → 5초 timeout + swallow로 변경 (DOM 로드는 이미 완료 상태). Step 6 goBack 후 두 곳도 같은 가드
- **카카오 OAuth 자체-파괴 루프 (2026-05-12)** → scheduler 매 사이클이 Step 2 false-negative → doLuckyMealLogin 실행 → "카카오톡으로 시작하기" 클릭 → 카카오 OAuth 재시작 → 카카오 보안 검증(`"안전한 서비스 이용을 위해 아래 문제에 답해 주세요"` 본문) → 세션 revoke → 사용자가 manual-login.js 로 매번 다시 로그인. 해결: **scheduler 는 `autoLogin: false` 로 호출** → Step 2 logged-out 감지 시 자동 로그인 시도 X, Discord 알림(6시간 rate-limit) + 사이클 종료. 사용자가 `npm run login:a/b` 로 1회 수동 처리 후 세션 영구 유지. Step 1 진입 경로를 `https://luckymeal.io` (마케팅 홈) → `https://app.luckymeal.io/customer` (보호 라우트)로 변경해 로그인 상태 검증 신뢰성 향상
- **카카오 로그인 redirect 실패 → "위치 헤더 없음" (2026-05-07~08)** → 카카오 측 2FA/지연으로 luckymeal.io redirect 안 되면 fillKakaoCredentials의 waitForURL이 timeout 후 throw, doLuckyMealLogin catch가 swallow → Step 3로 진입해 12초 더 낭비(헤드리스라 위치 헤더 없음). 수정 (4단계로 강화):
  - (1) fillKakaoCredentials timeout 120s → 30s → **15s** (일반 redirect는 2~3초)
  - (2) Step 2 직후 URL 검증해 luckymeal.io 아니면 즉시 result.failed 종료
  - (3) URL 검증을 substring(`includes`) → **hostname.endsWith** 으로 변경. 카카오 로그인 URL `accounts.kakao.com/login?continue=https%3A%2F%2Fapp.luckymeal.io%2Fcustomer` 의 continue 쿼리에 luckymeal.io 가 들어 있어 substring 검사가 거짓 통과하던 버그 수정
  - (4) **2FA 푸시 감지 시 90s, 그 외 15s** 동적 timeout (2026-05-11) — 폰 탭이 필요한 2FA 케이스는 15s로 부족했음
  - 다음 사이클(10분 후)에 자연 재시도. 실패 사이클 시간 ~143s → ~17s 로 단축
- **멀티 계정 인프라 (2026-05-11)** → 같은 Chromium에서 여러 계정 병렬 실행 지원. 계정별 `.user-data-{ID}` 격리 → Chromium ProfileLock 충돌 없음. state, log 도 각각 분리. run-silent.vbs 가 첫 번째 인자로 받은 계정 ID를 `ACCOUNT_ID` env로 주입. Discord 메시지 prefix 에 계정 라벨 자동 추가. **현재는 단일 계정 A 운영** (B 계정 제거 — 아래 참조).
- **SOL Pay PIN 소스 하드코딩 제거 (2026-05-11)** → index.js의 `SOL_PAY_PIN = process.env.SOL_PAY_PIN || '323893'` 에서 fallback PIN 제거. 계정별 `SOL_PAY_PIN_A` env로 분리. .env 는 gitignored 이므로 git에 PIN 노출 안 됨. PIN 미설정으로 Step 9 진입 시 명확한 에러 throw
- **계정 B 제거 (2026-05-12)** → 보키베이크 계정(ljyae@naver.com, 비씨/페이북 결제) 자동화 시도 실패로 제거. paybooc 가 nProtect 보안프로그램(Windows service + 키보드보안 + 페이지측 detection JS)을 요구하는데, playwright 가 launch 한 chromium(`channel: 'chrome'` 시스템 Chrome + `.user-data-B` 별도 프로필 포함)에서 detection 항상 fail → `ui.vpay.co.kr/web2/common/nonInstallView` 차단. nProtect Chrome 확장이 사용자 평소 Default 프로필에조차 없는 걸로 보아 native protocol handler 또는 process injection 기반 검증으로 추정되며 둘 다 자동화로 우회 불가. `ACCOUNT_CONFIGS.B`, `payViaPaybooc()`, `LuckyMealAuto_B` 태스크, `.user-data-B`, `state-B.json`, `hunt-B.log`, `KAKAO_ID_B/PW_B/SOL_PAY_PIN_B` env, `npm run login:b` 모두 삭제. 보키베이크 슬롯은 사용자가 평소 Chrome 에서 수동 처리.
- **모든 시각 표기 KST 통일 (2026-04-29)** → 로그 prefix / 로그 파일명 / state.json (paidAt, history.at, lock.since) / 디버그 스크린샷 파일명 모두 ISO Z → `YYYY-MM-DD HH:mm:ss` (또는 `YYYYMMDD-HHmmss` 파일명용) 로컬 포맷. `localDateStr()` / `nowLocal()` 헬퍼 (state.js, scheduler.js)

## 8. 다음 작업 후보
1. ~~**결제 실패 시 다음 가게로 진행**~~ — Step 9 결제 실패 시 메인 페이지(`/customer`) 복귀 후 다음 가게 시도하도록 변경 (2026-04-30). 성공 시에만 break.
2. ~~**PM2 / Windows 서비스 등록**~~ — Task Scheduler 방식으로 해결 (2026-04-29)
3. **재고 폴링 + 알림 모드** — 슬롯 등장 즉시 알림만 (예약은 수동)
4. ~~**다중 사용자 지원** — `.user-data` 디렉토리 분리~~ (2026-05-11 완료: ACCOUNT_ID 기반 분기)
5. **OrderHistory 파서 보강** — "확정 대기중" 카드 컨테이너 셀렉터 정교화 (현재 0건 반환되는 환경 존재)
6. **주간 요약 별도 트리거** — Task Scheduler 모드에서는 cron이 안 돌아 금 18시 자동 발송 미동작. 별도 작업스케줄 또는 Hunt 사이클 내 "현재 시각이 금 18시면" 인라인 호출 필요

## 9. 명령어 모음 (상황별)

### 일반 운영
```bash
# 스케줄러 시작 — cron 대기 모드 (콘솔 유지 필요)
node scheduler.js
# 또는: npm run schedule

# 스케줄러 시작 + 즉시 1회 실행 (테스트/긴급용)
node scheduler.js --once
```

### 단일 사이클 실행 (스케줄러 미경유)
```bash
# 비-headless로 한 번 돌리기 (기본 타겟: 레밍스, 세련, 미스틱 래빗)
HEADLESS=false node index.js

# 헤드리스로 한 번 (카카오 세션이 헤드리스에서 살아있는 경우만)
node index.js
# 또는: npm start
```

### 상태 조회 / 수정
```bash
# 현재 state.json 전체 출력 (weeklySlots + history + lock)
node state.js show
# 또는: npm run state

# 지난 7일 요약 (paid / failed / cancelled 카운트 + 상세)
node state.js summary
# 또는: npm run summary

# 사용자가 럭키밀 앱에서 수동 취소했을 때 — 해당 주차 슬롯 해제
node state.js cancel 2026-W18
```

### 환경 변수로 동작 변경
```bash
# 신한 SOL Pay PIN 변경
SOL_PAY_PIN=999999 node scheduler.js --once

# 스케줄러를 강제 헤드리스로 (카카오 세션 깨짐 위험)
SCHEDULER_HEADLESS=true node scheduler.js

# 위치 좌표 다른 곳으로
HOME_LAT=37.501 HOME_LON=127.039 node index.js

# 시작 즉시 1회 (RUN_NOW=1 대체 옵션)
RUN_NOW=1 node scheduler.js
```

### 디버깅
```bash
# 최신 스케줄러 로그 확인
tail -f logs/scheduler-$(date +%Y-%m-%d).log
# Windows PowerShell: Get-Content logs\scheduler-*.log -Tail 50 -Wait

# 직전 실행의 state 확인
cat state.json | head -40

# OCR 실패 시 셀별 디버그 이미지 확인 (Step 9 키패드)
ls debug/keypad/   # attempt1_cell0_normal.png / attempt1_cell0_inv.png ... 등

# 디버그 정리 (재현 테스트 전)
rm -rf debug/
```

### 백그라운드 운영 (현재 권장 임시 방법)
```bash
# Windows: 별도 콘솔 창에서 띄우고 최소화
start "luckymeal-scheduler" /min cmd /c "node scheduler.js"

# WSL/Linux: nohup + 로그 파일
nohup node scheduler.js > /dev/null 2>&1 &
```

### 주요 시나리오
```bash
# A. "지금 슬롯 잡혔는지 즉시 확인하고 싶다"
node scheduler.js --once

# B. "이번 주 예약 상태가 어떻게 되어 있지?"
npm run state

# C. "방금 직접 럭키밀에서 취소했는데 자동화에 알리려면"
node state.js cancel 2026-W18

# D. "주간 활동 요약 미리 보고 싶다 (금요일 18시 안 기다리고)"
npm run summary

# E. "실시간으로 스케줄러가 뭘 하는지 보고 싶다"
node scheduler.js
# 다른 창에서: tail -f logs/scheduler-$(date +%Y-%m-%d).log

# F. "테스트로 결제까지 한 사이클 강제로 돌리기 (실결제!!)"
# 우선 state.json 의 해당 weeklySlots 비우기 (또는 cancel)
node state.js cancel 2026-W18
node scheduler.js --once
```
