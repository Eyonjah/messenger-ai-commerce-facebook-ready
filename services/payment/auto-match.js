const { query } = require('../../db');
const { markOrderPaid } = require('../../commerce');

function digits(value) { return String(value || '').replace(/\D/g, ''); }
function samePhone(a, b) {
  const left = digits(a).slice(-9);
  const right = digits(b).slice(-9);
  return left.length === 9 && right.length === 9 && left === right;
}

// A customer-entered/OCR reference is a strong join key, but never proof by itself.
// It must match the unique reference in a real incoming MVola SMS and the order total.
async function autoMatchMVolaPayment(paymentSmsId, parsed) {
  const amount = Number(parsed?.amount);
  const reference = String(parsed?.reference || '').trim().toUpperCase();
  const senderPhone = digits(parsed?.sender_phone);
  // Keep strict payment checks, but report the exact missing/invalid field without
  // exposing the payer's full phone number or any payment credentials.
  const fieldChecks = {
    operatorValid: Boolean(parsed && String(parsed.operator || '').trim().toLowerCase() === 'mvola'),
    amountValid: Number.isSafeInteger(amount) && amount > 0,
    referenceValid: /^[A-Z0-9-]{6,80}$/.test(reference),
    senderPhonePresent: Boolean(senderPhone),
    senderPhoneDigitsLength: senderPhone.length
  };
  const invalidFields = [];
  if (!fieldChecks.operatorValid) invalidFields.push('operator_invalid');
  if (!fieldChecks.amountValid) invalidFields.push('amount_invalid');
  if (!fieldChecks.referenceValid) invalidFields.push('reference_invalid');
  if (senderPhone && senderPhone.length < 9) invalidFields.push('sender_phone_too_short');
  if (invalidFields.length) {
    console.warn('[MVOLA MATCH VALIDATION]', { ...fieldChecks, invalidFields });
    return { matched: false, reason: invalidFields.join(','), fieldChecks };
  }

  const smsRows = await query("SELECT id,review_status,linked_order_code,transaction_reference FROM payment_sms WHERE id=? LIMIT 1", [paymentSmsId]);
  if (!smsRows.length) return { matched: false, reason: 'sms_not_found' };
  const sms = smsRows[0];
  if (sms.linked_order_code || !['new','reviewed'].includes(sms.review_status)) {
    return { matched: false, reason: 'sms_already_processed' };
  }
  const [duplicateRefs, referenceCandidates] = await Promise.all([
    query("SELECT id FROM payment_sms WHERE id<>? AND transaction_reference=? AND review_status IN ('linked','auto_paid') LIMIT 1", [paymentSmsId, reference]),
    query(`SELECT o.id,o.order_code,o.psid,o.total,c.phone,e.evidence_type,e.extracted_amount,e.extracted_reference,e.extracted_phone
      FROM payment_evidence e
      JOIN orders o ON o.order_code=e.order_code AND o.psid=e.psid
      LEFT JOIN customers c ON c.psid=o.psid
      WHERE o.status='pending_payment' AND e.review_status='awaiting_sms'
        AND UPPER(TRIM(e.extracted_reference))=? AND ROUND(o.total,0)=?
      ORDER BY o.created_at DESC LIMIT 3`,
      [reference, amount])
  ]);
  if (duplicateRefs.length) return { matched: false, reason: 'reference_already_used' };

  let order = null;
  let evidence = null;
  if (referenceCandidates.length) {
    if (referenceCandidates.length !== 1) return { matched: false, reason: 'ambiguous_reference_orders' };
    order = referenceCandidates[0];
    evidence = order;
    if (evidence.extracted_amount != null && Math.round(Number(evidence.extracted_amount)) !== amount) {
      return { matched: false, reason: 'screenshot_amount_conflicts_with_sms' };
    }
    if (evidence.extracted_phone && senderPhone && !samePhone(evidence.extracted_phone, senderPhone)) {
      return { matched: false, reason: 'screenshot_payer_conflicts_with_sms' };
    }
  } else {
    // For screenshots where OCR could not read a reference, use exact amount + payer phone,
    // and require exactly one pending order with one customer-submitted proof.
    if (!senderPhone || senderPhone.length < 9) return { matched: false, reason: 'reference_not_submitted_and_sender_phone_missing' };
    const candidates = await query(`SELECT o.id,o.order_code,o.psid,o.total,c.phone,e.evidence_type,e.extracted_amount,e.extracted_reference,e.extracted_phone
      FROM orders o
      JOIN customers c ON c.psid=o.psid
      JOIN payment_evidence e ON e.order_code=o.order_code AND e.psid=o.psid AND e.review_status='awaiting_sms'
      WHERE o.status='pending_payment' AND ROUND(o.total,0)=?
        AND RIGHT(REPLACE(REPLACE(REPLACE(REPLACE(c.phone,' ',''),'-',''),'+',''),'.',''),9)=?
      ORDER BY o.created_at DESC LIMIT 3`, [amount, senderPhone.slice(-9)]);
    if (candidates.length !== 1) return { matched: false, reason: candidates.length ? 'ambiguous_orders' : 'no_exact_order_match' };
    order = candidates[0];
    evidence = order;
    if (evidence.extracted_amount != null && Math.round(Number(evidence.extracted_amount)) !== amount) {
      return { matched: false, reason: 'screenshot_amount_conflicts_with_sms' };
    }
    if (evidence.extracted_reference && String(evidence.extracted_reference).trim().toUpperCase() !== reference) {
      return { matched: false, reason: 'customer_reference_conflicts_with_sms' };
    }
    if (evidence.extracted_phone && !samePhone(evidence.extracted_phone, senderPhone)) {
      return { matched: false, reason: 'screenshot_payer_conflicts_with_sms' };
    }
  }

  // Claim the SMS first so concurrent webhook/retry requests cannot pay two orders with it.
  const claimed = await query(`UPDATE payment_sms SET review_status='auto_paid',linked_order_code=?,
      transaction_reference=COALESCE(transaction_reference,?),parsed_json=?
      WHERE id=? AND review_status IN ('new','reviewed') AND linked_order_code IS NULL`,
    [order.order_code, reference, JSON.stringify(parsed), paymentSmsId]);
  if (!claimed.affectedRows) return { matched: false, reason: 'sms_already_processed' };
  try {
    await markOrderPaid(order.order_code);
    await query("UPDATE payment_evidence SET review_status='matched' WHERE order_code=? AND psid=? AND review_status='awaiting_sms'", [order.order_code, order.psid]);
  } catch (error) {
    await query("UPDATE payment_sms SET review_status='new',linked_order_code=NULL WHERE id=? AND linked_order_code=? AND review_status='auto_paid'", [paymentSmsId, order.order_code]);
    throw error;
  }
  return { matched: true, orderCode: order.order_code, psid: order.psid, total: amount, matchType: referenceCandidates.length ? 'reference_and_amount' : 'amount_phone_unique' };
}
module.exports = { autoMatchMVolaPayment };
