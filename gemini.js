const { GoogleGenAI } = require("@google/genai");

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
  const result = await ai.models.generateContent({
    model: process.env.GEMINI_MODEL || "gemini-2.5-flash",
    contents
  });
  return result.text || "Azafady, avereno kely ny fanontanianao.";
}

module.exports = { answerWithGemini };
