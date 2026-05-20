// 주간 슬롯 / 락 / 운영 통계 영속 저장
const fs = require('fs');
const path = require('path');

// 계정별 상태 파일 — ACCOUNT_ID 환경변수로 분기 (기본 A)
// 병렬 실행 시 각 프로세스가 다른 state-{ID}.json 을 점유 → 락 충돌 없음
const ACCOUNT_ID = process.env.ACCOUNT_ID || 'A';
const STATE_PATH = path.join(__dirname, `state-${ACCOUNT_ID}.json`);
const LOCK_STALE_MS = 5 * 60 * 1000; // 5분 — 죽은 프로세스 락 무효화

function read() {
    try {
        if (!fs.existsSync(STATE_PATH)) return defaultState();
        const raw = fs.readFileSync(STATE_PATH, 'utf-8');
        const s = JSON.parse(raw);
        if (!s.weeklySlots) s.weeklySlots = {};
        // 마이그레이션 (2026-04-30~): 단일 객체 형식 → 배열 형식
        for (const wk of Object.keys(s.weeklySlots)) {
            if (!Array.isArray(s.weeklySlots[wk])) {
                s.weeklySlots[wk] = [s.weeklySlots[wk]];
            }
        }
        if (!s.history) s.history = [];
        return s;
    } catch (e) {
        console.log('[State] 읽기 실패 → 기본값:', e.message);
        return defaultState();
    }
}

function write(s) {
    try {
        fs.writeFileSync(STATE_PATH, JSON.stringify(s, null, 2));
    } catch (e) {
        console.log('[State] 쓰기 실패:', e.message);
    }
}

function defaultState() {
    return { weeklySlots: {}, history: [], lock: null, lastRunAt: null };
}

// 로컬 시간 기준 "YYYY-MM-DD HH:MM:SS" (KST 등 사용자 시간대)
function nowLocal() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// 주간 슬롯 등록 (결제 성공 시) — 같은 weekKey 에 여러 건 누적
function recordPaid(weekKey, shop, pickupDate, pickupTime) {
    const s = read();
    const at = nowLocal();
    if (!Array.isArray(s.weeklySlots[weekKey])) s.weeklySlots[weekKey] = [];
    // 동일 shop+pickupDate 가 이미 있으면 중복 추가 안 함 (멱등)
    const dup = s.weeklySlots[weekKey].some(x => x.shop === shop && x.pickupDate === pickupDate);
    if (!dup) {
        s.weeklySlots[weekKey].push({ shop, pickupDate, pickupTime, paidAt: at });
    }
    s.history.push({ event: 'paid', shop, pickupDate, pickupTime, weekKey, at });
    write(s);
}

function recordFailed(shop, reason, pickupTime) {
    const s = read();
    s.history.push({ event: 'failed', shop, pickupTime, reason, at: nowLocal() });
    write(s);
}

// 수동 취소 반영 (CLI: cancelWeek("2026-W18") — 그 주 전체 / cancelSlot("2026-W18", "레밍스", "2026-04-29") — 1건만)
function cancelWeek(weekKey) {
    const s = read();
    const slots = s.weeklySlots[weekKey];
    if (Array.isArray(slots) && slots.length > 0) {
        const at = nowLocal();
        for (const slot of slots) {
            s.history.push({ event: 'cancelled', ...slot, weekKey, at });
        }
        delete s.weeklySlots[weekKey];
        write(s);
        return true;
    }
    return false;
}

function cancelSlot(weekKey, shop, pickupDate) {
    const s = read();
    const slots = s.weeklySlots[weekKey];
    if (!Array.isArray(slots)) return false;
    const idx = slots.findIndex(x => x.shop === shop && x.pickupDate === pickupDate);
    if (idx < 0) return false;
    s.history.push({ event: 'cancelled', ...slots[idx], weekKey, at: nowLocal() });
    slots.splice(idx, 1);
    if (slots.length === 0) delete s.weeklySlots[weekKey];
    write(s);
    return true;
}

// 그 주의 모든 슬롯 (배열, 없으면 빈 배열)
function getWeekSlots(weekKey) {
    const s = read();
    return Array.isArray(s.weeklySlots[weekKey]) ? s.weeklySlots[weekKey] : [];
}

// 호환용 — 이전 코드의 단일 객체 반환 호출 (첫 번째 슬롯). 신규 코드는 getWeekSlots 사용 권장
function getWeekSlot(weekKey) {
    const arr = getWeekSlots(weekKey);
    return arr.length > 0 ? arr[0] : null;
}

// 락 관리 — 동시 실행 방지
// state.json 의 lock 필드 read-modify-write 는 race condition 가능 (두 프로세스가 동시에 lock 없음을 보고 둘 다 lock 작성)
// → 별도 lockfile 을 OS 원자적 `wx` (O_CREAT|O_EXCL) 로 생성. 단 하나의 프로세스만 성공.
const LOCK_PATH = STATE_PATH + '.lock';

function isPidAlive(pid) {
    if (!pid || typeof pid !== 'number') return false;
    try { process.kill(pid, 0); return true; } catch (e) {
        if (e.code === 'EPERM') return true; // 권한 없음 = 다른 사용자 프로세스 존재
        return false;
    }
}

function acquireLock() {
    const now = Date.now();
    const lockData = JSON.stringify({ pid: process.pid, since: nowLocal() });
    try {
        const fd = fs.openSync(LOCK_PATH, 'wx');
        try { fs.writeSync(fd, lockData); } finally { fs.closeSync(fd); }
        // state.json lock 필드도 동기 (호환 / 진단용)
        const s = read();
        s.lock = { pid: process.pid, since: nowLocal() };
        write(s);
        return true;
    } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        // 락파일이 이미 있음 — stale 검사
        let existing = null;
        try { existing = JSON.parse(fs.readFileSync(LOCK_PATH, 'utf-8')); } catch { /* 손상 */ }
        if (!existing) {
            // 파싱 실패 → 부서진 락파일. 정리하고 재시도
            try { fs.unlinkSync(LOCK_PATH); } catch { }
            return acquireLock();
        }
        const age = now - new Date(existing.since).getTime();
        const alive = isPidAlive(existing.pid);
        if (age >= LOCK_STALE_MS || !alive) {
            console.log(`[Lock] 만료된 락 정리 (PID ${existing.pid}, ${(age / 1000).toFixed(0)}s, alive=${alive})`);
            try { fs.unlinkSync(LOCK_PATH); } catch { }
            return acquireLock();
        }
        if (existing.pid === process.pid) return true; // 재진입
        console.log(`[Lock] 다른 프로세스 락 (PID ${existing.pid}, ${(age / 1000).toFixed(0)}s 전) — 진행 중단`);
        return false;
    }
}

function releaseLock() {
    try {
        const raw = fs.readFileSync(LOCK_PATH, 'utf-8');
        const existing = JSON.parse(raw);
        if (existing.pid === process.pid) {
            fs.unlinkSync(LOCK_PATH);
        }
    } catch { /* 락파일 없음/손상 — 무시 */ }
    // state.json 호환 필드도 클리어
    try {
        const s = read();
        if (s.lock && s.lock.pid === process.pid) {
            s.lock = null;
            write(s);
        }
    } catch { }
}

// 주간 요약 — 지난 7일 history 집계
function weeklySummary() {
    const s = read();
    const since = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const recent = s.history.filter(h => new Date(h.at).getTime() >= since);
    const paid = recent.filter(h => h.event === 'paid');
    const failed = recent.filter(h => h.event === 'failed');
    const cancelled = recent.filter(h => h.event === 'cancelled');
    return { paid, failed, cancelled, total: recent.length };
}

module.exports = {
    read, write,
    recordPaid, recordFailed, cancelWeek, cancelSlot,
    getWeekSlot, getWeekSlots, weeklySummary,
    acquireLock, releaseLock,
};

// CLI: node state.js cancel <weekKey> [shop] [pickupDate]
if (require.main === module) {
    const [cmd, arg, shop, pickupDate] = process.argv.slice(2);
    if (cmd === 'cancel' && arg) {
        if (shop && pickupDate) {
            const ok = cancelSlot(arg, shop, pickupDate);
            console.log(ok ? `취소 반영: ${arg} ${shop} ${pickupDate}` : `매칭 슬롯 없음`);
        } else {
            const ok = cancelWeek(arg);
            console.log(ok ? `취소 반영: ${arg} (전체)` : `${arg} 슬롯 없음`);
        }
    } else if (cmd === 'show') {
        console.log(JSON.stringify(read(), null, 2));
    } else if (cmd === 'summary') {
        console.log(JSON.stringify(weeklySummary(), null, 2));
    } else {
        console.log('사용법:\n  node state.js show\n  node state.js cancel <weekKey>\n  node state.js summary');
    }
}
