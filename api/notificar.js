// Envía notificaciones push (Web Push) a los dispositivos suscritos.
// La app la llama al marcar un despacho o al detectar un cruce; solo acepta sesiones de la empresa.
// La clave privada VAPID vive en la variable de entorno VAPID_PRIVATE_KEY de Vercel (nunca en el código).
// El robot GPS 24/7 (Apps Script) no tiene sesión: se identifica con la llave ROBOT_KEY (variable de entorno de Vercel
// y propiedad del script, deben ser iguales).
const webpush = require('web-push');

const FIREBASE_API_KEY = 'AIzaSyCy_vgYncZv48qTf5sPXgZeRdOSu_CgUE8';
const APP_URL = 'https://shippingapp-eight.vercel.app/';
const DOMINIOS = ['harvesttekmex.com', 'sfcos.com'];
const VAPID_PUBLICA = 'BDLNrRIxjTMj9GTUzOMvDAdcj5_bmN52csNggElfLipM80fiOxBxq0lVPWWxkAaruswvohntaeRDcDWbMzhPtNo';
// Solo se envía a los servicios de push de los navegadores (evita que se use para llamar a cualquier dirección).
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/i;

async function verificar(idToken) {
  if (!idToken) throw new Error('Sin sesión');
  const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_API_KEY, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Referer: APP_URL },
    body: JSON.stringify({ idToken })
  });
  if (r.status !== 200) throw new Error('Sesión inválida o vencida');
  const u = ((await r.json()).users || [])[0];
  const email = String((u && u.email) || '').toLowerCase();
  if (!u || !u.emailVerified || DOMINIOS.indexOf(email.split('@')[1]) < 0) throw new Error('Cuenta no autorizada');
  return email;
}

function hostOk(endpoint) {
  try { return PUSH_HOSTS.test(new URL(endpoint).hostname); } catch (e) { return false; }
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'Solo POST' }); return; }
  try {
    const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const robot = process.env.ROBOT_KEY;
    const email = (robot && b.robotKey && b.robotKey === robot) ? 'robot-gps' : await verificar(b.idToken);
    const priv = process.env.VAPID_PRIVATE_KEY;
    if (!priv) throw new Error('Falta VAPID_PRIVATE_KEY en Vercel');
    webpush.setVapidDetails('mailto:lrojas@harvesttekmex.com', VAPID_PUBLICA, priv);
    const payload = JSON.stringify({
      titulo: String(b.titulo || 'HT Shipping').slice(0, 120),
      cuerpo: String(b.cuerpo || '').slice(0, 400),
      tag: String(b.tag || '').slice(0, 80),
      url: APP_URL
    });
    const subs = (Array.isArray(b.subs) ? b.subs : []).slice(0, 60)
      .filter(s => s && s.endpoint && s.keys && s.keys.p256dh && s.keys.auth && hostOk(s.endpoint));
    const r = await Promise.allSettled(subs.map(s => webpush.sendNotification(s, payload, { TTL: 6 * 3600, urgency: 'high' })));
    const vencidos = []; let enviados = 0, errores = 0;
    r.forEach((x, i) => {
      if (x.status === 'fulfilled') { enviados++; return; }
      const sc = x.reason && x.reason.statusCode;
      if (sc === 404 || sc === 410) vencidos.push(subs[i].endpoint);
      else { errores++; console.warn('push', sc, x.reason && x.reason.body); }
    });
    res.status(200).json({ ok: true, usuario: email, enviados, errores, vencidos });
  } catch (e) {
    res.status(200).json({ ok: false, error: String((e && e.message) || e) });
  }
};
