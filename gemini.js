const { GoogleGenAI } = require("@google/genai");

const RETRY_DELAYS_MS = [2000, 4000, 8000];

function isTemporaryGeminiError(error) {
  const status = Number(error?.status || error?.statusCode || error?.code || 0);
  const message = String(error?.message || error || "").toLowerCase();
  return [408, 429, 500, 502, 503, 504].includes(status) ||
    /temporar|unavailable|high demand|rate.?limit|overloaded|internal error|econnreset|etimedout|network/.test(message);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Retry only temporary API/network failures; never repeat permanent errors.
async function generateContentWithRetry(ai, request) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await ai.models.generateContent(request);
    } catch (error) {
      if (!isTemporaryGeminiError(error) || attempt >= RETRY_DELAYS_MS.length) throw error;
      const delay = RETRY_DELAYS_MS[attempt];
      console.warn(`Gemini temporary error (attempt ${attempt + 1}/4). Retry in ${delay}ms.`);
      await sleep(delay);
    }
  }
}

function getClient() {
  if (!process.env.GEMINI_API_KEY) return null;
  return new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
}

async function answerWithGemini({ message, products, history = [] }) {
  const ai = getClient();
  if (!ai) return "Miala tsiny, mbola tsy voa-configurer ny IA. Afaka manampy anao amin'ny catalogue ve aho?";
  const catalogue = products.map(p =>
    `ID ${p.id}: ${p.name}; vidiny aseho ${p.price_display} Ar; stock ${p.stock}; famaritana: ${p.description || "-"}`
  ).join("\n");

  const system = `
Ianao no mpivarotra an-tserasera amin'ny Messenger. Mamaly amin'ny teny nampiasain'ny client (Malagasy na Français).
Miresaha am-pitiavana, mazava, fohy ary manaja. Afaka manazava sy manampy mifidy entana ianao.
Catalogue sy stock marina:
${catalogue || "Tsy misy produit ao amin'ny catalogue."}
Fitsipika:
- Aza mamorona produit, vidiny, stock, frais na fampanantenana tsy hita ao amin'ny angona.
- Aza mampiseho na mamoaka ny prix minimum. Ny prix final dia tantanan'ny tompon'andraikitra.
- Raha te hividy ilay client dia tariho hampiasa: "ajouter [ID] [isa]" (oh: ajouter 3 1), avy eo "panier".
- Raha misy fanontaniana tsy hainao, olana, fitarainana, na fangatahana olona dia lazao fa ampitaina amin'ny mpitantana.
- Tsy mandray na manamarina paiement ianao. Ny commande dia pending_payment mandra-panamarihan'ny admin.
`;
  const contents = [
    ...history.slice(-6).map(h => ({ role: h.role === "assistant" ? "model" : "user", parts: [{ text: h.text }] })),
    { role: "user", parts: [{ text: `${system}\n\nHafatra farany: ${message}` }] }
  ];
  const result = await generateContentWithRetry(ai, {
    model: process.env.GEMINI_MODEL || "gemini-3.8-flash",
    contents
  });
  return result.text || "Azafady, avereno kely ny fanontanianao.";
}

module.exports = { answerWithGemini, generateContentWithRetry, isTemporaryGeminiError };
