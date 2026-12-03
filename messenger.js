
async function sendMessage(psid, message) {
  if (!process.env.PAGE_ACCESS_TOKEN) {
    console.log(`[MESSENGER TEST -> ${psid}]`, JSON.stringify(message));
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
      message
    })
  });

  const data = await response.json();

  if (!response.ok) {
    throw new Error(`Meta send failed: ${JSON.stringify(data)}`);
  }

  return data;
}

async function sendText(psid, text) {
  return sendMessage(psid, {
    text: String(text).slice(0, 2000)
  });
}

// Mandefa bokotra postback ao amin'ny Messenger
async function sendButtonTemplate(psid, text, buttons = []) {
  const safeButtons = buttons.slice(0, 3).map(button => ({
    type: "postback",
    title: String(button.title).slice(0, 20),
    payload: String(button.payload)
  }));

  return sendMessage(psid, {
    attachment: {
      type: "template",
      payload: {
        template_type: "button",
        text: String(text).slice(0, 640),
        buttons: safeButtons
      }
    }
  });
}

// Bokotra hangataka admin humain
async function sendHumanHandoverButton(psid) {
  return sendButtonTemplate(
    psid,
    "Tianao ve ny hiresaka amin'ny mpikarakara anay?",
    [
      {
        title: "Hiresaka amin'ny admin",
        payload: "HUMAN_HANDOVER"
      }
    ]
  );
}

// Bokotra hiverina amin'ny Bot Assistance
async function sendReturnToBotButton(psid) {
  return sendButtonTemplate(
    psid,
    "Afaka manohy mampiasa ny Bot Assistance ianao.",
    [
      {
        title: "Hiverina amin'ny bot",
        payload: "BOT_RESUME"
      }
    ]
  );
}

module.exports = {
  sendText,
  sendButtonTemplate,
  sendHumanHandoverButton,
  sendReturnToBotButton
};
