async function sendText(psid, text) {
  if (!process.env.PAGE_ACCESS_TOKEN) {
    console.log(`[MESSENGER TEST -> ${psid}] ${text}`);
    return { testMode: true };
  }
  const version = process.env.META_GRAPH_VERSION || "v23.0";
  const url = `https://graph.facebook.com/${version}/me/messages?access_token=${encodeURIComponent(process.env.PAGE_ACCESS_TOKEN)}`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      recipient: { id: psid },
      messaging_type: "RESPONSE",
      message: { text: String(text).slice(0, 2000) }
    })
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`Meta send failed: ${JSON.stringify(data)}`);
  return data;
}

module.exports = { sendText };
