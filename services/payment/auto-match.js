const { query } = require('../../db');
const { markOrderPaid } = require('../../commerce');

// Auto-match only when amount AND payer phone match exactly, and exactly one
// pending order qualifies. Never use a screenshot/client-entered reference alone.
async function autoMatchMVolaPayment(paymentSmsId, parsed) {
  if (!parsed || parsed.operator !== 'MVola' || !Number.isSafeInteger(Number(parsed.amount)) ||
      Number(parsed.amount) <= 0 || !/^\d{10}$/.test(String(parsed.sender_phone || '')) ||
      !/^\d{6,}$/.test(String(parsed.reference || ''))) {
    return { matched: false, reason: 'insufficient_sms_fields' };
  }
  const [duplicateRefs, candidates] = await Promise.all([
    query('SELECT id FROM payment_sms WHERE id<>? AND transaction_reference=? AND review_status IN (\'linked\',\'auto_paid\') LIMIT 1', [paymentSmsId, String(parsed.reference)]),
    query(`SELECT o.id,o.order_code,o.psid,o.total,c.phone
      FROM orders o JOIN customers c ON c.psid=o.psid
      WHERE o.status='pending_payment' AND ROUND(o.total,0)=?
        AND RIGHT(REPLACE(REPLACE(REPLACE(REPLACE(c.phone,' ',''),'-',''),'+',''),'.',''),9)=?
      ORDER BY o.created_at DESC LIMIT 3`,
      [Math.round(Number(parsed.amount)), String(parsed.sender_phone).slice(-9)])
  ]);
  if (duplicateRefs.length) return { matched: false, reason: 'reference_already_used' };
  if (candidates.length !== 1) return { matched: false, reason: candidates.length ? 'ambiguous_orders' : 'no_exact_order_match' };
  const order = candidates[0];
  await markOrderPaid(order.order_code);
  const updated = await query(`UPDATE payment_sms SET review_status='auto_paid',linked_order_code=?,
      transaction_reference=?,parsed_json=? WHERE id=? AND review_status='new'`,
    [order.order_code, String(parsed.reference), JSON.stringify(parsed), paymentSmsId]);
  if (!updated.affectedRows) return { matched: false, reason: 'sms_already_processed' };
  return { matched: true, orderCode: order.order_code, psid: order.psid, total: Number(order.total) };
}
module.exports = { autoMatchMVolaPayment };
