import { Actor } from 'apify';

await Actor.init();

const input = (await Actor.getInput()) || {};
const oracleUrl = (process.env.ORACLE_URL || '').replace(/\/$/, '');
const apifySecret = process.env.APIFY_PROXY_SECRET || '';

if (!oracleUrl || !input.error_message) {
  throw new Error('ORACLE_URL env var and input.error_message are required.');
}

const res = await fetch(`${oracleUrl}/v1/resolve`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    ...(apifySecret ? { 'X-Apify-Secret': apifySecret } : {}),
  },
  body: JSON.stringify({
    error_message: input.error_message,
    ecosystem: input.ecosystem || '',
    package_name: input.package_name || '',
    package_version: input.package_version || '',
    error_code: input.error_code || '',
  }),
});

const data = await res.json();
await Actor.pushData(data);
await Actor.exit();
