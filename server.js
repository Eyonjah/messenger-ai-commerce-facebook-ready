app.post("/webhook", async (req, res) => {
  const body = req.body || {};
  const entries = Array.isArray(body.entry) ? body.entry : [];
  const signature = req.get("X-Hub-Signature-256") || "";

  const eventCount = entries.reduce(
    (total, entry) =>
      total + (Array.isArray(entry.messaging) ? entry.messaging.length : 0),
    0
  );

  console.log("[META WEBHOOK] POST received:", {
    object: body.object || null,
    entries: entries.length,
    messagingEvents: eventCount,
    hasRawBody: Boolean(req.rawBody),
    hasSignature: Boolean(signature)
  });

  // Verify Meta signature
  if (!verifyMetaSignature(req)) {
    console.error("[META WEBHOOK] Signature rejected:", {
      hasAppSecret: Boolean(process.env.META_APP_SECRET),
      hasRawBody: Boolean(req.rawBody),
      hasSignature: Boolean(signature)
    });

    return res.sendStatus(401);
  }

  console.log("[META WEBHOOK] Signature valid.");

  // Acknowledge Meta immediately
  res.sendStatus(200);

  try {
    for (const entry of entries) {
      const events = Array.isArray(entry.messaging) ? entry.messaging : [];

      for (const event of events) {
        const psid = event.sender && event.sender.id;
        const isEcho = Boolean(event.message && event.message.is_echo);

        const text =
          (event.message && event.message.text) ||
          (event.postback &&
            (event.postback.title || event.postback.payload));

        console.log("[META WEBHOOK] Event received:", {
          hasSender: Boolean(psid),
          hasText: Boolean(text),
          hasPostback: Boolean(event.postback),
          isEcho
        });

        if (!psid || !text || isEcho) {
          console.log("[META WEBHOOK] Event skipped.");
          continue;
        }

        const reply = await handleMessage(psid, String(text));

        console.log("[META WEBHOOK] Message processed. Sending reply.");

        await sendText(psid, reply);

        console.log("[META WEBHOOK] Reply sent successfully.");
      }
    }
  } catch (e) {
    console.error("[META WEBHOOK] Processing error:", e);
  }
});