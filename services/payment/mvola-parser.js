function parseMVolaSMS(text) {
  const message = String(text || '').replace(/\u00a0/g, ' ');
  const amountMatch = message.match(/(?:montant|amount)?\s*[:：]?\s*([\d][\d\s.,]*)\s*(?:Ar|MGA)\b/i);
  const senderMatch = message.match(/(?:re[cç]u|reception|received)\s+(?:de|from)\s+(.+?)\s+(03\d{8})/i);
  // senderMatch[2] is already a phone string; the fallback regex returns a match array.
  const senderPhone = senderMatch ? senderMatch[2] : (message.match(/\b(03\d{8})\b/)?.[1] || null);
  const refMatch = message.match(/(?:ref(?:erence)?|transaction\s*(?:id|ref))\s*[:#：]?\s*([A-Z0-9-]{6,})/i);
  const amountText = amountMatch?.[1]?.replace(/[\s.,]/g, '');
  const amount = amountText && /^\d+$/.test(amountText) ? Number(amountText) : null;
  return {
    operator: 'MVola',
    amount: Number.isSafeInteger(amount) ? amount : null,
    sender_name: senderMatch ? senderMatch[1].trim() : null,
    sender_phone: senderPhone,
    reference: refMatch ? refMatch[1].trim() : null
  };
}
module.exports = { parseMVolaSMS };
