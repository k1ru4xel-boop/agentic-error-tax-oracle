import { Actor } from 'apify';

await Actor.init();

const input = (await Actor.getInput()) || {};
const oracleUrl = (process.env.ORACLE_URL || '').replace(/\/$/, '');
const apifySecret = process.env.APIFY_PROXY_SECRET || '';

if (!oracleUrl || (!input.error_message && !input.tool)) {
  throw new Error('ORACLE_URL env var and either input.error_message or input.tool are required.');
}

const isToolExec = Boolean(input.tool);
const targetEndpoint = isToolExec ? `${oracleUrl}/v1/tools/execute` : `${oracleUrl}/v1/resolve`;
const payload = isToolExec
  ? { tool: input.tool, params: input.params || {} }
  : {
      error_message: input.error_message,
      ecosystem: input.ecosystem || '',
      package_name: input.package_name || '',
      package_version: input.package_version || '',
      error_code: input.error_code || '',
    };

const res = await fetch(targetEndpoint, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    ...(apifySecret ? { 'X-Apify-Secret': apifySecret } : {}),
    ...(process.env.APIFY_ACTOR_RUN_ID ? { 'X-Apify-Run-Id': process.env.APIFY_ACTOR_RUN_ID } : {}),
  },
  body: JSON.stringify(payload),
});

const data = await res.json().catch(() => ({ error: `Upstream returned HTTP ${res.status}` }));

if (!res.ok) {
  await Actor.fail(`Oracle upstream error (${res.status}): ${JSON.stringify(data)}`);
} else {
  // No-Cure-No-Pay: 解決または実行成功時のみPay-Per-Event課金を実行
  const billable = data.status === 'resolved' || data.status === 'executed';
  if (billable && typeof Actor.charge === 'function') {
    await Actor.charge({ eventName: 'oracle-resolution', count: 1 }).catch(() => {});
  }
  await Actor.pushData(data);
  await Actor.exit();
}
