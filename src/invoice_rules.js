/**
 * src/invoice_rules.js
 * Deterministic Japan Qualified Invoice (インボイス制度) & Withholding Tax (所得税法204条) Engine
 * Zero dependencies, pure integer arithmetic for exact yen calculations.
 */

export const JP_INVOICE_RULES_2026 = {
  law: '消費税法57条の4 (適格請求書等保存方式 / Qualified Invoice System)',
  updatedFor: '2026-10 Transitional Deduction Step-Down (80% -> 50%)',
  mandatoryFields: [
    { id: 1, nameJa: '適格請求書発行事業者の氏名又は名称及び登録番号', nameEn: 'Issuer name & T-number (T + 13 digits)' },
    { id: 2, nameJa: '取引年月日', nameEn: 'Transaction / issue date (YYYY-MM-DD)' },
    { id: 3, nameJa: '取引内容（軽減税率の対象品目である旨）', nameEn: 'Line item description (mark 8% reduced-tax items)' },
    { id: 4, nameJa: '税率ごとに区分して合計した対価の額及び適用税率', nameEn: 'Subtotals grouped by 8% / 10% tax rate' },
    { id: 5, nameJa: '税率ごとに区分した消費税額等', nameEn: 'Tax amount rounded ONCE per tax rate (no per-line rounding)' },
    { id: 6, nameJa: '書類の交付を受ける事業者の氏名又は名称', nameEn: 'Recipient name (not required for simplified retail receipts)' }
  ],
  taxRates: {
    standard: { rate: 10, description: 'General goods, digital services, consulting, dining out, alcohol' },
    reduced: { rate: 8, description: 'Food/non-alcoholic beverages (takeout/grocery) and qualifying subscribed newspapers' }
  },
  roundingRule: 'Consumption tax rounding (floor / round / ceil) MUST be performed ONCE per tax rate on the subtotal — per-line tax rounding is prohibited under Qualified Invoice rules.',
  transitionalDeductionSchedule: [
    { period: '2023-10-01 to 2026-09-30', deductiblePercent: 80 },
    { period: '2026-10-01 to 2029-09-30', deductiblePercent: 50 },
    { period: '2029-10-01 onwards', deductiblePercent: 0 }
  ],
  electronicBookkeepingAct: {
    nameJa: '電子帳簿保存法（電子取引データ保存要件）',
    requiredSearchKeys: ['取引年月日 (date)', '取引金額 (amount)', '取引先 (counterparty)'],
    recommendedFilenameFormat: 'YYYYMMDD_Counterparty_AmountYen.pdf',
    retentionYears: 7
  },
  withholdingTax: {
    law: '所得税法204条 (報酬・料金等の源泉徴収)',
    upTo1M: { ratePercent: 10.21, formula: 'floor(base * 1021 / 10000)' },
    over1M: { ratePercent: 20.42, formula: 'floor((base - 1000000) * 2042 / 10000) + 102100' },
    corporateRecipient: '0 yen withholding for standard B2B service fees (corporations are exempt from Art. 204 withholding except horse racing prizes etc.)',
    taxIncludedRule: 'If consumption tax is clearly separated on the invoice, tax-excluded amount may be used as the withholding base; otherwise tax-included gross amount is used.'
  }
};

function divRound(numerator, denominator, mode = 'floor') {
  if (mode === 'ceil') return Math.floor((numerator + denominator - 1) / denominator);
  if (mode === 'round') return Math.floor((numerator + Math.floor(denominator / 2)) / denominator);
  return Math.floor(numerator / denominator);
}

/**
 * Official NTA Corporate Number / Qualified Invoice T-Number Mod-9 check digit.
 */
export function verifyTNumber(rawInput) {
  if (rawInput === undefined || rawInput === null || String(rawInput).trim() === '') {
    return {
      provided: false,
      normalized: '',
      validFormat: false,
      validCheckDigit: false,
      expectedCheckDigit: null,
      actualCheckDigit: null,
      reason: 'MISSING_T_NUMBER'
    };
  }

  const normalized = String(rawInput).replace(/[\s\-ー－]/g, '').toUpperCase();
  if (!/^T\d{13}$/.test(normalized)) {
    return {
      provided: true,
      normalized,
      validFormat: false,
      validCheckDigit: false,
      expectedCheckDigit: null,
      actualCheckDigit: null,
      reason: 'INVALID_FORMAT_EXPECTED_T_PLUS_13_DIGITS'
    };
  }

  const actualCheckDigit = Number(normalized[1]);
  const base12 = normalized.slice(2); // d2..d13
  let weightedSum = 0;
  for (let n = 1; n <= 12; n++) {
    const p = Number(base12[12 - n]);
    const q = n % 2 === 1 ? 1 : 2;
    weightedSum += p * q;
  }
  const expectedCheckDigit = 9 - (weightedSum % 9);
  const validCheckDigit = actualCheckDigit === expectedCheckDigit;

  return {
    provided: true,
    normalized,
    validFormat: true,
    validCheckDigit,
    expectedCheckDigit,
    actualCheckDigit,
    reason: validCheckDigit ? 'OK' : 'CHECK_DIGIT_MISMATCH'
  };
}

export function getTransitionalDeduction(issueDateStr) {
  const m = String(issueDateStr || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) {
    return {
      issueDate: null,
      deductiblePercent: 50,
      periodLabel: 'unknown (defaulting to current 2026-10+ period: 50%)'
    };
  }
  const iso = `${m[1]}-${m[2]}-${m[3]}`;
  if (iso < '2023-10-01') {
    return { issueDate: iso, deductiblePercent: 100, periodLabel: 'pre-2023-10-01 (pre-invoice system)' };
  }
  if (iso <= '2026-09-30') {
    return { issueDate: iso, deductiblePercent: 80, periodLabel: '2023-10-01 to 2026-09-30 (80% transitional)' };
  }
  if (iso <= '2029-09-30') {
    return { issueDate: iso, deductiblePercent: 50, periodLabel: '2026-10-01 to 2029-09-30 (50% transitional)' };
  }
  return { issueDate: iso, deductiblePercent: 0, periodLabel: '2029-10-01 onwards (0% transitional ended)' };
}

export function validateJpInvoice(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Invoice input must be a JSON object.');
  }

  const taxMode = input.taxMode === 'inclusive' ? 'inclusive' : 'exclusive';
  const roundingMode = ['floor', 'round', 'ceil'].includes(input.roundingMode) ? input.roundingMode : 'floor';
  const tNumberRaw = input.registrationNumber ?? input.tNumber ?? '';
  const tNumberCheck = verifyTNumber(tNumberRaw);
  const issues = [];
  const recommendations = [];
  let score = 100;

  const addIssue = (code, severity, penalty, message, field = null) => {
    issues.push({ code, severity, message, ...(field ? { field } : {}) });
    score = Math.max(0, score - penalty);
  };

  // Field 1: Issuer name & T-number
  if (!input.issuerName || !String(input.issuerName).trim()) {
    addIssue('MISSING_ISSUER_NAME', 'error', 15, 'Issuer name (適格請求書発行事業者名) is required.', 'issuerName');
  }
  if (!tNumberCheck.provided) {
    addIssue('MISSING_T_NUMBER', 'error', 30, 'Registration T-number is missing; invoice is NOT a Qualified Invoice.', 'registrationNumber');
    recommendations.push('Apply transitional deduction percentage based on issueDate if paying an exempt supplier.');
  } else if (!tNumberCheck.validFormat) {
    addIssue('INVALID_T_NUMBER_FORMAT', 'error', 35, `T-number "${tNumberCheck.normalized}" must match T + 13 digits.`, 'registrationNumber');
  } else if (!tNumberCheck.validCheckDigit) {
    addIssue(
      'INVALID_T_NUMBER_CHECK_DIGIT',
      'error',
      40,
      `T-number check digit mismatch: got ${tNumberCheck.actualCheckDigit}, expected ${tNumberCheck.expectedCheckDigit} (NTA Mod-9).`,
      'registrationNumber'
    );
  }

  // Field 2: Issue date
  const issueDate = String(input.issueDate || '').trim();
  const validDate = /^\d{4}-\d{2}-\d{2}$/.test(issueDate);
  if (!issueDate) {
    addIssue('MISSING_ISSUE_DATE', 'error', 15, 'Issue / transaction date (取引年月日, YYYY-MM-DD) is required.', 'issueDate');
  } else if (!validDate) {
    addIssue('INVALID_ISSUE_DATE', 'warning', 10, `issueDate "${issueDate}" should follow YYYY-MM-DD format.`, 'issueDate');
  }

  // Field 6: Recipient name
  if (!input.recipientName || !String(input.recipientName).trim()) {
    addIssue('MISSING_RECIPIENT_NAME', 'warning', 10, 'Recipient name (宛名) is required for standard B2B Qualified Invoices.', 'recipientName');
  }

  // Field 3, 4, 5: Line items & tax-rate grouping
  const items = Array.isArray(input.items) ? input.items : [];
  if (items.length === 0) {
    throw new Error('items array must contain at least 1 line item.');
  }

  let sub8 = 0;
  let sub10 = 0;
  let perLineTaxSum8 = 0;
  let perLineTaxSum10 = 0;

  items.forEach((item, idx) => {
    const path = `items[${idx}]`;
    if (!item || typeof item !== 'object') {
      addIssue('INVALID_ITEM', 'error', 15, `Item at ${path} must be an object.`, path);
      return;
    }
    if (!item.description || !String(item.description).trim()) {
      addIssue('MISSING_ITEM_DESCRIPTION', 'error', 10, `Item description is required at ${path}.`, path);
    }

    const rate = Number(item.taxRate);
    if (rate !== 8 && rate !== 10) {
      addIssue('INVALID_TAX_RATE', 'error', 15, `Unsupported taxRate ${item.taxRate} at ${path}; expected 8 or 10.`, path);
      return;
    }

    if (rate === 8 && item.isReducedTax !== true) {
      addIssue(
        'MISSING_REDUCED_TAX_MARK',
        'warning',
        8,
        `8% item "${item.description || path}" must be explicitly marked as reduced tax (isReducedTax: true / ※軽減税率対象).`,
        path
      );
    }

    let lineAmt;
    if (item.amount !== undefined && item.amount !== null) {
      lineAmt = Number(item.amount);
    } else if (item.quantity !== undefined && item.unitPrice !== undefined) {
      lineAmt = Number(item.quantity) * Number(item.unitPrice);
    } else {
      throw new Error(`${path} must specify amount or quantity + unitPrice.`);
    }
    if (!Number.isFinite(lineAmt) || lineAmt < 0) {
      throw new Error(`${path} amount must be a non-negative finite number.`);
    }
    lineAmt = Math.round(lineAmt);

    if (item.quantity !== undefined && item.unitPrice !== undefined && item.amount !== undefined) {
      const expectedAmt = Math.round(Number(item.quantity) * Number(item.unitPrice));
      if (expectedAmt !== lineAmt) {
        addIssue('LINE_AMOUNT_MISMATCH', 'error', 15, `${path}: amount ${lineAmt} != quantity * unitPrice (${expectedAmt}).`, path);
      }
    }

    if (rate === 8) {
      sub8 += lineAmt;
      perLineTaxSum8 += taxMode === 'exclusive'
        ? divRound(lineAmt * 8, 100, roundingMode)
        : divRound(lineAmt * 8, 108, roundingMode);
    } else {
      sub10 += lineAmt;
      perLineTaxSum10 += taxMode === 'exclusive'
        ? divRound(lineAmt * 10, 100, roundingMode)
        : divRound(lineAmt * 10, 110, roundingMode);
    }
  });

  const tax8 = taxMode === 'exclusive'
    ? divRound(sub8 * 8, 100, roundingMode)
    : divRound(sub8 * 8, 108, roundingMode);
  const tax10 = taxMode === 'exclusive'
    ? divRound(sub10 * 10, 100, roundingMode)
    : divRound(sub10 * 10, 110, roundingMode);
  const totalTax = tax8 + tax10;
  const netSubtotal = taxMode === 'exclusive' ? (sub8 + sub10) : (sub8 + sub10 - totalTax);
  const grandTotal = taxMode === 'exclusive' ? (sub8 + sub10 + totalTax) : (sub8 + sub10);

  // Check declared tax amounts for rounding / per-line errors
  if (input.declaredTax8 !== undefined && input.declaredTax8 !== null) {
    const dec8 = Number(input.declaredTax8);
    if (dec8 !== tax8) {
      const hint = dec8 === perLineTaxSum8 && perLineTaxSum8 !== tax8
        ? ' (Detected illegal per-line tax rounding!)'
        : '';
      addIssue('TAX_8_MISMATCH', 'error', 20, `declaredTax8 (${dec8}) != single-rounded 8% tax (${tax8})${hint}.`, 'declaredTax8');
    }
  }
  if (input.declaredTax10 !== undefined && input.declaredTax10 !== null) {
    const dec10 = Number(input.declaredTax10);
    if (dec10 !== tax10) {
      const hint = dec10 === perLineTaxSum10 && perLineTaxSum10 !== tax10
        ? ' (Detected illegal per-line tax rounding!)'
        : '';
      addIssue('TAX_10_MISMATCH', 'error', 20, `declaredTax10 (${dec10}) != single-rounded 10% tax (${tax10})${hint}.`, 'declaredTax10');
    }
  }
  if (input.declaredTotal !== undefined && input.declaredTotal !== null) {
    const decTotal = Number(input.declaredTotal);
    if (decTotal !== grandTotal) {
      addIssue('TOTAL_MISMATCH', 'error', 20, `declaredTotal (${decTotal}) != calculated grandTotal (${grandTotal}).`, 'declaredTotal');
    }
  }

  const isQualified = Boolean(tNumberCheck.validFormat && tNumberCheck.validCheckDigit);
  const transitional = isQualified
    ? { applicable: false, deductiblePercent: 100, periodLabel: 'Qualified Invoice (100% input tax credit)' }
    : { applicable: true, ...getTransitionalDeduction(issueDate) };

  const deductibleTaxYen = Math.floor((totalTax * transitional.deductiblePercent) / 100);
  const pass = issues.every((i) => i.severity !== 'error') && isQualified;

  if (pass) {
    recommendations.push('Store PDF/data with YYYYMMDD_Counterparty_AmountYen filename to satisfy Electronic Bookkeeping Act (電帳法).');
  } else if (!isQualified) {
    recommendations.push(`Under ${transitional.periodLabel}, buyer can claim ${transitional.deductiblePercent}% (¥${deductibleTaxYen}) of consumption tax.`);
  }

  return {
    pass,
    isQualifiedInvoice: isQualified,
    score,
    taxMode,
    roundingMode,
    tNumberCheck,
    taxSummary: {
      subtotal8Yen: sub8,
      tax8Yen: tax8,
      subtotal10Yen: sub10,
      tax10Yen: tax10,
      netSubtotalYen: netSubtotal,
      totalTaxYen: totalTax,
      grandTotalYen: grandTotal,
      deductibleTaxYen,
      ...(perLineTaxSum8 !== tax8 || perLineTaxSum10 !== tax10
        ? { warningPerLineTaxDiff: { perLineTax8: perLineTaxSum8, perLineTax10: perLineTaxSum10 } }
        : {})
    },
    transitionalDeduction: transitional,
    issues,
    recommendations
  };
}

export function calcJpWithholdingAndNet(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Input must be a JSON object.');
  }

  const taxRate = input.taxRate === 8 ? 8 : 10;
  const taxSeparated = input.taxSeparated !== false;
  const recipientType = input.recipientType === 'corporation' ? 'corporation' : 'individual';

  let baseAmount;
  let consumptionTax;
  let grossAmount;

  if (input.baseAmount !== undefined && input.baseAmount !== null) {
    baseAmount = Number(input.baseAmount);
    if (!Number.isFinite(baseAmount) || baseAmount < 0) throw new Error('baseAmount must be a non-negative number.');
    baseAmount = Math.round(baseAmount);
    consumptionTax = Math.floor((baseAmount * taxRate) / 100);
    grossAmount = baseAmount + consumptionTax;
  } else if (input.grossAmount !== undefined && input.grossAmount !== null) {
    grossAmount = Number(input.grossAmount);
    if (!Number.isFinite(grossAmount) || grossAmount < 0) throw new Error('grossAmount must be a non-negative number.');
    grossAmount = Math.round(grossAmount);
    consumptionTax = Math.floor((grossAmount * taxRate) / (100 + taxRate));
    baseAmount = grossAmount - consumptionTax;
  } else {
    throw new Error('Either baseAmount (tax-excluded yen) or grossAmount (tax-included yen) is required.');
  }

  const withholdingBase = recipientType === 'corporation'
    ? 0
    : (taxSeparated ? baseAmount : grossAmount);

  let withholdingTax = 0;
  const notes = [];

  if (recipientType === 'corporation') {
    withholdingTax = 0;
    notes.push('Corporate recipients are generally exempt from Art. 204 withholding tax.');
  } else {
    if (withholdingBase <= 1000000) {
      withholdingTax = Math.floor((withholdingBase * 1021) / 10000);
    } else {
      withholdingTax = Math.floor(((withholdingBase - 1000000) * 2042) / 10000) + 102100;
      notes.push('Withholding base exceeds ¥1,000,000: 10.21% applies to first ¥1,000,000 and 20.42% to the excess.');
    }
    if (taxSeparated) {
      notes.push('Because consumption tax is clearly separated on the invoice, tax-excluded baseAmount is used for withholding.');
    } else {
      notes.push('Because consumption tax is NOT separated, tax-included grossAmount is used for withholding.');
    }
  }

  const netPayout = grossAmount - withholdingTax;
  const effectiveRatePct = grossAmount > 0 ? Number(((withholdingTax / grossAmount) * 100).toFixed(2)) : 0;

  return {
    recipientType,
    taxRate,
    taxSeparated,
    baseAmountYen: baseAmount,
    consumptionTaxYen: consumptionTax,
    grossAmountYen: grossAmount,
    withholdingBaseYen: withholdingBase,
    withholdingTaxYen: withholdingTax,
    netPayoutYen: netPayout,
    effectiveWithholdingRatePct: effectiveRatePct,
    journalEntry: {
      payer: {
        debit: [{ account: '外注費 (Outsourcing Expense)', amount: grossAmount }],
        credit: [
          { account: '普通預金 (Bank Transfer)', amount: netPayout },
          ...(withholdingTax > 0 ? [{ account: '預り金/源泉所得税 (Withholding Tax Payable)', amount: withholdingTax }] : [])
        ]
      },
      payee: {
        debit: [
          { account: '普通預金 (Bank Receipt)', amount: netPayout },
          ...(withholdingTax > 0 ? [{ account: '事業主貸/仮払源泉税 (Withholding Tax Credit)', amount: withholdingTax }] : [])
        ],
        credit: [{ account: '売上高 (Revenue)', amount: grossAmount }]
      }
    },
    notes
  };
}
