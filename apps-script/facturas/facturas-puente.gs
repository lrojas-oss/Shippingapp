/**
 * PUENTE "Facturado por correo" → Shipping App (Harvest Tek México)
 *
 * Lee (solo lectura) el correo de quien publica este script y busca los
 * correos de exportación que manda el cooler a las agencias aduanales
 * ("SO# 104777 PARA CRUCE POR SAN LUIS", con factura PDF + XML, BOL y
 * Shipping Register). Por cada correo entrega a la app:
 *   - los SO (del XML y del asunto),
 *   - fecha/hora del correo,
 *   - Truck y Caja (Trailer) leídos del Shipping Register,
 *   - puerto de cruce (del asunto), folio y UUID de la factura.
 * La app es la que marca "Facturado" con la sesión del usuario.
 *
 * Seguridad: igual que el puente de ventas, solo responde a un token de
 * sesión válido de un usuario @harvesttekmex.com o @sfcos.com.
 *
 * Publicar como: Implementar → Nueva implementación → Aplicación web
 *   - Ejecutar como: Yo
 *   - Quién tiene acceso: Cualquier persona
 * Servicio avanzado requerido: Drive API (v3) — para leer el texto del PDF.
 */

const FIREBASE_API_KEY = 'AIzaSyCy_vgYncZv48qTf5sPXgZeRdOSu_CgUE8';
const APP_URL = 'https://shippingapp-eight.vercel.app/';
const DOMINIOS = ['harvesttekmex.com', 'sfcos.com'];
// Cuentas que mandan los papeles a las agencias: el cooler (original) y Luis (reenvíos, p. ej. si la unidad no alcanzó a cruzar).
const REMITENTES = ['coolmxl1@harvesttekmex.com', 'coolmxl2@harvesttekmex.com', 'coolmxl4@harvesttekmex.com', 'lrojas@harvesttekmex.com'];
// RFC de Harvest Tek de México: distingue nuestra factura del XML de carta porte que mandan los transportistas.
const RFC_EMISOR = 'HTM1407028H2';
const DIAS_MAX = 7;          // nunca se busca más atrás que esto
const CACHE_SEG = 120;       // resultado completo reutilizado 2 min entre usuarios
const GUARDAR_DIAS = 10;     // lo ya leído de cada correo se guarda y no se vuelve a procesar
const MAX_NUEVOS = 12;       // correos nuevos por llamada (leer cada PDF tarda unos segundos); el resto en la siguiente

function doGet() {
  return json_({ ok: true, servicio: 'shipping-facturas', hora: new Date().toISOString() });
}

function doPost(e) {
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const email = verificarToken_(body.idToken);
    if (body.accion === 'gps') {
      return json_({ ok: true, usuario: email, generado: new Date().toISOString(), posiciones: leerGpsVarios_(body.links || []) });
    }
    const dias = Math.max(1, Math.min(DIAS_MAX, Number(body.dias) || 3));
    const facturas = leerFacturasCache_(dias);
    return json_({ ok: true, usuario: email, generado: new Date().toISOString(), facturas: facturas });
  } catch (err) {
    return json_({ ok: false, error: String((err && err.message) || err) });
  }
}

// ── Verificación del login (token de Firebase), igual que el puente de ventas ──
function verificarToken_(idToken) {
  if (!idToken) throw new Error('Sin sesión');
  const cache = CacheService.getScriptCache();
  const ck = 'tk_' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, idToken)).slice(0, 40);
  const hit = cache.get(ck);
  if (hit) return hit;
  const r = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_API_KEY, {
    method: 'post', contentType: 'application/json',
    payload: JSON.stringify({ idToken: idToken }),
    headers: { Referer: APP_URL }, muteHttpExceptions: true
  });
  if (r.getResponseCode() !== 200) throw new Error('Sesión inválida o vencida');
  const u = (JSON.parse(r.getContentText()).users || [])[0];
  const email = (u && u.email || '').toLowerCase();
  if (!u || !u.emailVerified || DOMINIOS.indexOf(email.split('@')[1]) < 0) throw new Error('Cuenta no autorizada');
  cache.put(ck, email, 600);
  return email;
}

function leerFacturasCache_(dias) {
  const cache = CacheService.getScriptCache();
  const ck = 'fac_' + dias;
  const hit = cache.get(ck);
  if (hit) return JSON.parse(hit);
  const lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    const hit2 = cache.get(ck);
    if (hit2) return JSON.parse(hit2);
    const datos = leerFacturas_(dias);
    try { cache.put(ck, JSON.stringify(datos), CACHE_SEG); } catch (e) {}
    return datos;
  } finally { lock.releaseLock(); }
}

function leerFacturas_(dias) {
  const props = PropertiesService.getScriptProperties();
  const q = '(' + REMITENTES.map(function (r) { return 'from:' + r; }).join(' OR ') + ') subject:SO filename:xml newer_than:' + dias + 'd';
  const hilos = GmailApp.search(q, 0, 100);
  const salida = [];
  const limite = Date.now() - dias * 86400000;
  let nuevos = 0;
  hilos.forEach(function (h) {
    h.getMessages().forEach(function (m) {
      const t = m.getDate().getTime();
      if (t < limite) return;
      const de = (m.getFrom().match(/[\w.+-]+@[\w.-]+/) || [''])[0].toLowerCase();
      if (REMITENTES.indexOf(de) < 0) return;
      const id = m.getId();
      const guardado = props.getProperty('m_' + id);
      if (guardado) { const g = JSON.parse(guardado); if (g) salida.push(g); return; }
      if (nuevos >= MAX_NUEVOS) return;
      nuevos++;
      const f = procesarMensaje_(m);
      props.setProperty('m_' + id, JSON.stringify(f));  // null también se guarda: así no se re-revisa
      if (f) salida.push(f);
    });
  });
  podar_(props);
  salida.sort(function (a, b) { return a.t - b.t; });
  return salida;
}

// Lee un correo. Regresa null si no trae el XML de factura de Harvest Tek (respuestas sin papeles, carta porte, etc.).
// Los reenvíos ("Re: SO# ...") con la factura sí cuentan: actualizan la hora y truck/caja.
function procesarMensaje_(m) {
  const asunto = m.getSubject() || '';
  const adj = m.getAttachments({ includeInlineImages: false });
  let xml = null, x = '';
  adj.filter(function (a) { return /\.xml$/i.test(a.getName()); }).some(function (a) {
    const txt = a.getDataAsString('UTF-8');
    const emisor = (txt.match(/<cfdi:Emisor[^>]*\sRfc="([^"]*)"/) || [])[1] || '';
    if (emisor.toUpperCase() === RFC_EMISOR) { xml = a; x = txt; return true; }
    return false;
  });
  if (!xml) return null;
  const sos = {};
  const obs = (x.match(/Observaciones="([^"]*)"/) || [])[1] || '';
  (obs.match(/\d{6}/g) || []).forEach(function (s) { sos[s] = 1; });
  ((xml.getName().match(/^(\d{6})/) || [])[1] || '').split(',').filter(String).forEach(function (s) { sos[s] = 1; });
  (asunto.match(/SO\s*#?\s*(\d{6}(?:\s*[,y\/&-]\s*\d{6})*)/gi) || []).forEach(function (blk) {
    (blk.match(/\d{6}/g) || []).forEach(function (s) { sos[s] = 1; });
  });
  const lista = Object.keys(sos);
  if (!lista.length) return null;
  const folio = (x.match(/<cfdi:Comprobante[^>]*\sFolio="([^"]*)"/) || [])[1] || '';
  const uuid = (x.match(/UUID="([^"]*)"/) || [])[1] || '';
  const puerto = (asunto.match(/CRUCE\s+POR\s+(SAN\s+LUIS|MEXICALI|TIJUANA|OTAY|CALEXICO)/i) || [])[1] || '';
  let truck = '', caja = '', srOk = false;
  const sr = adj.filter(function (a) { return /shipping\s*register/i.test(a.getName()) && /\.pdf$/i.test(a.getName()); })[0];
  if (sr) {
    try {
      const txt = pdfATexto_(sr);
      truck = limpiar_((txt.match(/Truck\s*Lic\s*:\s*([^\/\n]*)\//i) || [])[1]);
      caja = limpiar_((txt.match(/Trailer\s*Lic\s*:\s*([^\/\n]*)\//i) || [])[1]);
      srOk = true;
    } catch (e) { console.warn('Shipping Register ' + m.getId() + ': ' + e); }
  }
  return {
    id: m.getId(), t: m.getDate().getTime(), sos: lista, asunto: asunto.slice(0, 120),
    puerto: titulo_(puerto), folio: folio, uuid: uuid, truck: truck, caja: caja, sr: srOk
  };
}

// Convierte el PDF a Google Doc temporal para sacar el texto, y lo borra.
function pdfATexto_(blob) {
  const f = Drive.Files.create({ name: 'tmp-shipping-register', mimeType: 'application/vnd.google-apps.document' }, blob.copyBlob());
  try {
    const r = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + f.id + '/export?mimeType=text/plain', {
      headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true
    });
    if (r.getResponseCode() !== 200) throw new Error('export ' + r.getResponseCode());
    return r.getContentText();
  } finally {
    try { Drive.Files.remove(f.id); } catch (e) {}
  }
}

function limpiar_(s) { return String(s || '').replace(/\s+/g, ' ').trim().toUpperCase(); }
function titulo_(s) { return String(s || '').toLowerCase().replace(/\s+/g, ' ').replace(/\b\w/g, function (c) { return c.toUpperCase(); }); }

// Borra de la memoria del script los correos viejos.
function podar_(props) {
  const lim = Date.now() - GUARDAR_DIAS * 86400000;
  const todo = props.getProperties();
  Object.keys(todo).forEach(function (k) {
    if (k.indexOf('m_') !== 0) return;
    try { const g = JSON.parse(todo[k]); if (!g || g.t < lim) props.deleteProperty(k); } catch (e) { props.deleteProperty(k); }
  });
}

// ══ GPS de los transportistas (links por viaje) ══
// Regresa la última posición de cada link: {link, ok, lat, lng, t, dir, unidad} o {link, ok:false, vencido, error}.
// Soporta Samsara (Nuñez, Luna) y Geotab (Chilos). La app decide si ya cruzó.
function leerGpsVarios_(links) {
  const cache = CacheService.getScriptCache();
  return links.slice(0, 40).map(function (link) {
    link = String(link || '').trim();
    const ck = 'gps_' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, link));
    const hit = cache.get(ck);
    if (hit) return JSON.parse(hit);
    let r;
    try { r = leerGps_(link); } catch (err) { r = { ok: false, error: String((err && err.message) || err) }; }
    r.link = link;
    try { cache.put(ck, JSON.stringify(r), 90); } catch (e) {}
    return r;
  });
}

function leerGps_(link) {
  let m = link.match(/^https?:\/\/([a-z0-9.-]*samsara\.com)\/o\/\d+\/fleet\/viewer\/([A-Za-z0-9_-]+)/i);
  if (m) return gpsSamsara_(m[2]);
  m = link.match(/^https?:\/\/([a-z0-9.-]*geotab\.com)\/([^\/]+)\/shareLocation\.html#(.*)$/i);
  if (m) return gpsGeotab_(m[1], m[2], m[3]);
  return { ok: false, error: 'Proveedor de GPS no reconocido' };
}

function gpsSamsara_(token) {
  const Q = 'query FleetViewer($token: string!, $duration: int64!) { fleetViewerToken(token: $token) { description devices(feature: "fleetTrackable") { name location: fleetViewerLocation(duration: $duration) { time latitude longitude formatted } } } }';
  const hosts = ['cloud.samsara.com', 'us5-ws.cloud.samsara.com'];
  let ultimoError = '';
  for (let i = 0; i < hosts.length; i++) {
    const h = hosts[i];
    const c = UrlFetchApp.fetch('https://' + h + '/r/auth/csrf', { muteHttpExceptions: true, followRedirects: true });
    if (c.getResponseCode() !== 200) { ultimoError = 'csrf ' + c.getResponseCode(); continue; }
    const csrf = (JSON.parse(c.getContentText()) || {}).csrf_token;
    const hdrs = c.getAllHeaders();
    let sc = hdrs['Set-Cookie'] || hdrs['set-cookie'] || [];
    if (!Array.isArray(sc)) sc = [sc];
    const cookie = sc.map(function (x) { return String(x).split(';')[0]; }).join('; ');
    const r = UrlFetchApp.fetch('https://' + h + '/r/graphql?q=FleetViewer', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { 'X-Csrf-Token': csrf, Cookie: cookie, Accept: 'application/json' },
      payload: JSON.stringify({ query: Q, variables: { token: token, duration: 30000 } })
    });
    const txt = r.getContentText();
    if (r.getResponseCode() !== 200) { ultimoError = 'HTTP ' + r.getResponseCode() + ' ' + txt.slice(0, 80); continue; }
    const j = JSON.parse(txt);
    const d = ((j.output || j.data) || {}).fleetViewerToken;
    if (!d) return { ok: false, vencido: true, error: 'Link vencido o inválido' };
    const dev = (d.devices || [])[0];
    const locs = (dev && dev.location) || [];
    const L = locs[locs.length - 1];
    if (!L) return { ok: false, error: 'Sin posición reciente', unidad: d.description || '' };
    return { ok: true, prov: 'samsara', lat: L.latitude, lng: L.longitude, t: Number(L.time), dir: L.formatted || '', unidad: d.description || (dev && dev.name) || '' };
  }
  return { ok: false, error: ultimoError || 'Samsara no respondió' };
}

function gpsGeotab_(host, database, hash) {
  const p = {};
  hash.split(',').forEach(function (kv) { const i = kv.indexOf(':'); if (i > 0) p[kv.slice(0, i).trim().toLowerCase()] = kv.slice(i + 1).trim(); });
  if (!p.sessionid || !p.username) return { ok: false, error: 'Link de Geotab incompleto' };
  const r = UrlFetchApp.fetch('https://' + host + '/apiv1', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    payload: JSON.stringify({ method: 'Get', params: { typeName: 'DeviceStatusInfo', credentials: { database: database, sessionId: p.sessionid, userName: p.username } } })
  });
  const j = JSON.parse(r.getContentText() || '{}');
  if (j.error) {
    const msg = (j.error.errors && j.error.errors[0] && j.error.errors[0].name) || j.error.message || 'error';
    return { ok: false, vencido: /InvalidUser|Session|Expired|Unauthorized/i.test(msg), error: String(msg) };
  }
  const s = (j.result || [])[0];
  if (!s) return { ok: false, error: 'Sin posición' };
  return { ok: true, prov: 'geotab', lat: s.latitude, lng: s.longitude, t: Date.parse(s.dateTime), dir: '', unidad: '', vel: s.speed };
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

// ── PRUEBA: correr desde el editor (botón ▶ Ejecutar) y ver el resultado en "Registro de ejecución" ──
function probar() {
  const r = leerFacturas_(2);
  console.log(r.length + ' correos de factura en los últimos 2 días');
  r.forEach(function (f) {
    console.log(new Date(f.t).toLocaleString('es-MX') + ' | SO ' + f.sos.join(',') + ' | Truck ' + (f.truck || '—') + ' | Caja ' + (f.caja || '—') + ' | ' + (f.puerto || '') + (f.sr ? '' : ' | (sin Shipping Register)'));
  });
}
// PRUEBA del GPS: pega aquí links para ver qué regresa.
function probarGps() {
  const r = leerGpsVarios_([
    'https://my.geotab.com/martinacp/shareLocation.html#sessionid:EptjMwKkx51Y-Dquy88bjg,username:cbdfd99c-abf2-4e7b-b05c-a7a2531c8c68',
    'https://cloud.samsara.com/o/5001758/fleet/viewer/hEDhdT1aPOSufiwuP3zz'
  ]);
  r.forEach(function (x) { console.log(JSON.stringify(x)); });
}
// Borra lo guardado para volver a leer todos los correos (por si se cambia la lectura del PDF).
function reiniciarMemoria() {
  const p = PropertiesService.getScriptProperties();
  Object.keys(p.getProperties()).forEach(function (k) { if (k.indexOf('m_') === 0) p.deleteProperty(k); });
  CacheService.getScriptCache().removeAll(['fac_1', 'fac_2', 'fac_3', 'fac_4', 'fac_5', 'fac_6', 'fac_7']);
  console.log('Memoria borrada');
}
