import { Actor } from 'apify';

await Actor.init();

const input = (await Actor.getInput()) || {};
const oracleUrl = (
  process.env.ORACLE_URL || 'https://agentic-error-tax-oracle.aros-k1ru4xel.workers.dev'
).replace(/\/$/, '');
const apifySecret = process.env.APIFY_PROXY_SECRET || '';

const inferredAction = input.action
  ? String(input.action)
  : input.tool
    ? 'execute_tool'
    : 'resolve';

if (inferredAction === 'resolve' && !input.error_message) {
  throw new Error('input.error_message is required when action is resolve.');
}
if (inferredAction === 'execute_tool' && !input.tool) {
  throw new Error('input.tool is required when action is execute_tool.');
}

const commonHeaders = {
  'Content-Type': 'application/json',
  ...(apifySecret ? { 'X-Apify-Secret': apifySecret } : {}),
  ...(process.env.APIFY_ACTOR_RUN_ID ? { 'X-Apify-Run-Id': process.env.APIFY_ACTOR_RUN_ID } : {}),
};

let res;
if (inferredAction === 'list_patches') {
  const qs = new URLSearchParams();
  if (input.ecosystem) qs.set('ecosystem', String(input.ecosystem));
  if (input.package_name) qs.set('package_name', String(input.package_name));
  const queryStr = qs.toString() ? `?${qs.toString()}` : '';
  res = await fetch(`${oracleUrl}/v1/patches${queryStr}`, {
    method: 'GET',
    headers: commonHeaders,
  });
} else {
  const isToolExec = inferredAction === 'execute_tool';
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
  res = await fetch(targetEndpoint, {
    method: 'POST',
    headers: commonHeaders,
    body: JSON.stringify(payload),
  });
}

const data = await res.json().catch(() => ({ error: `Upstream returned HTTP ${res.status}` }));

if (!res.ok) {
  await Actor.fail(`Oracle upstream error (${res.status}): ${JSON.stringify(data)}`);
} else {
  // No-Cure-No-Pay: 解決または実行成功・パッチ取得成功時のみPay-Per-Event課金を実行
  const billable =
    data.status === 'resolved' ||
    data.status === 'executed' ||
    (inferredAction === 'list_patches' && Array.isArray(data.patches) && data.patches.length > 0);
  if (billable && typeof Actor.charge === 'function') {
    await Actor.charge({ eventName: 'oracle-resolution', count: 1 }).catch(() => {});
  }
  await Actor.setValue('OUTPUT', data);
  await Actor.pushData(data);
  await Actor.exit();
}
