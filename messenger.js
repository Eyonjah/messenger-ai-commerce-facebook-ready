async function graphPost(path, body) {
  if (!process.env.PAGE_ACCESS_TOKEN) throw new Error('PAGE_ACCESS_TOKEN is not configured.');
  const version = process.env.META_GRAPH_VERSION || 'v27.0';
  const url = `https://graph.facebook.com/${version}/${path}?access_token=${encodeURIComponent(process.env.PAGE_ACCESS_TOKEN)}`;
  const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Meta API failed: ${JSON.stringify(data)}`);
  return data;
}
async function sendMessage(psid, message) {
  if (!process.env.PAGE_ACCESS_TOKEN) { console.log(`[MESSENGER TEST -> ${psid}]`, JSON.stringify(message)); return { testMode: true }; }
  const version = process.env.META_GRAPH_VERSION || 'v27.0';
  const url = `https://graph.facebook.com/${version}/me/messages?access_token=${encodeURIComponent(process.env.PAGE_ACCESS_TOKEN)}`;
  const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ recipient: { id: psid }, messaging_type: 'RESPONSE', message }) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Meta send failed: ${JSON.stringify(data)}`);
  return data;
}
async function sendText(psid, text) { return sendMessage(psid, { text: String(text).slice(0, 2000) }); }
async function sendImage(psid, imageUrl) {
  if (!/^https:\/\//i.test(String(imageUrl || ''))) throw new Error('Invalid product image URL.');
  return sendMessage(psid, { attachment: { type: 'image', payload: { url: imageUrl, is_reusable: true } } });
}
async function sendButtonTemplate(psid, text, buttons = []) {
  const safeButtons = buttons.slice(0, 3).map(button => ({ type: 'postback', title: String(button.title).slice(0, 20), payload: String(button.payload).slice(0, 1000) }));
  return sendMessage(psid, { attachment: { type: 'template', payload: { template_type: 'button', text: String(text).slice(0, 640), buttons: safeButtons } } });
}
async function sendQuickReplies(psid, text, replies = []) {
  const quick_replies = replies.slice(0, 13).map(item => ({ content_type: 'text', title: String(item.title).slice(0, 20), payload: String(item.payload).slice(0, 1000) }));
  return sendMessage(psid, { text: String(text).slice(0, 2000), quick_replies });
}
async function sendGenericTemplate(psid, elements = []) {
  const safe = elements.slice(0, 10).map(element => {
    const buttons = (element.buttons || []).slice(0, 3).map(button => button.type === 'web_url'
      ? { type: 'web_url', title: String(button.title).slice(0, 20), url: button.url }
      : { type: 'postback', title: String(button.title).slice(0, 20), payload: String(button.payload).slice(0, 1000) });
    return { title: String(element.title || 'Produit').slice(0, 80), ...(element.subtitle ? { subtitle: String(element.subtitle).slice(0, 80) } : {}), ...(element.image_url ? { image_url: element.image_url } : {}), buttons };
  });
  return sendMessage(psid, { attachment: { type: 'template', payload: { template_type: 'generic', elements: safe } } });
}
async function sendHumanHandoverButton(psid) { return sendButtonTemplate(psid, 'Tianao ve ny hiresaka amin’ny mpikarakara anay?', [{ title: 'Hiresaka amin’ny admin', payload: 'HUMAN_HANDOVER' }]); }
async function sendReturnToBotButton(psid) { return sendButtonTemplate(psid, 'Afaka manohy mampiasa ny Bot Assistance ianao.', [{ title: 'Hiverina amin’ny bot', payload: 'BOT_RESUME' }]); }
async function setupMessengerProfile() {
  const payload = {
    get_started: { payload: 'GET_STARTED' },
    greeting: [{ locale: 'default', text: 'Tongasoa! Safidio ny menu eto ambany raha hijery entana na hanao commande.' }],
    persistent_menu: [{ locale: 'default', composer_input_disabled: false, call_to_actions: [
      { type: 'postback', title: 'Mitady produit', payload: 'SEARCH_PRODUCT' },
      { type: 'postback', title: 'Catalogue', payload: 'CATALOGUE' },
      { type: 'postback', title: 'Panier', payload: 'CART' },
      { type: 'postback', title: 'Commander', payload: 'CHECKOUT' },
      { type: 'postback', title: 'Frais livraison', payload: 'DELIVERY_FEES' },
      { type: 'postback', title: 'Fiteny / Langue', payload: 'LANGUAGE_MENU' },
      { type: 'postback', title: 'Hiresaka amin’ny admin', payload: 'HUMAN_HANDOVER' },
      { type: 'web_url', title: 'WhatsApp 034 46 756 87', url: 'https://wa.me/261344675687', webview_height_ratio: 'full' }
    ] }]
  };
  return graphPost('me/messenger_profile', payload);
}
module.exports = { sendMessage, sendText, sendImage, sendButtonTemplate, sendQuickReplies, sendGenericTemplate, sendHumanHandoverButton, sendReturnToBotButton, setupMessengerProfile };
