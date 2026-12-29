// Revisión de documentos de cruce (factura, BOL y manifiesto). La llama el robot de Apps Script con ROBOT_KEY.
//   accion 'leer'    {mensaje:{id,t,de,asunto,cuerpo,adjuntos:[{nombre,b64}]}} → {docs:[{so,tipo,t,id,d}]}
//   accion 'revisar' {ordenes:{so:{estado,docs,antes}}, tablas:{fracciones,precios}} → {ordenes:{so:{estado,resultado,avisos}}}
//   (juntas las órdenes que comparten manifiesto, para sumar los viajes consolidados)
// No guarda nada: el robot guarda el resultado en Firestore.
const crypto = require('crypto');
const { leerMensaje } = require('../lib/leer-documentos');
const { acumular, evaluar, avisos, conPreciosExtra } = require('../lib/revision');

function llaveOk(k) {
  const r = process.env.ROBOT_KEY;
  if (!r || typeof k !== 'string') return false;
  const h = s => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(h(k), h(r));
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'Solo POST' }); return; }
  try {
    const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    if (!llaveOk(b.robotKey)) { res.status(401).json({ ok: false, error: 'No autorizado' }); return; }
    if (b.accion === 'leer') {
      const m = b.mensaje || {};
      const docs = await leerMensaje({ ...m, adjuntos: (m.adjuntos || []).slice(0, 12).map(a => ({ nombre: String(a.nombre || ''), bytes: Buffer.from(a.b64 || '', 'base64') })) });
      res.status(200).json({ ok: true, docs });
    } else if (b.accion === 'revisar') {
      const O = b.ordenes || {}, estados = {}, ordenes = {};
      const tablas = conPreciosExtra(b.tablas, process.env.PRECIOS_EXTRA);
      Object.keys(O).forEach(so => { estados[so] = acumular(O[so].estado, O[so].docs || []); });
      Object.keys(O).forEach(so => {
        const resultado = evaluar(so, estados, tablas);
        ordenes[so] = { estado: estados[so], resultado, avisos: avisos(so, O[so].antes, resultado) };
      });
      res.status(200).json({ ok: true, ordenes });
    } else throw new Error('Acción no reconocida');
  } catch (e) {
    console.warn('revisar', e);
    res.status(200).json({ ok: false, error: String((e && e.message) || e) });
  }
};
