const { v2: cloudinary } = require('cloudinary');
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
  if (!url) throw new Error('Tsy mbola manana sary ity produit ity. Ampidiro aloha ny sariny.');
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error('URL sary produit tsy mety.'); }
  if (parsed.protocol !== 'https:' || ['localhost','127.0.0.1','::1'].includes(parsed.hostname)) throw new Error('Ny URL sary dia tsy maintsy HTTPS public.');
  const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error('Tsy afaka naka ny sary voatahiry amin’ity produit ity. Andramo averina ampidirina ny sary.');
  const type = (response.headers.get('content-type') || '').split(';')[0];
  if (!['image/jpeg','image/png','image/webp'].includes(type)) throw new Error('JPEG, PNG na WEBP ihany no azo ampiasaina.');
  const data = Buffer.from(await response.arrayBuffer());
  if (!data.length || data.length > 10 * 1024 * 1024) throw new Error('Ny sary produit dia tsy maintsy latsaky ny 10 MB.');
  return data;
}
function xml(s='') {
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]));
}
async function makeProductPoster(product, sourceImage) {
  const title = xml(String(product.name || 'Produit').slice(0, 58));
  const priceValue = Number(product.price_display);
  const price = xml(`${Number.isFinite(priceValue) ? priceValue.toLocaleString('fr-FR') : '0'} Ar`);
  const background = Buffer.from(`<svg width="1080" height="1350" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#eff6ff"/><stop offset=".55" stop-color="#ffffff"/><stop offset="1" stop-color="#e0e7ff"/></linearGradient>
      <linearGradient id="bar" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#172554"/><stop offset="1" stop-color="#1d4ed8"/></linearGradient>
      <filter id="shadow" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="18"/></filter>
    </defs>
    <rect width="1080" height="1350" fill="url(#bg)"/>
    <circle cx="930" cy="210" r="210" fill="#bfdbfe" opacity=".55"/>
    <circle cx="100" cy="900" r="240" fill="#c7d2fe" opacity=".35"/>
    <rect x="48" y="48" width="984" height="1254" rx="44" fill="#fff" opacity=".42"/>
    <text x="80" y="135" font-family="Arial,sans-serif" font-size="27" font-weight="700" letter-spacing="5" fill="#1d4ed8">OFFRE DU MOMENT</text>
    <text x="80" y="220" font-family="Arial,sans-serif" font-size="54" font-weight="700" fill="#111827">${title}</text>
    <rect x="80" y="270" width="920" height="760" rx="38" fill="#fff" opacity=".9"/>
    <ellipse cx="540" cy="1000" rx="330" ry="32" fill="#64748b" opacity=".16" filter="url(#shadow)"/>
    <rect x="80" y="1080" width="920" height="170" rx="34" fill="url(#bar)"/>
    <text x="125" y="1140" font-family="Arial,sans-serif" font-size="25" font-weight="700" fill="#bfdbfe">PRIX</text>
    <text x="125" y="1215" font-family="Arial,sans-serif" font-size="62" font-weight="700" fill="#fff">${price}</text>
    <text x="950" y="1210" text-anchor="end" font-family="Arial,sans-serif" font-size="25" font-weight="700" fill="#fff">COMMANDER</text>
  </svg>`);
  const productLayer = await sharp(sourceImage)
    .rotate()
    .resize(820, 680, { fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 0 } })
    .png()
    .toBuffer();
  return sharp(background)
    .composite([{ input: productLayer, left: 130, top: 310 }])
    .png()
    .toBuffer();
}
async function generatePoster(product) {
  const sourceImage = await readProductImage(product.image_url);
  const finalPng = await makeProductPoster(product, sourceImage);
  const uploaded = await uploadBuffer(finalPng, 'messenger-commerce/posters');
  const saved = await query(
    'INSERT INTO poster_assets (product_id,title,public_id,image_url,created_at,expires_at) VALUES (?,?,?,?,CURRENT_TIMESTAMP,DATE_ADD(CURRENT_TIMESTAMP, INTERVAL 30 DAY))',
    [product.id, product.name, uploaded.public_id, uploaded.secure_url]
  );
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
