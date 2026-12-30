import assert from 'node:assert/strict';
import { createWorkerHandler } from '../src/worker.js';
import { verifyTNumber, validateJpInvoice, calcJpWithholdingAndNet } from '../src/invoice_rules.js';

const BASE = 'https://jp-invoice-tax-mcp.souon-lab.workers.dev';
const PAY_TO = '0x8E1d0cb493D99042fC7ED17807B98732C595C907';
const BASE_ENV = {
  SERVICE_NAME: 'jp-invoice-tax-mcp',
  SERVICE_VERSION: '1.0.0',
  FREE_BETA: 'false',
  X402_NETWORK: 'eip155:8453',
  X402_FACILITATOR_URL: 'https://facilitator.payai.network',
  X402_PAY_TO_ADDRESS: PAY_TO,
  API_KEYS: 'sk-test-invoice-123'
};

function makeFetchMock({ verifyOk = true, settleOk = true, onVerify = null, onSettle = null } = {}) {
  return async (url) => {
    if (String(url).endsWith('/verify')) {
      if (onVerify) onVerify();
      return new Response(JSON.stringify(verifyOk ? { isValid: true, payer: '0xabc' } : { isValid: false, invalidReason: 'bad_sig' }), { status: 200 });
    }
    if (String(url).endsWith('/settle')) {
      if (onSettle) onSettle();
      return new Response(JSON.stringify(settleOk ? { success: true, transaction: '0xdeadbeef', network: 'eip155:8453' } : { success: false, errorReason: 'insufficient_funds' }), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
}

function makePaymentSig(tag = '1') {
  return Buffer.from(JSON.stringify({ x402Version: 2, scheme: 'exact', network: 'eip155:8453', payload: { signature: `0x${tag.padStart(130, '0')}` } })).toString('base64');
}

async function runTests() {
  let passed = 0;
  let failed = 0;
  async function test(name, fn) {
    try {
      await fn();
      passed++;
      console.log(`[PASS] ${name}`);
    } catch (err) {
      failed++;
      console.error(`[FAIL] ${name}: ${err.message}`);
    }
  }

  console.log('=================================================================');
  console.log('  Japan Invoice & Tax Oracle MCP テストスイート');
  console.log('=================================================================\n');

  await test('01. /health, /llms.txt, /.well-known/mcp.json, /.well-known/agent.json, / が200を返す', async () => {
    const w = createWorkerHandler();
    for (const p of ['/health', '/llms.txt', '/.well-known/mcp.json', '/.well-known/agent.json', '/']) {
      const r = await w.fetch(new Request(`${BASE}${p}`), BASE_ENV);
      assert.equal(r.status, 200, `${p} status`);
      const text = await r.text();
      assert.ok(!text.includes(PAY_TO), `${p} leaked payTo secret`);
    }
  });

  await test('02. MCP標準ライフサイクル (initialize/ping/notifications/resources/prompts/tools/list/405/204)', async () => {
    const w = createWorkerHandler();
    const call = (body) => w.fetch(new Request(`${BASE}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), BASE_ENV);
    assert.equal((await call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).status, 200);
    assert.equal((await call({ jsonrpc: '2.0', id: 2, method: 'ping' })).status, 200);
    assert.equal((await call({ jsonrpc: '2.0', method: 'notifications/cancelled' })).status, 204);
    assert.equal((await call({ jsonrpc: '2.0', id: 3, method: 'resources/list' })).status, 200);
    assert.equal((await call({ jsonrpc: '2.0', id: 4, method: 'prompts/list' })).status, 200);
    assert.equal((await w.fetch(new Request(`${BASE}/mcp`, { method: 'GET' }), BASE_ENV)).status, 405);
    assert.equal((await w.fetch(new Request(`${BASE}/mcp`, { method: 'DELETE' }), BASE_ENV)).status, 204);
  });

  await test('03. get_jp_invoice_rules がキー無し・0円で2026年ルールを返す', async () => {
    const w = createWorkerHandler();
    const r = await w.fetch(new Request(`${BASE}/mcp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_jp_invoice_rules', arguments: {} } })
    }), BASE_ENV);
    assert.equal(r.status, 200);
    const data = JSON.parse((await r.json()).result.content[0].text);
    assert.equal(data.mandatoryFields.length, 6);
    assert.equal(data.transitionalDeductionSchedule[1].deductiblePercent, 50);
  });

  await test('04. T番号 Mod-9 検証: 実在番号(国税庁 T7000012050002 / トヨタ T1180301018771)がPASS', async () => {
    assert.equal(verifyTNumber('T7000012050002').validCheckDigit, true);
    assert.equal(verifyTNumber('T1180301018771').validCheckDigit, true);
    assert.equal(verifyTNumber('t7000-0120-50002').validCheckDigit, true);
  });

  await test('05. T番号 Mod-9 検証: チェックデジット誤り・桁数誤りをFAIL判定', async () => {
    const bad = verifyTNumber('T8000012050002');
    assert.equal(bad.validFormat, true);
    assert.equal(bad.validCheckDigit, false);
    assert.equal(bad.expectedCheckDigit, 7);
    assert.equal(verifyTNumber('T12345').validFormat, false);
  });

  await test('06. validate_jp_invoice: 適格請求書(8%/10%混在)が PASS し税額が厳密一致', async () => {
    const res = validateJpInvoice({
      issuerName: 'テスト商事株式会社',
      registrationNumber: 'T7000012050002',
      issueDate: '2026-11-15',
      recipientName: '創音知能',
      taxMode: 'exclusive',
      roundingMode: 'floor',
      items: [
        { description: 'お茶(テイクアウト)', amount: 500, taxRate: 8, isReducedTax: true },
        { description: '制作費', amount: 10000, taxRate: 10 }
      ],
      declaredTax8: 40,
      declaredTax10: 1000,
      declaredTotal: 11540
    });
    assert.equal(res.pass, true);
    assert.equal(res.score, 100);
    assert.equal(res.taxSummary.grandTotalYen, 11540);
  });

  await test('07. validate_jp_invoice: 行ごとの不正な消費税端数処理を検知する', async () => {
    const res = validateJpInvoice({
      issuerName: 'テスト商事',
      registrationNumber: 'T7000012050002',
      issueDate: '2026-11-15',
      recipientName: '創音知能',
      taxMode: 'exclusive',
      roundingMode: 'floor',
      items: [
        { description: '作業A', amount: 105, taxRate: 10 },
        { description: '作業B', amount: 105, taxRate: 10 }
      ],
      // Single round: floor(210 * 10 / 100) = 21; per-line: 10 + 10 = 20
      declaredTax10: 20
    });
    assert.equal(res.pass, false);
    assert.ok(res.issues.some((i) => i.code === 'TAX_10_MISMATCH' && i.message.includes('per-line')));
  });

  await test('08. validate_jp_invoice: 軽減税率8%のマーク漏れ(isReducedTax)を警告する', async () => {
    const res = validateJpInvoice({
      issuerName: '食品店',
      registrationNumber: 'T7000012050002',
      issueDate: '2026-10-05',
      recipientName: '創音知能',
      items: [{ description: '弁当', amount: 800, taxRate: 8 }]
    });
    assert.ok(res.issues.some((i) => i.code === 'MISSING_REDUCED_TAX_MARK'));
  });

  await test('09. 経過措置控除率: 2026-09-30は80%、2026-10-01は50%、2029-10-01以降は0%', async () => {
    const sep = validateJpInvoice({ issuerName: '免税店', issueDate: '2026-09-30', items: [{ description: '作業', amount: 10000, taxRate: 10 }] });
    const oct = validateJpInvoice({ issuerName: '免税店', issueDate: '2026-10-01', items: [{ description: '作業', amount: 10000, taxRate: 10 }] });
    const end = validateJpInvoice({ issuerName: '免税店', issueDate: '2029-10-01', items: [{ description: '作業', amount: 10000, taxRate: 10 }] });
    assert.equal(sep.transitionalDeduction.deductiblePercent, 80);
    assert.equal(sep.taxSummary.deductibleTaxYen, 800);
    assert.equal(oct.transitionalDeduction.deductiblePercent, 50);
    assert.equal(oct.taxSummary.deductibleTaxYen, 500);
    assert.equal(end.transitionalDeduction.deductiblePercent, 0);
    assert.equal(end.taxSummary.deductibleTaxYen, 0);
  });

  await test('10. calc_jp_withholding_and_net: 100万円以下 (100,000円 -> 源泉10,210円 / 振込99,790円)', async () => {
    const r = calcJpWithholdingAndNet({ baseAmount: 100000, taxSeparated: true, recipientType: 'individual' });
    assert.equal(r.consumptionTaxYen, 10000);
    assert.equal(r.grossAmountYen, 110000);
    assert.equal(r.withholdingTaxYen, 10210);
    assert.equal(r.netPayoutYen, 99790);
  });

  await test('11. calc_jp_withholding_and_net: 100万円超 (1,500,000円 -> 源泉204,200円)', async () => {
    const r = calcJpWithholdingAndNet({ baseAmount: 1500000, taxSeparated: true, recipientType: 'individual' });
    assert.equal(r.withholdingTaxYen, 204200);
    assert.equal(r.netPayoutYen, 1445800);
  });

  await test('12. calc_jp_withholding_and_net: 税込一括(taxSeparated:false)と法人(0円)', async () => {
    const incl = calcJpWithholdingAndNet({ baseAmount: 100000, taxSeparated: false, recipientType: 'individual' });
    assert.equal(incl.withholdingBaseYen, 110000);
    assert.equal(incl.withholdingTaxYen, 11231);
    const corp = calcJpWithholdingAndNet({ baseAmount: 500000, recipientType: 'corporation' });
    assert.equal(corp.withholdingTaxYen, 0);
    assert.equal(corp.netPayoutYen, 550000);
  });

  await test('13. x402 v2: 署名無し有料呼出で 402 + PAYMENT-REQUIRED (amount: 30000) を返す', async () => {
    const w = createWorkerHandler();
    const r = await w.fetch(new Request(`${BASE}/mcp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'validate_jp_invoice', arguments: { items: [{ description: 'x', amount: 1000, taxRate: 10 }] } } })
    }), BASE_ENV);
    assert.equal(r.status, 402);
    const pr = JSON.parse(Buffer.from(r.headers.get('PAYMENT-REQUIRED'), 'base64').toString('utf8'));
    assert.equal(pr.x402Version, 2);
    assert.equal(pr.accepts[0].amount, '30000');
    assert.equal(pr.accepts[0].payTo, PAY_TO);
  });

  await test('14. x402 v2: verify -> 実行 -> settle -> PAYMENT-RESPONSE、リプレイ402遮断', async () => {
    let settleCount = 0;
    const w = createWorkerHandler({ fetchFn: makeFetchMock({ onSettle: () => settleCount++ }) });
    const sig = makePaymentSig('a1');
    const req = () => new Request(`${BASE}/mcp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'PAYMENT-SIGNATURE': sig },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'calc_jp_withholding_and_net', arguments: { baseAmount: 100000 } } })
    });
    const r1 = await w.fetch(req(), BASE_ENV);
    assert.equal(r1.status, 200);
    assert.ok(r1.headers.get('PAYMENT-RESPONSE'));
    assert.equal(settleCount, 1);
    const r2 = await w.fetch(req(), BASE_ENV);
    assert.equal(r2.status, 402);
    assert.equal(settleCount, 1);
  });

  await test('15. x402 v2: 入力エラー時は settle を呼ばず誤課金しない', async () => {
    let settled = false;
    const w = createWorkerHandler({ fetchFn: makeFetchMock({ onSettle: () => { settled = true; } }) });
    const r = await w.fetch(new Request(`${BASE}/mcp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'PAYMENT-SIGNATURE': makePaymentSig('b2') },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'calc_jp_withholding_and_net', arguments: {} } })
    }), BASE_ENV);
    assert.equal(r.status, 400);
    assert.equal(settled, false);
  });

  await test('16. x402 /settle 失敗時は結果を返さず 402 遮断 & APIキー併用動作', async () => {
    const wFail = createWorkerHandler({ fetchFn: makeFetchMock({ settleOk: false }) });
    const rFail = await wFail.fetch(new Request(`${BASE}/mcp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'PAYMENT-SIGNATURE': makePaymentSig('c3') },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'calc_jp_withholding_and_net', arguments: { baseAmount: 50000 } } })
    }), BASE_ENV);
    assert.equal(rFail.status, 402);
    const rKey = await wFail.fetch(new Request(`${BASE}/mcp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': 'sk-test-invoice-123' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'calc_jp_withholding_and_net', arguments: { baseAmount: 50000 } } })
    }), BASE_ENV);
    assert.equal(rKey.status, 200);
  });

  console.log('\n=================================================================');
  console.log(`  結果: ${passed} / ${passed + failed} PASS`);
  console.log('=================================================================');
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => { console.error(err); process.exit(1); });
