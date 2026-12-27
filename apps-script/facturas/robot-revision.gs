/**
 * ROBOT DE REVISIÓN DE DOCUMENTOS → Shipping App (Harvest Tek México)
 *
 * Archivo aparte dentro del MISMO proyecto de Apps Script del puente de facturas ("Shipping - Facturas puente").
 * Usa REMITENTES y APP_URL de facturas-puente.gs y las funciones fs*_ de robot-gps.gs.
 *
 * Cada 20 min (aunque nadie tenga la app abierta):
 *   1. Busca correos nuevos de cruce: los del cooler (factura XML, BOL, sellos) y los de Polkinhorn (manifiesto).
 *   2. Los manda a /api/revisar (Vercel), que lee los documentos y los compara. Las reglas viven en lib/revision.js del repo.
 *   3. Guarda el resultado en Firestore (revisiones/{SO}), que es lo que pinta la app.
 *   4. Si algo no coincide: push + correo. Si solo hay que revisar: push. Si llega la corrección: avisa que ya quedó.
 *
 * Modos (documento config/robot, campo "revModo"; se cambia desde la app → 📍 Destinos):
 *   - "real" (por defecto, decisión de Luis 27-dic-2026): avisa a los tres y lo ven todos.
 *   - "sombra": revisa igual, pero avisa solo a Luis y en la app solo lo ve el administrador.
 *   - "apagado": no hace nada.
 *
 * Instalar: correr una vez instalarRevision() desde el editor. Quitar: quitarRevision().
 */

const RV_CORREOS_SOMBRA = ['lrojas@harvesttekmex.com'];
const RV_CORREOS = ['lrojas@harvesttekmex.com', 'sbeltran@sfcos.com', 'coolmxl4@harvesttekmex.com'];
const RV_CADA_MIN = 20;                 // Google solo permite activadores de 1, 5, 10, 15 o 30 min: se activa cada 10 y trabaja una vez sí y otra no
const RV_DIAS = 3;                      // correos de los últimos 3 días
const RV_TOPE_MS = 4 * 60 * 1000;       // Google corta a los 6 min; lo que falte sigue en la siguiente vuelta
const RV_INTENTOS = 4;
const RV_HOJA = '1K3YyCq_FRbeioL9pDr8VirSU06T_N9pszMsd0zwRTWw'; // Export -Worksheet 2026-27

// ══ Activador ══
function instalarRevision() {
  quitarRevision();
  const p = PropertiesService.getScriptProperties();
  if (!p.getProperty('ROBOT_KEY')) throw new Error('Falta la propiedad ROBOT_KEY');
  if (!p.getProperty('rv_desde')) p.setProperty('rv_desde', String(Date.now())); // lo anterior se revisa sin mandar avisos
  p.deleteProperty('rv_ultima');
  ScriptApp.newTrigger('robotRevision').timeBased().everyMinutes(10).create();
  console.log('Robot de revisión instalado: revisa cada ' + RV_CADA_MIN + ' minutos. Modo actual: ' + ((fsGet_('config/robot') || {}).revModo || 'real'));
}
function quitarRevision() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'robotRevision') ScriptApp.deleteTrigger(t); });
}

// ══ PRUEBAS desde el editor ══
// 1) Revisa los correos de las últimas 48 h y muestra el resultado en el registro. No guarda ni avisa.
function probarRevision() {
  const S = {}, tablas = rvTablas_();
  console.log('Lista de precios: ' + (tablas.precios ? tablas.precios.length + ' renglones' : 'NO se pudo leer'));
  const limite = Date.now() - 2 * 86400000, tope = Date.now() + RV_TOPE_MS;
  const ms = rvMensajes_(2).filter(function (m) { return m.getDate().getTime() >= limite; });
  console.log(ms.length + ' correos por leer');
  for (let i = 0; i < ms.length && Date.now() < tope; i++) {
    rvLeer_(ms[i]).forEach(function (d) { (S[d.so] = S[d.so] || { docs: [] }).docs.push(d); });
  }
  if (!Object.keys(S).length) { console.log('Sin documentos de cruce'); return; }
  const r = rvApi_({ accion: 'revisar', ordenes: S, tablas: tablas }).ordenes;
  Object.keys(r).forEach(function (so) {
    const x = r[so].resultado;
    console.log(so + ' | ' + x.nivel.toUpperCase() + ' | factura: ' + (x.factura ? x.factura.nivel : 'no ha llegado') + ' | manifiesto: ' + (x.manifiesto ? x.manifiesto.nivel : 'no ha llegado'));
    [x.factura, x.manifiesto].forEach(function (f) { if (f) f.hallazgos.forEach(function (h) { console.log('     ' + (h.n === 'e' ? '🔴 ' : '🟡 ') + h.campo + ': ' + h.txt); }); });
  });
}
// 2) Manda un aviso de prueba (push y correo) solo a Luis.
function probarAvisoRevision() {
  rvAvisar_({ titulo: '🧪 Prueba · Revisión de documentos', cuerpo: 'Así te van a llegar los avisos.', html: '<p>Así te van a llegar los avisos.</p>', correo: true }, 'prueba', RV_CORREOS_SOMBRA);
}
// Una vuelta completa ahora mismo, sin esperar al activador (sí guarda y avisa).
function correrRevisionAhora() { PropertiesService.getScriptProperties().deleteProperty('rv_ultima'); robotRevision(); }

// ══ El robot ══
function robotRevision() {
  const props = PropertiesService.getScriptProperties(), inicio = Date.now();
  if (inicio - Number(props.getProperty('rv_ultima') || 0) < (RV_CADA_MIN - 3) * 60000) return;
  const lock = LockService.getUserLock(); // distinto al del GPS: no se estorban
  if (!lock.tryLock(3000)) return;
  try {
    const modo = (fsGet_('config/robot') || {}).revModo || 'real';
    if (modo === 'apagado') return;
    props.setProperty('rv_ultima', String(inicio));
    const desde = Number(props.getProperty('rv_desde') || inicio);
    const correos = modo === 'real' ? RV_CORREOS : RV_CORREOS_SOMBRA;
    const res = { correos: 0, ordenes: 0, avisos: 0, errores: 0 };

    // 1) Leer los correos que no se han visto
    const vistos = JSON.parse((fsGet_('revisiones_estado/vistos') || {}).ids || '{}'); // {id: fecha}, o negativo = intentos fallidos
    const nuevos = {}, leidos = [];
    rvMensajes_(RV_DIAS).some(function (m) {
      if (Date.now() - inicio > RV_TOPE_MS) return true;
      const id = m.getId();
      if (vistos[id] > 0) return false;
      try {
        rvLeer_(m).forEach(function (d) { (nuevos[d.so] = nuevos[d.so] || []).push(d); });
        leidos.push([id, m.getDate().getTime()]);
        res.correos++;
      } catch (e) {
        if (e.caida) throw e;
        res.errores++;
        vistos[id] = (vistos[id] || 0) - 1;
        console.warn('correo ' + m.getSubject() + ': ' + e);
        if (vistos[id] <= -RV_INTENTOS) {
          vistos[id] = m.getDate().getTime();
          rvAvisar_({ titulo: '🟡 No se pudo leer un correo de cruce', cuerpo: m.getSubject() + '\nRevisar a mano.', html: '<p>El robot no pudo leer el correo <b>' + rvEsc_(m.getSubject()) + '</b>. Hay que revisarlo a mano.</p><p>' + rvEsc_(String(e)) + '</p>', correo: true }, id, correos);
        }
      }
      return false;
    });

    // 2) Comparar, juntando las órdenes que van en el mismo manifiesto
    if (Object.keys(nuevos).length) {
      const O = {}, porVer = Object.keys(nuevos);
      while (porVer.length) {
        const so = porVer.pop();
        if (O[so]) continue;
        const g = fsGet_('revisiones_estado/' + so), a = fsGet_('revisiones/' + so);
        O[so] = { estado: g && g.json ? JSON.parse(g.json) : null, docs: nuevos[so] || [], antes: a };
        const man = O[so].docs.filter(function (d) { return d.tipo === 'manifiesto'; }).map(function (d) { return d.d; });
        if (O[so].estado && O[so].estado.manifiesto) man.push(O[so].estado.manifiesto.d);
        man.forEach(function (d) { (d.so || []).forEach(function (x) { if (!O[x]) porVer.push(x); }); });
      }
      const r = rvApi_({ accion: 'revisar', ordenes: O, tablas: rvTablas_() }).ordenes;
      const masNuevo = function (docs) { return docs.reduce(function (t, d) { return Math.max(t, d.t); }, 0); };
      const deTodos = Object.keys(nuevos).reduce(function (t, k) { return Math.max(t, masNuevo(nuevos[k])); }, 0);
      Object.keys(r).forEach(function (so) {
        const x = r[so], reciente = (masNuevo(nuevos[so] || []) || deTodos) >= desde; // lo de antes de instalar no avisa
        if (reciente) x.avisos.forEach(function (a) { rvAvisar_(a, a.fase + '-' + so, correos); res.avisos++; });
        const hay = x.resultado.factura || x.resultado.manifiesto;
        if (hay) fsPatch_('revisiones/' + so, {
          so: so, t: inicio, nivel: x.resultado.nivel, sombra: modo !== 'real',
          factura: x.resultado.factura, manifiesto: x.resultado.manifiesto
        });
        fsPatch_('revisiones_estado/' + so, { json: JSON.stringify(x.estado), t: inicio });
        res.ordenes++;
      });
    }

    // 3) Solo si todo se guardó se dan por vistos (si algo falló arriba, se repite en la siguiente vuelta)
    leidos.forEach(function (v) { vistos[v[0]] = v[1]; });
    const lim = inicio - (RV_DIAS + 3) * 86400000;
    Object.keys(vistos).forEach(function (k) { if (vistos[k] > 0 && vistos[k] < lim) delete vistos[k]; });
    if (leidos.length || res.errores) fsPatch_('revisiones_estado/vistos', { ids: JSON.stringify(vistos), t: inicio });

    // 4) Camiones que ya cruzaron y no tienen manifiesto
    res.avisos += rvSinManifiesto_(desde, correos, inicio, modo);

    fsPatch_('config/robot', { revUltima: new Date(inicio).toISOString(), revError: '', revResumen: modo + ' · ' + res.correos + ' correos · ' + res.ordenes + ' órdenes · ' + res.avisos + ' avisos' + (res.errores ? ' · ' + res.errores + ' con error' : '') });
  } catch (e) {
    console.warn('revisión: ' + e);
    try { fsPatch_('config/robot', { revUltima: new Date(inicio).toISOString(), revError: String(e.message || e).slice(0, 300) }); } catch (e2) {}
  } finally { lock.releaseLock(); }
}

function rvSinManifiesto_(desde, correos, ahora, modo) {
  let n = 0;
  const dia = Utilities.formatDate(new Date(Math.max(desde, ahora - 3 * 86400000)), RB_TZ, 'yyyy-MM-dd');
  fsQuery_(RB_COL, [['despachado', 'EQUAL', true], ['fecha', 'GREATER_THAN_OR_EQUAL', dia]]).forEach(function (c) {
    if (c.eliminado || !c.cruceListo || c.entregado) return;
    soDe_(c).forEach(function (so) {
      const r = fsGet_('revisiones/' + so);
      if (r && (r.manifiesto || r.sinManifiesto)) return;
      rvAvisar_({ titulo: '🟡 Cruzó sin manifiesto · SO ' + so, cuerpo: 'El camión ya cruzó y no ha llegado el manifiesto al correo.' }, 'sinman-' + so, correos);
      fsPatch_('revisiones/' + so, { so: so, t: ahora, sombra: modo !== 'real', sinManifiesto: true });
      n++;
    });
  });
  return n;
}

// ══ Correos ══
function rvMensajes_(dias) {
  const q = 'subject:CRUCE newer_than:' + dias + 'd -from:bill-edi@polkinhorn.us (from:polkinhorn.us OR ' + REMITENTES.map(function (r) { return 'from:' + r; }).join(' OR ') + ')';
  const lim = Date.now() - dias * 86400000, out = [];
  GmailApp.search(q, 0, 150).forEach(function (h) {
    if (h.getLastMessageDate().getTime() < lim) return;
    h.getMessages().forEach(function (m) {
      if (m.getDate().getTime() < lim) return;
      const de = rvDe_(m);
      if ((/@polkinhorn\.us$/.test(de) && de !== 'bill-edi@polkinhorn.us') || REMITENTES.indexOf(de) >= 0) out.push(m);
    });
  });
  return out.sort(function (a, b) { return a.getDate() - b.getDate(); });
}
function rvDe_(m) { return (m.getFrom().match(/[\w.+-]+@[\w.-]+/) || [''])[0].toLowerCase(); }

// Manda un correo a /api/revisar y regresa los documentos que trae
function rvLeer_(m) {
  const de = rvDe_(m), agencia = /@polkinhorn\.us$/.test(de);
  const adj = m.getAttachments({ includeInlineImages: false }).filter(function (a) {
    const n = a.getName();
    return a.getSize() < 3000000 && (agencia ? /\.pdf$/i.test(n) : /\.xml$/i.test(n) || /bill\s*of\s*lading.*\.pdf$/i.test(n));
  });
  if (agencia && !adj.length) return []; // "Recibido. Regards!"
  return rvApi_({ accion: 'leer', mensaje: {
    id: m.getId(), t: m.getDate().getTime(), de: de, asunto: m.getSubject() || '', cuerpo: agencia ? '' : m.getPlainBody().slice(0, 6000),
    adjuntos: adj.map(function (a) { return { nombre: a.getName(), b64: Utilities.base64Encode(a.getBytes()) }; })
  } }).docs;
}

function rvApi_(cuerpo) {
  cuerpo.robotKey = PropertiesService.getScriptProperties().getProperty('ROBOT_KEY');
  const r = UrlFetchApp.fetch(APP_URL + 'api/revisar', { method: 'post', contentType: 'application/json', payload: JSON.stringify(cuerpo), muteHttpExceptions: true });
  let j = null;
  try { j = JSON.parse(r.getContentText()); } catch (e) {}
  if (!j || r.getResponseCode() === 401) { // Vercel caído o llave distinta: no es culpa del correo, se detiene la vuelta y se reintenta después
    const e = new Error('No responde api/revisar (HTTP ' + r.getResponseCode() + ')' + (j ? ': ' + j.error : ''));
    e.caida = true;
    throw e;
  }
  if (!j.ok) throw new Error('api/revisar HTTP ' + r.getResponseCode() + ': ' + String(j.error).slice(0, 200));
  return j;
}

// Fracciones y precios de la hoja "Export -Worksheet 2026-27" (se releen cada 6 h)
function rvTablas_() {
  const cache = CacheService.getScriptCache(), hit = cache.get('rv_tablas');
  if (hit) return JSON.parse(hit);
  try {
    const v = Sheets.Spreadsheets.Values.batchGet(RV_HOJA, { ranges: ['CLAVE SAT Y FRACC!A1:G60', '2026-27!A1:M120'] }).valueRanges;
    const t = { fracciones: v[0].values || [], precios: v[1].values || [] };
    cache.put('rv_tablas', JSON.stringify(t), 21600);
    return t;
  } catch (e) { console.warn('hoja de precios: ' + e); return { fracciones: null, precios: null }; } // sin la hoja se revisa todo menos el precio
}

// ══ Avisos ══
function rvEsc_(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function rvAvisar_(a, tag, correos) {
  try {
    const subs = fsQuery_('suscripciones', []).filter(function (s) {
      return s.sub && s.sub.endpoint && correos.indexOf(String(s.email || '').toLowerCase()) >= 0 && (!s.eventos || s.eventos.revision !== false);
    });
    if (subs.length) {
      const j = JSON.parse(UrlFetchApp.fetch(APP_URL + 'api/notificar', {
        method: 'post', contentType: 'application/json', muteHttpExceptions: true,
        payload: JSON.stringify({ robotKey: PropertiesService.getScriptProperties().getProperty('ROBOT_KEY'), titulo: a.titulo, cuerpo: a.cuerpo, tag: 'rev-' + tag, subs: subs.map(function (s) { return s.sub; }) })
      }).getContentText() || '{}');
      if (!j.ok) console.warn('push revisión: ' + j.error);
    }
  } catch (e) { console.warn('push revisión: ' + e); }
  if (!a.correo) return;
  try {
    MailApp.sendEmail({
      to: correos.join(','), name: 'HT Shipping', subject: a.titulo, body: a.cuerpo,
      htmlBody: '<div style="font-family:Arial,sans-serif;font-size:14px">' + a.html + '<p><a href="' + APP_URL + '">Abrir la app</a></p><p style="color:#888;font-size:12px">Revisión automática de documentos. Confirmar contra los originales antes de pedir la corrección.</p></div>'
    });
  } catch (e) { console.warn('correo revisión: ' + e); }
}
