function parseMVolaSMS(text) {
  const message = String(text || '').replace(/[\u00a0\u202f]/g, ' ');
  const amountMatch = message.match(/(?:montant|amount)?\s*[:：]?\s*([\d][\d\s.,]*)\s*(?:Ar|MGA)\b/i);

  // MVola SMS normally says "reçu de NAME 03x xx xxx xx".
  // Accept contiguous or space/dot/hyphen-separated Malagasy mobile numbers.
  const phonePattern = '(03(?:[\\s.\\-]*\\d){8})';
  const senderMatch = message.match(new RegExp('(?:re[cç]u|reception|received)\\s+(?:de|from)\\s+(.+?)\\s+' + phonePattern, 'i'));
  const senderPhone = senderMatch
    ? senderMatch[2].replace(/\\D/g, '')
    : (message.match(new RegExp('\\b' + phonePattern + '\\b'))?.[1]?.replace(/\\D/g, '') || null);

  const refMatch = message.match(/(?:ref(?:erence)?|transaction\\s*(?:id|ref))\\s*[:#：]?\\s*([A-Z0-9-]{6,})/i);
  const amountText = amountMatch?.[1]?.replace(/[\\s.,]/g, '');
  const amount = amountText && /^\\d+$/.test(amountText) ? Number(amountText) : null;
  return {
    operator: 'MVola',
    amount: Number.isSafeInteger(amount) ? amount : null,
    sender_name: senderMatch ? senderMatch[1].trim() : null,
    sender_phone: senderPhone,
    reference: refMatch ? refMatch[1].trim() : null
  };
}
module.exports = { parseMVolaSMS };
