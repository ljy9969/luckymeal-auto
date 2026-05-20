// 럭키밀 자동 예약 스케줄러
// - 레밍스/세련: */10 9-21 * * * (10분 간격, 9시~21시, 매일)
// - 주간 요약:      0 18 * * 5 (금요일 18:00)
require('dotenv').config();
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');
const { runOnce, isoWeekKey, fetchOrderHistory, sendDiscordMessage } = require('./index');
const state = require('./state');

const TIMEZONE = 'Asia/Seoul';

// ── 로컬 시간 헬퍼 (KST) ───────────────────────────────────
const pad = (n) => String(n).padStart(2, '0');
const yy = (d) => String(d.getFullYear()).slice(-2);
// YYYY-MM-DD (state.json 호환용 — Date 생성자 파싱 가능)
const localDateStr = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const nowLocal = () => {
    const d = new Date();
    return `${localDateStr(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};
// YY-MM-DD (로그 파일명 / 사이클 배너용) + 한글 요일
const DOW_KR = ['일', '월', '화', '수', '목', '금', '토'];
const logDateStr = (d = new Date()) => `${yy(d)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const logDateTime = () => {
    const d = new Date();
    return `${logDateStr(d)}(${DOW_KR[d.getDay()]}) ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};
// HH:MM:SS — 사이클 내부 로그 prefix
const logTime = () => {
    const d = new Date();
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

// ── 파일 로깅 ──────────────────────────────────────────────
// 현재 단일 계정 운영(A) → logs/hunt.log 한 파일에 누적
// (멀티 계정 확장 시 ACCOUNT_ID 별로 hunt-{ID}.log 분리할 수 있도록 ACCOUNT_ID 자체는 유지)
const ACCOUNT_ID = process.env.ACCOUNT_ID || 'A';
const LOG_DIR = path.join(__dirname, 'logs');
if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
const LOG_FILE = path.join(LOG_DIR, 'hunt.log');

// 어제 이전 로그 정리 — createWriteStream(append) 직전에 실행해야 새 사이클 내용이 안 잘림
// 1) hunt.log 가 어제 mtime이면 truncate (당일만 보존)
// 2) 기존 hunt-*.log (멀티계정 시절 잔존) 일괄 삭제
// 3) 기존 scheduler-*.log (날짜 포맷 시절 잔존) 일괄 삭제
(function cleanupOldLogs() {
    try {
        const today = new Date();
        const sod = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
        for (const f of fs.readdirSync(LOG_DIR)) {
            const fp = path.join(LOG_DIR, f);
            if (f.startsWith('scheduler-') && f.endsWith('.log')) {
                fs.unlinkSync(fp);
                continue;
            }
            if (/^hunt-[A-Z]\.log$/.test(f)) {
                fs.unlinkSync(fp);
                continue;
            }
            if (f === 'hunt.log') {
                const stat = fs.statSync(fp);
                if (stat.mtime.getTime() < sod) fs.writeFileSync(fp, '');
            }
        }
    } catch (e) { /* silent — cleanup 실패는 본 작업에 영향 안 줌 */ }
})();

const logStream = fs.createWriteStream(LOG_FILE, { flags: 'a' });

const origLog = console.log.bind(console);
const origErr = console.error.bind(console);
// prefix는 시간만 (HH:MM:SS) — 사이클 시작 배너에 YY-MM-DD HH:MM:SS 가 들어 있어 날짜는 그쪽에서 식별
// 재귀 방지 — writeLog 안에서 origLog/origErr 가 EPIPE 던지면 uncaughtException → console.error → writeLog 무한 루프
// 폭주 가드: logStream.write 실패 시 silent 처리, origLog/origErr 호출도 try-catch 로 감쌈
let _logErrorOnce = false;
const writeLog = (args) => {
    try {
        const msg = args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
        // 사이클 배너만 timestamp 없이 그대로 — 빈 줄 + 배너로 시각적 분리
        // (그 외 \n 시작 메시지는 일반 timestamp 로 prefix)
        const line = msg.startsWith('\n=== ') ? `${msg}\n` : `[${logTime()}] ${msg}\n`;
        logStream.write(line);
    } catch (e) {
        if (!_logErrorOnce) {
            _logErrorOnce = true;
            try { fs.appendFileSync(LOG_FILE, `[${logTime()}] [LOG-ERROR] ${e.message}\n`); } catch {}
        }
    }
};
console.log = (...a) => { try { origLog(...a); } catch {} writeLog(a); };
console.error = (...a) => { try { origErr(...a); } catch {} writeLog(a); };

// uncaughtException / unhandledRejection 핸들러는 절대 console.* 를 부르지 말 것
// (EPIPE 등 stdout/stderr 깨진 상황에서 console.error 가 다시 uncaughtException 을 던져 재귀 폭주)
// 직접 fs.appendFileSync 로 파일에만 기록
let _fatalLogged = false;
const fatalLog = (tag, e) => {
    if (_fatalLogged) return;
    _fatalLogged = true;
    const msg = `[${logTime()}] [${tag}] ${(e && (e.stack || e.message)) || e}\n`;
    try { fs.appendFileSync(LOG_FILE, msg); } catch {}
    // 프로세스를 종료시켜 좀비/폭주 방지. Task Scheduler 가 다음 사이클에 새로 시작
    setTimeout(() => process.exit(1), 100);
};
process.on('uncaughtException', (e) => fatalLog('Uncaught', e));
process.on('unhandledRejection', (e) => fatalLog('UnhandledRejection', e));

// 주간 슬롯 보유 여부 — 픽업 일자 기준 ISO 주차
function hasWeekSlot(date = new Date()) {
    // 오늘 결제 시 픽업은 내일 → 픽업 일자 = today+1 의 주차로 비교
    // 단, 가게 카드 픽업이 "오늘"인 경우도 있어 매칭 시점에 정확한 주차 결정 필요
    // 여기선 "오늘 + 1일" 기준으로 보수적 검사
    const tomorrow = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1);
    const wk = isoWeekKey(tomorrow);
    return state.getWeekSlots(wk).length > 0;
}

// 사이클 1회 실행 — 단일 사이클에서 우선순위대로 모두 시도
// 1. 레밍스 → 슬롯+윈도우 일치 시 시도 (그 주에 같은 가게+픽업일 중복만 차단)
// 2. 세련   → 동일 (1순위 실패해도 시도)
// 미스틱 래빗 제외 (2026-04-30~)
async function runCycle(mode) {
    if (!state.acquireLock()) {
        console.log(`[Cycle] 락 획득 실패 — 다른 프로세스 진행 중`);
        return;
    }

    try {
        // 타겟 가게는 index.js의 ACCOUNT_CONFIGS에서 자동 결정 (A=레밍스/세련)
        console.log(`\n=== [Cycle] ${logDateTime()} 시작 (계정 ${ACCOUNT_ID}, mode=${mode}) ===`);

        // skipShop: 같은 가게 + 같은 픽업일 중복만 차단 (그 주의 다른 가게/다른 날짜는 허용)
        const skipShop = async (shop, pickupTime, pickupMatch) => {
            const weekKey = pickupMatch.weekKey;
            const existingSlots = state.getWeekSlots(weekKey);
            const isoDate = localDateStr(pickupMatch.pickupDate);

            if (existingSlots.some(s => s.shop === shop && s.pickupDate === isoDate)) {
                console.log(`[skipShop] ${shop} ${isoDate} 이미 결제됨 → 스킵`);
                return true;
            }
            return false;
        };

        // headless=false로 동작 — 카카오 .user-data 세션이 비-headless 환경에서 생성되어
        // headless 모드에서는 fingerprint 차이로 세션이 무효화됨. 백그라운드처럼 보이게 하려면
        // OS 레벨에서 창 위치를 화면 밖으로 보내거나 별도 가상 디스플레이 사용.
        const useHeadless = process.env.SCHEDULER_HEADLESS === 'true';
        let result;
        try {
            // autoLogin: false — 스케줄 사이클은 자동 카카오 로그인 시도 금지 (세션 무효화 방지)
            result = await runOnce({ accountId: ACCOUNT_ID, headless: useHeadless, skipShop, autoLogin: false });
        } catch (e) {
            console.error(`[Cycle:${mode}] runOnce 예외:`, e.stack || e.message);
            result = { result: 'failed', error: e.message };
        }
        if (!result || typeof result !== 'object') {
            console.error(`[Cycle:${mode}] runOnce가 유효한 결과 반환 안 함: ${result}`);
            result = { result: 'failed', error: 'runOnce returned undefined' };
        }
        // [Done] 전체 소요 ... 결과: ... 라인이 runOnce에서 이미 출력되므로 중복 발송 안 함
        if (result.result === 'paid') {
            state.recordPaid(result.weekKey, result.shop, result.pickupDate, result.pickupTime);
            const updated = state.read();
            console.log(`[State] 갱신 후 weeklySlots:`, JSON.stringify(updated.weeklySlots, null, 2));
            await sendDiscordMessage(
                `📝 **state 갱신** — ${result.weekKey}\n` +
                `• 가게: ${result.shop}\n` +
                `• 픽업일: ${result.pickupDate}\n` +
                `• 픽업시간: ${result.pickupTime}\n` +
                `• 결제시각: ${(updated.weeklySlots[result.weekKey] || []).find(x => x.shop === result.shop && x.pickupDate === result.pickupDate)?.paidAt}\n` +
                `• 그 주 누적: ${(updated.weeklySlots[result.weekKey] || []).length}건`
            );
        } else if (result.result === 'failed') {
            // ANSI 이스케이프(0x1B) + 컨트롤 문자 제거 — JSON 저장 안전성 보장
            const cleanError = String(result.error || 'unknown')
                .replace(/\x1b\[[0-9;]*m/g, '')   // ANSI color codes
                .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '') // 그 외 control chars (탭/개행은 보존)
                .slice(0, 500);
            state.recordFailed(result.shop || '?', cleanError, result.pickupTime);
            const updated = state.read();
            console.log(`[State] 실패 기록 — history 마지막:`, JSON.stringify(updated.history[updated.history.length - 1], null, 2));
        }
    } finally {
        state.releaseLock();
    }
}

// 운영 윈도우(9~21시) 외에는 사이클 시작하지 않음 (요일은 매일)
function inOperatingHours() {
    const now = new Date();
    const h = now.getHours();
    return h >= 9 && h <= 21;
}

// 주간 요약 발송 — 금요일 18:00
async function sendWeeklySummary() {
    const sum = state.weeklySummary();
    const lines = [
        '📊 **주간 요약** (지난 7일)',
        `- 결제 성공: ${sum.paid.length}건`,
        ...sum.paid.map(p => `  • ${p.shop} ${p.pickupDate} ${p.pickupTime || ''}`),
        `- 결제 실패: ${sum.failed.length}건`,
        ...sum.failed.slice(0, 5).map(f => `  • ${f.shop} (${f.reason})`),
        `- 사용자 취소: ${sum.cancelled.length}건`,
    ];
    await sendDiscordMessage(lines.join('\n'));
    console.log('[WeeklySummary] 발송 완료');
}

// === Cron 등록 (--once 모드에서는 사이클만 실행 후 종료, cron은 대기 모드 전용) ===
// 통합 사이클 — 10분 간격 (매일 9~21시), Task Scheduler 또는 node scheduler.js (대기 모드)
cron.schedule('*/10 9-21 * * *', async () => {
    if (!inOperatingHours()) return;
    await runCycle('cycle').catch(e => console.error('[Cycle] 에러:', e));
}, { timezone: TIMEZONE });

// 주간 요약 — 금요일 18:00 (대기 모드에서만 동작)
cron.schedule('0 18 * * 5', async () => {
    await sendWeeklySummary().catch(e => console.error('[WeeklySummary] 에러:', e));
}, { timezone: TIMEZONE });

// === 시작 즉시 1회 실행 (--once 또는 RUN_NOW=1 환경변수) ===
const RUN_NOW = process.argv.includes('--once') || process.env.RUN_NOW === '1';
if (RUN_NOW) {
    runCycle('cycle').then(() => {
        logStream.end();
        process.exit(0);
    }).catch(e => {
        console.error('[Scheduler] 1회 실행 에러:', e.stack || e.message);
        logStream.end();
        process.exit(1);
    });
} else {
    // 대기 모드 진입 안내는 콘솔에만 (로그 파일에는 안 남김)
    origLog('[Scheduler] cron 대기 중... (즉시 실행하려면 --once 옵션)');
}

// 종료 시 락 해제
const cleanup = () => { state.releaseLock(); logStream.end(); process.exit(0); };
process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);
