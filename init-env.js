const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const algorithm = 'aes-256-cbc';
const secretKey = crypto.randomBytes(32).toString('hex');

const encrypt = (text) => {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv(algorithm, Buffer.from(secretKey, 'hex'), iv);
    let encrypted = cipher.update(text);
    encrypted = Buffer.concat([encrypted, cipher.final()]);
    return iv.toString('hex') + ':' + encrypted.toString('hex');
};

const id = 'qqyun15@naver.com';
const pw = 'jeon8934!';
const webhook = 'https://discord.com/api/webhooks/1039570927517696071/9bdLqOsX1NXHtcPKvq2HV2EpwsNZy9JPxZFsmddfBOgumelaaanX0G5dlqEKR31Hr2Tp';

const envContent = `ENCRYPTION_KEY=${secretKey}
KAKAO_ID=${encrypt(id)}
KAKAO_PW=${encrypt(pw)}
DISCORD_WEBHOOK=${webhook}
`;

fs.writeFileSync(path.join(__dirname, '.env'), envContent);
console.log('.env file generated with encrypted credentials.');
