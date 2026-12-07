function parseMVolaSMS(text) {
  const message = String(text || '');
  const amount = message.match(/([\d\s]+)\s*Ar/i);
  const sender = message.match(/recu\s+de\s+(.+?)\s+(03\d{8})/i);
  const ref = message.match(/Ref\s*(\d+)/i);

  return {
    operator: 'MVola',
    amount: amount ? Number(amount[1].replace(/\s/g, '')) : null,
    sender_name: sender ? sender[1].trim() : null,
    sender_phone: sender ? sender[2] : null,
    reference: ref ? ref[1] : null
  };
}

module.exports = { parseMVolaSMS };
