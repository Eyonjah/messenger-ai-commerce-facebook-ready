const { v2: cloudinary } = require('cloudinary');
const { GoogleGenAI } = require('@google/genai');
const sharp = require('sharp');
const { query } = require('./db');

function cloudReady() { return Boolean(process.env.CLOUDINARY_URL); }
function getCloudinary() {
  if (!cloudReady()) throw new Error('CLOUDINARY_URL tsy mbola napetraka ao amin’ny Render.');
  cloudinary.config({ secure: true });
  return cloudinary;
}
function uploadBuffer(buffer, folder, resourceType='image') {
  const cl = getCloudinary();
  return new Promise((resolve, reject) => {
    const stream = cl.uploader.upload_stream({ folder, resource_type: resourceType, format: 'png' }, (err, result) => err ? reject(err) : resolve(result));
    stream.end(buffer);
  });
}
async function readProductImage(url) {
  if (!url) return null;
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error('URL sary produit tsy mety.'); }
  if (parsed.protocol !== 'https:' || ['localhost','127.0.0.1','::1'].includes(parsed.hostname)) throw new Error('Ny URL sary dia tsy maintsy HTTPS public.');
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error('Tsy afaka naka ny sary produit.');
  const type = (response.headers.get('content-type') || '').split(';')[0];
  if (!['image/jpeg','image/png','image/webp'].includes(type)) throw new Error('JPEG, PNG na WEBP ihany no azo ampiasaina.');
  const data = Buffer.from(await response.arrayBuffer());
  if (!data.length || data.length > 10 * 1024 * 1024) throw new Error('Ny sary produit dia tsy maintsy latsaky ny 10 MB.');
  return { data, mimeType: type };
}
function xml(s='') { return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c])); }
async function addExactText(background, product) {
  const title = xml(String(product.name).slice(0, 55));
  const price = xml(`${Number(product.price_display).toLocaleString('fr-FR')} Ar`);
  const svg = Buffer.from(`<svg width="1080" height="1350" xmlns="http://www.w3.org/2000/svg">
    <defs><linearGradient id="shade" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#000" stop-opacity=".58"/><stop offset=".45" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".76"/></linearGradient></defs>
    <rect width="1080" height="1350" fill="url(#shade)"/>
    <text x="64" y="105" font-family="Arial,sans-serif" font-size="58" font-weight="700" fill="#fff">${title}</text>
    <rect x="55" y="1110" width="970" height="170" rx="30" fill="#111827" fill-opacity=".88"/>
    <text x="90" y="1190" font-family="Arial,sans-serif" font-size="28" fill="#fff">VIDINY</text>
    <text x="90" y="1260" font-family="Arial,sans-serif" font-size="66" font-weight="700" fill="#ffd166">${price}</text>
    <text x="1010" y="1260" text-anchor="end" font-family="Arial,sans-serif" font-size="27" font-weight="700" fill="#fff">COMMANDEZ</text>
  </svg>`);
  return sharp(background).resize(1080,1350,{fit:'cover'}).composite([{input:svg}]).png().toBuffer();
}
async function generatePoster(product) {
  if (!process.env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY tsy voa-configurer.');
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const reference = await readProductImage(product.image_url);
  const prompt = `Create a premium, visually striking commercial advertising poster BACKGROUND for this exact product: ${product.name}. Product description: ${product.description || 'not supplied'}. The supplied reference image, if present, is the actual product and must remain recognizable and faithful; do not replace it with another product. Vertical portrait 4:5 composition for social media, professional art direction, realistic studio lighting, elegant depth, attractive commercial set, strong visual hierarchy, generous clean space at the top and bottom for typography. Do NOT draw any text, letters, numbers, logos, watermark, price tags or typography. Do not invent product features.`;
  const parts = [];
  if (reference) parts.push({ inlineData: { mimeType: reference.mimeType, data: reference.data.toString('base64') } });
  parts.push({ text: prompt });
  const response = await ai.models.generateContent({
    model: process.env.GEMINI_IMAGE_MODEL || 'gemini-2.5-flash-image',
    contents: [{ role: 'user', parts }],
    config: { responseModalities: ['TEXT','IMAGE'], imageConfig: { aspectRatio: '3:4' } }
  });
  const candidateParts = response.candidates?.[0]?.content?.parts || [];
  const imagePart = candidateParts.find(p => p.inlineData?.data);
  if (!imagePart) throw new Error('Tsy namoaka sary ny Gemini. Hamarino ny quota sy ny GEMINI_IMAGE_MODEL.');
  const finalPng = await addExactText(Buffer.from(imagePart.inlineData.data,'base64'), product);
  const uploaded = await uploadBuffer(finalPng, 'messenger-commerce/posters');
  const saved = await query('INSERT INTO poster_assets (product_id,title,public_id,image_url,created_at,expires_at) VALUES (?,?,?,?,CURRENT_TIMESTAMP,DATE_ADD(CURRENT_TIMESTAMP, INTERVAL 30 DAY))', [product.id, product.name, uploaded.public_id, uploaded.secure_url]);
  return { id: saved.insertId, image_url: uploaded.secure_url, expires_at: new Date(Date.now()+30*86400000).toISOString() };
}
async function cleanupExpiredPosters() {
  if (!cloudReady()) return { deleted: 0, skipped: true };
  const expired = await query('SELECT id,public_id FROM poster_assets WHERE expires_at <= CURRENT_TIMESTAMP LIMIT 100');
  let deleted = 0;
  for (const item of expired) {
    try {
      await getCloudinary().uploader.destroy(item.public_id, { resource_type: 'image', invalidate: true });
      await query('DELETE FROM poster_assets WHERE id=?', [item.id]);
      deleted++;
    } catch (e) { console.error('Poster cleanup failed:', item.id, e.message); }
  }
  return { deleted };
}
module.exports = { cloudReady, uploadBuffer, generatePoster, cleanupExpiredPosters };
