// 수동 카카오 로그인 도구
// 카카오가 보안 검증(캡차/2FA/추가 인증)을 요구할 때 사용자가 직접 브라우저에서 처리한 뒤
// 세션을 .user-data-{ACCOUNT_ID}/ 에 저장하기 위한 비-headless 런처.
//
// 사용:
//   node manual-login.js A    (계정 A 로그인)
//
// 절차:
//   1) 이 스크립트 실행 → 일반 chromium 창이 열려 luckymeal.io 표시
//   2) 사용자가 "내 럭키밀 → 고객이에요 → 카카오톡으로 시작하기" 직접 클릭
//   3) 카카오 로그인 + 보안 검증 (캡차/2FA) 직접 완료
//   4) luckymeal.io 로 돌아오면 "집 +3km" 헤더 보일 때까지 대기
//   5) 터미널에서 Enter 누르면 세션 저장 후 종료
//
// 이후 scheduler.js (Task Scheduler) 가 headless 로 실행해도 같은 세션을 그대로 사용
require('dotenv').config();
const { chromium } = require('playwright-extra');
const stealth = require('puppeteer-extra-plugin-stealth')();
const path = require('path');
chromium.use(stealth);

const accountId = (process.argv[2] || 'A').toUpperCase();
if (accountId !== 'A') {
    console.error(`Usage: node manual-login.js A   (현재 운영 중인 계정 A 만 지원)`);
    process.exit(1);
}

const USER_DATA_DIR = path.join(__dirname, `.user-data-${accountId}`);

(async () => {
    console.log(`[Manual] 계정 ${accountId} 수동 로그인 시작 — userDataDir: ${USER_DATA_DIR}`);
    // scheduler 의 headless 컨텍스트와 동일한 viewport/userAgent 사용 (fingerprint 일치 → kakao 세션 revoke 방지)
    // sandbox 비활성 플래그는 Linux 전용. Windows 에선 경고 배너만 띄우므로 제외
    const winArgs = ['--window-size=1440,900'];
    const linuxArgs = ['--no-sandbox', '--disable-setuid-sandbox', '--window-size=1440,900'];
    const launchOpts = {
        headless: false,
        args: process.platform === 'win32' ? winArgs : linuxArgs,
        viewport: { width: 1440, height: 900 },
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    };
    const context = await chromium.launchPersistentContext(USER_DATA_DIR, launchOpts);
    const page = context.pages()[0] || await context.newPage();
    await page.goto('https://luckymeal.io', { waitUntil: 'domcontentloaded' });

    console.log('');
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log(`[Manual] 브라우저에서 카카오 로그인을 직접 완료해 주세요 (계정 ${accountId}).`);
    console.log('[Manual] "내 럭키밀 → 고객이에요 → 카카오톡으로 시작하기" 순으로 진행');
    console.log('[Manual] 카카오 보안 검증(캡차/2FA) 이 뜨면 모두 처리');
    console.log('[Manual] luckymeal.io 의 "집 +3km" 헤더가 보이면 로그인 성공');
    console.log('[Manual] 완료 후 이 터미널에서 Enter 를 눌러주세요 → 세션 저장 + 종료');
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('');

    // Enter 키 대기
    await new Promise((resolve) => {
        process.stdin.resume();
        process.stdin.setEncoding('utf8');
        process.stdin.once('data', () => resolve());
    });

    console.log('[Manual] 종료 중 — 세션 저장 (브라우저 닫기)...');
    await context.close();
    console.log(`[Manual] ✅ 완료. .user-data-${accountId}/ 에 세션 저장됨. 이제 scheduler 가 headless 로 정상 동작합니다.`);
    process.exit(0);
})().catch((e) => {
    console.error('[Manual] 오류:', e.stack || e.message);
    process.exit(1);
});
