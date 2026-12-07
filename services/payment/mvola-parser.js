function parseMVolaSMS(message = '') {
  const text = String(message).replace(/\n/g, ' ').trim();

  const amount = text.match(/([\d\s]+)\s*Ar\s+recu/i);
  const sender = text.match(/recu\s+de\s+(.+?)\s+(03\d{8})/i);
  const reference = text.match(/Ref\s*([0-9]+)/i);

  return {
    operator: 'MVola',
    amount: amount ? Number(amount[1].replace(/\s/g, '')) : null,
    sender_name: sender ? sender[1].trim() : null,
    sender_phone: sender ? sender[2] : null,
    reference: reference ? reference[1] : null,
    raw: text
  };
}

function isMVolaSMS(message = '') {
  return /recu\s+de|Ref\s*\d+/i.test(message);
}

module.exports = { parseMVolaSMS, isMVolaSMS };
