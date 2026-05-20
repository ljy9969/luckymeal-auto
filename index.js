require('dotenv').config();
const { chromium } = require('playwright-extra');
const stealth = require('puppeteer-extra-plugin-stealth')();
const axios = require('axios');
const { decrypt } = require('./crypto');

chromium.use(stealth);

// ── 환경 변수 ──────────────────────────────────────────────────
const DISCORD_WEBHOOK = process.env.DISCORD_WEBHOOK;

// 멀티 계정 — ACCOUNT_ID 환경변수로 계정 분기 (현재 A 단일 계정 운영)
// 각 계정마다 별도 .user-data-{ID}, state-{ID}.json, hunt-{ID}.log 사용 → 병렬 실행 가능
// 자격(kakao id/pw, SOL Pay PIN)은 .env (gitignored)에서만 읽음 — 소스에 하드코딩 금지
// 2026-05-12: 계정 B(보키베이크/페이북) 제거 — paybooc nProtect 차단을 자동화로 우회 불가
const ACCOUNT_CONFIGS = {
    A: {
        kakaoIdEnv: 'KAKAO_ID',
        kakaoPwEnv: 'KAKAO_PW',
        solPayPinEnv: 'SOL_PAY_PIN_A',
        targetShops: ['레밍스', '세련'],
        paymentMethod: 'solpay', // 신한 SOLPay
        chromiumChannel: null,   // Playwright 기본 Chromium
        label: 'A',
    },
};

function getAccountConfig(accountId) {
    const cfg = ACCOUNT_CONFIGS[accountId];
    if (!cfg) throw new Error(`Unknown ACCOUNT_ID: ${accountId} (지원: ${Object.keys(ACCOUNT_CONFIGS).join(', ')})`);
    return {
        ...cfg,
        kakaoId: decrypt(process.env[cfg.kakaoIdEnv]),
        kakaoPw: decrypt(process.env[cfg.kakaoPwEnv]),
        solPayPin: process.env[cfg.solPayPinEnv] || '',
    };
}

const DEFAULT_ACCOUNT_ID = process.env.ACCOUNT_ID || 'A';
const DEFAULT_TARGET_SHOPS = ACCOUNT_CONFIGS[DEFAULT_ACCOUNT_ID]?.targetShops || ACCOUNT_CONFIGS.A.targetShops;

// 픽업 가능 윈도우 (요일별) — start ~ end+30분 까지 허용
// 0=일, 1=월, 2=화, 3=수, 4=목, 5=금, 6=토
const PICKUP_WINDOWS = {
    1: { start: '21:00', end: '22:00' },  // 월: 21:00~21:30 → +30분 = 22:00
    3: { start: '21:00', end: '22:00' },  // 수
    5: { start: '21:00', end: '22:00' },  // 금
    2: { start: '18:30', end: '22:00' },  // 화: 18:30 ~ 22:00 (저녁 픽업 폭넓게 허용)
    4: { start: '18:30', end: '22:00' },  // 목
    0: { start: '00:00', end: '23:59' },  // 일: 시간 무관
    6: { start: '00:00', end: '23:59' },  // 토
};

// 로컬 시각 기준 YYYY-MM-DD 문자열 (toISOString 사용 시 UTC 변환으로 KST 자정이 전날로 밀림)
function toLocalDateStr(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ── 공휴일 API (data.go.kr 특일정보) — 평일이 공휴일이면 주말 윈도우로 분류 ──
// 캐시: { "YYYY-MM": Set<"YYYY-MM-DD"> }. 한 프로세스 내에서 월별 1회만 fetch.
const _holidayCache = new Map();

async function fetchHolidays(year, month) {
    const apiKey = process.env.HOLIDAY_API_KEY;
    if (!apiKey) {
        console.log('[Holiday] HOLIDAY_API_KEY 미설정 — 공휴일 판단 생략');
        return new Set();
    }
    const mm = String(month).padStart(2, '0');
    const url = `http://apis.data.go.kr/B090041/openapi/service/SpcdeInfoService/getRestDeInfo?serviceKey=${apiKey}&solYear=${year}&solMonth=${mm}`;
    try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const xml = await res.text();
        const holidays = new Set();
        const itemRe = /<item>([\s\S]*?)<\/item>/g;
        let m;
        while ((m = itemRe.exec(xml)) !== null) {
            const item = m[1];
            const locMatch = item.match(/<locdate>(\d{8})<\/locdate>/);
            const holMatch = item.match(/<isHoliday>([YN])<\/isHoliday>/);
            if (locMatch && holMatch && holMatch[1] === 'Y') {
                const d = locMatch[1];
                holidays.add(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`);
            }
        }
        console.log(`[Holiday] ${year}-${mm} ${holidays.size}건: ${[...holidays].join(', ') || '(없음)'}`);
        return holidays;
    } catch (e) {
        console.log(`[Holiday] API 호출 오류: ${e.message} — 공휴일 판단 생략`);
        return new Set();
    }
}

// 오늘 + 내일이 걸친 모든 월의 공휴일 Set 합집합 — 캐시 사용
async function loadHolidaysAround(date = new Date()) {
    const result = new Set();
    const tomorrow = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1);
    const months = new Set([
        `${date.getFullYear()}-${date.getMonth() + 1}`,
        `${tomorrow.getFullYear()}-${tomorrow.getMonth() + 1}`,
    ]);
    for (const ym of months) {
        if (!_holidayCache.has(ym)) {
            const [y, m] = ym.split('-').map(Number);
            _holidayCache.set(ym, await fetchHolidays(y, m));
        }
        for (const d of _holidayCache.get(ym)) result.add(d);
    }
    return result;
}

// ── 픽업 시간 매칭 ─────────────────────────────────────────────
// pickupText: "내일 21:00 ~ 21:30" 또는 "오늘 18:30 ~ 19:00"
// runDate: 결제 시점 Date (보통 new Date())
// holidaySet: Set<"YYYY-MM-DD"> — 평일이 공휴일이면 주말 윈도우(시간 무관)로 분류
// 반환: { ok, pickupDate, weekKey, isHoliday } (ok=true면 픽업 윈도우와 일치)
function matchPickup(pickupText, runDate = new Date(), holidaySet = null) {
    const m = pickupText.match(/(오늘|내일)?\s*(\d{1,2}):(\d{2})\s*~\s*(\d{1,2}):(\d{2})/);
    if (!m) return { ok: false };

    const offset = m[1] === '내일' ? 1 : 0;
    const startH = +m[2], startM = +m[3];
    const endH = +m[4], endM = +m[5];

    // 픽업일 = runDate + offset일 (자정 0시 기준)
    const pickupDate = new Date(runDate.getFullYear(), runDate.getMonth(), runDate.getDate() + offset);
    const dow = pickupDate.getDay();
    // 평일(월~금)이 공휴일이면 주말 윈도우(00:00~23:59)로 변경
    const pickupDateStr = toLocalDateStr(pickupDate);
    const isHoliday = !!(holidaySet && dow >= 1 && dow <= 5 && holidaySet.has(pickupDateStr));
    const win = isHoliday ? PICKUP_WINDOWS[0] : PICKUP_WINDOWS[dow];
    if (!win) return { ok: false, pickupDate, isHoliday };

    // start/end 시간 비교 (HH:MM)
    const [winStartH, winStartM] = win.start.split(':').map(Number);
    const [winEndH, winEndM] = win.end.split(':').map(Number);

    const pickupStart = startH * 60 + startM;
    const pickupEnd = endH * 60 + endM;
    const winStart = winStartH * 60 + winStartM;
    const winEnd = winEndH * 60 + winEndM;

    // 가게 픽업 시간이 윈도우 안에 어느 정도라도 겹치는지
    const overlap = Math.min(pickupEnd, winEnd) > Math.max(pickupStart, winStart);
    if (!overlap) return { ok: false, pickupDate };

    return { ok: true, pickupDate, weekKey: isoWeekKey(pickupDate), isHoliday };
}

// ISO 주차 키 (예: "2026-W18") — 픽업일 기준 월~일 그 주
function isoWeekKey(date) {
    const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
    const dayNum = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
    return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

// ── 주문 내역 조회 (이미 결제한 슬롯 동기화) ────────────────
// /customer/order-history 페이지에서 "확정 대기" 상태(확정 + 픽업 정보 둘 다 있음) 카드를 직접 탐색
// 카드 텍스트 예: "에삐 · 1개\n확정 오늘 20:30 약 4시간 전\n픽업 오늘 21:00 ~ 22:00\n총 X원 1개"
async function fetchOrderHistory(page) {
    try {
        await page.goto('https://app.luckymeal.io/customer/order-history', { waitUntil: 'domcontentloaded' });
        await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});

        // "예약 및 확정" 탭 (기본 활성이지만 보장)
        const tab = page.locator('button, [role="tab"]').filter({ hasText: /예약\s*및\s*확정/ }).first();
        if (await tab.isVisible({ timeout: 1500 }).catch(() => false)) {
            await tab.click({ force: true }).catch(() => {});
            await page.waitForTimeout(300);
        }

        // 페이지 카드가 React 렌더링되는 동안 잠시 대기
        await page.waitForTimeout(1500);

        const todayLocal = toLocalDateStr(new Date());
        const result = await page.evaluate((todayLocal) => {
            const localStr = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
            const items = [];
            const stats = { totalEls: 0, hasConfirmed: 0, hasPickup: 0, candidates: 0, matched: 0, sampleText: '' };

            // DOM 전체 순회 — children 많지 않은(=리프성) 요소 중 "확정 + 픽업" 둘 다 포함하는 것을 카드로 간주
            const allEls = document.querySelectorAll('div, li, a, article, section, button');
            stats.totalEls = allEls.length;
            const candidates = [];
            for (const el of allEls) {
                const text = (el.innerText || '').trim();
                if (!text || text.length > 800) continue;
                const hasConfirmed = /확정\s+(오늘|내일|\d{2}\.)/.test(text);
                const hasPickup = /픽업\s+(오늘|내일|\d{2}\.)/.test(text);
                if (hasConfirmed) stats.hasConfirmed++;
                if (hasPickup) stats.hasPickup++;
                if (!hasConfirmed || !hasPickup) continue;
                candidates.push({ el, text });
            }
            stats.candidates = candidates.length;

            // 리프(leaf) candidate 만 유지 — 다른 candidate 를 자식으로 포함하지 않는 element
            // 부모 컨테이너(주문현황 페이지, 확정 대기중 섹션 등) 가 동일 텍스트 포함해도 자식 카드를 우선
            const leaves = candidates.filter(c =>
                !candidates.some(other => other !== c && c.el.contains(other.el))
            );

            // 페이지 헤더/섹션 텍스트(가게명 아닌 것) 차단
            const blockedFirstLine = /^(주문현황|예약\s*및\s*확정|취소된\s*주문|확정\s*대기중)/;
            const seen = new Set();
            for (const c of leaves) {
                const lines = c.text.split('\n').map(s => s.trim()).filter(Boolean);
                if (!lines[0] || blockedFirstLine.test(lines[0])) continue;
                if (seen.has(c.text)) continue;
                seen.add(c.text);
                if (!stats.sampleText) stats.sampleText = c.text.slice(0, 200);

                const shop = lines[0].split(/[·•・|]/)[0].trim();

                const m = c.text.match(/픽업\s+(?:(오늘|내일)|(\d{2})\.\s*(\d{1,2})\.\s*(\d{1,2})\s*\([일월화수목금토]\))\s*(\d{1,2}):(\d{2})\s*~\s*(\d{1,2}):(\d{2})/);
                if (!m) continue;

                let pickupDate;
                if (m[1]) {
                    const offset = m[1] === '내일' ? 1 : 0;
                    const d = new Date(todayLocal + 'T00:00:00');
                    d.setDate(d.getDate() + offset);
                    pickupDate = localStr(d);
                } else {
                    pickupDate = `${2000 + parseInt(m[2], 10)}-${String(parseInt(m[3], 10)).padStart(2, '0')}-${String(parseInt(m[4], 10)).padStart(2, '0')}`;
                }
                const pickupTime = `${m[5].padStart(2, '0')}:${m[6]} ~ ${m[7].padStart(2, '0')}:${m[8]}`;

                stats.matched++;
                items.push({ shop, pickupDate, pickupTime, status: 'pending' });
            }
            return { items, stats };
        }, todayLocal);

        const orders = result.items;
        const s = result.stats;
        console.log(`[OrderHistory] 확정 대기 ${orders.length}건 (els ${s.totalEls}, 확정 ${s.hasConfirmed}, 픽업 ${s.hasPickup}, 후보 ${s.candidates}, 매칭 ${s.matched})${orders.length ? ': ' + orders.map(o => `${o.shop} ${o.pickupDate} ${o.pickupTime}`).join(' | ') : ''}`);
        if (s.sampleText) console.log(`[OrderHistory] 샘플 카드: ${s.sampleText.replace(/\n/g, ' / ')}`);
        // 후보(확정+픽업 둘 다 있는 element)는 있었는데 매칭 0건이면 파서 미스 → 디버그 덤프
        // 후보 자체가 0이면 그건 정상 "주문 없음" 상태 → dump 안 함 (스크린샷 정책: 오류/실패만)
        if (orders.length === 0 && s.candidates > 0) {
            await dumpDebug(page, 'order-history-parser-miss').catch(() => {});
        }
        return orders;
    } catch (e) {
        console.log('[OrderHistory] 조회 실패:', e.message);
        return [];
    }
}

// 주문 내역 → state.json 동기화
//   - 별도 탭에서 처리 (메인 페이지의 필터 상태를 유지하기 위해)
//   - "확정 대기중" 모든 주문을 weeklySlots[weekKey] 에 반영
async function syncStateFromOrderHistory(mainPage) {
    let auxPage = null;
    try {
        // 같은 context 안에 새 탭 — 세션 공유, 메인 페이지 영향 없음
        const ctx = mainPage.context();
        auxPage = await ctx.newPage();
        const orders = await fetchOrderHistory(auxPage);
        if (orders.length === 0) return { synced: 0, orders: [] };
        const stateMod = require('./state');
        let synced = 0;
        for (const o of orders) {
            const wk = isoWeekKey(new Date(o.pickupDate + 'T00:00:00'));
            const slots = stateMod.getWeekSlots(wk);
            const exists = slots.some(s => s.shop === o.shop && s.pickupDate === o.pickupDate);
            if (!exists) {
                stateMod.recordPaid(wk, o.shop, o.pickupDate, o.pickupTime);
                synced++;
                console.log(`[State sync] ${wk} ← ${o.shop} ${o.pickupDate} ${o.pickupTime}`);
            }
        }
        return { synced, orders };
    } catch (e) {
        console.log('[State sync] 실패:', e.message);
        return { synced: 0, orders: [] };
    } finally {
        if (auxPage) await auxPage.close().catch(() => {});
    }
}

// ── Discord ────────────────────────────────────────────────────
// accountLabel 인자로 메시지 앞에 계정 식별자 표시 (병렬 실행 시 어느 계정인지 구분)
async function sendDiscordMessage(message, accountLabel) {
    if (!DISCORD_WEBHOOK) return;
    const id = accountLabel || process.env.ACCOUNT_ID || '';
    const prefix = id ? `[:cake: Dessert-${id}]` : '[:cake: Dessert]';
    try {
        await axios.post(DISCORD_WEBHOOK, { content: `${prefix} ${message}` });
    } catch (e) {
        console.error('Discord webhook error:', e.message);
    }
}

// ── 세션 만료 알림 (rate-limited: 6시간 1회) ─────────────────────
// 매 사이클마다 Discord 알람 보내면 노이즈. 같은 계정에 대해 마지막 알림 후 6시간 이내면 skip.
const _sessionAlertMarkers = require('path').join(__dirname, '.session-alert-markers.json');
async function maybeAlertSessionDead(accountId) {
    const fs = require('fs');
    const SIX_HOURS = 6 * 60 * 60 * 1000;
    let markers = {};
    try { markers = JSON.parse(fs.readFileSync(_sessionAlertMarkers, 'utf-8')); } catch { }
    const last = markers[accountId] ? new Date(markers[accountId]).getTime() : 0;
    if (Date.now() - last < SIX_HOURS) {
        console.log(`[SessionAlert] ${accountId} — 마지막 알림 후 6시간 이내라 Discord 알림 생략`);
        return;
    }
    markers[accountId] = new Date().toISOString();
    try { fs.writeFileSync(_sessionAlertMarkers, JSON.stringify(markers, null, 2)); } catch { }
    const cmd = 'npm run login:a';
    await sendDiscordMessage(`🔐 카카오 세션 만료 (계정 ${accountId}) — 수동 로그인 필요\n\`${cmd}\` 실행 후 카카오 로그인 + 보안검증 완료 → 자동 사이클 재개`);
}

// ── Kakao 로그인 (kakao.com 페이지에서 ID/PW 입력) ───────────────
async function fillKakaoCredentials(page, accountId) {
    const cfg = getAccountConfig(accountId);
    console.log('[Login] Kakao 로그인 페이지 대기 중...');
    await page.waitForSelector('input[name="loginId"]', { state: 'visible', timeout: 15000 });
    await page.fill('input[name="loginId"]', cfg.kakaoId);
    await page.fill('input[name="password"]', cfg.kakaoPw);
    // form 안의 submit 버튼만 클릭 (다른 nav submit 과 혼동 방지)
    const submitBtn = page.locator('form button[type="submit"]').first();
    if (await submitBtn.count() === 0) {
        await page.click('button[type="submit"]');
    } else {
        await submitBtn.click();
    }

    // submit 후 2초 안정화
    await page.waitForTimeout(2000);

    // 진단: 현재 페이지 상태 감지 (2FA / 캡차 / 로그인 에러 / 약관 동의 등)
    const is2FA = await page.locator('text=2단계 인증을 진행해 주세요').isVisible({ timeout: 4000 }).catch(() => false);
    if (is2FA) {
        console.log('[Login] 2단계 인증 감지 → "이 브라우저에서 2단계 인증 사용 안 함" 라디오 클릭');
        const noTwoFARadio = page.locator('text=이 브라우저에서 2단계 인증 사용 안 함').first();
        await noTwoFARadio.waitFor({ state: 'visible', timeout: 5000 });
        await noTwoFARadio.click();
        console.log('[Login] 라디오 클릭 완료. 카카오톡 앱에서 확인 버튼을 눌러주세요 (최대 90초 대기)...');
    } else {
        // 2FA 아닌데 여전히 accounts.kakao.com/login 에 머물러 있으면 카카오 측 추가 검증/거절 상태
        const stillOnKakaoLogin = page.url().includes('accounts.kakao.com/login');
        if (stillOnKakaoLogin) {
            const captchaVisible = await page.locator('iframe[src*="captcha"], #captcha, .captcha_box, text=/자동\\s*입력\\s*방지|보안문자/').first().isVisible({ timeout: 800 }).catch(() => false);
            const errorMsg = await page.locator('[class*="error"], [role="alert"], .desc_error, .txt_error').first().innerText({ timeout: 800 }).catch(() => '');
            const bodyText = await page.locator('body').innerText().catch(() => '');
            const snippet = bodyText.replace(/\s+/g, ' ').slice(0, 300);
            await dumpDebug(page, `kakao-login-stuck-${accountId}`).catch(() => {});
            const reasons = [];
            if (captchaVisible) reasons.push('CAPTCHA');
            if (errorMsg) reasons.push(`에러: ${errorMsg.replace(/\s+/g, ' ').slice(0, 100)}`);
            reasons.push(`본문: ${snippet}`);
            const reasonStr = reasons.join(' | ');
            console.log(`[Login] ⚠️ kakao 로그인 페이지에 머묾 — ${reasonStr}`);
            // Discord 알림은 maybeAlertSessionDead 에서만 (6시간 1회 rate-limit). 여기선 콘솔만.
            throw new Error(`Kakao 로그인 미완료 — ${reasonStr.slice(0, 200)}`);
        }
    }

    // 호스트네임 기준으로 luckymeal.io 여부 판단
    // 2FA 푸시 대기 시 폰 탭이 필요해 90초 / 그 외 일반 redirect 는 2~3초면 충분하므로 15초
    const redirectTimeout = is2FA ? 90000 : 15000;
    await page.waitForURL(
        url => new URL(url).hostname.endsWith('luckymeal.io'),
        { timeout: redirectTimeout }
    );
    console.log('[Login] Kakao 로그인 완료. 현재 URL:', page.url());
}

// ── 럭키밀 로그인 플로우: 내 럭키밀 → 고객이에요 → 카카오톡으로 시작하기 ──
async function doLuckyMealLogin(page, accountId) {
    console.log('[Login] Step A: "내 럭키밀" 탭 클릭');
    // 하단 네비게이션의 "내 럭키밀" 버튼
    const myLuckyBtn = page.locator('button').filter({ hasText: '내 럭키밀' }).first();
    await myLuckyBtn.waitFor({ state: 'visible', timeout: 10000 });
    await myLuckyBtn.click();

    console.log('[Login] Step B: "고객이에요" 버튼 클릭');
    const customerBtn = page.locator('button').filter({ hasText: '고객이에요' }).first();
    await customerBtn.waitFor({ state: 'visible', timeout: 10000 });
    await customerBtn.click();

    console.log('[Login] Step C: "카카오톡으로 시작하기" 버튼 클릭');
    const kakaoStartBtn = page.locator('button').filter({ hasText: '카카오톡으로 시작하기' }).first();
    await kakaoStartBtn.waitFor({ state: 'visible', timeout: 10000 });
    await kakaoStartBtn.click();

    // 카카오 세션이 유지된 경우 즉시 luckymeal.io로 리다이렉트되고, 아니면 kakao.com으로 이동
    try {
        await page.waitForURL(urlObj => {
            const hostname = urlObj.hostname;
            return hostname.includes('kakao.com') || (hostname.includes('luckymeal.io') && !urlObj.pathname.includes('kakao-callback'));
        }, { timeout: 20000 });

        if (page.url().includes('kakao.com')) {
            console.log('[Login] kakao.com 리다이렉트됨 → 로그인 정보 입력 시도');
            await fillKakaoCredentials(page, accountId);
        } else {
            console.log('[Login] 카카오 세션 유지됨 → 즉시 로그인 완료. 현재 URL:', page.url());
        }
    } catch (e) {
        console.log('[Login] 로그인 리다이렉트 대기 시간 초과:', e.message);
    }
}

// ── JS 기반 스크롤 — 새 컨텐츠 로드까지 동적 대기 ──────────────
async function scrollToBottom(page) {
    const beforeH = await page.evaluate(() => document.body.scrollHeight).catch(() => 0);
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    // scrollHeight 변화 또는 200ms 경과
    const start = Date.now();
    while (Date.now() - start < 400) {
        const h = await page.evaluate(() => document.body.scrollHeight).catch(() => 0);
        if (h > beforeH) break;
        await page.waitForTimeout(50);
    }
}

// ── 모든 frame을 순회하며 특정 텍스트가 있는 frame 찾기 ──────────
//   page: Page 객체 (page.frames() 호출용)
//   matcher: (frame) => Promise<boolean> — frame 안에 원하는 요소가 있는지 검사
async function findFrameMatching(page, matcher, timeoutMs = 20000, intervalMs = 500) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        for (const frame of page.frames()) {
            try {
                if (frame.isDetached && frame.isDetached()) continue;
                if (await matcher(frame)) return frame;
            } catch { /* ignore */ }
        }
        await page.waitForTimeout(intervalMs);
    }
    return null;
}

// PNG 헤더에서 실제 픽셀 크기 추출 (DPR 보정용, 외부 의존성 없이)
function pngSize(buf) {
    try {
        if (buf[0] !== 0x89 || buf[1] !== 0x50) return null;
        return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    } catch { return null; }
}

// ── nProtect 이미지 키패드: <img class="kpd-image-button"> + <div class="kpd-data"> ──
// .kpd-data 는 키패드 이미지 위 클릭 영역. 절대좌표가 inline style에 있으나
// 부모 컨테이너 좌표계라 이미지와의 offset/DPR 보정이 필요함.
// 전략: getBoundingClientRect 로 실제 화면 좌표 얻기 → img 기준 상대 좌표 → DPR 스케일링 →
//       OCR rectangle 정확히 지정 → digit → ElementHandle 매핑
async function buildKeypadDataMap(imgHandle, kpdDataEls, frame, tag = '') {
    let Tesseract, Jimp;
    try { Tesseract = require('tesseract.js'); }
    catch { console.log('[OCR] tesseract.js 미설치'); return {}; }
    try { Jimp = require('jimp').Jimp; }
    catch { console.log('[OCR] jimp 미설치 — 전처리 없이 진행'); }

    const worker = await Tesseract.createWorker('eng', undefined, { logger: () => {} });
    await worker.setParameters({
        tessedit_char_whitelist: '0123456789',
        tessedit_pageseg_mode: '10',
    });

    const fs = require('fs');
    const path = require('path');
    const dir = path.join(__dirname, 'debug', 'keypad');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    let result = {};
    try {
    // 1) 키패드 이미지 + 모든 .kpd-data 의 실제 화면 좌표 수집
    const layout = await frame.evaluate(() => {
        const img = document.querySelector('img.kpd-image-button');
        const items = [...document.querySelectorAll('.kpd-data')];
        if (!img) return null;
        const r = img.getBoundingClientRect();
        return {
            img: { left: r.left, top: r.top, width: r.width, height: r.height },
            cells: items.map((el, i) => {
                const cr = el.getBoundingClientRect();
                return {
                    idx: i,
                    left: cr.left, top: cr.top, width: cr.width, height: cr.height,
                    style: (el.getAttribute('style') || '').slice(0, 200),
                    text: (el.innerText || '').trim(),
                };
            }),
        };
    }).catch(() => null);

    if (!layout) { console.log('[OCR] frame.evaluate 실패'); return result; }
    console.log(`[OCR] 이미지 화면 좌표: ${layout.img.width.toFixed(1)}x${layout.img.height.toFixed(1)} @ (${layout.img.left.toFixed(0)},${layout.img.top.toFixed(0)})`);
    console.log(`[OCR] kpd-data ${layout.cells.length}개 (첫 번째 style: ${layout.cells[0]?.style})`);

    // 2) 키패드 이미지 스크린샷 + 실제 픽셀 크기 측정 (DPR 보정)
    // 이미지 완전 로드 대기 (naturalWidth 확인)
    try {
        const ready = await imgHandle.evaluate(el => {
            return el.complete && el.naturalWidth > 0;
        }).catch(() => true);
        if (!ready) {
            await imgHandle.evaluate(el => new Promise(r => {
                if (el.complete && el.naturalWidth > 0) r();
                else el.addEventListener('load', r, { once: true });
            })).catch(() => {});
        }
    } catch {}

    let buf;
    try { buf = await imgHandle.screenshot(); }
    catch (e) { console.log('[OCR] 키패드 스크린샷 실패:', e.message); return result; }
    const sz = pngSize(buf);
    fs.writeFileSync(path.join(dir, `${tag}_full.png`), buf);
    if (!sz) { console.log('[OCR] PNG 크기 추출 실패'); return result; }
    const scaleX = sz.width / layout.img.width;
    const scaleY = sz.height / layout.img.height;
    console.log(`[OCR] 이미지 픽셀 ${sz.width}x${sz.height}, scale=${scaleX.toFixed(2)}x${scaleY.toFixed(2)}`);

    // 3) 전체 키패드 이미지를 Jimp로 한 번 로드 (셀 crop 재사용)
    let kpdJimp = null;
    if (Jimp) {
        try { kpdJimp = await Jimp.read(buf); }
        catch (e) { console.log('[OCR] Jimp 로드 실패:', e.message); }
    }

    const manualInvert = (jimg) => {
        try {
            const data = jimg.bitmap.data;
            for (let i = 0; i < data.length; i += 4) {
                data[i] = 255 - data[i];
                data[i + 1] = 255 - data[i + 1];
                data[i + 2] = 255 - data[i + 2];
            }
        } catch (e) { console.log('[OCR] manualInvert 실패:', e.message); }
    };

    const applyEnhancements = (jimg) => {
        try {
            if (typeof jimg.scale === 'function') jimg.scale(6);
            else if (typeof jimg.resize === 'function') {
                jimg.resize({ w: jimg.bitmap.width * 6, h: jimg.bitmap.height * 6 });
            }
        } catch {}
        try { if (typeof jimg.greyscale === 'function') jimg.greyscale(); } catch {}
        // 이진화 (anti-aliasing 노이즈 제거)
        binarize(jimg);
    };

    // 흰색 패딩 추가
    const addWhitePadding = (jimg, pad) => {
        try {
            const w = jimg.bitmap.width, h = jimg.bitmap.height;
            const nw = w + pad * 2, nh = h + pad * 2;
            const buf = Buffer.alloc(nw * nh * 4, 0xFF);
            const src = jimg.bitmap.data;
            for (let y = 0; y < h; y++) {
                for (let x = 0; x < w; x++) {
                    const si = (y * w + x) * 4;
                    const di = ((y + pad) * nw + (x + pad)) * 4;
                    buf[di] = src[si];
                    buf[di + 1] = src[si + 1];
                    buf[di + 2] = src[si + 2];
                    buf[di + 3] = 0xFF;
                }
            }
            jimg.bitmap.data = buf;
            jimg.bitmap.width = nw;
            jimg.bitmap.height = nh;
        } catch (e) { console.log('[OCR] addWhitePadding 실패:', e.message); }
    };

    // 이진화 — 평균 밝기 기준 threshold (anti-aliasing 노이즈 제거, OCR 친화)
    const binarize = (jimg, thresholdOverride) => {
        try {
            const data = jimg.bitmap.data;
            // 평균 계산
            let sum = 0, cnt = 0;
            for (let i = 0; i < data.length; i += 4) {
                sum += (data[i] + data[i + 1] + data[i + 2]) / 3;
                cnt++;
            }
            const avg = sum / cnt;
            const t = thresholdOverride != null ? thresholdOverride : avg;
            for (let i = 0; i < data.length; i += 4) {
                const g = (data[i] + data[i + 1] + data[i + 2]) / 3;
                const v = g >= t ? 255 : 0;
                data[i] = v; data[i + 1] = v; data[i + 2] = v;
            }
        } catch (e) { console.log('[OCR] binarize 실패:', e.message); }
    };

    const PSM_MODES = ['10', '7', '8', '13', '11', '6'];

    // 단일 buffer OCR — 다중 psm 시도
    const recognizeBuf = async (b) => {
        for (const psm of PSM_MODES) {
            try {
                await worker.setParameters({ tessedit_pageseg_mode: psm });
                const result = await worker.recognize(b);
                const t = (result.data.text || '').trim().replace(/[^0-9]/g, '');
                if (/^[0-9]$/.test(t)) return t;
            } catch {}
        }
        return '';
    };

    // 셀 OCR — 원본 + invert 두 버전 모두 시도 (어느 쪽이 정상 polarity 인지 모름)
    const ocrCell = async (pxLeft, pxTop, pxW, pxH, idx) => {
        if (!kpdJimp) {
            // Jimp 없으면 raw rectangle OCR
            const result = await worker.recognize(buf, { rectangle: { left: pxLeft, top: pxTop, width: pxW, height: pxH } });
            const t = (result.data.text || '').trim().replace(/[^0-9]/g, '');
            return /^[0-9]$/.test(t) ? t : '';
        }

        // Inner crop — 셀 박스 테두리 제거 (가장자리 4px씩 잘라내서 디지트만)
        const innerPad = 4;
        const ipxLeft = pxLeft + innerPad;
        const ipxTop = pxTop + innerPad;
        const ipxW = Math.max(1, pxW - innerPad * 2);
        const ipxH = Math.max(1, pxH - innerPad * 2);

        let cellBufNormal = null, cellBufInverted = null;
        try {
            // 원본 (inner crop + enhance + 흰 패딩)
            const normal = kpdJimp.clone().crop({ x: ipxLeft, y: ipxTop, w: ipxW, h: ipxH });
            applyEnhancements(normal);
            addWhitePadding(normal, 40);
            cellBufNormal = await normal.getBuffer('image/png');
            fs.writeFileSync(path.join(dir, `${tag}_cell${idx}_normal.png`), cellBufNormal);

            // invert 버전 (inner crop + invert + enhance + 흰 패딩)
            const inv = kpdJimp.clone().crop({ x: ipxLeft, y: ipxTop, w: ipxW, h: ipxH });
            manualInvert(inv);
            applyEnhancements(inv);
            addWhitePadding(inv, 40);
            cellBufInverted = await inv.getBuffer('image/png');
            fs.writeFileSync(path.join(dir, `${tag}_cell${idx}_inv.png`), cellBufInverted);
        } catch (e) {
            console.log(`[OCR] #${idx} Jimp 처리 실패: ${e.message}`);
        }

        // 양쪽 모두 시도
        if (cellBufNormal) {
            const t = await recognizeBuf(cellBufNormal);
            if (t) return t;
        }
        if (cellBufInverted) {
            const t = await recognizeBuf(cellBufInverted);
            if (t) return t;
        }
        // raw rectangle 폴백
        try {
            const result = await worker.recognize(buf, { rectangle: { left: pxLeft, top: pxTop, width: pxW, height: pxH } });
            const t = (result.data.text || '').trim().replace(/[^0-9]/g, '');
            if (/^[0-9]$/.test(t)) return t;
        } catch {}
        return '';
    };

    const map = {};
    for (let i = 0; i < layout.cells.length; i++) {
        const c = layout.cells[i];
        if (/^[0-9]$/.test(c.text)) {
            if (!(c.text in map)) map[c.text] = kpdDataEls[i];
            console.log(`[OCR] #${i} 텍스트 "${c.text}"`);
            continue;
        }
        const relLeft = c.left - layout.img.left;
        const relTop = c.top - layout.img.top;
        const pxLeft = Math.max(0, Math.round(relLeft * scaleX));
        const pxTop = Math.max(0, Math.round(relTop * scaleY));
        const pxW = Math.max(1, Math.round(c.width * scaleX));
        const pxH = Math.max(1, Math.round(c.height * scaleY));
        if (pxW < 5 || pxH < 5 || pxLeft + pxW > sz.width || pxTop + pxH > sz.height) {
            console.log(`[OCR] #${i} 범위 초과: rel(${relLeft.toFixed(0)},${relTop.toFixed(0)}) px(${pxLeft},${pxTop} ${pxW}x${pxH}) [img ${sz.width}x${sz.height}]`);
            continue;
        }

        const d = await ocrCell(pxLeft, pxTop, pxW, pxH, i);
        if (d) {
            if (!(d in map)) map[d] = kpdDataEls[i];
            console.log(`[OCR] #${i} px(${pxLeft},${pxTop} ${pxW}x${pxH}) → "${d}"`);
        } else {
            console.log(`[OCR] #${i} px(${pxLeft},${pxTop} ${pxW}x${pxH}) 실패`);
        }
    }
    // 폴백 1: 전처리한 전체 이미지 OCR + bbox 중심 매칭
    if (Object.keys(map).length < 6) {
        console.log(`[OCR-fallback1] 셀별 ${Object.keys(map).length}개 → 전체 이미지 OCR`);
        try {
            // 전체 이미지 — 두 polarity 모두 시도 (원본 + invert)
            const fullBufs = [];
            if (kpdJimp) {
                try {
                    const normal = kpdJimp.clone();
                    if (typeof normal.scale === 'function') normal.scale(3);
                    if (typeof normal.greyscale === 'function') normal.greyscale();
                    if (typeof normal.contrast === 'function') normal.contrast(0.5);
                    const nb = await normal.getBuffer('image/png');
                    fs.writeFileSync(path.join(dir, `${tag}_full_normal.png`), nb);
                    fullBufs.push(nb);

                    const inv = kpdJimp.clone();
                    manualInvert(inv);
                    if (typeof inv.scale === 'function') inv.scale(3);
                    if (typeof inv.greyscale === 'function') inv.greyscale();
                    if (typeof inv.contrast === 'function') inv.contrast(0.5);
                    const ib = await inv.getBuffer('image/png');
                    fs.writeFileSync(path.join(dir, `${tag}_full_inv.png`), ib);
                    fullBufs.push(ib);
                } catch (e) { console.log('[OCR-fallback1] 전처리 실패:', e.message); }
            }
            if (fullBufs.length === 0) fullBufs.push(buf);

            await worker.setParameters({ tessedit_pageseg_mode: '6' });
            const allSymbols = [];
            for (const fb of fullBufs) {
                try {
                    const { data } = await worker.recognize(fb);
                    allSymbols.push(...(data.symbols || []), ...(data.words || []));
                } catch {}
            }
            const symbols = allSymbols;
            console.log(`[OCR-fallback1] ${symbols.length}개 심볼 (양 polarity 합산)`);
            const fbScale = (kpdJimp ? 3 : 1);
            for (const s of symbols) {
                const t = (s.text || '').replace(/\s+/g, '');
                if (!/^[0-9]$/.test(t) || !s.bbox) continue;
                if (t in map) continue;
                // 확대된 이미지의 bbox → 원본 픽셀 → CSS
                const cx = (s.bbox.x0 + s.bbox.x1) / 2 / fbScale;
                const cy = (s.bbox.y0 + s.bbox.y1) / 2 / fbScale;
                const cssX = layout.img.left + cx / scaleX;
                const cssY = layout.img.top + cy / scaleY;
                let bestIdx = -1, bestD = Infinity;
                for (let i = 0; i < layout.cells.length; i++) {
                    const c = layout.cells[i];
                    const ccx = c.left + c.width / 2;
                    const ccy = c.top + c.height / 2;
                    const d2 = (ccx - cssX) ** 2 + (ccy - cssY) ** 2;
                    if (d2 < bestD) { bestD = d2; bestIdx = i; }
                }
                if (bestIdx >= 0) {
                    map[t] = kpdDataEls[bestIdx];
                    console.log(`[OCR-fallback1] "${t}" → #${bestIdx}`);
                }
            }
        } catch (e) {
            console.log('[OCR-fallback1] 실패:', e.message);
        }
    }

    // 폴백 2: nProtect/window 객체에 노출된 키패드 함수가 있다면 진단 정보 출력
    if (Object.keys(map).length < 6) {
        console.log(`[OCR-fallback2] 매핑 ${Object.keys(map).length}개 — window 객체 진단`);
        try {
            const diag = await frame.evaluate(() => {
                const out = {};
                try {
                    out.nppfsKeys = Object.keys(window).filter(k => /npp|nProtect|kpd|keypad/i.test(k));
                    const kpdFns = out.nppfsKeys.filter(k => typeof window[k] === 'function');
                    out.kpdFns = kpdFns;
                } catch {}
                return out;
            });
            console.log(`[OCR-fallback2] window 후보:`, JSON.stringify(diag));
        } catch (e) { /* ignore */ }
    }

    console.log(`[OCR] 최종 매핑: ${Object.keys(map).sort().join(',')}`);
    result = map;
    } finally {
        await worker.terminate().catch(() => {});
    }
    return result;
}

// ── 디버그 스냅샷 (스크린샷 + HTML 덤프) ──────────────────────
async function dumpDebug(page, tag) {
    try {
        const d = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        const ts = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
        const path = require('path');
        const fs = require('fs');
        const dir = path.join(__dirname, 'debug');
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const png = path.join(dir, `${tag}-${ts}.png`);
        const html = path.join(dir, `${tag}-${ts}.html`);
        await page.screenshot({ path: png, fullPage: true }).catch(() => {});
        const content = await page.content().catch(() => '');
        fs.writeFileSync(html, content);
        // 모든 frame의 URL과 첫 200자 텍스트도 같이 기록
        const framesInfo = [];
        for (const f of page.frames()) {
            const url = f.url();
            let txt = '';
            try { txt = (await f.evaluate(() => document.body && document.body.innerText.slice(0, 300))) || ''; } catch {}
            framesInfo.push({ url, txt });
        }
        fs.writeFileSync(path.join(dir, `${tag}-${ts}-frames.json`), JSON.stringify(framesInfo, null, 2));
        console.log(`[Debug] 스냅샷 저장: ${png}`);
    } catch (e) {
        console.log('[Debug] 덤프 실패:', e.message);
    }
}

// ── 위치(집+3km) 필터 설정 ──────────────────
// 2026-04-29: UI 변경 — 드롭다운 → "수정" 버튼 → 지도 페이지의 range slider + 완료 버튼
async function setupLocationFilter(page) {
    console.log('[Filter] 위치 헤더 클릭');
    await page.locator('p.truncate.typo-title.font-semibold').first().click();
    await page.waitForTimeout(800);

    // "위치 설정" 시트에서 첫 번째 "수정" 버튼 클릭 (= 집)
    // 집/직장/본가 순서로 노출되며, 수정 버튼이 같은 클래스를 가짐
    console.log('[Filter] 집 행의 "수정" 버튼 클릭');
    const editBtn = page.locator('button:has-text("수정")').first();
    await editBtn.waitFor({ state: 'visible', timeout: 8000 });
    await editBtn.click();

    // 지도 편집 페이지 로드 대기 (/customer/location?mode=edit&id=...)
    await page.waitForURL(/\/customer\/location\?mode=edit/, { timeout: 8000 });
    await page.waitForTimeout(800);

    // 반경 슬라이더 — React onChange 발화를 위해 native setter + input/change 디스패치
    const slider = page.locator('input[aria-label="검색 반경"]');
    await slider.waitFor({ state: 'attached', timeout: 5000 });
    const setRange = async (v) => {
        await page.evaluate((val) => {
            const el = document.querySelector('input[aria-label="검색 반경"]');
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            setter.call(el, String(val));
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
        }, v);
    };
    const cur = await slider.inputValue();
    console.log(`[Filter] 현재 반경: ${cur}km → 3km`);
    if (cur === '3') {
        // 이미 3 — 완료 버튼이 dirty 안 돼서 비활성일 수 있어 4→3 라운드트립
        await setRange(4);
        await page.waitForTimeout(150);
    }
    await setRange(3);
    await page.waitForTimeout(400);

    console.log('[Filter] 완료 버튼 클릭');
    const doneBtn = page.locator('button').filter({ hasText: /^\s*완료\s*$/ }).first();
    await doneBtn.waitFor({ state: 'visible', timeout: 5000 });
    await doneBtn.click();

    // /customer 로 복귀 대기 (location 경로가 사라질 때까지)
    await page.waitForFunction(
        () => !location.pathname.startsWith('/customer/location'),
        { timeout: 8000 }
    ).catch(() => {});
    await page.waitForTimeout(800);
}

// ── 정렬(리뷰 많은 순) 필터 설정 ─────────────────────────────
async function setupSortFilter(page) {
    console.log('[Filter] 정렬 드롭다운 클릭');
    const sortBtn = page.locator('button').filter({ hasText: /순$/ }).first();
    await sortBtn.waitFor({ state: 'visible', timeout: 8000 });
    await sortBtn.click();
    await page.waitForTimeout(800);

    console.log('[Filter] 정렬: 리뷰 많은 순 선택');
    const reviewSort = page.locator('button').filter({ hasText: '리뷰 많은 순' }).first();
    await reviewSort.waitFor({ state: 'visible', timeout: 8000 });
    await reviewSort.click();
    await page.waitForTimeout(1000);

    console.log('[Filter] 필터 설정 완료');
}

// ── 쿠폰 자동 선택 (orderConfirm 페이지) ─────────────────────
//   - "사용가능한 쿠폰 없음" 텍스트 → 즉시 스킵
//   - "쿠폰을 선택해주세요" 버튼 → 클릭 → 첫 라디오 선택 → "쿠폰 적용하기"
//   - 이미 쿠폰 선택됐으면 스킵
async function selectCoupon(page) {
    // 쿠폰 영역 등장 폴링 — span(없음) 또는 button(있음) 둘 중 하나가 뜰 때까지 (max 1.5s)
    const start = Date.now();
    let mode = null; // 'none' | 'button'
    while (Date.now() - start < 1500) {
        const [hasNone, hasBtn] = await Promise.all([
            page.locator('text=/사용\\s*가능한?\\s*쿠폰\\s*없음/').first().isVisible({ timeout: 100 }).catch(() => false),
            page.locator('#coupon-select').first().isVisible({ timeout: 100 }).catch(() => false),
        ]);
        if (hasNone) { mode = 'none'; break; }
        if (hasBtn) { mode = 'button'; break; }
        await page.waitForTimeout(80);
    }

    if (mode === 'none') {
        console.log(`[Coupon] 사용 가능한 쿠폰 없음 — 스킵 (${Date.now() - start}ms)`);
        return false;
    }
    if (mode !== 'button') {
        console.log('[Coupon] 쿠폰 영역 미감지 — 스킵');
        return false;
    }
    const couponBtn = page.locator('#coupon-select').first();

    // 3) 이미 쿠폰 적용됐는지 텍스트로 판별
    const btnText = (await couponBtn.innerText().catch(() => '')).trim();
    if (!btnText.includes('쿠폰을 선택')) {
        console.log(`[Coupon] 이미 쿠폰 적용됨: "${btnText}"`);
        return true;
    }

    console.log('[Coupon] 쿠폰 선택 화면 진입');
    await couponBtn.click({ force: true });
    await page.waitForTimeout(400);

    // 사용 가능한 쿠폰 라디오 (data-slot="radio-group-item") 첫 번째
    const couponRadio = page.locator('button[role="radio"][data-slot="radio-group-item"]').first();
    if (!(await couponRadio.isVisible({ timeout: 2500 }).catch(() => false))) {
        console.log('[Coupon] 사용 가능한 쿠폰 없음 → 뒤로');
        const back = page.locator('button:has(svg)').first();
        if (await back.count() > 0) await back.click({ force: true }).catch(() => {});
        else await page.goBack().catch(() => {});
        await page.waitForTimeout(500);
        return false;
    }

    await couponRadio.click({ force: true });
    console.log('[Coupon] 쿠폰 라디오 선택');
    await page.waitForTimeout(300);

    // "쿠폰 적용하기" 버튼 — 라디오 선택 후 활성화됨
    const applyBtn = page.locator('button').filter({ hasText: /쿠폰\s*적용하기/ }).first();
    if (await applyBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
        await applyBtn.click({ force: true });
        console.log('[Coupon] ✅ 쿠폰 적용하기 클릭');
        await page.waitForTimeout(800);
        return true;
    }
    console.log('[Coupon] ⚠️ 쿠폰 적용하기 버튼 못 찾음');
    return false;
}

// ── 메인 ──────────────────────────────────────────────────────
// runOnce(opts) — 단일 사이클 실행. scheduler.js 에서 호출.
//   opts.targetShops: 우선순위 가게 배열 (default: DEFAULT_TARGET_SHOPS)
//   opts.headless: 헤드리스 여부 (default: env HEADLESS)
//   opts.skipShop(shop, pickupText, pickupDate): 가게/픽업조건 기반 스킵 판단 함수
//     - true 반환 시 해당 가게 건너뜀 (이미 결제했거나 픽업 윈도우 불일치)
// 반환: { result: 'paid'|'failed'|'no_slot'|'skipped', shop, pickupTime, pickupDate, weekKey, elapsed, error }
async function runOnce(opts = {}) {
    const accountId = opts.accountId || process.env.ACCOUNT_ID || 'A';
    const cfg = getAccountConfig(accountId);
    const targetShops = opts.targetShops || cfg.targetShops;
    const skipShop = opts.skipShop || (() => false);
    const result = { result: 'no_slot', shop: null, pickupTime: null, pickupDate: null, weekKey: null, elapsed: 0, error: null, accountId };
    const runStart = Date.now();
    console.log(`[Start] LuckyMeal 자동화 시작 (계정 ${accountId}) — 타겟: ${targetShops.join(', ')}`);
    const headless = opts.headless != null ? opts.headless : (process.env.HEADLESS !== 'false');
    // sandbox 비활성은 Linux 전용 — Windows 에선 무시되며 경고 배너만 표시. Windows 에선 제외.
    const isWin = process.platform === 'win32';
    const args = isWin ? [] : ['--no-sandbox', '--disable-setuid-sandbox'];
    if (!headless) {
        args.push('--window-position=973,1454');
        args.push('--window-size=1920,1200');
    }

    // 계정별 별도 user-data 디렉토리 — 같은 Chromium 바이너리로 병렬 실행 가능
    const USER_DATA_DIR = require('path').join(__dirname, `.user-data-${accountId}`);
    const LAT = parseFloat(process.env.HOME_LAT || '37.5665');
    const LON = parseFloat(process.env.HOME_LON || '126.9780');

    // launchPersistentContext: 쿠키/세션/2FA 신뢰 설정이 .user-data 폴더에 저장됨
    // → 첫 실행 시 2단계 인증 통과 + "이 브라우저에서 사용 안 함" 체크 후 이후 자동 유지
    // channel: 'chrome' 면 시스템 설치된 Chrome 바이너리, null 이면 Playwright 기본 Chromium.
    // 현재 A 계정만 운영하며 null(기본 Chromium) 사용 — 더 가볍고 stealth 잘 작동.
    const launchOpts = {
        headless,
        args,
        viewport: { width: 1440, height: 900 },
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        geolocation: { latitude: LAT, longitude: LON, accuracy: 10 },
        permissions: ['geolocation'],
    };
    if (cfg.chromiumChannel) {
        launchOpts.channel = cfg.chromiumChannel;
        // PG/보안 사이트가 "자동화 제어" 배너 / webdriver 플래그를 보고 차단할 수 있음
        // → enable-automation flag 제거 + AutomationControlled blink feature 비활성
        launchOpts.ignoreDefaultArgs = ['--enable-automation'];
        launchOpts.args = [...args, '--disable-blink-features=AutomationControlled'];
    }
    const context = await chromium.launchPersistentContext(USER_DATA_DIR, launchOpts);
    // launchPersistentContext가 기본 about:blank 탭을 만들기 때문에 newPage 호출 시 탭 2개가 됨.
    // 기존 탭을 재사용해서 단일 탭으로 유지.
    const page = context.pages()[0] || await context.newPage();

    // 스케줄러는 autoLogin: false 로 호출 — 절대 자동 카카오 로그인 시도하지 않음
    // 카카오 OAuth 재시작이 사용자가 manual-login.js 로 저장한 세션을 매번 무효화시키는 문제 회피.
    // 세션이 만료되면 Discord 1회 알림 + 사이클 종료 → 사용자가 `npm run login:a` 로 재로그인
    const autoLogin = opts.autoLogin !== false;

    try {
        // ── STEP 1: 보호된 /customer 경로로 직행 ─────────────
        // 로그인 안 됐으면 /customer 가 자동으로 marketing 홈으로 redirect (또는 빈 상태)
        console.log('[Step 1] https://app.luckymeal.io/customer 접속');
        await page.goto('https://app.luckymeal.io/customer', { waitUntil: 'domcontentloaded' });
        await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => { });

        // ── STEP 2: 로그인 여부 확인 — URL 우선 + 헤더 보조 ────
        // URL 이 /customer 잔존 → 로그인된 상태 (헤더 못 봐도 false-negative 회피)
        // URL 이 다른 곳(/, /login, kakao)으로 redirect → 진짜 로그아웃
        console.log('[Step 2] 로그인 상태 확인');
        // 헤더 15초까지 대기. 그동안 URL 변화도 같이 감지(redirect 빠른 회피).
        const isLoggedIn = await (async () => {
            const headerLoc = page.locator('p.truncate.typo-title.font-semibold').first();
            // 헤더 보이면 즉시 true
            const headerSeen = await headerLoc.isVisible({ timeout: 15000 }).catch(() => false);
            if (headerSeen) return true;
            // 헤더 못 본 경우 — URL 로 재판정
            const u = page.url();
            const isCustomerUrl = /\/customer(\/|\?|$|#)/.test(u) && !u.includes('auth/');
            if (isCustomerUrl) {
                console.log(`[Step 2] 헤더 timeout 이지만 URL 이 /customer 잔존(${u}) — 로그인된 것으로 간주, Step 3 가 후속 검증`);
                return true;
            }
            console.log(`[Step 2] 헤더 없음 + URL 도 /customer 아님(${u}) — 로그아웃 확정`);
            return false;
        })();

        if (!isLoggedIn) {
            if (!autoLogin) {
                console.log(`[Step 2] ⚠️ 로그인 세션 없음 — 자동 로그인 비활성(스케줄 모드). 'npm run login:${accountId.toLowerCase()}' 로 수동 로그인 필요`);
                await maybeAlertSessionDead(accountId);
                result.result = 'failed';
                result.error = `세션 만료 (계정 ${accountId}) — 수동 로그인 필요`;
                return result;
            }
            console.log('[Step 2] 로그인 안 됨 → 럭키밀 로그인 플로우 시작 (autoLogin=true)');
            await doLuckyMealLogin(page, accountId);
            await page.waitForLoadState('networkidle').catch(() => {});
            // 로그인 직후 페이지가 완전 렌더링될 시간 (React 초기 마운트 대응)
            await page.waitForTimeout(1500);

            // 로그인 후 URL 검증 — kakao.com에 머물러 있으면 redirect 실패(2FA/지연/captcha)
            // hostname 기반 체크 — kakao 로그인 페이지 URL 의 continue= 쿼리에 luckymeal.io 가 들어있어 substring 검사가 거짓 통과
            const postLoginUrl = page.url();
            let onLuckymeal = false;
            try { onLuckymeal = new URL(postLoginUrl).hostname.endsWith('luckymeal.io'); } catch { }
            if (!onLuckymeal) {
                console.log(`[Step 2] ⚠️ 로그인 후 호스트가 luckymeal.io 아님 (${postLoginUrl}) — 사이클 종료, 다음 회차에 재시도`);
                result.result = 'failed';
                result.error = `카카오 로그인 redirect 실패 — 현재 URL: ${postLoginUrl}`;
                return result;
            }
        } else {
            console.log('[Step 2] 이미 로그인 상태');
        }

        // ── STEP 3: 로그인 성공 검증 + 필터 설정 ─────────────
        console.log('[Step 3] 로그인 성공 확인 — 위치 및 정렬 확인 대기');
        try {
            // 다중 셀렉터 폴백 — 클래스명 변동 대응
            const locHeader = page.locator(
                'p.truncate.typo-title.font-semibold, p[class*="truncate"][class*="typo-title"], p:has-text("지도 주변"), p:has-text("집"), p:has-text("회사")'
            ).first();
            await locHeader.waitFor({ state: 'visible', timeout: 12000 });

            const locText = (await locHeader.innerText()).trim();
            const forceSetup = process.env.FORCE_LOCATION_SETUP === '1';
            if (!forceSetup && locText.includes('집') && locText.includes('+3km')) {
                console.log('[Step 3] ✅ 위치 이미 집 +3km로 설정됨');
            } else {
                console.log(`[Step 3] 현재 위치: '${locText}' → 위치 필터 설정 시작${forceSetup ? ' (FORCE)' : ''}`);
                await setupLocationFilter(page);
                const newLocText = await locHeader.innerText().catch(() => '');
                console.log(`[Step 3] 위치 설정 후: '${newLocText}'`);
            }

            // 정렬 필터 확인
            const sortBtn = page.locator('button').filter({ hasText: /순$/ }).first();
            await sortBtn.waitFor({ state: 'visible', timeout: 5000 }).catch(() => { });
            if (await sortBtn.count() > 0) {
                const sortText = await sortBtn.innerText();
                if (sortText.includes('리뷰 많은 순')) {
                    console.log('[Step 3] ✅ 정렬 이미 리뷰 많은 순으로 설정됨');
                } else {
                    console.log(`[Step 3] 현재 정렬: '${sortText}' → 정렬 설정 시작`);
                    await setupSortFilter(page);
                }
            } else {
                console.log('[Step 3] ⚠️ 정렬 버튼을 찾을 수 없습니다.');
            }
        } catch (e) {
            // URL 잔존 여부로 판정 — 헤더만 못 잡힌 거면 페이지 렌더링 지연, Step 5 가게 탐색은 진행
            const curUrl = page.url();
            let onCustomer = false;
            try { onCustomer = /\/customer(\/|\?|$|#)/.test(curUrl) && !curUrl.includes('auth/'); } catch { }
            if (onCustomer) {
                console.log(`[Step 3] ⚠️ 헤더/정렬 timeout 이지만 URL 은 /customer (${curUrl}) — 렌더링 지연 추정, Step 4~5 진행`);
                // Discord 알림 안 보냄 — 일시적 렌더링 지연일 가능성 높음
            } else {
                console.log('[Step 3] 위치 헤더 없음 + URL 도 /customer 아님 — 세션 만료:', e.message);
                result.result = 'failed';
                result.error = `세션 만료 추정 (URL=${curUrl}): ${e.message}`;
                // Discord 알림은 maybeAlertSessionDead 에서 6시간 1회 rate-limit
                await maybeAlertSessionDead(accountId);
                return result;
            }
        }

        // ── STEP 4: "예약 가능만" 필터 비활성화 ─────────────
        console.log('[Step 4] "예약 가능만" 필터 상태 확인');
        const reservableOnlyBtn = page.locator('button:has-text("예약 가능만")').first();
        if (await reservableOnlyBtn.count() > 0) {
            const cls = await reservableOnlyBtn.getAttribute('class') || '';
            // 활성(클래스에 bg-white 없음) → 비활성화
            if (!cls.includes('bg-white')) {
                console.log('[Step 4] "예약 가능만" 필터 ON → 해제');
                await reservableOnlyBtn.click();
                await page.waitForTimeout(500);
            } else {
                console.log('[Step 4] "예약 가능만" 필터 이미 OFF');
            }
        }

        // ── STEP 4.5: 주문 내역 → state 동기화 (별도 탭, 메인 페이지 보존) ────
        if (opts.syncState !== false) {
            console.log('[Step 4.5] 주문 내역 동기화 (aux 탭)');
            const syncResult = await syncStateFromOrderHistory(page);
            console.log(`[Step 4.5] 동기화 ${syncResult.synced}건 갱신 (총 ${syncResult.orders.length}건 발견)`);
        }

        // ── STEP 4.6: 공휴일 캐시 로드 (오늘 + 내일 월) ─────────
        const holidaySet = await loadHolidaysAround(new Date());

        // ── STEP 5: 타겟 가게 탐색 ──────────────────────────
        let foundAndReserved = false;

        for (const shop of targetShops) {
            console.log(`[Step 5] '${shop}' 탐색 시작`);

            // 스크롤하면서 해당 가게 카드를 찾음
            const shopLocator = () => page.locator('li').filter({
                has: page.locator(`span.mr-1.font-semibold.leading-6:has-text("${shop}")`)
            }).first();

            // 사용자 같은 마우스 휠 스크롤 — React 가상 스크롤 lazy-load 트리거 안정적
            const t5 = Date.now();
            let found = (await shopLocator().count()) > 0;
            let scrollCount = 0, prevH = 0, sameH = 0;
            while (!found && scrollCount < 40 && sameH < 3) {
                await page.mouse.wheel(0, 700);
                await page.waitForTimeout(80);
                found = (await shopLocator().count()) > 0;
                if (found) break;
                const h = await page.evaluate(() => document.body.scrollHeight).catch(() => 0);
                if (h === prevH) sameH++; else { prevH = h; sameH = 0; }
                scrollCount++;
            }
            if (found) {
                await shopLocator().scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
            }
            console.log(`[Step 5] '${shop}' 탐색 ${found ? '✓' : '✗'} (스크롤 ${scrollCount}회, ${Date.now() - t5}ms)`);

            if (!found) {
                console.log(`[Step 5] '${shop}' 목록에 없음. 다음 가게로.`);
                continue;
            }

            const shopCard = shopLocator();

            // ── 예약 불가 뱃지 확인 (재고 없음 / N분·N시간 전 예약마감 / 매진 / 다음 픽업 ... 예정) ─────────
            // 매칭되면 가게 상세 페이지 진입 없이 즉시 다음 가게로
            const cardText = (await shopCard.innerText().catch(() => '')).trim();
            const unavailMatch = cardText.match(/오늘\s*재고\s*없음|\d+\s*(?:분|시간)\s*전\s*(?:예약\s*마감|매진)|예약\s*마감|예약\s*종료|매진|다음\s*픽업\s*\d+\/\d+\([일월화수목금토]\)\s*예정|(?:오늘|내일)\s*\d{1,2}:\d{2}\s*픽업\s*예정|오픈\s*준비\s*중/);
            if (unavailMatch) {
                console.log(`[Step 5] '${shop}' → ${unavailMatch[0]} → 건너뜀 (가게 페이지 미진입)`);
                continue;
            }

            // 픽업 시간 추출 — dayText("내일")는 매칭용으로만 쓰고, 저장용 pickupTime은 시간 범위만
            let pickupTime = '';      // "15:00 ~ 21:30" — 저장용 (시간 범위만)
            let pickupTextFull = '';  // "내일 15:00 ~ 21:30" — 매칭용 (날짜 prefix 포함)
            try {
                const dayBadge = shopCard.locator('span.bg-blue-50').first();
                const timeRange = shopCard.locator('span.text-grey-600').filter({ hasText: /\d+:\d+\s*~\s*\d+:\d+/ }).first();
                const dayText = (await dayBadge.innerText().catch(() => '')).trim();
                const rangeText = (await timeRange.innerText().catch(() => '')).trim();
                pickupTime = rangeText;
                pickupTextFull = [dayText, rangeText].filter(Boolean).join(' ');
            } catch { /* ignore */ }

            // 픽업 윈도우 매칭 + skipShop 체크 (매칭은 dayText 포함된 풀 텍스트 사용)
            const pickupMatch = matchPickup(pickupTextFull, new Date(), holidaySet);
            if (!pickupMatch.ok) {
                const dow = pickupMatch.pickupDate ? pickupMatch.pickupDate.getDay() : '?';
                const win = pickupMatch.isHoliday ? PICKUP_WINDOWS[0] : PICKUP_WINDOWS[dow];
                const dowLabel = pickupMatch.isHoliday ? `${dow}(공휴일→주말)` : `${dow}`;
                console.log(`[Step 5] '${shop}' 픽업(${pickupTextFull}) 윈도우 불일치 → 스킵 (요일=${dowLabel}, 윈도우=${win ? `${win.start}~${win.end}` : '없음'})`);
                result.result = 'skipped_window';
                continue;
            }
            const isoDate = toLocalDateStr(pickupMatch.pickupDate);
            if (await skipShop(shop, pickupTime, pickupMatch)) {
                console.log(`[Step 5] '${shop}' (픽업 ${isoDate}, ${pickupMatch.weekKey}) skipShop=true → 스킵 (이미 예약됨)`);
                result.result = 'skipped_booked';
                continue;
            }

            const holidayTag = pickupMatch.isHoliday ? ' [공휴일]' : '';
            console.log(`[Step 5] '${shop}' → 재고 있음! 픽업: ${isoDate} ${pickupTime}${holidayTag} (${pickupMatch.weekKey}) → 상세 페이지 진입`);
            result.shop = shop;
            result.pickupTime = pickupTime;
            result.pickupDate = isoDate;
            result.weekKey = pickupMatch.weekKey;

            // 클릭 + 네비게이션 검증 + 다중 폴백
            const beforeUrl = page.url();
            const detailMarker = page.locator('button[data-slot="button"]').filter({ hasText: /픽업 예약하기/ }).first();

            const verifyNavigated = async (timeoutMs = 3000) => {
                const start = Date.now();
                while (Date.now() - start < timeoutMs) {
                    if (page.url() !== beforeUrl) return true;
                    if (await detailMarker.isVisible({ timeout: 100 }).catch(() => false)) return true;
                    await page.waitForTimeout(50);
                }
                return false;
            };

            const clickStrategies = [
                async () => { await shopCard.click({ force: true }); return 'li.click(force)'; },
                async () => {
                    // 카드 내부 첫 a/button 시도
                    const inner = shopCard.locator('a, button, [role="button"]').first();
                    if (await inner.count() === 0) throw new Error('no inner');
                    await inner.click({ force: true });
                    return 'inner-link';
                },
                async () => {
                    // 카드 중앙 좌표 직접 마우스 클릭
                    const box = await shopCard.boundingBox();
                    if (!box) throw new Error('no box');
                    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
                    return 'mouse.click center';
                },
                async () => {
                    // 가게명 span 클릭
                    const nameSpan = shopCard.locator('span.mr-1.font-semibold.leading-6').first();
                    await nameSpan.click({ force: true });
                    return 'name-span';
                },
                async () => {
                    // 가게 카드 내 div[class*="cursor"] 같은 클릭 가능 영역
                    const clickable = shopCard.locator('[class*="cursor"], [onclick]').first();
                    if (await clickable.count() === 0) throw new Error('no cursor');
                    await clickable.click({ force: true });
                    return 'cursor-area';
                },
            ];

            let clickedAndNav = false;
            for (const [idx, strat] of clickStrategies.entries()) {
                try {
                    const name = await strat();
                    console.log(`[Step 5] 클릭 전략 ${idx + 1}: ${name}`);
                    if (await verifyNavigated(2500)) {
                        clickedAndNav = true;
                        break;
                    }
                    console.log(`[Step 5] ⚠️ 전략 ${idx + 1} 후 네비게이션 미확인 → 다음 전략`);
                } catch (e) {
                    console.log(`[Step 5] 전략 ${idx + 1} 오류: ${e.message}`);
                }
            }

            if (!clickedAndNav) {
                console.log('[Step 5] ⚠️ 모든 클릭 전략 실패 → 디버그 덤프 후 다음 가게');
                await dumpDebug(page, 'step5-click-fail');
                continue;
            }

            // ── STEP 6: 상세 페이지 — 예약 버튼 클릭 ────────
            console.log('[Step 6] 상세 페이지 로딩 대기');
            const reserveBtn = page.locator('button[data-slot="button"]').filter({ hasText: /픽업 예약하기/ }).first();
            try {
                await reserveBtn.waitFor({ state: 'visible', timeout: 8000 });
            } catch {
                console.log('[Step 6] 예약 버튼 없음. 뒤로 이동.');
                await page.goBack();
                await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => { });
                continue;
            }

            const isDisabled = await reserveBtn.evaluate(btn => btn.disabled);
            const btnText = await reserveBtn.innerText();

            if (isDisabled) {
                console.log(`[Step 6] '${shop}' 예약 버튼 비활성화 (${btnText}). 뒤로 이동.`);
                await page.goBack();
                await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => { });
                continue;
            }

            console.log(`[Step 6] ✅ '${shop}' 예약 버튼 클릭! (${btnText})`);
            await reserveBtn.click();
            foundAndReserved = true;
            // 중간 알림 silence — 결제 완료/실패 시에만 Discord

            // ── STEP 7: 예약 진행 (1/3 ~ 결제하기 ~ orderConfirm 쿠폰선택 ~ 결제하기) ────────
            console.log('[Step 7] 예약 단계 진행 중...');
            const tossUrlRe = /(tosspayments|toss\.im|payments\.toss|js\.tosspayments)/i;
            const isTossOpen = () => page.frames().some(f => tossUrlRe.test(f.url()));

            let couponHandled = false;
            for (let step = 1; step <= 10; step++) {
                if (isTossOpen()) {
                    console.log('[Step 7] ✅ 토스 결제 frame 감지 → Step 8로 진입');
                    break;
                }

                // orderConfirm 페이지 도달 시 쿠폰 선택 (1회)
                if (!couponHandled && page.url().includes('orderConfirm')) {
                    await selectCoupon(page);
                    couponHandled = true;
                }

                const nextBtn = page.locator('button:visible').filter({ hasText: /^\s*(다음|결제하기)/ }).last();
                try {
                    await nextBtn.waitFor({ state: 'visible', timeout: 5000 });
                    const prevText = (await nextBtn.innerText()).trim();
                    console.log(`[Step 7] (${step}) "${prevText}" 클릭`);
                    await nextBtn.click({ force: true });

                    // 동적 대기: 버튼 텍스트 변화 / 버튼 사라짐 / 토스 frame 등장 중 하나 (최대 1.5초, 80ms 간격)
                    const start = Date.now();
                    while (Date.now() - start < 1500) {
                        if (isTossOpen()) break;
                        const cur = await nextBtn.innerText().catch(() => null);
                        if (cur === null || cur.trim() !== prevText) break;
                        await page.waitForTimeout(80);
                    }
                } catch {
                    console.log(`[Step 7] (${step}) 진행 버튼 못찾음 — 종료. URL: ${page.url()}`);
                    break;
                }
            }
            // 토스 frame 로딩 안정화 대기 (짧게)
            await page.waitForTimeout(800);

            // ── STEP 8: 토스 페이먼츠 결제창 처리 ────────────────
            console.log('[Step 8] 토스 페이먼츠 결제창 처리');
            try {
                // 8-0. 토스 결제 컨텍스트 탐색 (page or frame)
                console.log('[Step 8-0] 토스 결제 컨텍스트 탐색 (page.frames 순회)...');

                // 토스 페이먼츠 도메인 후보 패턴
                const tossUrlRe = /(tosspayments|toss\.im|payments\.toss|js\.tosspayments)/i;

                // "신한"이 있는 frame을 동적으로 탐색
                let tossFrame = await findFrameMatching(page, async (frame) => {
                    const url = frame.url();
                    // 도메인 매칭 우선
                    if (tossUrlRe.test(url)) {
                        try {
                            const visible = await frame.locator('text=신한').first().isVisible({ timeout: 800 });
                            if (visible) return true;
                        } catch {}
                    }
                    return false;
                }, 20000, 500);

                // 도메인 매칭 실패 시: 본문에 "신한" 또는 "카드사 선택"이 있는 frame 찾기
                if (!tossFrame) {
                    console.log('[Step 8-0] 토스 도메인 frame 못 찾음 → "신한" 텍스트 있는 frame 광범위 탐색');
                    tossFrame = await findFrameMatching(page, async (frame) => {
                        try {
                            const has = await frame.locator('text=신한').first().isVisible({ timeout: 500 });
                            return has;
                        } catch { return false; }
                    }, 10000, 500);
                }

                if (!tossFrame) {
                    console.log('[Step 8-0] ⚠️ 토스 결제 frame 발견 실패 → 디버그 덤프 저장');
                    await dumpDebug(page, 'step8-no-toss-frame');
                    throw new Error('토스 결제 frame을 찾지 못했습니다.');
                }
                console.log(`[Step 8-0] ✅ 토스 frame 확보: ${tossFrame.url()}`);

                // 8-1. "신한" 카드 선택 (SOL Pay 경로)
                console.log('[Step 8-1] 신한카드 선택');
                const shinhanBtn = tossFrame.locator('text=신한').first();
                await shinhanBtn.waitFor({ state: 'visible', timeout: 10000 });
                await shinhanBtn.click({ force: true });
                await page.waitForTimeout(250);

                // 8-2. 이메일(선택) 지우기
                console.log('[Step 8-2] 이메일(선택) 내용 지우기');
                try {
                    const inputs = await tossFrame.locator('input').all();
                    for (const input of inputs) {
                        const val = await input.inputValue().catch(() => '');
                        if (val && val.includes('@')) {
                            await input.fill('');
                            break;
                        }
                    }
                } catch {}

                // 8-3. [필수] 약관 동의 체크 — 실제 input 토글까지 확인
                console.log('[Step 8-3] 필수 약관 동의 체크');
                const ensureRequiredAgreed = async () => {
                    // 토스 필수 약관 체크박스 — Radix UI 사용 (input은 숨김 처리)
                    // <input aria-label="[필수] 서비스 이용 약관, 개인정보 처리 동의" type="checkbox">
                    const cb = tossFrame.locator('input[type="checkbox"][aria-label*="[필수]"]').first();
                    if (await cb.count() === 0) {
                        // fallback: 첫 체크박스
                        const first = tossFrame.locator('input[type="checkbox"]').first();
                        if (await first.count() === 0) return false;
                        return await tryToggle(first);
                    }
                    return await tryToggle(cb);

                    async function tryToggle(cbLoc) {
                        if (await cbLoc.isChecked().catch(() => false)) return true;
                        await cbLoc.check({ force: true }).catch(() => {});
                        await page.waitForTimeout(120);
                        if (await cbLoc.isChecked().catch(() => false)) return true;
                        await cbLoc.evaluate(el => el.click()).catch(() => {});
                        await page.waitForTimeout(120);
                        if (await cbLoc.isChecked().catch(() => false)) return true;
                        const parentLabel = cbLoc.locator('xpath=ancestor::label[1]').first();
                        if (await parentLabel.count() > 0) {
                            await parentLabel.click({ force: true }).catch(() => {});
                            await page.waitForTimeout(120);
                            if (await cbLoc.isChecked().catch(() => false)) return true;
                        }
                        const radixBtn = tossFrame.locator('button[role="checkbox"]').first();
                        if (await radixBtn.count() > 0) {
                            await radixBtn.click({ force: true }).catch(() => {});
                            await page.waitForTimeout(120);
                            if (await cbLoc.isChecked().catch(() => false)) return true;
                        }
                        return false;
                    }
                };

                let agreed = await ensureRequiredAgreed();
                if (!agreed) {
                    console.log('[Step 8-3] ⚠️ 약관 체크 실패 → 디버그 덤프');
                    await dumpDebug(page, 'step8-3-checkbox-fail');
                }

                // 8-4. "다음" 버튼 클릭 (필요 시 약관 팝업 처리 후 재시도)
                console.log('[Step 8-4] 결제창 "다음" 버튼 클릭');
                const clickTossNext = async () => {
                    const btn = tossFrame.locator('button').filter({ hasText: /^\s*다음\s*$/ }).first();
                    if (await btn.isVisible({ timeout: 4000 }).catch(() => false)) {
                        await btn.click({ force: true });
                        return true;
                    }
                    return false;
                };

                await clickTossNext();
                await page.waitForTimeout(400);

                // 약관 미동의 팝업 ("결제하기 위해 필수 약관에 동의해주세요." + 확인) 감지 → 닫고 재시도
                const dismissAgreePopup = async () => {
                    // 팝업은 page 또는 tossFrame에 모두 있을 수 있음
                    const ctxs = [tossFrame, page];
                    for (const ctx of ctxs) {
                        const popupText = ctx.locator('text=/필수\\s*약관에\\s*동의|약관에\\s*동의해\\s*주세요/').first();
                        if (await popupText.isVisible({ timeout: 1500 }).catch(() => false)) {
                            console.log('[Step 8-4] 약관 미동의 팝업 감지 → 확인 클릭');
                            const okBtn = ctx.locator('button').filter({ hasText: /^\s*확인\s*$/ }).first();
                            if (await okBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
                                await okBtn.click({ force: true }).catch(() => {});
                                await page.waitForTimeout(500);
                                return true;
                            }
                        }
                    }
                    return false;
                };

                if (await dismissAgreePopup()) {
                    console.log('[Step 8-4] 약관 재체크 후 다음 재클릭');
                    agreed = await ensureRequiredAgreed();
                    await page.waitForTimeout(200);
                    await clickTossNext();
                    await page.waitForTimeout(800);
                    if (await dismissAgreePopup()) {
                        console.log('[Step 8-4] ⚠️ 약관 체크 2회 실패 → 디버그');
                        await dumpDebug(page, 'step8-4-agree-retry-fail');
                    }
                }
                // 다음 화면(신한카드 결제수단 선택) 등장 대기 — findSolPayBtn 폴링이 자체 처리

                // 8-5. "신한 SOLPay" 클릭 + 팝업 캡처
                console.log('[Step 8-5] 신한 SOLPay 선택');
                let targetContext = null; // 비밀번호 입력이 일어날 곳 (Page 또는 Frame)

                // 신한 SOLPay 버튼은 신한카드 결제 선택 모달(별도 iframe)에 렌더링됨.
                // 실제 HTML: <a href="javascript:onLoadHandlerFan();" title="신한 SOLPay 결제하러 가기" class="card-btn">
                //   <span class="img-bg shsolpay tit"><span class="sr-only">신한 SOLPay</span></span>
                // 텍스트는 sr-only 안이라 페이지/frame 전수조사 필요
                const findSolPayBtn = async () => {
                    const allCtxs = [page, ...page.frames().map(f => f)];
                    for (const ctx of allCtxs) {
                        const candidates = [
                            // 가장 정확: title 속성
                            ctx.locator('a[title*="신한 SOLPay"], a[title*="신한SOLPay"]').first(),
                            // 클래스 기반: card-btn 안 .shsolpay
                            ctx.locator('a.card-btn:has(.shsolpay)').first(),
                            // sr-only 텍스트 매칭
                            ctx.locator('a, button').filter({ has: ctx.locator('text=신한 SOLPay') }).first(),
                            // 일반 텍스트 매칭
                            ctx.locator('a, button').filter({ hasText: /신한\s*SOL\s*Pay/i }).first(),
                        ];
                        for (const c of candidates) {
                            try {
                                if (await c.count() === 0) continue;
                                // sr-only는 visible이 아닐 수 있어 count로 우선 판별
                                if (await c.isVisible({ timeout: 500 }).catch(() => false)) return c;
                                // 클릭 가능한 ancestor가 있으면 그것을 사용
                                return c;
                            } catch { /* ignore */ }
                        }
                    }
                    return null;
                };

                let solPayBtn = await findSolPayBtn();
                const sStart = Date.now();
                while (!solPayBtn && Date.now() - sStart < 8000) {
                    await page.waitForTimeout(150);
                    solPayBtn = await findSolPayBtn();
                }

                if (solPayBtn) {
                    // 팝업 또는 same-window — 짧은 타임아웃으로 race
                    const popupPromise = context.waitForEvent('page', { timeout: 1500 }).catch(() => null);
                    await solPayBtn.click({ force: true });
                    const popup = await popupPromise;
                    if (popup) {
                        try { await popup.waitForLoadState('domcontentloaded', { timeout: 10000 }); } catch {}
                        console.log(`[Step 8-5] ✅ 신한 SOLPay 팝업 열림: ${popup.url()}`);
                        targetContext = popup;
                    } else {
                        console.log('[Step 8-5] ✅ 신한 SOLPay 클릭 (같은 창)');
                        targetContext = page;
                    }
                } else {
                    console.log('[Step 8-5] ⚠️ 신한 SOLPay 버튼 못 찾음 → 디버그');
                    await dumpDebug(page, 'step8-no-solpay');
                }

                // ── STEP 9: 간편비밀번호 입력 (323893) ────────────────
                if (targetContext) {
                    const pinHostPage = targetContext;
                    // 3초 고정 대기 제거 — findFrameMatching 가 자체 폴링함
                    const findPinFrame = async (timeoutMs = 10000) => {
                        return await findFrameMatching(pinHostPage, async (frame) => {
                            try {
                                const has = await frame.locator('text=/간편\\s*비밀\\s*번호|ShinhanCard|신한\\s*SOL\\s*페이/').first().isVisible({ timeout: 200 });
                                return has;
                            } catch { return false; }
                        }, timeoutMs, 100);
                    };

                    const t9 = Date.now();
                    let pinFrame = await findPinFrame();
                    console.log(`[Step 9] 비밀번호 frame 진입 ${Date.now() - t9}ms`);
                    const pinCtx = pinFrame || pinHostPage;
                    console.log(`[Step 9] 비밀번호 컨텍스트: ${pinFrame ? `frame(${pinFrame.url()})` : 'main page'}`);

                    // 9-1. 간편비밀번호 입력 필드 클릭 + 키패드 등장 검증 (다중 전략)
                    console.log('[Step 9-1] 간편비밀번호 입력 필드 다중 전략 클릭');
                    const pwClickStart = Date.now();

                    // 키패드 등장 여부 검사 (img.kpd-image-button 우선, 없으면 "입력완료" 텍스트)
                    const keypadAppeared = async () => {
                        for (const f of pinHostPage.frames()) {
                            try {
                                const img = await f.$('img.kpd-image-button');
                                if (img && await img.isVisible().catch(() => false)) return f;
                                const has = await f.locator('text=/입력\\s*완료/').first().isVisible({ timeout: 80 }).catch(() => false);
                                if (has) return f;
                            } catch {}
                        }
                        return null;
                    };

                    const inputLoc = pinCtx.locator('#app_pwd').first();
                    const inputHandle = await inputLoc.elementHandle().catch(() => null);

                    // 클릭 전략 — 키패드 뜰 때까지 순차 시도
                    const strategies = [
                        async () => { await inputLoc.click({ force: true }); return 'click-force'; },
                        async () => { await inputLoc.focus(); await inputLoc.click({ force: true }); return 'focus+click'; },
                        async () => {
                            const box = await inputHandle.boundingBox();
                            if (!box) throw new Error('no box');
                            await pinHostPage.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
                            await pinHostPage.mouse.down();
                            await pinHostPage.mouse.up();
                            return 'mouse-down/up';
                        },
                        async () => {
                            await inputLoc.dispatchEvent('mousedown');
                            await inputLoc.dispatchEvent('mouseup');
                            await inputLoc.dispatchEvent('click');
                            return 'dispatchEvent';
                        },
                        async () => { await inputLoc.tap({ force: true }); return 'tap'; },
                        async () => {
                            // 키보드 포커스 + Enter
                            await inputLoc.focus();
                            await pinHostPage.keyboard.press('Space').catch(() => {});
                            return 'focus+space';
                        },
                        async () => {
                            // 다시 일반 클릭
                            await inputLoc.click({ force: true });
                            await targetContext.waitForTimeout(200);
                            await inputLoc.click({ force: true });
                            return 'double-click';
                        },
                    ];

                    let keypadFrame = null;
                    for (const [idx, strat] of strategies.entries()) {
                        try {
                            const name = await strat();
                            console.log(`[Step 9-1] 전략 ${idx + 1}/${strategies.length}: ${name}`);
                        } catch (e) {
                            console.log(`[Step 9-1] 전략 ${idx + 1} 오류: ${e.message}`);
                            continue;
                        }
                        // 키패드 등장 폴링 (전략당 최대 1.5초)
                        const sStart = Date.now();
                        while (Date.now() - sStart < 1500) {
                            keypadFrame = await keypadAppeared();
                            if (keypadFrame) break;
                            await targetContext.waitForTimeout(80);
                        }
                        if (keypadFrame) {
                            console.log(`[Step 9-1] ✅ 키패드 등장 (전략 ${idx + 1}, 총 ${Date.now() - pwClickStart}ms)`);
                            break;
                        }
                    }

                    if (!keypadFrame) keypadFrame = pinFrame;
                    const kpCtx = keypadFrame || pinCtx;
                    console.log(`[Step 9-2] kpCtx 확보 (총 ${Date.now() - pwClickStart}ms)`);

                    // 9-3. nProtect 이미지 키패드 — img.kpd-image-button + div.kpd-data ──
                    // .kpd-data 는 절대좌표 div로 각 숫자의 클릭 영역. inline style 로 정확 위치 식별.
                    const pin = cfg.solPayPin;
                    if (!pin) throw new Error(`SOL_PAY_PIN 미설정 (env: ${cfg.solPayPinEnv})`);
                    const MAX_PIN_ATTEMPTS = 10;

                    // 키패드 frame + 이미지 + 클릭 영역 div 핸들들을 찾는 헬퍼
                    // 반환: { frame, img, kpdDataEls } | null
                    const findKeypadAssets = async () => {
                        const contexts = [];
                        // pinFrame, kpCtx, pinCtx 를 Frame 개체로 통일
                        const allFrames = pinHostPage.frames();
                        for (const f of allFrames) contexts.push(f);

                        for (const ctx of contexts) {
                            try {
                                const img = await ctx.$('img.kpd-image-button');
                                if (!img) continue;
                                const visible = await img.isVisible().catch(() => false);
                                if (!visible) continue;
                                const kpdDataEls = await ctx.$$('.kpd-data').catch(() => []);
                                return { frame: ctx, img, kpdDataEls };
                            } catch {}
                        }
                        return null;
                    };

                    // 에러 팝업 감지 → 확인 클릭
                    const dismissErrorPopup = async () => {
                        const ctxs = [kpCtx, pinCtx, pinHostPage];
                        for (const c of ctxs) {
                            const popup = c.locator('text=/결제비밀번호를?\\s*입력|입력하여\\s*주시기|일치하지\\s*않/').first();
                            if (await popup.isVisible({ timeout: 400 }).catch(() => false)) {
                                console.log('[Step 9-popup] 에러 팝업 감지 → 확인 클릭');
                                const ok = c.locator('button').filter({ hasText: /^\s*확인\s*$/ }).first();
                                if (await ok.isVisible({ timeout: 600 }).catch(() => false)) {
                                    await ok.click({ force: true }).catch(() => {});
                                    await targetContext.waitForTimeout(500);
                                    return true;
                                }
                            }
                        }
                        return false;
                    };

                    const tryClickBtn = async (re, label) => {
                        const ctxs = [kpCtx, pinCtx, pinHostPage];
                        for (const c of ctxs) {
                            const cands = [
                                c.getByRole('button', { name: re }).first(),
                                c.locator('button, a').filter({ hasText: re }).first(),
                            ];
                            for (const loc of cands) {
                                if (await loc.isVisible({ timeout: 600 }).catch(() => false)) {
                                    await loc.click({ force: true }).catch(() => {});
                                    console.log(`[Step 9-3] '${label}' 클릭`);
                                    return true;
                                }
                            }
                        }
                        return false;
                    };

                    let pinSucceeded = false;
                    let prevImgSrc = null; // 이전 attempt의 키패드 src — 새로고침 감지용

                    for (let attempt = 1; attempt <= MAX_PIN_ATTEMPTS; attempt++) {
                        console.log(`[Step 9-3] PIN 입력 시도 (${attempt}/${MAX_PIN_ATTEMPTS})`);

                        // 키패드 새로 그려질 때까지 대기 (재시도 시: 이전 src와 달라질 때까지)
                        let assets = null;
                        const waitStart = Date.now();
                        while (Date.now() - waitStart < 6000) {
                            assets = await findKeypadAssets();
                            if (assets && assets.kpdDataEls.length >= 10) {
                                const curSrc = await assets.img.getAttribute('src').catch(() => null);
                                if (!prevImgSrc || curSrc !== prevImgSrc) break;
                                // 같은 src — 아직 새로고침 안됨
                            }
                            await targetContext.waitForTimeout(100);
                        }
                        if (!assets) {
                            console.log('[Step 9-3] ⚠️ 키패드 이미지/kpd-data 못 찾음');
                            await dumpDebug(pinHostPage, `step9-no-keypad-attempt${attempt}`);
                            break;
                        }
                        const curSrc = await assets.img.getAttribute('src').catch(() => null);
                        const refreshed = prevImgSrc && curSrc !== prevImgSrc ? '✓ 새로고침' : '(첫 시도)';
                        console.log(`[Step 9-3] 키패드 확보 ${refreshed} (${Date.now() - waitStart}ms, kpd-data ${assets.kpdDataEls.length}개)`);
                        prevImgSrc = curSrc;

                        // OCR 매핑
                        const digitMap = await buildKeypadDataMap(assets.img, assets.kpdDataEls, assets.frame, `attempt${attempt}`);

                        const missing = [...pin].filter(d => !(d in digitMap));
                        if (missing.length > 0) {
                            console.log(`[Step 9-3] ⚠️ 매핑 누락: ${missing.join(',')} → ↻ 리셋해 새 키패드 받기`);
                            const resetCandidates = [
                                assets.frame.locator('[class*="reset" i]').first(),
                                assets.frame.locator('button[aria-label*="초기화"], button[title*="초기화"]').first(),
                                assets.frame.locator('img[alt*="초기화"]').first(),
                            ];
                            for (const r of resetCandidates) {
                                if (await r.count().catch(() => 0) > 0) {
                                    await r.click({ force: true }).catch(() => {});
                                    break;
                                }
                            }
                            // 다음 attempt 에서 src 변화 폴링이 자연 대기 처리 (waitForTimeout 제거)
                            continue;
                        }

                        // PIN 입력 — 매 클릭 후 입력 길이 증가 확인 (nProtect 처리 지연 대응)
                        // 입력 길이 검사: #app_pwd.value 또는 visible mask
                        const getInputLen = async () => {
                            try {
                                return await assets.frame.evaluate(() => {
                                    const i = document.querySelector('#app_pwd');
                                    if (!i) return -1;
                                    // value 길이 또는 maxlength 체크
                                    return (i.value || '').length;
                                });
                            } catch { return -1; }
                        };

                        let aborted = false;
                        let prevLen = await getInputLen();
                        console.log(`[Step 9-3] PIN 입력 시작 (초기 길이: ${prevLen})`);

                        for (let pinIdx = 0; pinIdx < pin.length; pinIdx++) {
                            const ch = pin[pinIdx];
                            try {
                                await digitMap[ch].click({ force: true });
                            } catch (err) {
                                console.log(`[Step 9-3] '${ch}' 클릭 오류: ${err.message}`);
                            }

                            // 입력 등록 폴링 — 길이 증가 또는 src 변화까지 최대 1.5초
                            const t0 = Date.now();
                            let registered = false;
                            while (Date.now() - t0 < 1500) {
                                const midSrc = await assets.img.getAttribute('src').catch(() => null);
                                if (midSrc && midSrc !== curSrc) {
                                    console.log(`[Step 9-3] ⚠️ '${ch}' 후 키패드 새로고침 → abort`);
                                    aborted = true;
                                    prevImgSrc = midSrc;
                                    break;
                                }
                                const curLen = await getInputLen();
                                if (curLen > prevLen) {
                                    registered = true;
                                    prevLen = curLen;
                                    break;
                                }
                                await targetContext.waitForTimeout(80);
                            }
                            if (aborted) break;

                            if (registered) {
                                console.log(`[Step 9-3] '${ch}' 클릭 ✓ (길이 ${prevLen}, ${Date.now() - t0}ms)`);
                            } else {
                                // 길이 변화 감지 못 함 — 한번 더 클릭 (가능성: enc=on으로 value가 항상 빔)
                                console.log(`[Step 9-3] '${ch}' 길이 변화 미감지 (enc='on' 가능) → 350ms 추가 대기 후 다음`);
                                await targetContext.waitForTimeout(350);
                            }
                        }
                        if (aborted) continue;
                        console.log(`[Step 9-3] PIN ${pin.length}자리 입력 완료`);

                        // 입력완료 → 결제하기
                        await targetContext.waitForTimeout(300);
                        await tryClickBtn(/입력\s*완료/, '입력완료');
                        await targetContext.waitForTimeout(700);
                        await tryClickBtn(/^\s*결제\s*하기\s*$/, '결제하기');
                        await targetContext.waitForTimeout(1500);

                        // 에러 팝업 감지 → 확인 클릭 → 키패드 자동 새로고침
                        const popupShown = await dismissErrorPopup();
                        if (popupShown) {
                            console.log(`[Step 9-3] 에러 팝업 닫음 → 키패드 자동 새로고침 대기 후 재시도`);
                            // 다음 attempt 에서 자연스럽게 src 변화 폴링이 처리
                            continue;
                        }
                        pinSucceeded = true;
                        break;
                    }

                    if (pinSucceeded) {
                        console.log('[Step 9] ✅ 최종 결제 시도 완료');
                        result.result = 'paid';
                        await sendDiscordMessage(`✅ 결제 완료 — **${shop}**${pickupTime ? ` (픽업: ${pickupTime})` : ''}`);
                    } else {
                        console.log(`[Step 9] ⚠️ PIN 입력 ${MAX_PIN_ATTEMPTS}회 모두 실패`);
                        result.result = 'failed';
                        result.error = 'PIN 입력 실패';
                        await sendDiscordMessage(`❌ 결제 실패 — **${shop}** (PIN 실패)`);
                    }
                }
            } catch (e) {
                console.log('[Step 8/9] 결제창 처리 중 에러:', e.message);
                await dumpDebug(page, 'step8-error');
                result.result = 'failed';
                result.error = e.message;
                await sendDiscordMessage(`❌ 결제 실패 — **${shop}** (사유: ${e.message})`);
            }

            // 결제 성공 → 사이클 종료
            if (result.result === 'paid') break;

            // 결제 실패 → 메인 페이지 복귀 후 다음 가게 시도
            console.log(`[Recovery] '${shop}' 결제 실패 → 메인 페이지 복귀 후 다음 가게 시도`);
            try {
                await page.goto('https://app.luckymeal.io/customer', { waitUntil: 'domcontentloaded', timeout: 10000 });
                await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => { });
                await page.waitForTimeout(1000);
            } catch (navErr) {
                console.log('[Recovery] 메인 페이지 복귀 실패 — 사이클 종료:', navErr.message);
                break;
            }
        }

        if (!foundAndReserved) {
            if (result.result === 'skipped_booked') {
                console.log('[Done] 모든 타겟 가게 이미 예약됨 → 스킵');
            } else if (result.result === 'skipped_window') {
                console.log('[Done] 타겟 가게 픽업 시간이 사용자 윈도우와 불일치 → 스킵');
            } else {
                console.log('[Done] 예약 가능한 타겟 가게 없음.');
            }
            // silence — 슬롯 없는/스킵 케이스는 알림 안 보냄
        }

    } catch (e) {
        console.error('[Error]', e.message);
        result.result = 'failed';
        result.error = e.message;
        await sendDiscordMessage(`❌ 자동화 에러: ${e.message}`);
    } finally {
        const elapsed = ((Date.now() - runStart) / 1000).toFixed(1);
        result.elapsed = +elapsed;
        console.log(`[Done] 전체 소요 ${elapsed}초 — 결과: ${result.result}${result.shop ? ` (${result.shop})` : ''}`);
        // 헤드리스/CLI 모두 5초 후 자동 종료
        await new Promise(r => setTimeout(r, 5000));
        await context.close().catch(() => {});
    }
    return result;
}

module.exports = { runOnce, matchPickup, isoWeekKey, fetchOrderHistory, syncStateFromOrderHistory, sendDiscordMessage };

// CLI 직접 실행 시
if (require.main === module) {
    runOnce().then(r => {
        console.log('[Result]', JSON.stringify(r));
        process.exit(0);
    }).catch(e => {
        console.error('[Fatal]', e);
        process.exit(1);
    });
}
